import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  loadDeliverable,
  loadPrincipal,
  NO_REGISTERED_SECRETS,
  RULE_FIXED_LIMITS,
  runDoctor,
} from '../src/index.ts'
import { doctorOptions } from './doctor-helpers.ts'

/**
 * 角色文件里的自动化规则（add-observations-and-triage 4.1、4.8；automation-rules"规则的三句话"、
 * role-identity"新字段写进角色文件""写了规则的角色加'建任务'"）：经官方写入函数写进、读回逐项相同，
 * 写入检查按 D9 拒绝；`raindown init` 写的两份约定能被加载；doctor 用执行时的同一套检查查手改的规则。
 */

let root: string
let home: string
const file = (id: string) => join(home, 'config', 'principals', `${id}.yaml`)
const noEvidence = () => null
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
    expect(RULE_FIXED_LIMITS.includes('同一件事没处理完不会重复开')).toBe(true)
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
    expect(message.includes('缩短规则的目标文字、减少规则，或缩短叫醒命令')).toBe(true)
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
      '写了自动化规则的角色不能开“建任务”：自动化开的任务都是只读的',
    )
    expect((await editPrincipal(home, 'tb', { automation: [rule()] }, noEvidence)).ok).toBe(true)
    await rejected({ can: ['task_create'] }, '写了自动化规则的角色不能开“建任务”')
  })

  test('交了结果单时开审查的规则（on: delivered，第 7 节起接受）：写进、读回逐项相同；约定带中枢取证被拒', async () => {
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
    // 审查规则的约定不能带中枢取证（D9、D15）。
    writeFileSync(
      join(home, 'config', 'deliverables', 'probe-review.yaml'),
      stringify({
        title: '带取证的审查',
        description: '测试',
        fields: [{ name: 'output', label: '产出', type: 'text', max_length: 100 }],
        checks: [{ checker: 'hub_probe', params: { source: 'demo-site' } }],
        observation: null,
      }),
    )
    // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
    const probed = { ...review, then: { ...review.then, deliverable: 'probe-review' } }
    await rejected({ automation: [probed] }, '自动检查', 'automation.0.then.deliverable')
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

  test('定时规则的项目主人要能进；交付约定不存在时指出 deliverable 并写怎么补齐', async () => {
    const schedule = (workspace: string, deliverable?: string) => ({
      id: 'morning',
      when: { on: 'schedule', daily_at: '09:00', workspace },
      if: { check: 'always' },
      // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
      then: { open: 'task', goal: '整理昨天的情况', ...(deliverable ? { deliverable } : {}) },
    })
    await rejected({ automation: [schedule('ws/other')] }, 'automation.0')
    await rejected({ automation: [schedule('ws/demo', 'missing')] }, 'raindown init', 'deliverable')
    expect(
      (await editPrincipal(home, 'tb', { automation: [schedule('ws/demo')] }, noEvidence)).ok,
    ).toBe(true)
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

test('raindown init 写的分诊、审查约定都能被约定加载器读取', async () => {
  for (const name of ['triage', 'review']) {
    const loaded = await loadDeliverable(home, name, { registeredSecrets: NO_REGISTERED_SECRETS })
    expect(loaded.ok ? loaded.data.name : loaded.error.message).toBe(name)
  }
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
  expect(check?.message.includes('automation.0')).toBe(true)
  writeFileSync(file('tb'), stringify({ ...BASE, owner: 'user', can: [], automation: [rule()] }))
  const fixed = checksOf(await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home)))
  expect(fixed.find((c) => c.id === 'principal.tb.automation')?.ok).toBe(true)
})
