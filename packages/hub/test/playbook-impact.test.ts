import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  editWorkspaceItem,
  impactLines,
  kbRemoveOp,
  kbWriteOp,
  type PlaybookImpact,
  raindownPaths,
  readPlaybookImpact,
  readWorkspaceItemsSync,
  suggestionApproveOp,
  suggestionShowOp,
  type WorkspaceItemEdit,
  writeKnowledge,
} from '@raindown/core'
import { stringify } from 'yaml'
import { pageGives, playbookText } from '../../core/test/flow-def.ts'
import { WS } from './delivery-fixtures.ts'
import {
  approveKb,
  brainState,
  CURATOR,
  commitBrain,
  type KbEnv,
  kbEnv,
  ledgerState,
  proposedKb,
  proposeKb,
  put,
  review,
} from './kb-diff-fixtures.ts'

/**
 * 改页前写明会影响哪里（add-playbook-flows F3）：直接保存、批准、命令行各一例；提差异的角色看不到。
 */

const envs: KbEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const PAGE = 'skills/daily-check'
const page = (
  every: unknown,
  short: Parameters<typeof pageGives>[0] = { state: ['正常', '异常'] },
) => playbookText('daily-check', { kind: 'check', post: 'checker', every, gives: pageGives(short) })
const DAILY = page({ daily_at: '09:00' })
const HOURLY = page({ every_minutes: 60 }, { state: ['正常', '异常'], note: 'line' })

function set(home: string, edit: WorkspaceItemEdit, ws = WS) {
  const read = readWorkspaceItemsSync(home, ws)
  const text = read && editWorkspaceItem(read.text, edit)
  if (read === null || text === null) throw new Error('没改成')
  writeFileSync(join(raindownPaths(home).workspaces, read.name), text)
}
const post = (home: string, ...next: string[]) =>
  set(home, { section: 'posts', item: 'checker', next })
const later = () => new Date(Date.now() + 5000).toISOString()

/** 一页每天一次的做法，甲项目打开着，由 curator 做。 */
async function setup() {
  const e = await kbEnv()
  envs.push(e)
  put(e, `${PAGE}/SKILL.md`, DAILY)
  await commitBrain(e, '加做法')
  post(e.home, 'curator')
  set(e.home, { section: 'playbooks', item: 'daily-check', next: { auto: later() } })
  return e
}
async function impactOf(e: KbEnv, after: string | null = HOURLY): Promise<PlaybookImpact> {
  const r = await readPlaybookImpact(e.home, PAGE, after)
  if (!r.ok || r.data === null) throw new Error('算不出影响')
  return r.data
}
const latest = (error: { details?: unknown }) =>
  (error.details as { impact: PlaybookImpact | null }).impact

