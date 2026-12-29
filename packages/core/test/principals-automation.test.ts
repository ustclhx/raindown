import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { git } from '../src/git.ts'
import {
  createPrincipal,
  type DoctorReport,
  describeRule,
  editPrincipal,
  initRaindownHome,
  loadPrincipal,
  RULE_FIXED_LIMITS,
  runDoctor,
} from '../src/index.ts'
import { doctorOptions } from './doctor-helpers.ts'
import { playbookText } from './flow-def.ts'
import { writeText } from './helpers.ts'

/**
 * 角色文件里的自动化规则（add-observations-and-triage 4.1、4.8；automation-rules"规则的三句话"、
 * role-identity"新字段写进角色文件""写了规则的角色加'建任务'"）：经官方写入函数写进、读回逐项相同，
 * 写入检查按 D9 拒绝；`raindown init` 写的两份约定能被加载；doctor 用执行时的同一套检查查手改的规则。
 */

let root: string
let home: string
const file = (id: string) => join(home, 'config', 'principals', `${id}.yaml`)
const noEvidence = () => null
const ONE = [{ name: 'text', label: '正文', type: 'doc', required: true }]
const draftPage = (name: string, run: unknown = { kind: 'tidy', gives: ONE }, ws?: string) =>
  writeText(
    join(home, 'brain/skills', name, 'SKILL.md'),
    playbookText(name, run, ws === undefined ? {} : { workspace: ws }),
  )
/** 写好并提交：规则只认已提交的那一版。 */
async function savePage(...page: Parameters<typeof draftPage>) {
  draftPage(...page)
  const brain = join(home, 'brain')
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.com']
  await git(brain, ['add', '-A'])
  const r = await git(brain, [...who, 'commit', '-qm', page[0], '--no-verify'])
  if (r.code !== 0) throw new Error(r.stderr)
}
const commits = async () =>
  Number((await git(join(home, 'config'), ['rev-list', '--count', 'HEAD'])).stdout.trim())

const writeSource = (id: string, body: Record<string, unknown>) =>
  writeFileSync(
    join(home, 'config', 'sources', `${id}.yaml`),
    stringify({ name: id, workspace: 'ws/demo', ...body }),
  )

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'raindown-auto-rules-'))
  home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  for (const id of ['demo', 'other']) {
    writeFileSync(
      join(home, 'config', 'workspaces', `${id}.yaml`),
      stringify({ id, kind: 'product', name: id, description: '测试', repos: [] }),
    )
  }
  mkdirSync(join(home, 'config', 'sources'), { recursive: true })
  mkdirSync(join(home, 'config', 'principals'), { recursive: true })
  writeSource('demo-site', {
    origin: 'internal',
    retention_days: 2,
    probe: { url: 'https://example.com/health', every_minutes: 60 },
  })
  writeSource('feed', { origin: 'external' })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'site-down',
  when: { on: 'data', source: 'demo-site' },
  if: { check: 'consecutive_failures', n: 3 },
  // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
  then: { open: 'triage', goal: '看一下 {source}' },
  ...over,
})
const checksOf = (report: Awaited<ReturnType<typeof runDoctor>>) =>
  (report.ok ? report.data : (report.error.details as DoctorReport)).checks
const BASE = { name: '分诊', kind: 'automated' as const, workspaces: ['ws/demo'] }

/** 写入应被拒：invalid_role、说明里有这段话、文件与提交不变。 */
async function rejected(input: Record<string, unknown>, says: string, path?: string) {
  const before = await commits()
  const text = readFileSync(file('tb'), 'utf8')
  const r = await editPrincipal(home, 'tb', input, noEvidence)
  expect(r.ok ? 'ok' : r.error.code).toBe('invalid_role')
  const message = r.ok ? '' : `${r.error.message}${JSON.stringify(r.error.details ?? {})}`
  expect(message.includes(says)).toBe(true)
  if (path) expect(message.includes(path)).toBe(true)
  expect(readFileSync(file('tb'), 'utf8')).toBe(text)
  expect(await commits()).toBe(before)
}

