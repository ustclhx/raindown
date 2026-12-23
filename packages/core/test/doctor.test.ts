import { describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatePlist } from '../src/daemon/plist.ts'
import {
  runDoctor as actualDoctor,
  compareVersions,
  type DoctorOptions,
  type DoctorReport,
  findExecutable,
  formatDoctorReport,
} from '../src/doctor.ts'
import { git } from '../src/git.ts'
import { initRaindownHome } from '../src/init.ts'
import { loadPoliciesConfig } from '../src/policy/config.ts'
import { policyVersion } from '../src/policy/version.ts'
import { fail } from '../src/result.ts'
import { doctorOptions } from './doctor-helpers.ts'
import { snapshot, tempHome, writeText } from './helpers.ts'

/** 只包含 git 的 PATH，用来模拟未安装 gitleaks。 */
function pathWithoutGitleaks(): string {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-path-'))
  const gitBin = findExecutable('git')
  if (!gitBin) throw new Error('测试需要 git')
  symlinkSync(gitBin, join(dir, 'git'))
  return dir
}

const reportOf = (r: Awaited<ReturnType<typeof runDoctor>>): DoctorReport =>
  r.ok ? r.data : (r.error.details as DoctorReport)

/** 未通过且不是 info 提示的检查。 */
const failed = (r: DoctorReport) =>
  r.checks.filter((c) => !c.ok && c.severity !== 'info').map((c) => c.id)
const runDoctor = (home: string, source: DoctorReport['homeSource'], options: DoctorOptions = {}) =>
  actualDoctor(home, source, doctorOptions(home, options))

