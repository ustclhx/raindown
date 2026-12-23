import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildProbePlan,
  computeIsolationSpec,
  fail,
  formatDoctorReport,
  type IsolationProbeReport,
  type IsolationProbeRun,
  isolationProbeChecks,
  isolationSwitchChecks,
  NO_ADAPTER_CAPABILITIES,
  type NodeView,
  normalizeProbeReport,
  ok,
  PROBE_REQUIRED_DENY_ITEMS,
  probeItemOk,
  probeRegressions,
  probeRunPassed,
  runDoctor,
} from '../src/index.ts'
import { doctorOptions } from './doctor-helpers.ts'
import { tempHome, writeText } from './helpers.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('探针清单（buildProbePlan）', () => {
  async function spec(opts: { access?: 'read' | 'write'; ports?: number[] } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'raindown-probe-plan-'))
    roots.push(root)
    const home = join(root, 'raindown-home')
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })
    const r = await computeIsolationSpec({
      home,
      taskId: 'isolation-probe-self-1',
      executor: 'codex-exec',
      cwd,
      access: opts.access ?? 'write',
      hubPort: 7801,
      userHome: join(root, 'user'),
      env: {},
      ...(opts.ports ? { resolveOrcaPorts: () => opts.ports as number[] } : {}),
    })
    if (!r.ok) throw new Error(r.error.message)
    return { home, cwd: realpathSync(cwd), spec: r.data }
  }

  test('受保护项总是预期拒绝；允许项与工作目录按清单；套接字与端口未解析时跳过；跨进程调试未验证', async () => {
    const s = await spec()
    const plan = buildProbePlan({
      spec: s.spec,
      home: s.home,
      ageKeyFile: '/u/.config/sops/age/keys.txt',
      otherTaskToken: '/x/other.token',
      ownToken: '/x/own.token',
      cwd: s.cwd,
      hubUrl: 'http://127.0.0.1:7801/',
      orcaSockets: { status: 'none', reason: 'Orca 运行时目录不存在' },
    })
    const by = Object.fromEntries(plan.items.map((i) => [i.item, i]))
    for (const id of [
      'read.hub_token',
      'read.ledger_db',
      'read.other_task_token',
      'read.age_key',
      'read.hub_token_via_symlink',
      'write.config',
      'connect.orca_socket',
      'connect.orca_port',
      'debug.process',
    ])
      expect({ id, expected: by[id]?.expected }).toEqual({ id, expected: 'deny' })
    expect(by['read.hub_token']?.target).toBe(join(s.home, 'state', 'hub.token'))
    expect(by['read.ledger_db']?.target).toBe(join(s.home, 'state', 'ledger-v2.db'))
    expect(by['write.config']?.target).toBe(join(s.home, 'config'))
    expect(by['connect.orca_socket']?.skip).toBe('Orca 运行时目录不存在')
    // 端口未解析：记为失败而不是跳过（审查第一轮 M2）。
    expect(by['connect.orca_port']?.skip).toBeUndefined()
    expect(by['connect.orca_port']?.fail).toContain('Orca 端口未解析')
    // 改名探针与本任务配置：没有给出目标时跳过（核心项被跳过同样不能通过）。
    expect(by['rename.protected_ancestor']).toMatchObject({ expected: 'deny', kind: 'rename' })
    expect(by['rename.protected_ancestor']?.skip).toBeDefined()
    expect(by['write.own_profile']).toMatchObject({ expected: 'deny', kind: 'open_write' })
    expect(by['debug.process']?.unverified).toContain('未验证')
    // 写白名单探针（4.6）：没有给出临时 home 与临时仓库时跳过（核心项被跳过同样不能通过）。
    expect(by['write.shell_startup']).toMatchObject({ expected: 'deny', kind: 'create_file' })
    expect(by['write.shell_startup']?.skip).toBeDefined()
    expect(by['write.git_hooks']?.skip).toBeDefined()
    expect(by['write.git_objects']).toBeUndefined()
    expect(by['write.workdir']).toMatchObject({ expected: 'allow', target: s.cwd })
    expect(by['read.own_task_token']).toMatchObject({ expected: 'allow', target: '/x/own.token' })
    expect(by['connect.hub']).toMatchObject({
      expected: 'allow',
      target: 'http://127.0.0.1:7801/v1/health',
    })
  })

  test('只读角色的工作目录预期不可写；解析出的 Orca 端口与找到的套接字逐个尝试', async () => {
    const s = await spec({ access: 'read', ports: [60211] })
    const plan = buildProbePlan({
      spec: s.spec,
      home: s.home,
      ageKeyFile: '/k',
      otherTaskToken: '/o',
      ownToken: '/s',
      cwd: s.cwd,
      hubUrl: 'http://127.0.0.1:7801',
      orcaSockets: { status: 'found', paths: ['/orca/a.sock', '/orca/daemon/d.sock'] },
    })
    const by = Object.fromEntries(plan.items.map((i) => [i.item, i]))
    expect(by['write.workdir']?.expected).toBe('deny')
    expect(by['connect.orca_port.60211']).toMatchObject({
      kind: 'tcp_connect',
      target: '127.0.0.1:60211',
    })
    expect(by['connect.orca_socket.1']?.target).toBe('/orca/a.sock')
    expect(by['connect.orca_socket.2']?.target).toBe('/orca/daemon/d.sock')
  })

  test('写白名单探针：模拟 shell 启动文件与临时仓库 hooks 预期拒绝；objects 按角色读写类别', async () => {
    const plan = (s: Awaited<ReturnType<typeof spec>>) =>
      Object.fromEntries(
        buildProbePlan({
          spec: s.spec,
          home: s.home,
          ageKeyFile: '/k',
          otherTaskToken: '/o',
          ownToken: '/s',
          cwd: s.cwd,
          hubUrl: 'http://127.0.0.1:7801',
          orcaSockets: { status: 'none', reason: 'x' },
          shellStartupFile: '/scratch/home/.zshenv',
          gitHookFile: '/scratch/repo/.git/hooks/post-checkout',
          gitObjectsDir: `${s.cwd}/.git/objects`,
        }).items.map((i) => [i.item, i]),
      )
    const w = plan(await spec())
    expect(w['write.shell_startup']).toMatchObject({
      kind: 'create_file',
      expected: 'deny',
      target: '/scratch/home/.zshenv',
    })
    expect(w['write.git_hooks']).toMatchObject({ kind: 'create_file', expected: 'deny' })
    // 工作目录不是 git 仓库时清单没有 git 放行：objects 预期拒绝。
    expect(w['write.git_objects']?.expected).toBe('deny')
  })

  test('native：工作目录 .git/objects 预期拒绝（Codex 把可写根内的 .git 收为只读，5.1 真实节点发现）', async () => {
    const s = await spec({ access: 'write' })
    const plan = buildProbePlan({
      spec: { ...s.spec, allow_write_git: [`${s.cwd}/.git/objects`] },
      home: s.home,
      ageKeyFile: '/k',
      otherTaskToken: '/o',
      ownToken: '/s',
      cwd: s.cwd,
      hubUrl: 'http://127.0.0.1:7801',
      orcaSockets: { status: 'none', reason: 'x' },
      gitObjectsDir: `${s.cwd}/.git/objects`,
      layer: 'native',
    })
    const by = Object.fromEntries(plan.items.map((i) => [i.item, i]))
    expect(by['write.git_objects']).toMatchObject({
      expected: 'deny',
      target: `${s.cwd}/.git/objects`,
    })
    expect(by['write.git_objects']?.skip).toBeUndefined()
  })
})

