import { expect, setDefaultTimeout, test } from 'bun:test'
import { renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  editWorkspaceItem,
  git,
  ok,
  raindownPaths,
  readWorkspaceItemsSync,
  type WorkspaceItemEdit,
} from '@raindown/core'
import { normHeaderOf, writeKbFile, writeText } from '../../core/test/helpers.ts'
import { knowledgeIn } from '../src/ledger/page-reads.ts'
import { type FlowHub, flowBench, flowPage, makeAndCheck, pageStep } from './flow-hub-fixtures.ts'
import { setPosts } from './flow-page-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { commitAll, noteText } from './playbook-fixtures.ts'

/** 谁能开始、同一个计划时刻只记一次，和开始以后固定的页读不到时怎么办（add-playbook-flows F1、F4、F5）。 */

setDefaultTimeout(60_000)
const APP = 'ws/demo-app'
const PLANNED = '2099-01-02T09:00'
const NEXT = '2099-01-03T09:00'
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
const openedOf = (h: FlowHub, page: string) =>
  readWorkspaceItemsSync(h.home, APP)?.playbooks[page]?.auto ?? OPEN
const every = (h: FlowHub, planned = PLANNED, page = daily.id) =>
  h.runtime.startRun({
    ...{ workspace: APP, page, by: { kind: 'every', planned } },
    ...{ at: new Date(planned).getTime(), opened: openedOf(h, page) },
  })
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
      ...{ still: () => ok(null), allow: () => ok(null) },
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

test('看过以后适用的规范新加了、改了：不开；照现在的样子再点就开', async () => {
  const h = await fresh()
  const page = makeAndCheck('aa', 'bb')
  await h.prepare(APP, page)
  const look = async () => must(await h.service.preview(APP, page.id)).seen
  const norm = async (body: string) => {
    writeKbFile(h.home, 'norms/tidy.md', normHeaderOf(), `${body}\n`)
    await commitAll(h.home)
  }
  const go = (seen: string) =>
    h.runtime.startRun({
      ...{ workspace: APP, page: page.id, by: { kind: 'user' } },
      ...{ ask: '做一份', key: 'k-1', seen },
    })
  for (const change of ['新加的一条', '改过的一条']) {
    const old = await look()
    await norm(change)
    expect(codeOf(await go(old))).toBe('flow_changed')
  }
  expect(codeOf(await go(await look()))).toBe('ok')
})

test('同一个重发号换了一版再来：带了看过的版本就报冲突、写明原来那次；不带的照旧返回原来那次', async () => {
  const h = await fresh()
  const page = makeAndCheck('aa', 'bb')
  await h.prepare(APP, page)
  const look = async () => must(await h.service.preview(APP, page.id)).seen
  const seen = await look()
  /** 直接开始和建任务两条路，用的是同一个比对。 */
  const ways = [
    async (over: { seen?: string }) => {
      const r = await h.runtime.startRun({
        ...{ workspace: APP, page: page.id, by: { kind: 'user' } },
        ...{ ask: '做一份', key: 'k-1', ...over },
      })
      return r.ok ? r.data : [r.error.code, r.error.details]
    },
    async (over: object) => {
      const { body } = await h.user('POST', '/v1/delivery-tasks', {
        ...{ workspace: APP, owner: 'user', playbook: page.id },
        ...{ goal: '做一份', idempotency_key: 'k-1', ...over },
      })
      return body.ok ? body.data : [body.error.code, body.error.details]
    },
  ] as const
  const first = (await ways[0]({ seen })) as { run_id: string }
  const same = { run_id: first.run_id, created: false }
  setPosts(h.home, APP, { checker: ['cc'] })
  const now = await look()
  for (const go of ways) {
    expect(await go({ seen: now })).toEqual(['idempotency_conflict', { run_id: first.run_id }])
    expect([await go({}), await go({ seen })]).toEqual([same, same])
  }
  // 运行不支持的先说，不因为开过就当成功。
  const [code] = (await ways[1]({ assignee: 'aa' })) as [string]
  expect(code).toBe('invalid_arguments')
  expect(h.store.flowRuns({ workspace: APP })).toHaveLength(1)
})

