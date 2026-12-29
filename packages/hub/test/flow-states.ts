import { copyFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { internalHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import type { FlowService } from '../src/flows/types.ts'
import legacy from './fixtures/flows-v1/runs.json'
import { approveEdit, noteOf, rejectEdit, suggestEdit } from './flow-edits.ts'
import {
  copyHome,
  type FlowHome,
  type FlowHub,
  type FlowPage,
  flowHome,
  flowPage,
  HOUR,
  openFlowHub,
  pageStep,
  START,
  threeDrafts,
} from './flow-hub-fixtures.ts'
import { savePages } from './flow-page-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * 运行的每种样子各一次（add-playbook-flows 1.x）：真账本，角色带凭据领活、交活一步步走出来，只走一遍，
 * 之后各拿一份复制的数据目录。页面的样例也用它。
 */

/** 每种样子一次运行，除 `done` 外各在自己的项目里，免得一个项目同时跑太多。 */
export const RUN_STATES = [
  'running',
  'round2',
  'swapped',
  'missing',
  'not_enough',
  'back_exhausted',
  'deadline',
  'person_unfit',
  'two_pauses',
  'your_turn',
  'done',
  'stopped',
  /** 退回用完，本人说就用这一版。 */
  'as_is',
  /** 一份答了等它接着做，一份到时间没交。 */
  'overdue',
  /** 轮到本人看，又过了时限。 */
  'turn_late',
] as const
export type RunState = (typeof RUN_STATES)[number]
/** 升级前开始的五次。 */
export const LEGACY_RUNS = legacy
export const LEGACY_WS = 'ws/demo-legacy'

/** 没有运行的、有一页能开始并跑完过一次的、同时跑的次数已经满了的。 */
export const [EMPTY, APP, FULL] = ['ws/demo-empty', 'ws/demo-app', 'ws/demo-full'] as const
export const homeOf = (run: RunState) =>
  run === 'done' ? APP : `ws/demo-${run.replaceAll('_', '-')}`
/** 样例里的“现在”。 */
export const STATES_NOW = START + 5 * HOUR

/** 每一步都读的一页，和只有复核读的一页。 */
export const [OUTLINE, POINTS] = ['internal/plan-outline', 'internal/review-points'] as const
export const DRAFTS: FlowPage = (() => {
  const page = threeDrafts()
  return {
    ...page,
    steps: page.steps.map((s) => (s.id === 'review' ? { ...s, reads: [POINTS] } : s)),
    top: { ...page.top, reads: [OUTLINE] },
  }
})()

/** 一页只有一步、不给本人看的，和岗位填的人不合适的。 */
export const ONE_DRAFT: FlowPage = flowPage(
  'one-draft',
  { solo: ['aa'] },
  [
    pageStep('draft', '写一稿', { plan: 'doc' }, { post: 'solo' }),
    pageStep('check', '自己再看一遍', { plan: 'doc' }, { post: 'solo', after: ['draft'] }),
  ],
  { description: '小事先写一稿', top: { result: 'check' } },
)
/** 岗位 `nobody` 没填人。 */
export const UNSTAFFED: FlowPage = {
  ...ONE_DRAFT,
  id: 'unstaffed',
  steps: ONE_DRAFT.steps.map((s) => ({ ...s, post: 'nobody' })),
  posts: {},
}

export interface FlowStates {
  at: FlowHome
  runs: Record<RunState, string>
}
export async function flowStates(): Promise<FlowStates> {
  const at = await flowHome(
    [EMPTY, APP, FULL, LEGACY_WS, ...RUN_STATES.map(homeOf).filter((w) => w !== APP)],
    undefined,
    [],
  )
  for (const [id, title] of [
    [OUTLINE, '方案怎么写'],
    [POINTS, '复核看什么'],
  ] as const)
    writeKbFile(at.home, `${id}.md`, internalHeaderOf('note', { title }))
  await savePages(at.home, [DRAFTS, ONE_DRAFT, UNSTAFFED])
  copyFileSync(
    join(import.meta.dir, 'fixtures', 'flows-v1', 'ledger.db'),
    raindownPaths(at.home).ledgerDb,
  )
  const clock = new FakeClock(START - 20 * HOUR)
  const h = await openFlowHub(at, { clock })
  const runs = {} as Record<RunState, string>
  const open = async (run: RunState) => {
    runs[run] = await h.start(homeOf(run), DRAFTS)
    return runs[run]
  }
  const drafts = async (id: string, seats = [1, 2, 3]) => {
    for (const n of seats) await h.submit(id, 'draft', n)
    return id
  }
  const toReview = async (run: RunState) => {
    const id = await drafts(await open(run))
    await h.submit(id, 'merge')
    return id
  }
  const lost = async (id: string) => {
    await h.lose(id, 'draft', 2, '额度用完')
    await h.lose(id, 'draft', 3, '连不上')
  }
  const toExhausted = async (run: RunState) => {
    const id = await toReview(run)
    for (let i = 0; i < 2; i++) {
      await h.submit(id, 'review', 1, { verdict: 'fix' })
      await h.submit(id, 'merge')
    }
    await h.submit(id, 'review', 1, { verdict: 'fix' })
    return id
  }
  const answer = async (task: string) => {
    const block_seq = h.store.taskEvents(task).findLast((e) => e.type === 'task.blocked')?.seq
    await h.good(h.user('POST', `/v1/tasks/${task}/reply`, { text: '写给新来的人', block_seq }))
  }

  // 这几次开得早，到后面就过了时限。
  const late = await drafts(await open('deadline'), [1, 2])
  await h.claim(late, 'draft', 3)
  const both = await open('two_pauses')
  await h.claim(both, 'draft', 1)
  await lost(both)
  await h.submit(await toReview('turn_late'), 'review')
  clock.time = START

  for (const page of [DRAFTS, ONE_DRAFT, UNSTAFFED]) await h.prepare(APP, page)

  const running = await open('running')
  await h.submit(running, 'draft', 1)
  await h.claim(running, 'draft', 2)
  const asking = await h.claim(running, 'draft', 3)
  await h.good(h.report(asking.role, asking.task, h.question))

  const round2 = await toReview('round2')
  await h.submit(round2, 'review', 1, { verdict: 'fix' })
  await h.claim(round2, 'merge')

  const swapped = await toReview('swapped')
  await h.lose(swapped, 'review', 1, '打不开稿子')
  await h.decide(swapped, { op: 'swap', step: 'review', seat: 1, to: 'cc' })
  await h.claim(swapped, 'review')

  const missing = await drafts(await open('missing'), [1, 2])
  await h.lose(missing, 'draft', 3, '额度用完')
  await h.claim(missing, 'merge')

  await lost(await drafts(await open('not_enough'), [1]))
  await toExhausted('back_exhausted')
  await h.decide(await toExhausted('as_is'), { op: 'use_as_is', step: 'review' })

  const overdue = await open('overdue')
  const asked = await h.claim(overdue, 'draft', 1)
  await h.good(h.report(asked.role, asked.task, h.question))
  await answer(asked.task)
  h.edit('bb', { claim_minutes: 60 })
  await h.claim(overdue, 'draft', 2)
  h.edit('bb', { claim_minutes: 10_080 })

  // 三份交了以后，复核的那位被移出了项目。
  const unfit = await drafts(await open('person_unfit'))
  h.edit('bb', {
    workspaces: (h.people.bb?.workspaces ?? []).filter((w) => w !== homeOf('person_unfit')),
  })
  await h.submit(unfit, 'merge')

  await h.submit(await toReview('your_turn'), 'review')
  const done = await toReview('done')
  await h.submit(done, 'review')
  const stopped = await drafts(await open('stopped'), [1])
  await h.claim(stopped, 'draft', 2)
  for (let i = 0; i < 3; i++) await h.start(FULL, DRAFTS)

  clock.time = STATES_NOW
  sweepExpiredClaims(h.store, clock.now)
  await h.runtime.sweep()
  await h.decide(done, { op: 'seen', step: 'confirm' })
  await h.decide(stopped, { op: 'stop' })
  await suggestEdits(h, runs)
  await h.close()
  return { at, runs }
}

/** 复核的提了要点怎么改：一次还没批，一次先后提过三条、最后一条批准了。 */
async function suggestEdits(h: FlowHub, runs: FlowStates['runs']) {
  const by = { role: 'bb', path: POINTS }
  const says = (body: string) => noteOf('复核看什么', body)
  const reviewOf = (run: RunState) => h.taskOf(runs[run], 'review')
  suggestEdit(h, { ...by, task: reviewOf('your_turn'), after: says('先看有没有写怎么验收。\n') })
  const task = reviewOf('done')
  const old = suggestEdit(h, { ...by, task, after: says('先看数字。\n') })
  const next = suggestEdit(h, { ...by, task, after: says('先看数字，再看出处。\n'), replaces: old })
  await approveEdit(h, next)
  rejectEdit(
    h,
    suggestEdit(h, { ...by, task, path: OUTLINE, after: noteOf('方案怎么写', '不分节。\n') }),
  )
}

/** 走好的那份数据目录，另开一份；用完 `drop`。 */
export const openStates = ({ at }: FlowStates): Promise<FlowHub> =>
  openFlowHub(copyHome(at), { clock: new FakeClock(STATES_NOW) })
export const dropStates = ({ at }: FlowStates) =>
  rmSync(dirname(at.home), { recursive: true, force: true })

/** 全部时刻往前或往后挪，和演示环境的“现在”对上。 */
function shifted<T>(value: T, by: number): T {
  if (typeof value === 'string')
    return (
      /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value)
        ? new Date(Date.parse(value) + by).toISOString()
        : value
    ) as T
  if (Array.isArray(value)) return value.map((v) => shifted(v, by)) as T
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shifted(v, by)])) as T
  return value
}
/** 给别的演示环境的网页用：写的时刻和它的“现在”对上，那边才有的项目当作没有运行。 */
export function shiftedFlows(service: FlowService, now: number): FlowService {
  const by = now - STATES_NOW
  return {
    ...service,
    runs: (ws, limit) => shifted(service.runs(ws, limit), by),
    run: (id) => shifted(service.run(id), by),
    waitingForYou: (ws) => shifted(service.waitingForYou(ws), by),
  }
}
