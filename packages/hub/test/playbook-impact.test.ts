import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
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
    // 只随项目和角色的设置变：打开编辑页时给的，改完再交还对得上。
    expect((await impactOf(e, DAILY)).seen).toBe(got.seen)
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
    const { seen } = await impactOf(e)
    for (const r of [
      await kbWriteOp.run({ id: PAGE, file }, ctx),
      await kbRemoveOp.run({ id: PAGE }, ctx),
    ]) {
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
})