describe('raindown doctor', () => {
  test('显示从当前有效规则计算的策略版本', async () => {
    const home = tempHome('raindown-doctor-policy-version-')
    writeText(
      join(home, 'config/policies.yaml'),
      '- scope: "*"\n  action: shell.exec\n  level: notify\n',
    )
    const loaded = await loadPoliciesConfig(home)
    if (!loaded.ok) throw new Error(loaded.error.message)
    const version = policyVersion(loaded.data.rules)
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    expect(report.checks.find((check) => check.id === 'policies.version')).toMatchObject({
      ok: true,
      message: `当前策略版本：${version}`,
    })
    expect(formatDoctorReport(report)).toContain(`当前策略版本：${version}`)
  })

  test('执行器未知：报告角色文件和 executor，已知执行器全部通过；配置错误带字段', async () => {
    const home = tempHome('raindown-doctor-roles-')
    await initRaindownHome(home)
    writeText(join(home, 'config/roles/fake.yaml'), 'name: fake\nexecutor: fake\nprompt: 测试\n')
    writeText(
      join(home, 'config/roles/custom.yaml'),
      'name: custom\nexecutor: gpt-cli\nprompt: 测试\n',
    )
    writeText(join(home, 'config/roles/broken.yaml'), 'name: broken\nprompt: 测试\n')
    const result = await runDoctor(home, 'RAINDOWN_HOME')
    expect(result.ok).toBe(false)
    const report = reportOf(result)
    const unknown = report.checks.find((c) => c.id === 'role.custom.executor')
    expect(unknown).toMatchObject({ ok: false })
    expect(unknown?.message).toContain('config/roles/custom.yaml：executor gpt-cli 不存在')
    expect(
      report.checks.filter((c) => /^role\.(dev|reviewer|triage|fake)\.executor$/.test(c.id)),
    ).toEqual(
      expect.arrayContaining(
        ['dev', 'reviewer', 'triage', 'fake'].map((name) =>
          expect.objectContaining({ id: `role.${name}.executor`, ok: true }),
        ),
      ),
    )
    expect(
      report.checks.find((c) => c.id === 'roles.config.config/roles/broken.yaml.executor'),
    ).toMatchObject({ ok: false, message: expect.stringContaining('executor') })
  })

  test('刚装好的目录：没用到的能力不写成出错，整份报告没有“修复”“不通过”“缺省或为空”', async () => {
    const home = tempHome('raindown-doctor-fresh-')
    await initRaindownHome(home)
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    expect(report.ok).toBe(true)
    const text = formatDoctorReport(report)
    for (const word of ['修复', '不通过', '缺省或为空', '[fail]', '[warn]'])
      expect(text).not.toContain(word)
    expect(report.checks.filter((c) => c.id.startsWith('isolation.'))).toEqual([
      expect.objectContaining({ id: 'isolation.unused', severity: 'info' }),
    ])
  })

  test('无法确定沙箱设置的角色给出 info 提示（凭证隔离按 none）；默认模板不提示', async () => {
    const home = tempHome('raindown-doctor-sandbox-')
    await initRaindownHome(home)
    writeText(
      join(home, 'config/roles/profiled.yaml'),
      'name: profiled\nexecutor: codex-orca\nprompt: 测试\npermissions:\n  config:\n    profile: dev\n',
    )
    writeText(
      join(home, 'config/roles/quoted.yaml'),
      'name: quoted\nexecutor: codex-orca\nprompt: 测试\npermissions:\n  config:\n    sandbox_mode: \'"danger-full-access"\'\n',
    )
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    const hints = report.checks.filter((c) => c.id.endsWith('.sandbox'))
    expect(hints).toEqual([
      expect.objectContaining({
        id: 'role.profiled.sandbox',
        severity: 'info',
        message: expect.stringContaining('config.profile'),
      }),
    ])
    expect(report.ok).toBe(true)
  })

  test('显示每个角色的有效类别；声明放宽时给出警告', async () => {
    const home = tempHome('raindown-doctor-kind-')
    await initRaindownHome(home)
    writeText(
      join(home, 'config/roles/loose.yaml'),
      'name: loose\nexecutor: codex-orca\nkind: read\nprompt: 测试\n',
    )
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    const kinds = Object.fromEntries(
      report.checks.filter((c) => c.id.endsWith('.kind')).map((c) => [c.id, c]),
    )
    expect(Object.keys(kinds).sort()).toEqual(
      ['dev', 'loose', 'pr-reviewer', 'reviewer', 'triage'].map((n) => `role.${n}.kind`),
    )
    expect(kinds['role.reviewer.kind']).toMatchObject({
      ok: true,
      message: 'config/roles/reviewer.yaml：有效类别 write（推断 write）',
    })
    expect(kinds['role.triage.kind']?.message).toContain('有效类别 read')
    expect(kinds['role.loose.kind']).toMatchObject({ ok: false, severity: 'warning' })
    expect(kinds['role.loose.kind']?.message).toContain('声明 kind: read 比按配置推断的 write 宽松')
    expect(failed(report)).toContain('role.loose.kind')
    expect(formatDoctorReport(report)).toContain('[warn] config/roles/loose.yaml：声明 kind: read')
  })

  test('claude-sdk 角色声明 read 但推断为 write：警告并附只读片段', async () => {
    const home = tempHome('raindown-doctor-kind-')
    await initRaindownHome(home)
    writeText(
      join(home, 'config/roles/looker.yaml'),
      'name: looker\nkind: read\nexecutor: claude-sdk\nprompt: 测试\n',
    )
    const check = reportOf(await runDoctor(home, 'RAINDOWN_HOME')).checks.find(
      (c) => c.id === 'role.looker.kind',
    )
    expect(check).toMatchObject({ ok: false, severity: 'warning' })
    expect(check?.hint).toContain(
      'permissions:\n  setting_sources: []\n  disallowedTools:\n    - Bash\n    - Edit\n    - Write\n    - MultiEdit\n    - NotebookEdit',
    )
  })

  test('codex-exec 角色声明 read 但推断为 write：提示 sandbox 与 config 白名单', async () => {
    const home = tempHome('raindown-doctor-kind-')
    await initRaindownHome(home)
    writeText(
      join(home, 'config/roles/scan.yaml'),
      'name: scan\nkind: read\nexecutor: codex-exec\nprompt: 测试\npermissions:\n  sandbox: workspace-write\n  config:\n    notify: say\n',
    )
    const check = reportOf(await runDoctor(home, 'RAINDOWN_HOME')).checks.find(
      (c) => c.id === 'role.scan.kind',
    )
    expect(check).toMatchObject({ ok: false, severity: 'warning' })
    expect(check?.hint).toContain('sandbox: read-only')
    expect(check?.hint).toContain('config 只允许 model、model_reasoning_effort')
  })

  test('已安装 plist 的 bun 或入口失效时报错并提示重新安装；有效路径通过', async () => {
    const home = tempHome('raindown-doctor-')
    await initRaindownHome(home)
    const directory = join(home, 'LaunchAgents')
    mkdirSync(directory)
    const bunPath = join(home, 'bun & <test>')
    const cliPath = join(home, 'main.ts')
    const plist = generatePlist({
      label: 'dev.raindown.hub',
      bunPath,
      cliPath,
      command: ['hub', 'start'],
      home,
      logPath: join(home, 'hub.log'),
      path: '/usr/bin',
    })
    writeFileSync(join(directory, 'dev.raindown.hub.plist'), plist)
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    const check = report.checks.find((c) => c.id === 'daemon.dev.raindown.hub')
    expect(check?.ok).toBe(false)
    expect(check?.message).toContain('bun 失效')
    expect(check?.message).toContain('入口 失效')
    expect(check?.hint).toContain('raindown daemon install')
    writeFileSync(bunPath, '')
    writeFileSync(cliPath, '')
    expect(
      reportOf(await runDoctor(home, 'RAINDOWN_HOME')).checks.find((c) => c.id === check?.id)?.ok,
    ).toBe(true)
  })

  test('节点 plist 的 PATH 中缺少执行器依赖的 gh 时报错，按 plist 而不是当前 shell 的 PATH 查找', async () => {
    const home = tempHome('raindown-doctor-node-path-')
    await initRaindownHome(home)
    const directory = join(home, 'LaunchAgents')
    mkdirSync(directory)
    const bin = join(home, 'bin & <tools>')
    mkdirSync(bin)
    const touchExecutable = (name: string) => {
      writeFileSync(join(bin, name), '#!/bin/sh\n')
      chmodSync(join(bin, name), 0o755)
    }
    // 改过的执行配置才算在用；没改过的默认模板不要求装这些命令。
    appendFileSync(join(home, 'config/roles/dev.yaml'), '# 在用\n')
    touchExecutable('git')
    writeFileSync(join(home, 'main.ts'), '')
    writeFileSync(
      join(directory, 'dev.raindown.node.plist'),
      generatePlist({
        label: 'dev.raindown.node',
        bunPath: process.execPath,
        cliPath: join(home, 'main.ts'),
        command: ['node', 'start'],
        home,
        logPath: join(home, 'node.log'),
        path: bin,
      }),
    )
    const pathChecks = async () =>
      reportOf(await runDoctor(home, 'RAINDOWN_HOME')).checks.filter((c) =>
        c.id.startsWith('daemon.dev.raindown.node.path.'),
      )

    const before = await pathChecks()
    expect(before.find((c) => c.id.endsWith('.git'))?.ok).toBe(true)
    const gh = before.find((c) => c.id === 'daemon.dev.raindown.node.path.gh')
    expect(gh).toMatchObject({ ok: false, severity: 'error' })
    expect(gh?.message).toContain('执行配置：dev')
    expect(gh?.hint).toContain('raindown daemon install')

    touchExecutable('gh')
    const after = await pathChecks()
    expect(after.find((c) => c.id === 'daemon.dev.raindown.node.path.gh')).toMatchObject({
      ok: true,
      message: expect.stringContaining(join(bin, 'gh')),
    })
  })

  test('损坏的 plist 不会静默跳过，未安装的服务不要求安装', async () => {
    const home = tempHome('raindown-doctor-')
    mkdirSync(join(home, 'LaunchAgents'), { recursive: true })
    writeFileSync(join(home, 'LaunchAgents', 'dev.raindown.node.plist'), 'broken plist')
    const checks = reportOf(await runDoctor(home, 'RAINDOWN_HOME')).checks.filter((c) =>
      c.id.startsWith('daemon.'),
    )
    expect(checks).toHaveLength(1)
    expect(checks[0]).toMatchObject({ id: 'daemon.dev.raindown.node', ok: false })
    expect(checks[0]?.hint).toContain('raindown daemon install')
  })

  test('缺少密钥扫描工具：指出缺失的工具与安装方式，非零退出', async () => {
    const home = tempHome('raindown-doctor-')
    expect((await initRaindownHome(home)).ok).toBe(true)
    const r = await runDoctor(home, 'RAINDOWN_HOME', { env: { PATH: pathWithoutGitleaks() } })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error.code).toBe('doctor_failed')
    expect(!r.ok && r.error.kind).toBe('failure')
    const report = reportOf(r)
    expect(failed(report)).toEqual(['tool.gitleaks'])
    const check = report.checks.find((c) => c.id === 'tool.gitleaks')
    expect(check?.message).toContain('未找到 gitleaks')
    expect(check?.hint).toContain('brew install gitleaks')
    expect(!r.ok && r.error.message).toContain('brew install gitleaks')
  })

  test.skipIf(!findExecutable('gitleaks'))('初始化完整时全部通过', async () => {
    const home = tempHome('raindown-doctor-')
    await initRaindownHome(home)
    const r = await runDoctor(home, 'RAINDOWN_HOME')
    expect(r.ok ? [] : failed(reportOf(r))).toEqual([])
    expect(r.ok && r.data.home).toBe(home)
  })

  test('缺少钩子或钩子不可执行时失败，并提示修复', async () => {
    const home = tempHome('raindown-doctor-')
    await initRaindownHome(home)
    rmSync(join(home, 'brain', '.git', 'hooks', 'pre-commit'))
    chmodSync(join(home, 'raw', '.git', 'hooks', 'pre-commit'), 0o644)
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    expect(failed(report).filter((id) => id.startsWith('hook.'))).toEqual([
      'hook.brain',
      'hook.raw',
    ])
    expect(report.checks.find((c) => c.id === 'hook.brain')?.hint).toContain('raindown init')
  })

  test('未初始化时报告缺失的目录', async () => {
    const report = reportOf(await runDoctor(tempHome('raindown-doctor-'), 'default'))
    expect(report.ok).toBe(false)
    expect(failed(report)).toEqual(
      expect.arrayContaining(['home', 'dir.config', 'dir.brain', 'dir.raw', 'dir.state']),
    )
  })

  test.skipIf(!findExecutable('gitleaks'))(
    '.gitleaks.toml 写坏：报出是哪个仓库、新内容存不进去，不带文件内容；扫到的东西不算失败',
    async () => {
      const home = tempHome('raindown-doctor-')
      await initRaindownHome(home)
      writeText(join(home, 'config/.gitleaks.toml'), 'hello-value: [\n')
      const token = ['AKIA', 'Z7VRSQ5TJN2XMPL4'].join('')
      appendFileSync(join(home, 'raw/.gitleaks.toml'), `# aws = "${token}"\n`)
      const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
      expect(failed(report)).toEqual(['gitleaks-config.config'])
      const check = report.checks.find((c) => c.id === 'gitleaks-config.config')
      expect(check?.message).toBe(
        'config/.gitleaks.toml 写坏了，提交前的密钥检查跑不起来：改好之前，新的设置都存不进 config/',
      )
      expect(check?.hint).toContain('raindown init')
      expect(formatDoctorReport(report)).not.toContain('hello-value')
    },
  )

  test('密钥库与加密规则写坏：报文件、位置和后果，不解密、不回显内容；没用密钥的不提', async () => {
    const home = tempHome('raindown-doctor-')
    await initRaindownHome(home)
    const sopsChecks = async (secrets: string, rules: string) => {
      writeText(join(home, 'config/secrets.sops.yaml'), secrets)
      writeText(join(home, 'config/.sops.yaml'), rules)
      const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
      expect(formatDoctorReport(report)).not.toContain('hello-value')
      return report.checks.filter((c) => c.id.startsWith('config.'))
    }
    expect(await sopsChecks('a: ENC[x]\nsops: {}\n', 'creation_rules: []\n')).toEqual([])
    const rules = await sopsChecks('a: ENC[x]\nsops: {}\n', 'hello-value: [\n')
    expect(rules.map((c) => c.id)).toEqual(['config.sops.yaml'])
    expect(rules[0]?.message).toContain('存着的密钥读不出来，也存不进新的')
    const bad = await sopsChecks('ok: 1\nhello-value: [\n', 'hello-value\n')
    expect(bad.map((c) => [c.id, c.severity])).toEqual([
      ['config.secrets.sops.yaml', 'error'],
      ['config.sops.yaml', 'error'],
    ])
    expect(bad[0]?.message).toMatch(/^密钥库 config\/secrets\.sops\.yaml 写坏了（第 \d 行附近）/)
    expect(bad[1]?.message).toContain('存着的密钥读不出来，也存不进新的')
    for (const c of bad) expect(c.hint).toContain('改好之前密钥用不了')
  })

  test('缺少 brain 固定文件与 .gitleaks.toml 时失败', async () => {
    const home = tempHome('raindown-doctor-')
    await initRaindownHome(home)
    rmSync(join(home, 'brain', 'log.md'))
    rmSync(join(home, 'config', '.gitleaks.toml'))
    const ids = failed(reportOf(await runDoctor(home, 'RAINDOWN_HOME')))
    expect(ids).toEqual(expect.arrayContaining(['brain.log.md', 'gitleaks-config.config']))
  })
})

