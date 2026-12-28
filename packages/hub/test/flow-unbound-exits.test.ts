import { afterAll, beforeAll, expect, test } from 'bun:test'
import { type FlowDecision, roleActor } from '@raindown/core'
import type { EventInput } from '../src/index.ts'
import { unboundEvent } from '../src/ledger/unbound.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import {
  claimStep,
  finishStep,
  flowDef,
  flowEvent,
  putFlow,
  startedDraft,
  stepDraft,
} from './flow-ledger-fixtures.ts'
import { deliveryDrafts, must } from './ledger-helpers.ts'
import { sseReader, testToken } from './server-fixtures.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/**
 * 账本开始收工作流以后（add-flows 第 3 块），没有绑定角色的旧会话从哪个口子都看不到一次运行：列表、详情、
 * 历史、事件、收件箱、日报。每处都同时核对本人看得到、普通任务它看得到，证明不是整个口子空了。
 */

const RUN = `r-${'0'.repeat(15)}1`
const ENDED = `r-${'0'.repeat(15)}2`
const SECRETS = {
  run: RUN,
  name: '运行的名字甲',
  ask: '开跑时写的话甲',
  note: '退回时写的话甲',
  goal: '这一步的目标甲',
  why: '缺席的原因甲',
  result: '交上来的结论甲',
  output: '交上来的内容甲',
  model: 'model-secret-a',
  question: '问的话甲',
  failed: '没成的原因甲',
}
const PLAIN = '普通任务的目标乙'
const [DONE, ASKING, FAILED] = ['t-flow-done', 't-flow-asking', 't-flow-failed']

let e: Env
const as = (actor: string) => ({ 'X-Raindown-Actor': actor })
const unbound = (path: string) => e.call('GET', path, undefined, as('claude'))
const owner = (path: string) => e.call('GET', path)
const leaks = (text: string) =>
  [...Object.values(SECRETS), DONE, ASKING, FAILED].filter((s) => text.includes(s as string))

beforeAll(async () => {
  e = await deliveryEnv({ roles: true, reactor: true })
  const { store } = e
  const flow = (type: Parameters<typeof flowEvent>[0], payload: object) =>
    putFlow(store, flowEvent(type, RUN, payload, WS))
  const decide = (d: FlowDecision) =>
    flow('flow.decided', { ...d, seen: store.flowFacts(RUN)?.seq })
  const step = (id: string, seat: number, at: string, missing: object[] = []) => {
    const draft = stepDraft(id, { workspace: WS, run_id: RUN, step: at, seat, role: 'bot' })
    const p = draft.payload as { contract: object; basis: object }
    const payload = {
      ...p,
      contract: { ...p.contract, goal: SECRETS.goal },
      basis: { ...p.basis, missing },
    }
    must(store.append({ ...draft, payload } as EventInput, { actor: 'hub' }))
  }
  putFlow(store, startedDraft(RUN, WS, { ...flowDef(), name: SECRETS.name }, { ask: SECRETS.ask }))
  step(DONE as string, 1, 'draft')
  finishStep(store, DONE as string, 'bot', {
    payload: {
      summary: SECRETS.result,
      fields: [{ name: 'output', type: 'text', text: SECRETS.output }],
      model: { reported: SECRETS.model },
    },
  })
  step(ASKING as string, 2, 'draft')
  claimStep(store, ASKING as string, 'bot')
  const ask = deliveryDrafts(ASKING as string, { ws: WS })['task.blocked:question']
  must(
    store.append({ ...ask, payload: { ...ask.payload, message: SECRETS.question } } as EventInput, {
      actor: roleActor('bot'),
    }),
  )
  step(FAILED as string, 1, 'merge', [{ step: 'draft', seat: 2, why: SECRETS.why }])
  claimStep(store, FAILED as string, 'bot')
  const failed = deliveryDrafts(FAILED as string, { ws: WS })['task.failed']
  must(
    store.append({ ...failed, payload: { message: SECRETS.failed } }, { actor: roleActor('bot') }),
  )
  decide({ op: 'rework', step: 'draft', seat: 1, note: SECRETS.note })
  flow('flow.paused', { reason: 'deadline' })
  flow('flow.pause_cleared', { reason: 'deadline' })
  // 提问的那张还要留着，另开一次来结束。
  putFlow(
    store,
    startedDraft(ENDED, WS, { ...flowDef(), name: SECRETS.name }, { ask: SECRETS.ask }),
  )
  putFlow(store, flowEvent('flow.ended', ENDED, { how: 'stopped' }, WS))
  const plain = createdDraft('t-plain', { ws: WS, goal: PLAIN } as never)
  const p = plain.payload as { contract: object }
  must(
    store.append(
      { ...plain, payload: { ...p, contract: { ...p.contract, goal: PLAIN } } } as EventInput,
      { actor: 'user' },
    ),
  )
})
afterAll(() => e.cleanup())