describe('写入与读回', () => {
  test('写一条分诊规则：文件保存、读回逐项相同、多一个提交；三句话与固定限制', async () => {
    const before = await commits()
    const made = await createPrincipal(home, 'tb', { ...BASE, automation: [rule()] }, noEvidence)
    expect(made.ok).toBe(true)
    expect(await commits()).toBe(before + 1)
    const loaded = await loadPrincipal(home, 'tb')
    if (!loaded.ok) throw new Error(loaded.error.message)
    expect(loaded.data.automation as unknown).toEqual([{ ...rule(), per_day: 3 }])
    const [saved] = loaded.data.automation ?? []
    if (!saved) throw new Error('规则没读回来')
    expect(describeRule(saved).includes('demo-site')).toBe(true)
    expect(RULE_FIXED_LIMITS.includes('同一件事没处理完不会重复建')).toBe(true)
    expect(RULE_FIXED_LIMITS.includes('不会再触发规则')).toBe(true)
    expect(RULE_FIXED_LIMITS.includes('不会因为自己交的结果而触发')).toBe(true)
    // 改别的字段不丢规则；给空列表清掉规则。
    expect((await editPrincipal(home, 'tb', { name: '改名' }, noEvidence)).ok).toBe(true)
    const kept = await loadPrincipal(home, 'tb')
    expect(kept.ok && kept.data.automation?.length).toBe(1)
    expect((await editPrincipal(home, 'tb', { automation: [] }, noEvidence)).ok).toBe(true)
    expect(readFileSync(file('tb'), 'utf8').includes('automation')).toBe(false)
  })

  test('角色文件写满：8 条规则各 1000 字节目标加普通叫醒能写；叫醒命令转义后接近 16 KiB 被拒并报实际字节数', async () => {
    const rules = Array.from({ length: 8 }, (_, i) =>
      rule({
        id: `r${i}`,
        // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
        then: { open: 'triage', goal: `看一下 {source}${'a'.repeat(1000 - 18)}` },
      }),
    )
    const goal = (rules[0] as { then: { goal: string } }).then.goal
    expect(Buffer.byteLength(goal)).toBe(1000)
    const made = await createPrincipal(
      home,
      'tb',
      { ...BASE, automation: rules, wake: { url: 'https://bot.example/hook', pickup_minutes: 15 } },
      noEvidence,
    )
    expect(made.ok).toBe(true)
    const command = ['/', ...Array.from({ length: 8 }, () => '\u0001'.repeat(500))]
    const before = await commits()
    const text = readFileSync(file('tb'), 'utf8')
    const r = await editPrincipal(home, 'tb', { wake: { command, pickup_minutes: 15 } }, noEvidence)
    expect(r.ok ? 'ok' : r.error.code).toBe('invalid_role')
    const message = r.ok ? '' : r.error.message
    expect(/有 \d+ 字节/.test(message)).toBe(true)
    expect(message.includes('缩短规则的目标文字、减少规则，或缩短通知命令')).toBe(true)
    expect(readFileSync(file('tb'), 'utf8')).toBe(text)
    expect(await commits()).toBe(before)
  })
})