test('compareVersions', () => {
  expect(compareVersions('8.30.1', '8.19.0')).toBeGreaterThan(0)
  expect(compareVersions('2.39.5', '2.40.0')).toBeLessThan(0)
  expect(compareVersions('2.28', '2.28.0')).toBe(0)
})

test('非法角色身份在配置阶段报 error，不作为可执行角色加载', async () => {
  const home = tempHome('raindown-doctor-role-actors-')
  await initRaindownHome(home)
  for (const name of ['user', 'POLICY', 'node:n1', 'bad name']) {
    writeText(
      join(home, 'config/roles', `${name}.yaml`),
      JSON.stringify({ name, executor: 'fake', prompt: '测试' }),
    )
  }
  const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
  expect(report.ok).toBe(false)
  for (const name of ['user', 'POLICY', 'node:n1', 'bad name']) {
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        id: `roles.config.config/roles/${name}.yaml.name`,
        ok: false,
        severity: 'error',
        message: expect.stringContaining('执行配置名必须是合法且可声明的 AI 身份'),
      }),
    )
    expect(report.checks.some((c) => c.id === `role.${name}.executor`)).toBe(false)
  }
})

test('策略档位写错：doctor 报错并说清第几条、现在按要本人批处理', async () => {
  const home = tempHome('raindown-doctor-policy-level-')
  await initRaindownHome(home)
  writeText(
    join(home, 'config/policies.yaml'),
    '- scope: "*"\n  action: git.push\n  level: auto\n- scope: dev\n  action: git.push\n  level: always\n',
  )
  const check = reportOf(await runDoctor(home, 'RAINDOWN_HOME')).checks.find(
    (c) => c.id === 'policies.config.1.level',
  )
  expect(check).toMatchObject({ ok: false, severity: 'error' })
  expect(check?.message).toContain('config/policies.yaml：第 2 条规则（范围 dev，动作 git.push）')
  expect(check?.message).toContain('按要你本人批准（draft-approve）处理')
})

