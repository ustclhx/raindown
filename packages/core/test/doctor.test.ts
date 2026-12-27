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
  test('刚装好的目录：没用到的能力不写成出错，整份报告没有“修复”“不通过”“缺省或为空”', async () => {
    const home = tempHome('raindown-doctor-fresh-')
    await initRaindownHome(home)
    const report = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    expect(report.ok).toBe(true)
    const text = formatDoctorReport(report)
    for (const word of ['修复', '不通过', '缺省或为空', '[fail]', '[warn]'])
      expect(text).not.toContain(word)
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

  test('数据目录里留着以前的执行配置、节点与策略文件：不读，也不为它们报错', async () => {
    const home = tempHome('raindown-doctor-old-files-')
    await initRaindownHome(home)
    const before = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    writeText(join(home, 'config/roles/dev.yaml'), 'name: dev\nexecutor: 不认识的\n')
    writeText(join(home, 'config/node.yaml'), 'isolation: [\n')
    writeText(join(home, 'config/policies.yaml'), '- scope: "*"\n  level: always\n')
    const after = reportOf(await runDoctor(home, 'RAINDOWN_HOME'))
    expect(after.ok).toBe(true)
    expect(after.checks.map((c) => [c.id, c.ok])).toEqual(before.checks.map((c) => [c.id, c.ok]))
  })

  test('损坏的 plist 不会静默跳过，未安装的服务不要求安装', async () => {
    const home = tempHome('raindown-doctor-')
    mkdirSync(join(home, 'LaunchAgents'), { recursive: true })
    writeFileSync(join(home, 'LaunchAgents', 'dev.raindown.hub.plist'), 'broken plist')
    const checks = reportOf(await runDoctor(home, 'RAINDOWN_HOME')).checks.filter((c) =>
      c.id.startsWith('daemon.'),
    )
    expect(checks).toHaveLength(1)
    expect(checks[0]).toMatchObject({ id: 'daemon.dev.raindown.hub', ok: false })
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

test('旧目录与以前装的服务只给迁移警告，并显示四种目录来源', async () => {
  const home = tempHome('raindown-doctor-legacy-')
  await initRaindownHome(home)
  for (const label of ['dev.flow.hub', 'dev.raindown.node'])
    writeText(
      join(home, `LaunchAgents/${label}.plist`),
      generatePlist({
        label,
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
  for (const label of ['dev.flow.hub', 'dev.raindown.node'])
    expect(report.checks.find((c) => c.id === `daemon.legacy.${label}`)).toMatchObject({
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
      'config/hub.yaml': 'port: 8123\n',
      'config/inbox.yaml': 'levels:\n  - source: task\n    level: digest\n',
    })
    expect(config(r)).toEqual([])
    expect(r.ok).toBe(true)
  })

  test.each([
    ['hub.yaml', 'backup_kep: 3\n', 'config.hub.yaml', ['backup_kep', 'backup_keep']],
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
})
