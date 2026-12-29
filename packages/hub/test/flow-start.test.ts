import { expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  editWorkspaceItem,
  raindownPaths,
  readWorkspaceItemsSync,
  type WorkspaceItemEdit,
} from '@raindown/core'
import { writeText } from '../../core/test/helpers.ts'
import { knowledgeIn } from '../src/ledger/page-reads.ts'
import { type FlowHub, flowBench, flowPage, makeAndCheck, pageStep } from './flow-hub-fixtures.ts'
import { setPosts } from './flow-page-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { commitAll, noteText } from './playbook-fixtures.ts'

/** 谁能开始、同一个计划时刻只记一次，和开始以后固定的页读不到时怎么办（add-playbook-flows F1、F4、F5）。 */

setDefaultTimeout(60_000)
const APP = 'ws/demo-app'
const PLANNED = '2026-12-28T09:00'
const NEXT = '2026-12-29T09:00'
/** 打开的时刻：比页存进去晚的有效，比它早的是删了重建以前打开的。 */
const OPEN = '2099-01-01T00:00:00+08:00'
const STALE = '2020-01-01T00:00:00+08:00'
const daily = flowPage(
  'daily-check',
  { checker: ['aa'] },
  [pageStep('look', '看一遍有没有异常', { text: 'doc' }, { post: 'checker' })],
  { top: { every: { daily_at: '09:00' } } },
)
const fresh = flowBench([APP])

function change(h: FlowHub, edit: WorkspaceItemEdit) {
  const read = readWorkspaceItemsSync(h.home, APP)
  if (read === null) throw new Error('项目文件读不出来')
  writeText(
    join(raindownPaths(h.home).workspaces, read.name),
    editWorkspaceItem(read.text, edit) as string,
  )
}
const turn = (h: FlowHub, next: { auto?: string; entry?: string } | null, item = daily.id) =>
  change(h, { section: 'playbooks', item, next })
const every = (h: FlowHub, planned = PLANNED, page = daily.id) =>
  h.runtime.startRun({ workspace: APP, page, by: { kind: 'every', planned } })
const missed = (h: FlowHub, planned = PLANNED) =>
  h.runtime.recordMissed({ workspace: APP, page: daily.id, planned, reason: 'not_on_time' })
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code)
const count = (h: FlowHub, type: string) =>
  h.store.eventsAfter(0, {}, 10_000).filter((e) => e.type === type).length

test('自己开始：没打开、打开以后删了重建、没写 every 的都不开；打开了才开，记成中枢开始的', async () => {
  const h = await fresh()
  await h.prepare(APP, daily)
  const before = h.store.seq()
  expect(codeOf(await every(h))).toBe('flow_changed')
  turn(h, { auto: STALE })
  expect(codeOf(await every(h))).toBe('flow_changed')
  await h.prepare(APP, makeAndCheck('aa', 'bb'))
  turn(h, { auto: OPEN }, 'make-and-check')
  expect(codeOf(await every(h, PLANNED, 'make-and-check'))).toBe('flow_changed')
  expect(h.store.seq()).toBe(before)

  turn(h, { auto: OPEN })
  const { run_id } = must(await every(h))
  expect(h.view(run_id).by).toEqual({ kind: 'every', planned: PLANNED })
  expect(must(await every(h))).toEqual({ run_id, created: false })
  expect(codeOf(await every(h, NEXT))).toBe('flow_running')
  await h.submit(run_id, 'look')
  expect((await every(h, NEXT)).ok).toBe(true)
})

test('总入口开始：没打开、重建过的不开；打开了才开，记成他开始的；打开自己开始不算让他用', async () => {
  const h = await fresh()
  const page = makeAndCheck('aa', 'bb')
  await h.prepare(APP, page)
  const go = () =>
    h.runtime.startRun({
      ...{ workspace: APP, page: page.id, ask: '做一份' },
      ...{ by: { kind: 'entry', role: 'entry-bot' }, key: 'e-1' },
    })
  for (const next of [null, { auto: OPEN }, { entry: STALE }]) {
    turn(h, next, page.id)
    expect(codeOf(await go())).toBe('flow_changed')
  }
  turn(h, { entry: OPEN }, page.id)
  const { run_id } = must(await go())
  expect(h.view(run_id).by).toEqual({ kind: 'entry', role: 'entry-bot' })
  expect(must(await go())).toEqual({ run_id, created: false })
})

test('先记没开成再开始、先开始再记没开成：一个计划时刻只留一条，重建以后再写仍被拒', async () => {
  for (const first of ['missed', 'started'] as const) {
    const h = await fresh()
    await h.prepare(APP, daily)
    turn(h, { auto: OPEN })
    if (first === 'missed') {
      const { seq } = must(missed(h))
      expect(must(missed(h))).toEqual({ seq })
    } else must(await every(h))
    for (const rebuilt of [false, true]) {
      if (rebuilt) must(h.store.rebuild())
      if (first === 'missed') expect((await every(h)).ok).toBe(false)
      else expect(codeOf(missed(h))).toBe('idempotency_conflict')
      expect(count(h, 'flow.missed') + count(h, 'flow.started')).toBe(1)
    }
    // 别的时刻不受影响。
    expect(missed(h, NEXT).ok).toBe(true)
  }
})

test('同时来：一个开始、一个记没开成，只成一个', async () => {
  const h = await fresh()
  await h.prepare(APP, daily)
  turn(h, { auto: OPEN })
  const started = every(h)
  const noted = missed(h)
  expect([(await started).ok, noted.ok]).toEqual([false, true])
  expect(count(h, 'flow.missed') + count(h, 'flow.started')).toBe(1)
})