test('旧目录、旧策略与旧 launchd 只给迁移警告，并显示四种目录来源', async () => {
  const home = tempHome('raindown-doctor-legacy-')
  await initRaindownHome(home)
  writeText(
    join(home, 'config/policies.yaml'),
    '- scope: "*"\n  action: flow.admin\n  level: auto\n',
  )
  writeText(
    join(home, 'LaunchAgents/dev.flow.hub.plist'),
    generatePlist({
      label: 'dev.flow.hub',
      bunPath: process.execPath,
      cliPath: join(home, 'old-entry.ts'),
      command: ['hub', 'start'],
      home,
      logPath: join(home, 'hub.log'),
      path: '/usr/bin',
    }),
  )
  const report = reportOf(await runDoctor(home, 'FLOW_HOME'))
  expect(report.checks.find((check) => check.id === 'home.legacy')).toMatchObject({
    severity: 'warning',
  })
  expect(report.checks.find((check) => check.id.startsWith('policies.config.'))).toMatchObject({
    severity: 'warning',
  })
  expect(report.checks.find((check) => check.id === 'daemon.legacy.dev.flow.hub')).toMatchObject({
    severity: 'warning',
  })
  expect(report.checks.filter((check) => check.severity === 'error' && !check.ok)).toEqual([])
  for (const [homeSource, source] of [
    ['RAINDOWN_HOME', 'RAINDOWN_HOME'],
    ['FLOW_HOME', 'FLOW_HOME'],
    ['default', '~/raindown-home（默认）'],
    ['legacy-default', '~/flow-home（旧默认）'],
  ] as const) {
    expect(formatDoctorReport({ ...report, homeSource })).toContain(`来源：${source}`)
  }
})