describe('改页前写明会影响哪里', () => {
  test('写明甲项目、原来和以后各几点开、由谁做、要交的变了什么', async () => {
    const e = await setup()
    const got = await impactOf(e)
    expect(got.every).toEqual({ before: '每天 09:00', after: '每 1 小时' })
    expect(got.changes).toEqual(['多交“note”，必填'])
    expect(got.projects).toEqual([
      {
        workspace: WS,
        uses: ['auto'],
        people: [{ post: 'checker', who: [{ id: 'curator', name: '整理员' }] }],
        problems: [],
      },
    ])
    expect(impactLines(got)).toEqual([
      '什么时候开始：原来每天 09:00，改完每 1 小时。',
      '变了：多交“note”，必填。',
      `项目 ${WS}：会自己开始。`,
      '  岗位 checker：整理员',
    ])
    expect((await impactOf(e, null)).projects[0]?.problems).toEqual(['这一页没有了'])
    // 编号认准拟改的内容：改成别的、删掉，都不是看过的那一份。
    const seen = [HOURLY, DAILY, null].map(async (after) => (await impactOf(e, after)).seen)
    expect(new Set(await Promise.all(seen)).size).toBe(3)
  })

  test('没有哪里在用、不是做法页的没有影响；删了重建的不算打开', async () => {
    const e = await setup()
    for (const id of ['skills/other', 'internal/x', `${PAGE}/a.md`])
      expect(await readPlaybookImpact(e.home, id, 'x')).toEqual({ ok: true, data: null })
    const auto = new Date(Date.now() - 3_600_000).toISOString()
    set(e.home, { section: 'playbooks', item: 'daily-check', next: { auto } })
    expect(await readPlaybookImpact(e.home, PAGE, HOURLY)).toEqual({ ok: true, data: null })
  })

  test('建议页写明影响；换了人再点批准没有写入，给出换人后的，再点一次才生效', async () => {
    const e = await setup()
    const id = await proposedKb(e, CURATOR, PAGE, HOURLY)
    const seen = (await review(e, id)) as Awaited<ReturnType<typeof review>> & {
      impact: PlaybookImpact
    }
    expect(seen.impact).toEqual(await impactOf(e))
    const asRole = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
    expect(asRole.status).toBe(200)
    expect(JSON.stringify(asRole.body)).not.toMatch(/kb_review|impact|checker.{0,20}curator/)

    post(e.home, 'both')
    const before = await brainState(e)
    const { fingerprint } = seen
    const old = await approveKb(e, id, { fingerprint, impact: seen.impact.seen })
    expect([old.status, old.body.error.code]).toEqual([409, 'impact_changed'])
    const now = latest(old.body.error) as PlaybookImpact
    expect(now.projects[0]?.people[0]?.who).toEqual([{ id: 'both', name: '两样都能' }])
    const none = await approveKb(e, id, { fingerprint })
    expect(none.body.error.code).toBe('impact_changed')
    expect([await brainState(e), ledgerState(e.store, id).state]).toEqual([before, 'pending'])

    const done = await approveKb(e, id, { fingerprint, impact: now.seen })
    expect([done.status, ledgerState(e.store, id).state]).toEqual([200, 'approved'])
  })

  test('直接保存：没看过、看的是旧的都不写；看过的一次写成', async () => {
    const e = await setup()
    const save = (impact?: string) =>
      writeKnowledge(e.home, { id: PAGE, content: HOURLY, impact }, { actor: 'user' })
    const before = await brainState(e)
    const seen = await impactOf(e)
    const first = await save()
    if (first.ok) throw new Error('没看过不该写成')
    expect([first.error.code, latest(first.error)]).toEqual(['impact_changed', seen])
    set(e.home, { section: 'playbooks', item: 'daily-check', next: null })
    const stale = await save(seen.seen)
    if (stale.ok) throw new Error('影响变了不该写成')
    expect([stale.error.code, latest(stale.error)]).toEqual(['impact_changed', null])
    expect(await brainState(e)).toEqual(before)
    expect((await save()).ok).toBe(true)
  })

  test('命令行：写明影响和怎么接着运行，带上编号才写；建议的批准命令直接带着', async () => {
    const e = await setup()
    const ctx = { home: e.home, actor: 'user', via: 'cli' as const }
    const file = join(e.home, 'page.md')
    writeFileSync(file, HOURLY)
    const [{ seen }, gone] = [await impactOf(e), await impactOf(e, null)]
    for (const [r, seen] of [
      [await kbWriteOp.run({ id: PAGE, file }, ctx), (await impactOf(e)).seen],
      [await kbRemoveOp.run({ id: PAGE }, ctx), gone.seen],
    ] as const) {
      if (r.ok) throw new Error('没看过不该写成')
      expect(r.error.message).toContain(`项目 ${WS}：会自己开始。`)
      expect(r.error.message).toContain(`--impact ${seen}`)
    }
    const id = await proposedKb(e, CURATOR, PAGE, HOURLY)
    const shown = await e.call('GET', `/v1/suggestions/${id}`)
    const text = suggestionShowOp.human?.(shown.body.data) as string
    expect(text).toContain('什么时候开始：原来每天 09:00，改完每 1 小时。')
    expect(text).toContain(` --impact ${seen}`)
    expect(suggestionApproveOp.input.shape.impact.safeParse(seen).success).toBe(true)
    expect((await kbWriteOp.run({ id: PAGE, file, impact: seen }, ctx)).ok).toBe(true)
  })

  test('先看过改成每小时，别人先存成 11:00：旧编号写不成，重看一次才写；写的编号不能拿来删', async () => {
    const e = await setup()
    const save = (content: string, impact: string) =>
      writeKnowledge(e.home, { id: PAGE, content, impact }, { actor: 'user' })
    const eleven = page({ daily_at: '11:00' })
    const seen = (await impactOf(e)).seen
    expect((await save(eleven, (await impactOf(e, eleven)).seen)).ok).toBe(true)
    const before = await brainState(e)
    const stale = await save(HOURLY, seen)
    if (stale.ok) throw new Error('原来的变了不该写成')
    const now = latest(stale.error) as PlaybookImpact
    expect([stale.error.code, now.every.before]).toEqual(['impact_changed', '每天 11:00'])
    const drop = await writeKnowledge(
      e.home,
      { id: PAGE, content: null, impact: now.seen },
      { actor: 'user' },
    )
    expect(drop.ok ? 'ok' : drop.error.code).toBe('impact_changed')
    expect(await brainState(e)).toEqual(before)
    expect((await save(HOURLY, now.seen)).ok).toBe(true)
  })

  test('规则：写明时刻、条件、在哪个项目、改完能不能执行；换了时刻或项目，旧编号不能批准', async () => {
    const e = await kbEnv()
    envs.push(e)
    const run = { kind: 'check', gives: pageGives({ state: ['正常', '异常'] }) }
    const step = { id: 'look', do: '看', post: 'checker', gives: pageGives({ note: 'line' }) }
    const many = playbookText('daily-check', {
      kind: 'check',
      steps: [step, { ...step, id: 'tell', after: ['look'] }],
    })
    put(e, `${PAGE}/SKILL.md`, playbookText('daily-check', run))
    await commitBrain(e, '加做法')
    const rule = (daily_at: string, workspace = WS) =>
      writeFileSync(
        join(raindownPaths(e.home).config, 'principals', 'tidier.yaml'),
        stringify({
          ...{ name: '收拾的', kind: 'automated', owner: 'user', can: [], claim_minutes: 60 },
          workspaces: [WS, 'ws/global'],
          automation: [
            {
              ...{ id: 'tidy', when: { on: 'schedule', daily_at, workspace } },
              if: { check: 'knowledge_signals' },
              // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
              then: { open: 'task', goal: '整理昨天的情况', playbook: 'daily-check' },
            },
          ],
        }),
      )
    rule('09:00')
    const got = await impactOf(e, many)
    expect(got.rules).toMatchObject([{ rule: 'tidy', when: '每天 09:00', workspaces: [WS] }])
    expect(got.rules[0]?.condition).not.toBe('')
    expect(got.rules[0]?.problems).toEqual([expect.stringContaining('steps 或 every')])
    // 单步变几步：每一步必须交什么都写出来。
    for (const id of ['look', 'tell']) expect(got.changes).toContain(`${id} 这一步：必须交“note”`)
    expect(impactLines(got).join('\n')).toContain(`每天 09:00`)

    const next = playbookText('daily-check', { ...run, gives: pageGives({ note: 'line' }) })
    const id = await proposedKb(e, CURATOR, PAGE, next)
    const { fingerprint } = await review(e, id)
    const { seen, rules } = await impactOf(e, next)
    expect(rules[0]?.problems).toEqual([])
    for (const change of [() => rule('10:00'), () => rule('09:00', 'ws/global')]) {
      change()
      const old = await approveKb(e, id, { fingerprint, impact: seen })
      expect([old.status, old.body.error?.code]).toEqual([409, 'impact_changed'])
    }
    rule('09:00')
    expect((await approveKb(e, id, { fingerprint, impact: seen })).status).toBe(200)
  })

  /** 批准过一次修改的环境，和退回它的请求。 */
  async function changed() {
    const e = await setup()
    const id = await proposedKb(e, CURATOR, PAGE, HOURLY)
    const { fingerprint } = await review(e, id)
    const { seen } = await impactOf(e)
    const done = await approveKb(e, id, { fingerprint, impact: seen })
    if (done.status !== 200) throw new Error(JSON.stringify(done.body))
    const revert = (impact?: string) =>
      e.call('POST', `/v1/suggestions/${id}/revert`, {
        kind: 'wrong',
        ...(impact === undefined ? {} : { impact }),
      })
    return { e, id, revert }
  }

  test('退回一次修改：建议页先写明影响，角色看不到；没看过的不写、不记退回', async () => {
    const { e, id, revert } = await changed()
    const shown = (await e.call('GET', `/v1/suggestions/${id}`)).body.data
    expect(shown.revert_impact.every).toEqual({ before: '每 1 小时', after: '每天 09:00' })
    expect(suggestionShowOp.human?.(shown)).toContain(`--impact ${shown.revert_impact.seen}`)
    const asRole = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
    expect(JSON.stringify(asRole.body)).not.toContain('revert_impact')
    const before = [await brainState(e), ledgerState(e.store, id)]
    expect((await revert()).body.error.code).toBe('impact_changed')
    expect([await brainState(e), ledgerState(e.store, id)]).toEqual(before)
  })

  test('退回之前换了人：看过的旧编号不算，给出换人后的，照它退才写', async () => {
    const { e, revert } = await changed()
    const { seen } = await impactOf(e, DAILY)
    post(e.home, 'both')
    const old = await revert(seen)
    expect(old.body.error.code).toBe('impact_changed')
    const now = latest(old.body.error) as PlaybookImpact
    expect(now.projects[0]?.people[0]?.who[0]?.id).toBe('both')
    expect((await revert(now.seen)).status).toBe(200)
    expect((await impactOf(e)).every.before).toBe('每天 09:00')
  })

  test('取证的数据源保存时就核：没有的、在别的项目的、没设探测的都不写，补好才写', async () => {
    const e = await kbEnv()
    envs.push(e)
    const text = playbookText(
      'daily-check',
      { kind: 'check', gives: pageGives({ a: 'line' }), checks: [{ hub_probe: 'site' }] },
      { workspace: WS },
    )
    const save = () => writeKnowledge(e.home, { id: PAGE, content: text }, { actor: 'user' })
    const probe = { url: 'http://127.0.0.1:9/healthz', every_minutes: 5 }
    const source = (over: object) => {
      const dir = join(raindownPaths(e.home).config, 'sources')
      mkdirSync(dir, { recursive: true })
      const base = { name: '官网', origin: 'internal', workspace: WS, probe }
      writeFileSync(join(dir, 'site.yaml'), stringify({ ...base, ...over }))
    }
    const before = await brainState(e)
    for (const change of [
      () => {},
      () => source({ workspace: 'ws/global' }),
      () => source({ probe: undefined }),
    ]) {
      change()
      const r = await save()
      expect(r.ok ? 'ok' : JSON.stringify(r.error)).toContain('不能用来取证')
      const proposed = await proposeKb(e, CURATOR, PAGE, text)
      expect(JSON.stringify(proposed.body)).toContain('不能用来取证')
    }
    expect(await brainState(e)).toEqual(before)
    source({})
    const saved = await save()
    expect(saved.ok ? '' : saved.error.message).toBe('')
  })

  test('直接保存也查已登记的值：不写，报错不带出来', async () => {
    const e = await setup()
    const value = ['demo', 'registered', '4815162342'].join('-')
    const before = await brainState(e)
    const r = await writeKnowledge(
      e.home,
      { id: PAGE, content: DAILY.replace('照着做', `用 ${value} 登录`) },
      { actor: 'user', registeredSecrets: (t) => t.replaceAll(value, '[secret:demo/login]') },
    )
    if (r.ok) throw new Error('有登记过的值不该写成')
    expect(r.error.code).toBe('secret_detected')
    expect(JSON.stringify(r)).not.toContain(value)
    expect(await brainState(e)).toEqual(before)
  })
})