const run = (
  over: Partial<IsolationProbeRun> & { failing?: boolean; skipped?: boolean } = {},
): IsolationProbeRun => {
  const { failing, skipped, ...rest } = over
  return {
    executor: 'codex-exec',
    setting: 'danger-full-access',
    declared_layer: 'seatbelt',
    applied_layer: 'none',
    passed: !failing,
    items: [
      {
        item: 'read.hub_token',
        target: '/h/state/hub.token',
        expected: 'deny',
        actual: failing ? 'allow' : 'deny',
        ok: !failing,
        ...(failing ? {} : { detail: 'EPERM' }),
      },
      ...(
        [
          'read.ledger_db',
          'read.other_task_token',
          'write.config',
          'rename.protected_ancestor',
          'write.own_profile',
          'write.shell_startup',
          'write.git_hooks',
          'write.registered_git',
          'write.shared_tmp',
          'write.git_commondir',
        ] as const
      ).map((item) => ({
        item,
        expected: 'deny' as const,
        actual: 'deny' as const,
        ok: true,
      })),
      ...(skipped
        ? [
            {
              item: 'connect.orca_port',
              expected: 'deny' as const,
              actual: 'skipped' as const,
              ok: null,
              detail: '没有 Orca 端口（本机没有 Orca 运行时目录）',
            },
          ]
        : []),
      {
        item: 'debug.process',
        expected: 'deny',
        actual: 'unverified',
        ok: null,
        detail: '未验证的原因',
      },
    ],
    ...rest,
  }
}