test('一页用到谁：运行的是各步岗位里的人，连候补；没有的页说明原因', async () => {
  const h = await fresh()
  await h.prepare(APP, makeAndCheck('aa', 'bb'))
  setPosts(h.home, APP, { checker: ['bb', 'cc'], unused: ['dd'] })
  expect(must(await h.runtime.runPeople(APP, 'make-and-check')).toSorted()).toEqual([
    ...['aa', 'bb', 'cc'],
  ])
  expect((await h.runtime.runPeople(APP, 'nowhere')).ok).toBe(false)
})

test('换人不用改页：正在跑的仍由原来的人复核，新开的由换上的复核', async () => {
  const h = await fresh()
  const one = await h.start(APP, makeAndCheck('aa', 'bb'))
  await h.submit(one, 'make')
  const two = await h.start(APP, makeAndCheck('aa', 'cc'))
  await h.submit(two, 'make')
  expect([one, two].map((run) => h.seatOf(run, 'check').who.id)).toEqual(['bb', 'cc'])
})

// ---------- 固定的页读不到时 ----------

const TERMS = 'internal/terms'
const reading = () => {
  const page = makeAndCheck('aa', 'bb')
  return { ...page, steps: page.steps.map((s) => ({ ...s, reads: [TERMS] })) }
}
async function withTerms() {
  const h = await fresh({ inbox: true })
  writeText(join(raindownPaths(h.home).brain, `${TERMS}.md`), noteText('开始时的写法'))
  await commitAll(h.home)
  return h
}

test('看过以后必读页变了：不开；照现在的样子再点就开', async () => {
  const h = await withTerms()
  const page = reading()
  await h.prepare(APP, page)
  const look = async () => must(await h.service.preview(APP, page.id)).seen
  const go = (seen: string) =>
    h.runtime.startRun({
      ...{ workspace: APP, page: page.id, by: { kind: 'user' } },
      ...{ ask: '做一份', key: 'k-1', seen },
    })
  const old = await look()
  writeText(join(raindownPaths(h.home).brain, `${TERMS}.md`), noteText('后来的写法'))
  await commitAll(h.home)
  expect(codeOf(await go(old))).toBe('flow_changed')
  expect(codeOf(await go(await look()))).toBe('ok')
})

test('途中取不到新快照：结果照收，下一步照建，带的仍是开始时固定的', async () => {
  const h = await withTerms()
  const run = await h.start(APP, reading())
  const before = knowledgeIn(h.store.taskEvents(h.taskOf(run, 'make')))
  rmSync(join(raindownPaths(h.home).brain, '.git', 'HEAD'))
  writeText(join(raindownPaths(h.home).brain, '.git', 'HEAD'), 'ref: refs/heads/none\n')
  await h.submit(run, 'make')
  expect(before).toMatchObject({ state: 'ok', reads: [{ id: TERMS }] })
  expect(knowledgeIn(h.store.taskEvents(h.taskOf(run, 'check')))).toEqual(before)
  expect(h.view(run).pauses).toEqual([])
})

test('没领就失权：停下写明是谁、读不到哪一页；换成读得到的人接着走，用的仍是旧版', async () => {
  const h = await withTerms()
  const run = await h.start(APP, reading())
  await h.submit(run, 'make')
  writeText(join(raindownPaths(h.home).brain, `${TERMS}.md`), noteText('后来的写法'))
  await commitAll(h.home)
  h.edit('bb', { workspaces: [APP] })
  await h.runtime.sweep()
  const { pauses } = h.view(run)
  expect(pauses).toHaveLength(1)
  const message = pauses[0]?.message ?? ''
  expect(message).toContain('示例乙')
  expect(message).toContain('读不到这一步要读的 ')
  await h.decide(run, { op: 'swap', step: 'check', seat: 1, to: 'cc' })
  expect(h.view(run).pauses).toEqual([])
  const { task } = await h.claim(run, 'check')
  const page = await h.good(h.as('cc', 'POST', '/v1/kb/get', { id: TERMS, task }))
  expect(JSON.stringify(page)).toContain('开始时的写法')
  await h.submit(run, 'check')
  expect(h.view(run).turns).toHaveLength(1)
})

test('换给别人又换回来：重新领了没重读就交被退，写明缺哪几页，读完再交就收；退回重做也是重新领，一样要重读', async () => {
  const h = await withTerms()
  const run = await h.start(APP, reading())
  const first = await h.claim(run, 'make')
  for (const [to, stopped_claim] of [
    ['cc', first.claim],
    ['aa', undefined],
  ] as const)
    await h.decide(run, {
      ...{ op: 'swap', step: 'make', seat: 1, to },
      ...(stopped_claim === undefined ? {} : { stopped_claim }),
    })
  /** 重新领了、没读就交：被退；读完再交：收下。 */
  const readAgain = async () => {
    const task = h.taskOf(run, 'make')
    await h.good(h.as('aa', 'POST', `/v1/tasks/${task}/claim`, {}))
    const hand = () => h.report('aa', task, h.readyBody(run, 'make', 'aa'))
    const unread = await hand()
    expect(unread.body.ok).toBe(false)
    for (const id of [TERMS, 'skills/make-and-check']) expect(unread.text).toContain(id)
    await h.readPages('aa', task)
    await h.good(hand())
  }
  await readAgain()
  await h.submit(run, 'check', 1, { verdict: 'fix' })
  expect(h.seatOf(run, 'make')).toMatchObject({ state: 'open', round: 2 })
  await readAgain()
  expect(h.seatOf(run, 'make')).toMatchObject({ state: 'submitted', round: 2 })
})