describe('写入检查（D9）', () => {
  beforeEach(async () => {
    const made = await createPrincipal(home, 'tb', BASE, noEvidence)
    if (!made.ok) throw new Error(made.error.message)
  })

  test('目标里写对象名被拒；去掉后写入成功', async () => {
    // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
    const bad = rule({ then: { open: 'triage', goal: '处理 {subject} 的异常' } })
    await rejected({ automation: [bad] }, '目标里只能用 {source}、{task}')
    // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
    const good = rule({ then: { open: 'triage', goal: '处理 {source} 的异常' } })
    expect((await editPrincipal(home, 'tb', { automation: [good] }, noEvidence)).ok).toBe(true)
  })

  test('凑不齐的条件：每 60 分钟探测、保留 2 天的数据源上写连续失败 100 次', async () => {
    await rejected(
      { automation: [rule({ if: { check: 'consecutive_failures', n: 100 } })] },
      '100 次 × 60 分钟超过保留的 2 天，这个条件永远凑不齐',
    )
  })

  test('写了一个表达式', async () => {
    await rejected(
      { automation: [rule({ if: { check: "status == 'fail' && n > 3" } })] },
      '条件只能从列出的几种里选',
    )
  })

  test('有建任务能力的角色写规则；写了规则的角色加"建任务"', async () => {
    await rejected(
      { can: ['task_create'], automation: [rule()] },
      '写了自动化规则的角色不能开“建任务”：自动化建的任务都是只读的',
    )
    expect((await editPrincipal(home, 'tb', { automation: [rule()] }, noEvidence)).ok).toBe(true)
    await rejected({ can: ['task_create'] }, '写了自动化规则的角色不能开“建任务”')
  })

  test('交了结果单时开审查的规则（on: delivered，第 7 节起接受）：写进、读回逐项相同', async () => {
    const review = {
      id: 'review',
      when: { on: 'delivered' },
      if: { check: 'deliverable_is', names: ['general'] },
      // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
      then: { open: 'review', goal: '看一下 {task}' },
    }
    expect((await editPrincipal(home, 'tb', { automation: [review] }, noEvidence)).ok).toBe(true)
    const loaded = await loadPrincipal(home, 'tb')
    if (!loaded.ok) throw new Error(loaded.error.message)
    expect(loaded.data.automation as unknown).toEqual([{ ...review, per_day: 3 }])
  })

  test('外部数据源的规则主人要能读外部内容；数据源不存在、不在角色的项目里', async () => {
    await rejected({ automation: [rule({ when: { on: 'data', source: 'feed' } })] }, 'automation.0')
    await rejected(
      { automation: [rule({ when: { on: 'data', source: 'nope' } })] },
      'nope',
      'automation.0',
    )
    writeSource('elsewhere', { origin: 'internal', workspace: 'ws/other' })
    await rejected(
      { automation: [rule({ when: { on: 'data', source: 'elsewhere' } })] },
      'automation.0',
    )
  })

  const schedule = (over: Record<string, unknown> = {}, then: Record<string, unknown> = {}) => ({
    id: 'morning',
    when: { on: 'schedule', daily_at: '09:00', workspace: 'ws/demo' },
    if: { check: 'knowledge_signals' },
    // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
    then: { open: 'task', goal: '整理昨天的情况', ...then },
    ...over,
  })

  test('定时规则的项目主人要能进；新写的规则不收 deliverable，自带的名字也不收，说改用 playbook', async () => {
    const elsewhere = { on: 'schedule', daily_at: '09:00', workspace: 'ws/other' }
    await rejected({ automation: [schedule({ when: elsewhere })] }, 'automation.0')
    for (const deliverable of ['mine', 'general'])
      await rejected(
        { automation: [schedule({}, { deliverable })] },
        '用 playbook 写那一页的名字',
        'automation.0.then.deliverable',
      )
    // 文件里早就写着的照读，改别的设置不挡。
    const old = [schedule({}, { deliverable: 'general' })]
    writeFileSync(file('tb'), stringify({ ...BASE, owner: 'user', can: [], automation: old }))
    await git(join(home, 'config'), ['add', '-A'])
    await git(join(home, 'config'), [
      ...['-c', 'user.name=t', '-c', 'user.email=t@example.com'],
      ...['commit', '-qm', '旧规则', '--no-verify'],
    ])
    expect((await editPrincipal(home, 'tb', { name: '改名' }, noEvidence)).ok).toBe(true)
  })

  test('不收“总是”；同时写 deliverable 和 playbook 的也不收', async () => {
    const always = schedule({ if: { check: 'always' } })
    await rejected({ automation: [always] }, '用 every 写几点开始', 'automation.0.if.check')
    await savePage('tidy')
    const both = schedule({}, { deliverable: 'general', playbook: 'tidy' })
    await rejected({ automation: [both] }, '不再收 deliverable')
  })

  test('选做法页：单步的能存；没有的、几步的、写坏的、在别的项目的都指出是哪一页', async () => {
    await savePage('tidy')
    const pick = (playbook: string) => ({ automation: [schedule({}, { playbook })] })
    // 全局的页，角色也要进得了全局才读得到。
    await rejected(pick('tidy'), '读不到 skills/tidy', 'automation.0.then.playbook')
    const both = { workspaces: ['ws/demo', 'ws/global'] }
    expect((await editPrincipal(home, 'tb', both, noEvidence)).ok).toBe(true)
    const saved = await editPrincipal(home, 'tb', pick('tidy'), noEvidence)
    expect(saved.ok ? '' : saved.error.message).toBe('')
    const loaded = await loadPrincipal(home, 'tb')
    expect(loaded.ok && loaded.data.automation?.[0]?.then.playbook).toBe('tidy')

    await rejected(pick('gone'), 'gone', 'automation.0.then.playbook')
    await savePage('many', {
      steps: [{ id: 'draft', do: '写', post: 'writer', gives: ONE }],
    })
    await rejected(pick('many'), 'many', 'automation.0.then.playbook')
    await savePage('broken', { opens: 'task', gives: '坏的' })
    await rejected(pick('broken'), 'broken', 'automation.0.then.playbook')
    await savePage('elsewhere', undefined, 'ws/other')
    await rejected(pick('elsewhere'), 'elsewhere', 'automation.0.then.playbook')
  })

  test('还没提交的页不能选；提交过的，文件夹里没提交的改动不算数', async () => {
    const both = { workspaces: ['ws/demo', 'ws/global'] }
    expect((await editPrincipal(home, 'tb', both, noEvidence)).ok).toBe(true)
    const pick = { automation: [schedule({}, { playbook: 'tidy' })] }
    draftPage('tidy')
    await rejected(pick, '还没提交', 'automation.0.then.playbook')
    await savePage('tidy')
    draftPage('tidy', { kind: 'tidy', gives: '坏的' })
    expect((await editPrincipal(home, 'tb', pick, noEvidence)).ok).toBe(true)
  })

  test('审查规则：只进得了一个项目的能选那个项目的页，进得了几个的要选全局的', async () => {
    await savePage('look', undefined, 'ws/demo')
    const review = rule({
      ...{ id: 'review', when: { on: 'delivered' } },
      if: { check: 'deliverable_is', names: ['general'] },
      // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
      then: { open: 'review', goal: '看一下 {task}', playbook: 'look' },
    })
    expect((await editPrincipal(home, 'tb', { automation: [review] }, noEvidence)).ok).toBe(true)
    await rejected({ workspaces: ['ws/demo', 'ws/other'] }, '换一页全局的')
  })

  test('人参与类别的角色不能写规则', async () => {
    const made = await createPrincipal(
      home,
      'hh',
      { name: '人', kind: 'human', workspaces: ['ws/demo'], automation: [rule()] },
      noEvidence,
    )
    expect(made.ok ? 'ok' : made.error.code).toBe('invalid_role')
  })
})