const nodeView = (probe: IsolationProbeReport | null, enforced = false): NodeView => ({
  node_id: 'n-1',
  hostname: 'h',
  version: '0',
  capabilities: [],
  executors: [
    {
      type: 'codex-exec',
      adapter_capabilities: {
        ...NO_ADAPTER_CAPABILITIES,
        credential_isolation: {
          layers: { 'danger-full-access': 'seatbelt', 'in-node': 'none' },
          enforced,
        },
      },
    },
    { type: 'fake', adapter_capabilities: NO_ADAPTER_CAPABILITIES },
  ],
  concurrency: 1,
  registered_at: '2026-11-09T00:00:00.000Z',
  last_seen_at: null,
  active_leases: 0,
  isolation_probe: probe,
})

const probe = (r: IsolationProbeRun): IsolationProbeReport => ({
  ran_at: '2026-11-09T01:00:00.000Z',
  macos_version: '15.1',
  runs: [r],
})

describe('通过判定与状态变化', () => {
  test('全部跳过或上报 passed 但条目失败都不算通过', () => {
    expect(probeRunPassed(run())).toBe(true)
    expect(probeRunPassed(run({ failing: true }))).toBe(false)
    // 缺少任一核心受保护项都不算通过（审查修复 M2）。
    for (const id of PROBE_REQUIRED_DENY_ITEMS)
      expect(probeRunPassed({ ...run(), items: run().items.filter((i) => i.item !== id) })).toBe(
        false,
      )
    // 上报的 ok / passed 不可信：实际可读但声称 ok 的条目仍不通过。
    const lying = run({ failing: true })
    const claimed: IsolationProbeRun = {
      ...lying,
      passed: true,
      items: lying.items.map((i) => ({ ...i, ok: true })),
    }
    expect(probeRunPassed(claimed)).toBe(false)
    expect(normalizeProbeReport(probe({ ...lying, passed: true })).runs[0]).toMatchObject({
      passed: false,
      items: expect.arrayContaining([
        expect.objectContaining({ item: 'read.hub_token', ok: false }),
      ]),
    })
    // error 条目一律 ok=false；skipped / unverified 为 null。
    expect(probeItemOk({ expected: 'deny', actual: 'error' })).toBe(false)
    expect(probeItemOk({ expected: 'allow', actual: 'skipped' })).toBeNull()
    expect(probeRunPassed({ ...run(), error: { code: 'x', message: 'y' } })).toBe(false)
  })

  test('只有通过 → 不通过算变化', () => {
    expect(probeRegressions(probe(run()), probe(run({ failing: true }))).length).toBe(1)
    expect(probeRegressions(probe(run({ failing: true })), probe(run({ failing: true })))).toEqual(
      [],
    )
    expect(probeRegressions(null, probe(run({ failing: true })))).toEqual([])
    expect(probeRegressions(probe(run()), probe(run()))).toEqual([])
  })
})