describe('交付约定与账本体检', () => {
  test('一好一坏：参数写错的约定报文件名、参数位置和原因，另一份合法约定仍列出', async () => {
    const home = tempHome('raindown-doctor-deliv-')
    await initRaindownHome(home)
    const general = readFileSync(join(home, 'config/deliverables/general.yaml'), 'utf8')
    const broken = general.replace(
      /^observation:/m,
      '  - checker: human_confirm\n    params:\n      prompt: 123\nobservation:',
    )
    expect(broken).not.toBe(general)
    writeText(join(home, 'config/deliverables/wrong.yaml'), broken)
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    expect(report.checks.find((c) => c.id === 'deliverable.general')).toMatchObject({ ok: true })
    const bad = report.checks.find((c) => c.id === 'deliverable.wrong')
    expect(bad).toMatchObject({ ok: false, severity: 'error' })
    const text = formatDoctorReport(report)
    expect(text).toContain('wrong.yaml')
    expect(text).toContain('checks 第 2 项的 params.prompt：')
    expect(text).toContain('类型不对')
    expect(text).toContain('general.yaml：合法')
  })

  test('约定文件是链接：说"不是普通文件"，并提示不要通过链接编辑', async () => {
    const home = tempHome('raindown-doctor-deliv-')
    await initRaindownHome(home)
    const outside = tempHome('raindown-doctor-outside-')
    mkdirSync(outside, { recursive: true })
    writeText(join(outside, 'x.yaml'), 'title: x\n')
    symlinkSync(join(outside, 'x.yaml'), join(home, 'config/deliverables/linked.yaml'))
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    const bad = report.checks.find((c) => c.id === 'deliverable.linked')
    expect(bad?.message).toContain('不是普通文件')
    expect(bad?.hint).toContain('不要通过链接')
    expect(bad?.hint).not.toContain('修改 config/deliverables')
  })

  test('约定目录是链接：报告不能用，不读目标', async () => {
    const home = tempHome('raindown-doctor-deliv-')
    await initRaindownHome(home)
    const outside = tempHome('raindown-doctor-outside-')
    mkdirSync(outside, { recursive: true })
    writeText(join(outside, 'x.yaml'), 'title: x\n')
    rmSync(join(home, 'config/deliverables'), { recursive: true })
    symlinkSync(outside, join(home, 'config/deliverables'))
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    expect(report.checks.find((c) => c.id === 'deliverables.dir')).toMatchObject({ ok: false })
    expect(report.checks.some((c) => c.id.startsWith('deliverable.'))).toBe(false)
  })

  test('旧数据目录：报"请换一个新的数据目录"并列出旧文件，文件逐字节不变，不再建议搬目录', async () => {
    const home = tempHome('raindown-doctor-ledger-')
    await initRaindownHome(home)
    writeText(join(home, 'state/raindown.db'), 'old-bytes')
    writeText(join(home, 'state/raindown.db-wal'), 'old-wal')
    // 即使已有新账本，也先提示换目录。
    writeText(join(home, 'state/ledger-v2.db'), 'new')
    const before = snapshot(join(home, 'state'))
    const report = reportOf(await runDoctor(home, 'FLOW_HOME'))
    const ledger = report.checks.find((c) => c.id === 'ledger')
    expect(ledger).toMatchObject({ ok: false, severity: 'error' })
    expect(ledger?.message).toContain('raindown.db')
    expect(ledger?.message).toContain('raindown.db-wal')
    expect(ledger?.hint).toContain('换一个新的数据目录')
    const legacyHome = report.checks.find((c) => c.id === 'home.legacy')
    expect(legacyHome?.hint).toContain('换一个新的数据目录')
    expect(legacyHome?.hint).not.toContain('手动迁移')
    const after = snapshot(join(home, 'state'))
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [file, v] of before) expect(after.get(file)).toEqual(v)
  })

  // 上一版代码真实建出的账本（hub 测试夹具里固化的一份空库、一份有任务的库，add-role-claims D20）。
  test.each(['empty', 'with-tasks'])(
    '上一版的账本（%s）：以 ledger_incompatible 结束，提示另建数据目录，文件逐字节不变，不建新账本',
    async (fixture) => {
      const home = tempHome('raindown-doctor-v1-')
      await initRaindownHome(home)
      const src = join(import.meta.dir, '../../hub/test/fixtures/ledger-v1', fixture)
      for (const name of readdirSync(src)) {
        writeFileSync(join(home, 'state', name), readFileSync(join(src, name)))
      }
      const before = snapshot(join(home, 'state'))
      const result = await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home))
      expect(!result.ok && result.error.code).toBe('ledger_incompatible')
      const ledger = reportOf(result).checks.find((c) => c.id === 'ledger')
      expect(ledger).toMatchObject({ ok: false, severity: 'error' })
      expect(ledger?.message).toContain('ledger.db')
      expect(ledger?.hint).toContain('换一个新的数据目录')
      const after = snapshot(join(home, 'state'))
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
      for (const [file, v] of before) expect(after.get(file)).toEqual(v)
      expect(existsSync(join(home, 'state/ledger-v2.db'))).toBe(false)
    },
  )

  test('没有账本的目录：报"尚未建立"，不建库', async () => {
    const home = tempHome('raindown-doctor-ledger-')
    await initRaindownHome(home)
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    const ledger = report.checks.find((c) => c.id === 'ledger')
    expect(ledger).toMatchObject({ ok: false, severity: 'info' })
    expect(ledger?.message).toContain('尚未建立')
    expect(readdirSync(join(home, 'state'))).toEqual([])
  })
})

