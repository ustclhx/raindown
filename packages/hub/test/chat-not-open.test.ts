import { afterEach, expect, test } from 'bun:test'
import { OPEN_ROLE_TOOLS, openDatabase, TASK_REPORT_STATUSES } from '@raindown/core'
import { type EventInput, openLedger } from '../src/index.ts'
import { scrubPayload } from '../src/ledger/scrub.ts'
import { UNOPENED } from '../src/ledger/unopened.ts'
import { WS as DELIVERY_WS, deliveryEnv } from './delivery-fixtures.ts'
import { must, sys, tempLedger } from './ledger-helpers.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/**
 * 还没打开的写法一条都不收（add-conversation 1.1）：写入、重放、打开账本三处同一份名单。对话、点头和补话
 * 账本已经收了（第 2 块），对外的格式由第 7 块接上，这之前接口一样都不收。
 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const id = (p: string) => `${p}-0123456789abcdef`
const thing = { action: 'publish', target: 'demo-app', detail: '构建号 1' }
/** 名单里此刻的每一行各一条反例：入口做好以后从 `UNOPENED` 删掉，这里跟着删。 */
const WRITES: Record<string, EventInput> = Object.fromEntries(
  (['chat', 'flow'] as const).map((source) => [
    `inbox.item_created 的 source: ${source}`,
    {
      type: 'inbox.item_created',
      workspace: 'ws/demo',
      payload: {
        item_id: `${source}.x1`,
        level: 'interrupt',
        source,
        source_ref: 'x1',
        title: '等你',
      },
    } as EventInput,
  ]),
)

test('名单里的每一行都有一条反例', () => {
  expect(UNOPENED.map(([e, p, v]) => `${e} 的 ${p}${v === undefined ? '' : `: ${v}`}`)).toEqual(
    Object.keys(WRITES),
  )
})

test('写入：连同同批的都不写', async () => {
  const { store, cleanup } = await tempLedger()
  cleanups.push(cleanup)
  must(store.append(createdDraft('t-1', { assignee: 'aa' }), { actor: 'user' }))
  const before = store.snapshot()
  for (const [what, draft] of Object.entries(WRITES)) {
    const r = store.appendMany([createdDraft('t-same-batch'), draft], sys)
    expect([what, r.ok, r.ok ? '' : r.error.code]).toEqual([what, false, 'invalid_event'])
    if (!r.ok) expect(r.error.message).toContain(what)
  }
  expect(store.latestEvent()?.seq).toBe(1)
  expect(store.snapshot()).toEqual(before)
})

test('账本里已经有了：打不开、也重建不了，说清该换回哪个版本', async () => {
  await Promise.all(
    Object.entries(WRITES).map(async ([what, draft]) => {
      const { store, path, cleanup } = await tempLedger()
      cleanups.push(cleanup)
      must(store.append(createdDraft('t-1', { assignee: 'aa' }), { actor: 'user' }))
      const db = await openDatabase(path)
      db.prepare(
        'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        '2026-12-28T00:00:00.000Z',
        draft.type,
        'ws/demo',
        draft.task_id ?? null,
        'hub',
        JSON.stringify(draft.payload),
      )
      db.close()
      const rebuilt = store.rebuild()
      expect([what, rebuilt.ok]).toEqual([what, false])
      if (!rebuilt.ok) expect(rebuilt.error.message).toContain(what)
      store.close()
      const opened = await openLedger(path).then(
        (l) => {
          l.close()
          return '打开了'
        },
        (e: Error) => e.message,
      )
      expect(opened).toContain(what)
      expect(opened).toContain('请换回')
    }),
  )
}, 30_000)

test('新的自由文字：密钥去掉，长度按字数截', () => {
  const key = ['ghp', 'A1b2'.repeat(9)].join('_')
  const clean = (type: string, payload: object) =>
    JSON.stringify(scrubPayload(type as never, payload, (s) => s))
  const words = (n: number) => '🙂'.repeat(n)
  for (const [type, make] of [
    ['task.noted', (text: string) => ({ text })],
    ['task.blocked', (detail: string) => ({ reason: 'approval', approval: { ...thing, detail } })],
    ['task.unblocked', (note: string) => ({ approval: { decision: 'agreed', note } })],
    ['task.submitted', (detail: string) => ({ did: [{ ...thing, detail }] })],
  ] as const) {
    expect(clean(type, make(`密钥 ${key}`))).not.toContain(key)
    expect(clean(type, make(words(500)))).toContain(words(500))
  }
})

test('对外的接口：新的状态、字段一样都不收，任务和账本都没变', async () => {
  const e = await deliveryEnv({ roles: true })
  cleanups.push(e.cleanup)
  const bot = (path: string, body: object) => e.roleCall(2, 'POST', path, body as never)
  const { body } = await e.post('/v1/delivery-tasks', {
    goal: '整理反馈',
    workspace: DELIVERY_WS,
    assignee: 'bot',
  })
  const path = `/v1/tasks/${body.data.task.id}`
  const claim_id = (await bot(`${path}/claim`, {})).body.data.claim.claim_id
  const seq = e.store.latestEvent()?.seq
  const ready = { claim_id, status: 'ready', summary: '好了', fields: { output: '见文档' } }
  for (const bad of [
    { ...ready, did: [] },
    { ...ready, seen_note: id('n') },
    { ...ready, status: 'approval', did: [thing], idempotency_key: 'k' },
    { claim_id, status: 'reply', summary: '好' },
    { claim_id, status: 'start', summary: '好' },
    { claim_id, status: 'route', summary: '好', actions: [] },
  ]) {
    const r = await bot(`${path}/report`, bad)
    expect([bad, r.status]).toEqual([bad, 400])
  }
  expect((await bot('/v1/tasks/claim-next', { seen: `${id('h')}:1` })).status).toBe(400)
  expect(e.store.latestEvent()?.seq).toBe(seq)
  expect(TASK_REPORT_STATUSES).toContain('approval')
  expect(Object.keys(OPEN_ROLE_TOOLS)).toHaveLength(4)
})