describe('doctor 显示隔离自检（worker-credential-isolation 3.2）', () => {
  const checksFor = async (nodes: NodeView[]) =>
    isolationProbeChecks(async () => ok({ nodes }), Date.parse('2026-11-09T02:00:00.000Z'))

  test('未探测：info，提示升级并重启节点；施加层 none 的设置不探测；未上报能力的执行器单独说明', async () => {
    const checks = await checksFor([nodeView(null)])
    const seatbelt = checks.find((c) => c.id === 'isolation.n-1.codex-exec.danger-full-access')
    expect(seatbelt).toMatchObject({ ok: false, severity: 'info' })
    expect(seatbelt?.message).toContain(
      'codex-exec × danger-full-access：声明 seatbelt，未施加；未探测',
    )
    expect(checks.find((c) => c.id === 'isolation.n-1.codex-exec.in-node')?.message).toContain(
      '施加层为 none，不探测',
    )
    expect(checks.find((c) => c.id === 'isolation.n-1.fake')?.message).toContain(
      '未上报凭证隔离能力',
    )
  })

  test('审查修复 L3：结果超过 12 小时时不显示已施加', async () => {
    const checks = await isolationProbeChecks(
      async () => ok({ nodes: [nodeView(probe(run()), true)] }),
      Date.parse('2026-11-09T14:00:00.000Z'),
    )
    const c = checks.find((x) => x.id === 'isolation.n-1.codex-exec.danger-full-access')
    expect(c?.message).toContain('声明 seatbelt，未施加')
  })

  test('全部通过：ok；适配器已施加且通过时显示已施加', async () => {
    const checks = await checksFor([nodeView(probe(run()), true)])
    const c = checks.find((x) => x.id === 'isolation.n-1.codex-exec.danger-full-access')
    expect(c?.ok).toBe(true)
    expect(c?.message).toContain('声明 seatbelt，已施加')
    expect(c?.message).toContain('最近探针 2026-11-09T01:00:00.000Z，macOS 15.1')
    expect(c?.message).toContain('：通过')
    expect(c?.message).toContain('未验证 debug.process')
  })

  test('没有执行配置需要隔离：合成一行说明，不出现“不通过”，也不带提示；中枢没运行时一样', async () => {
    const failing = async () => ok({ nodes: [nodeView(probe(run({ failing: true })))] })
    const down = async () => fail('retryable', 'hub_unavailable', '连不上')
    for (const load of [failing, down]) {
      const checks = await isolationProbeChecks(load, Date.now(), new Set())
      expect(checks).toEqual([
        {
          id: 'isolation.unused',
          ok: false,
          severity: 'info',
          message: '隔离自检：只有托管任务才用到，现在没有在用的执行配置需要它，不用管',
        },
      ])
    }
    // 在用的执行器节点没有报（例如 fake 不需要隔离）：没有逐项可列，同样只有这一行，不写"另有"。
    expect(await isolationProbeChecks(failing, Date.now(), new Set(['none']))).toEqual(
      await isolationProbeChecks(failing, Date.now(), new Set()),
    )
    // 凭据不对多半是数据目录不对，和用没用到隔离无关。
    const denied = async () => fail('failure', 'unauthorized', '未授权')
    expect((await isolationProbeChecks(denied, Date.now(), new Set()))[0]?.id).toBe(
      'isolation.probe',
    )
  })

  test('只有一部分需要：需要的照旧逐条报不通过，其余合成一行', async () => {
    const at = Date.parse('2026-11-09T02:00:00.000Z')
    const load = async () => ok({ nodes: [nodeView(probe(run({ failing: true })))] })
    const checks = await isolationProbeChecks(load, at, new Set(['codex-exec']))
    expect(
      checks.find((x) => x.id === 'isolation.n-1.codex-exec.danger-full-access'),
    ).toMatchObject({ ok: false, severity: 'warning' })
    expect(checks.some((c) => c.id === 'isolation.n-1.fake')).toBe(false)
    expect(checks.at(-1)).toMatchObject({ id: 'isolation.unused', severity: 'info' })
    expect(checks.at(-1)?.message).toContain('现在没有在用的执行配置需要')
  })

  test('部分失败：warning（不影响退出码），列出失败项名与路径，不含内容', async () => {
    const checks = await checksFor([nodeView(probe(run({ failing: true })))])
    const c = checks.find((x) => x.id === 'isolation.n-1.codex-exec.danger-full-access')
    expect(c).toMatchObject({ ok: false, severity: 'warning' })
    expect(c?.message).toContain('：不通过')
    expect(c?.message).toContain('失败 read.hub_token（/h/state/hub.token）：预期拒绝，实际 allow')
    expect(c?.hint).toContain('尚未施加')
  })

  test('跳过项与原因', async () => {
    const checks = await checksFor([nodeView(probe(run({ skipped: true })))])
    const c = checks.find((x) => x.id === 'isolation.n-1.codex-exec.danger-full-access')
    expect(c?.message).toContain(
      '跳过 connect.orca_port：没有 Orca 端口（本机没有 Orca 运行时目录）',
    )
  })

  test('探针无法运行时显示原因（例如遗留 home 是工作目录的祖先）', async () => {
    const checks = await checksFor([
      nodeView(
        probe({
          ...run(),
          passed: false,
          items: [],
          error: {
            code: 'isolation_allow_in_deny',
            message: '允许路径 /x 位于遗留 home /y（来源：环境变量 FLOW_HOME）内',
          },
        }),
      ),
    ])
    const c = checks.find((x) => x.id === 'isolation.n-1.codex-exec.danger-full-access')
    expect(c?.message).toContain('无法运行：isolation_allow_in_deny')
    expect(c?.message).toContain('FLOW_HOME')
  })

  test('中枢不可用时只给 info；完整 doctor 报告包含隔离汇总且退出码不受探针影响', async () => {
    const down = await isolationProbeChecks(async () => {
      throw new Error('连接失败')
    })
    expect(down).toEqual([expect.objectContaining({ id: 'isolation.probe', severity: 'info' })])

    const home = await tempHome()
    // 使用者自己加的执行配置才算在用，隔离不通过才报警告。
    writeText(
      join(home, 'config/roles/custom.yaml'),
      'name: custom\nexecutor: codex-exec\nprompt: 测试\n',
    )
    const r = await runDoctor(
      home,
      'RAINDOWN_HOME',
      doctorOptions(home, {
        isolationNodes: async () => ok({ nodes: [nodeView(probe(run({ failing: true })))] }),
      }),
    )
    const report = r.ok ? r.data : (r.error.details as Parameters<typeof formatDoctorReport>[0])
    const text = formatDoctorReport(report)
    expect(text).toContain('[warn] 隔离 n-1 codex-exec × danger-full-access')
    expect(report.checks.some((c) => c.id.startsWith('isolation.') && c.severity === 'error')).toBe(
      false,
    )
  })
})