test('doctor 指出手改出配置不当的规则是哪个角色哪一条哪一项；改好后这一项通过', async () => {
  writeFileSync(
    file('tb'),
    stringify({
      ...BASE,
      owner: 'user',
      can: [],
      automation: [rule({ when: { on: 'data', source: 'feed' } })],
    }),
  )
  const report = checksOf(await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home)))
  const check = report.find((c) => c.id === 'principal.tb.automation')
  expect(check?.ok).toBe(false)
  expect(check?.message).toContain('automation 第 1 项的 ')
  writeFileSync(file('tb'), stringify({ ...BASE, owner: 'user', can: [], automation: [rule()] }))
  const fixed = checksOf(await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home)))
  expect(fixed.find((c) => c.id === 'principal.tb.automation')?.ok).toBe(true)

  // 和保存、触发同一个检查：没提交的页说清是哪一页、为什么。
  draftPage('tidy', undefined, 'ws/demo')
  // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
  const picked = rule({ then: { open: 'triage', goal: '看一下 {source}', playbook: 'tidy' } })
  writeFileSync(file('tb'), stringify({ ...BASE, owner: 'user', can: [], automation: [picked] }))
  const said = async () =>
    checksOf(await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home))).find(
      (c) => c.id === 'principal.tb.automation',
    )
  expect((await said())?.message).toContain('做法 tidy 不在了，或者改好了还没提交')
  await savePage('tidy', undefined, 'ws/demo')
  expect((await said())?.ok).toBe(true)

  // 上一级文件夹换成指到知识库外面的链接：不跟着读，当作读不到。
  const outside = join(root, 'outside')
  renameSync(join(home, 'brain/skills'), outside)
  symlinkSync(outside, join(home, 'brain/skills'))
  expect((await said())?.message).toContain('读不到 skills/tidy')
})