describe('旧账本与异常路径的整份报告', () => {
  const FORBIDDEN = ['补齐', '移出', '删除']

  test('旧目录缺少 config/deliverables：旧账本项排在最前，其余建议不再让人在这里补写', async () => {
    const home = tempHome('raindown-doctor-oldhome-')
    await initRaindownHome(home)
    rmSync(join(home, 'config/deliverables'), { recursive: true })
    rmSync(join(home, 'brain/index.md'))
    writeText(join(home, 'state/flow.db'), 'old')
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    expect(report.ok).toBe(false)
    expect(report.checks[0]?.id).toBe('ledger')
    const text = formatDoctorReport(report)
    expect(text).toContain('任务账本')
    expect(text).toContain('flow.db')
    expect(text).toContain('在版本库之外另选一个空文件夹')
    for (const word of FORBIDDEN) expect(text).not.toContain(word)
    // 其他检查结果仍照常列出。
    expect(text).toContain('还没有交付约定')
    expect(text).toContain('缺少 brain/index.md')
  })

  test('旧目录位于 git 仓库之下：不建议移出或删除仓库', async () => {
    const home = tempHome('raindown-doctor-oldgit-')
    await initRaindownHome(home)
    writeText(join(home, 'state/flow.db'), 'old')
    const parent = join(home, '..')
    const g = await git(parent, ['init', '-q'])
    expect(g.code).toBe(0)
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    const text = formatDoctorReport(report)
    expect(report.checks.find((c) => c.id === 'state.untracked')).toMatchObject({ ok: false })
    expect(report.checks[0]?.id).toBe('ledger')
    expect(text).toContain('在版本库之外另选一个空文件夹')
    for (const word of FORBIDDEN) expect(text).not.toContain(word)
  })

  test('state 是普通文件：给出带路径的失败项，其他检查继续，不当成没有旧账本', async () => {
    const home = tempHome('raindown-doctor-statefile-')
    await initRaindownHome(home)
    rmSync(join(home, 'state'), { recursive: true })
    writeText(join(home, 'state'), 'not a dir')
    const result = await runDoctor(home, 'RAINDOWN_HOME')
    expect(result.ok).toBe(false)
    const report = reportOf(result)
    const ledger = report.checks.find((c) => c.id === 'ledger')
    expect(ledger).toMatchObject({ ok: false, severity: 'error' })
    expect(ledger?.message).toContain(join(home, 'state'))
    expect(ledger?.message).toContain('不是文件夹')
    expect(report.checks.find((c) => c.id === 'deliverable.general')).toMatchObject({ ok: true })
    expect(report.checks.some((c) => c.id === 'state.untracked')).toBe(false)
    expect(formatDoctorReport(report)).toContain(join(home, 'state'))
  })

  test('ledger-v2.db 是文件夹：失败项写明路径和"这里应该是一个文件"，不报账本正常', async () => {
    const home = tempHome('raindown-doctor-ledgerdir-')
    await initRaindownHome(home)
    mkdirSync(join(home, 'state/ledger-v2.db'))
    const result = await runDoctor(home, 'RAINDOWN_HOME')
    expect(result.ok).toBe(false)
    const report = reportOf(result)
    const ledger = report.checks.find((c) => c.id === 'ledger')
    expect(ledger).toMatchObject({ ok: false, severity: 'error' })
    expect(ledger?.message).toContain(join(home, 'state/ledger-v2.db'))
    expect(ledger?.message).toContain('这里应该是一个文件')
    expect(report.checks.find((c) => c.id === 'deliverable.general')).toMatchObject({ ok: true })
  })
})