test('列表', async () => {
  const [mine, theirs] = [await owner('/v1/tasks?limit=50'), await unbound('/v1/tasks?limit=50')]
  expect(leaks(JSON.stringify(mine.body))).toContain(DONE as string)
  expect(leaks(JSON.stringify(theirs.body))).toEqual([])
  expect(JSON.stringify(theirs.body)).toContain(PLAIN)
})

test('详情、历史：和没有这张任务逐字节相同', async () => {
  for (const tail of [
    '',
    '?section=summary',
    '?section=events',
    '?section=replies',
    '?section=history',
  ]) {
    const missing = await unbound(`/v1/tasks/t-none${tail}`)
    for (const id of [DONE, ASKING, FAILED] as string[]) {
      const r = await unbound(`/v1/tasks/${id}${tail}`)
      expect([r.status, JSON.stringify(r.body).replaceAll(id, 't-none')]).toEqual([
        missing.status,
        JSON.stringify(missing.body),
      ])
    }
  }
  expect((await owner(`/v1/tasks/${DONE}`)).status).toBe(200)
  expect((await unbound('/v1/tasks/t-plain')).status).toBe(200)
})

test('事件：五种工作流事件和它的任务的事件一条也没有，本人的都有', async () => {
  const read = async (actor: string) => {
    const stream = sseReader(
      await e.app.request('/v1/events?after=0', {
        headers: { Authorization: `Bearer ${testToken}`, ...as(actor) },
      }),
    )
    try {
      let text = ''
      while (!text.includes('"task_id":"t-plain"')) text += `${await stream.next()}\n`
      return text
    } finally {
      await stream.cancel()
    }
  }
  const [mine, theirs] = [await read('user'), await read('claude')]
  const types = ['started', 'decided', 'paused', 'pause_cleared', 'ended'].map((t) => `flow.${t}`)
  expect(types.filter((t) => !mine.includes(t))).toEqual([])
  expect(types.filter((t) => theirs.includes(t))).toEqual([])
  expect(leaks(theirs)).toEqual([])
  expect(theirs).toContain(PLAIN)
})

test('收件箱和日报', async () => {
  expect(await e.reports.fire(e.clock.peek() + 24 * 60 * 60 * 1000)).toBe(true)
  const [mine, theirs] = [await owner('/v1/inbox'), await unbound('/v1/inbox')]
  // 提问的提醒由反应器开，本人看得到。
  expect(e.store.listInboxItems({ task_id: ASKING as string }).length).toBeGreaterThan(0)
  expect(leaks(JSON.stringify(mine.body))).toContain(ASKING as string)
  expect([theirs.status, leaks(JSON.stringify(theirs.body))]).toEqual([200, []])
  // 日报里有它们的，整份不给，也不提示少了一份；事件里同样没有。
  const reports = (r: typeof mine) =>
    (r.body.data.items as { id: string }[]).filter((i) => i.id.startsWith('rpt.')).length
  expect([reports(mine), reports(theirs)]).toEqual([1, 0])
  const events = e.store
    .eventsAfter(0, {}, -1)
    .filter((x) => x.type === 'report.daily' || JSON.stringify(x.payload).includes('"rpt.'))
  expect(events.length).toBeGreaterThan(1)
  expect(events.map((x) => unboundEvent(e.store, x))).toEqual(events.map(() => null))
})