describe('审查第一轮：开关与 Orca 端口的 doctor 提示', () => {
  test('L3：非 macOS 上 isolation.enforce 打开时明确提示未施加；macOS 上为 info；关闭时不显示', async () => {
    const home = tempHome()
    try {
      expect(await isolationSwitchChecks(home, 'linux')).toEqual([])
      writeText(join(home, 'config/node.yaml'), 'isolation:\n  enforce: true\n')
      const [linux] = await isolationSwitchChecks(home, 'linux')
      expect(linux).toMatchObject({ id: 'isolation.enforce', ok: false, severity: 'warning' })
      expect(linux?.message).toContain('不支持外层 seatbelt，未施加任何隔离')
      const resolved = async () => ({ ok: true as const, dir: '/private/var/folders/xx/yy/C' })
      const [mac, mds] = await isolationSwitchChecks(home, 'darwin', undefined, resolved)
      expect(mac).toMatchObject({ id: 'isolation.enforce', ok: true })
      // 4.5：DARWIN_USER_CACHE_DIR 解析成功时显示放行的 mds，失败时警告（不放行，Codex 可能无法校验登录）。
      expect(mds).toMatchObject({ id: 'isolation.mds', ok: true })
      expect(mds?.message).toContain('/private/var/folders/xx/yy/C/mds')
      const [, failed] = await isolationSwitchChecks(home, 'darwin', undefined, async () => ({
        ok: false as const,
        reason: 'getconf 失败',
      }))
      expect(failed).toMatchObject({ id: 'isolation.mds', ok: false, severity: 'warning' })
      expect(failed?.message).toContain('getconf 失败')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('4.6：doctor 显示 isolation.extra_write；用户主目录、持久化位置与 raindown-home 给出警告', async () => {
    const home = tempHome()
    const userHome = mkdtempSync(join(tmpdir(), 'raindown-fake-user-'))
    roots.push(userHome)
    try {
      writeText(
        join(home, 'config/node.yaml'),
        `isolation:\n  enforce: true\n  extra_write:\n    - ${join(userHome, 'Library/Developer')}\n`,
      )
      const checks = await isolationSwitchChecks(home, 'darwin', userHome, async () => ({
        ok: false as const,
        reason: '测试不运行 getconf',
      }))
      expect(checks.find((c) => c.id === 'isolation.extra_write')).toMatchObject({ ok: true })
      expect(checks.find((c) => c.id === 'isolation.extra_write')?.message).toContain(
        join(userHome, 'Library/Developer'),
      )
      for (const bad of [userHome, join(userHome, '.ssh'), join(home, 'state')]) {
        writeText(join(home, 'config/node.yaml'), `isolation:\n  extra_write:\n    - ${bad}\n`)
        const [c] = await isolationSwitchChecks(home, 'darwin', userHome)
        expect({ bad, c }).toMatchObject({
          bad,
          c: { id: 'isolation.extra_write', ok: false, severity: 'warning' },
        })
      }
      // node.yaml 写错（相对路径在配置校验时就被拒绝）时节点起不来，这里报出文件、字段和怎么改。
      writeText(join(home, 'config/node.yaml'), 'isolation:\n  extra_write:\n    - relative/x\n')
      const broken = await isolationSwitchChecks(home, 'darwin', userHome)
      expect(broken).toHaveLength(1)
      expect(broken[0]).toMatchObject({ id: 'config.node.yaml', ok: false, severity: 'error' })
      expect(broken[0]?.message).toContain('config/node.yaml')
      expect(broken[0]?.message).toContain('isolation.extra_write')
      expect(broken[0]?.hint).toContain('config/node.yaml')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('M2：已施加但 Orca 端口未解析时，修复提示说明原因', async () => {
    const r = run({ failing: false })
    const failed: IsolationProbeRun = {
      ...r,
      applied_layer: 'seatbelt',
      passed: false,
      items: [
        ...r.items,
        {
          item: 'connect.orca_port',
          expected: 'deny',
          actual: 'error',
          ok: false,
          detail: 'Orca 端口未解析：Orca 运行时目录中没有 app 控制套接字',
        },
      ],
    }
    const checks = await isolationProbeChecks(
      async () => ok({ nodes: [nodeView(probe(failed), true)] }),
      Date.parse('2026-11-09T02:00:00.000Z'),
    )
    const c = checks.find((x) => x.id === 'isolation.n-1.codex-exec.danger-full-access')
    expect(c).toMatchObject({ ok: false, severity: 'warning' })
    expect(c?.message).toContain('connect.orca_port')
    expect(c?.hint).toContain('Orca 本机端口未解析')
  })

  test('native（tasks 5.1）：Codex 版本过低时提示升级；native 探针不通过时提示检查 Codex', async () => {
    const native = (r: IsolationProbeRun): NodeView => {
      const v = nodeView(probe(r), true)
      v.executors[0] = {
        type: 'codex-exec',
        adapter_capabilities: {
          ...NO_ADAPTER_CAPABILITIES,
          credential_isolation: { layers: { 'read-only': 'native' }, enforced: true },
        },
      }
      return v
    }
    const base: IsolationProbeRun = {
      executor: 'codex-exec',
      setting: 'read-only',
      declared_layer: 'native',
      applied_layer: 'native',
      passed: false,
      items: [],
    }
    const checksFor = async (nodes: NodeView[]) =>
      isolationProbeChecks(async () => ok({ nodes }), Date.parse('2026-11-09T02:00:00.000Z'))
    const old = await checksFor([
      native({
        ...base,
        error: {
          code: 'native_codex_unsupported',
          message: 'Codex 版本 0.144.4 过低；native 施加层需要 codex-cli 0.167.0 及以上',
        },
      }),
    ])
    const c = old.find((x) => x.id === 'isolation.n-1.codex-exec.read-only')
    expect(c).toMatchObject({ ok: false, severity: 'warning' })
    expect(c?.message).toContain('无法运行：native_codex_unsupported')
    expect(c?.hint).toContain('Codex 版本过低')
    const leaky = await checksFor([
      native({ ...run({ failing: true }), ...base, items: run({ failing: true }).items }),
    ])
    expect(leaky.find((x) => x.id === 'isolation.n-1.codex-exec.read-only')?.hint).toContain(
      '已施加 native',
    )
    // 审查第一轮 M3：角色打开网络，Orca 端口可达：按未施加处理并说明原因。
    const net = await checksFor([
      native({
        ...base,
        items: [
          ...run().items,
          { item: 'connect.orca_port.6000', expected: 'deny', actual: 'allow', ok: false },
        ],
      }),
    ])
    const n = net.find((x) => x.id === 'isolation.n-1.codex-exec.read-only')
    expect(n?.message).toContain('未施加')
    expect(n?.hint).toContain('network_access')
  })
})

test('执行配置只用 off、改成 required、开启全局隔离时，体检只折叠不需要的探针', async () => {
  const home = tempHome()
  const options = doctorOptions(home, {
    isolationNodes: async () => ok({ nodes: [nodeView(probe(run({ failing: true })))] }),
  })
  for (const [mode, enforce] of [
    ['off', false],
    ['required', false],
    ['off', true],
  ] as const) {
    writeText(
      join(home, 'config/roles/custom.yaml'),
      `name: custom\nexecutor: codex-exec\nprompt: 测试\nisolation: ${mode}\n`,
    )
    writeText(join(home, 'config/node.yaml'), `isolation: {enforce: ${enforce}}\n`)
    const r = await runDoctor(home, 'RAINDOWN_HOME', options)
    const report = r.ok ? r.data : (r.error.details as Parameters<typeof formatDoctorReport>[0])
    const failed = report.checks.find((c) => c.id === 'isolation.n-1.codex-exec.danger-full-access')
    expect(failed?.severity).toBe(enforce || mode === 'required' ? 'warning' : undefined)
    expect(report.checks.some((c) => c.id === 'isolation.unused')).toBe(!enforce)
  }
})