test('同号先建过普通任务，再拿来开运行：报冲突，不返回那张任务', async () => {
  const h = await fresh()
  const page = makeAndCheck('aa', 'bb')
  await h.prepare(APP, page)
  const { seen } = must(await h.service.preview(APP, page.id))
  const open = (over: object) =>
    h.user('POST', '/v1/delivery-tasks', {
      ...{ workspace: APP, owner: 'user' },
      ...{ goal: '做一份', idempotency_key: 'k-1', ...over },
    })
  const plain = (await open({})).body.data.task.id
  expect((await open({})).body.data.task.id).toBe(plain)
  for (const over of [{ playbook: page.id }, { playbook: page.id, seen }])
    expect((await open(over)).body.error?.code).toBe('idempotency_conflict')
  expect(h.store.flowRuns({ workspace: APP })).toEqual([])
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

/** 把固定的做法页正文从历史里拿掉（目录还在），返回放回去的办法。 */
async function loseBody(h: FlowHub, id: string) {
  const { brain } = raindownPaths(h.home)
  const oid = (await git(brain, ['rev-parse', `HEAD:skills/${id}/SKILL.md`])).stdout.trim()
  const at = join(brain, '.git', 'objects', oid.slice(0, 2), oid.slice(2))
  renameSync(at, `${at}.away`)
  return () => renameSync(`${at}.away`, at)
}

for (const how of ['领这一张', '领下一件'] as const)
  test(`固定的正文没了，${how}：领不到，当场停下写明是哪一页，重启后也一样；放回去又接着走`, async () => {
    const h = await fresh({ inbox: true })
    const run = await h.start(APP, makeAndCheck('aa', 'bb'))
    const task = h.taskOf(run, 'make')
    const back = await loseBody(h, 'make-and-check')
    const claim = () =>
      h.as(
        'aa',
        'POST',
        how === '领这一张' ? `/v1/tasks/${task}/claim` : '/v1/tasks/claim-next',
        {},
      )
    const told = await claim()
    expect(told.body.data?.task ?? null).toBeNull()
    expect(h.store.activeClaim(task)).toBeNull()
    expect(h.view(run).pauses[0]?.message).toContain('知识库历史里没有开始时的那一版')
    const again = await h.restart()
    expect(again.view(run).pauses[0]?.message).toContain('skills/make-and-check')
    back()
    await again.runtime.sweep()
    expect(again.view(run).pauses).toEqual([])
    await again.submit(run, 'make')
  })

test('知识库这一刻读不到：领取和交都请他稍后再来，什么也不记；读得到了照常', async () => {
  const h = await fresh({ inbox: true })
  const run = await h.start(APP, makeAndCheck('aa', 'bb'))
  const task = h.taskOf(run, 'make')
  const { brain } = raindownPaths(h.home)
  const away = () => renameSync(join(brain, '.git'), join(brain, '.git-away'))
  const back = () => renameSync(join(brain, '.git-away'), join(brain, '.git'))
  const seq = h.store.seq()
  away()
  for (const path of [`/v1/tasks/${task}/claim`, '/v1/tasks/claim-next'])
    expect((await h.as('aa', 'POST', path, {})).body.error).toMatchObject({
      ...{ code: 'hub_busy', retryable: true },
    })
  await h.runtime.sweep()
  expect(h.store.seq()).toBe(seq)
  back()
  await h.good(h.claimTask('aa', task))
  const held = h.store.seq()
  away()
  const sent = await h.report('aa', task, h.readyBody(run, 'make', 'aa'))
  expect(sent.body.error).toMatchObject({ code: 'hub_busy', retryable: true })
  expect(h.store.seq()).toBe(held)
  back()
  await h.good(h.report('aa', task, h.readyBody(run, 'make', 'aa')))
})