describe('配置文件写错时报出文件、字段和怎么改（remove-supervisor 11）', () => {
  const report = async (files: Record<string, string>, options: DoctorOptions = {}) => {
    const home = tempHome('raindown-doctor-config-')
    const init = await initRaindownHome(home)
    if (!init.ok) throw new Error(init.error.message)
    for (const [file, text] of Object.entries(files)) writeText(join(home, file), text)
    return reportOf(await runDoctor(home, 'RAINDOWN_HOME', options))
  }
  const config = (r: DoctorReport) => r.checks.filter((c) => c.id.startsWith('config.'))

  test('都写对时一条也不报', async () => {
    const r = await report({
      'config/node.yaml': 'concurrency: 2\n',
      'config/hub.yaml': 'port: 8123\n',
      'config/inbox.yaml': 'levels:\n  - source: task\n    level: digest\n',
    })
    expect(config(r)).toEqual([])
    expect(r.ok).toBe(true)
  })

  test.each([
    ['node.yaml', 'reserved: { reply: 1 }\n', 'config.node.yaml', ['reserved', 'concurrency']],
    ['node.yaml', 'concurrency: 0\n', 'config.node.yaml', ['concurrency']],
    ['node.yaml', 'isolation: [\n', 'config.node.yaml', ['config/node.yaml']],
    ['hub.yaml', 'lease_tll_s: 30\n', 'config.hub.yaml', ['lease_tll_s', 'lease_ttl_s']],
    ['inbox.yaml', 'levls: []\n', 'config.inbox.yaml', ['levls']],
    ['inbox.yaml', 'levels: [\n', 'config.inbox.yaml', ['config/inbox.yaml']],
    [
      'inbox.yaml',
      'levels:\n  - source: supervisor\n    level: digest\n',
      'config.inbox.yaml',
      ['第 1 条分级规则：字段 source：'],
    ],
    ['channels.yaml', 'telegram: {\n', 'config.channels.yaml', ['第 2 行', '括号']],
    ['channels.yaml', 'telegram: {}\ntelegram: {}\n', 'config.channels.yaml', ['重复']],
    [
      'inbox.yaml',
      'quiet_hours: {strt: "03:00", end: "04:00"}',
      'config.inbox.yaml',
      ['strt', 'start'],
    ],
    ['channels.yaml', 'telegram: 1\n', 'config.channels.yaml', ['telegram']],
    ['channels.yaml', 'telegram: [\n', 'config.channels.yaml', ['config/channels.yaml']],
    ['sources/site.yaml', 'nmae: x\n', 'config.sources.site.yaml', ['nmae']],
  ])('%s 写成 %j', async (file, text, id, words) => {
    const r = await report({ [`config/${file}`]: text })
    const bad = config(r)
    expect(bad.length).toBeGreaterThan(0)
    for (const c of bad) {
      expect(c.id.startsWith(id)).toBe(true)
      expect(c).toMatchObject({ ok: false, severity: 'error' })
      expect(c.hint).toContain(`config/${file}`)
      expect(c.message).toContain(`config/${file}`)
      expect(c.message).not.toMatch(/Unrecognized|Invalid (input|option)|expected/)
    }
    for (const word of words) expect(bad.map((c) => c.message).join('\n')).toContain(word)
    expect(r.ok).toBe(false)
  })

  test.each([
    [
      'kind: merge',
      'executor: codex-exec',
      'roles.config.config/roles/old.yaml.kind',
      ['kind', '"read"', '"write"'],
    ],
    [
      'kind: supervisor',
      'executor: claude-sdk',
      'roles.config.config/roles/old.yaml.kind',
      ['kind', '"read"', '"write"'],
    ],
    ['kind: write', 'executor: pr-merge', 'role.old.executor', ['executor pr-merge']],
  ])(
    '执行配置写着 %s、%s：报出文件和字段，别的执行配置照常可用',
    async (kind, executor, id, words) => {
      const r = await report({
        'config/roles/old.yaml': `name: old\n${kind}\n${executor}\nprompt: old.md\n`,
        'config/roles/old.md': '旧\n',
      })
      const bad = r.checks.find((c) => c.id === id)
      expect(bad).toMatchObject({ ok: false, severity: 'error' })
      for (const word of ['config/roles/old.yaml', ...words]) expect(bad?.message).toContain(word)
      expect(r.checks.find((c) => c.id === 'role.dev.executor')?.ok).toBe(true)
    },
  )

  test('hub.yaml 或 node.yaml 写错时，不再建议启动中枢与节点后重新运行', async () => {
    const isolationNodes = async () => fail('retryable', 'hub_unavailable', '连不上中枢')
    const suggests = (r: DoctorReport) => r.checks.some((c) => c.id === 'isolation.probe' && !c.ok)
    // 自己加了执行配置，隔离自检才和使用者有关。
    const used = { 'config/roles/mine.yaml': 'name: mine\nexecutor: codex-exec\nprompt: 测试\n' }
    expect(suggests(await report(used, { isolationNodes }))).toBe(true)
    for (const file of ['hub.yaml', 'node.yaml'])
      expect(
        suggests(await report({ ...used, [`config/${file}`]: 'wrong: 1\n' }, { isolationNodes })),
      ).toBe(false)
  })
})
