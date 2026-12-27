import { afterEach, expect, test } from 'bun:test'
import { OPEN_ROLE_TOOLS, openDatabase, TASK_REPORT_STATUSES } from '@raindown/core'
import { type EventInput, openLedger } from '../src/index.ts'
import { scrubPayload } from '../src/ledger/scrub.ts'
import { UNOPENED } from '../src/ledger/unopened.ts'
import { WS as DELIVERY_WS, deliveryEnv } from './delivery-fixtures.ts'
import { must, pinnedPlain, sys, tempLedger } from './ledger-helpers.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/**
 * 对话、点头和补话先只认得格式，一条都不收（add-conversation 1.1）：写入、重放、打开账本三处同一份名单。
 * 第 2 块做好投影和校验以后，从 `UNOPENED` 删掉对应的行，这里跟着删；对外的格式由第 7 块接上。
 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const id = (p: string) => `${p}-0123456789abcdef`
const thing = { action: 'publish', target: 'demo-app', detail: '构建号 1' }
const report = { key: `k:${'a'.repeat(64)}`, digest: 'b'.repeat(64) }
const credential = { id: 'tok_0123456789ab', role_id: 'aa', kind: 'automated', delegate: false }
const turn = { chat_id: id('h'), turn_id: id('q') }
const chat = (type: string, payload: object) =>
  ({ type, workspace: 'ws/demo', payload }) as unknown as EventInput
const task = (type: string, payload: object) =>
  ({ type, workspace: 'ws/demo', task_id: 't-1', payload }) as unknown as EventInput
const created = (more: (payload: { contract: object; deliverable: object }) => object) => {
  const draft = createdDraft('t-new', { assignee: 'aa' })
  return { ...draft, payload: more(draft.payload as never) } as unknown as EventInput
}
const submitted = {
  claim_id: id('c'),
  submission_id: id('s'),
  submit_key: `k:${'a'.repeat(64)}`,
  digest: 'b'.repeat(64),
  summary: '好了',
  fields: [],
  deliverable_version: pinnedPlain.version,
  credential,
  on_behalf_of: null,
}

const WRITES: Record<string, EventInput> = {
  'chat.sent 的 chat_id': chat('chat.sent', {
    ...turn,
    to: 'aa',
    msgs: [1],
    refs: [],
    key: report.key,
  }),
  'chat.claimed 的 chat_id': chat('chat.claimed', {
    ...turn,
    claim_id: id('c'),
    role: 'aa',
    credential,
    due_at: '2026-12-28T00:10:00.000Z',
    entry: false,
  }),
  'chat.ended 的 chat_id': chat('chat.ended', { ...turn, how: 'stopped' }),
  'chat.deleted 的 chat_id': chat('chat.deleted', { chat_id: id('h') }),
  'task.noted 的 note_id': task('task.noted', { note_id: id('n'), text: '补一句' }),
  'task.approval_closed 的 approval_ids': task('task.approval_closed', { approval_ids: [id('a')] }),
  'task.blocked 的 reason: approval': task('task.blocked', {
    reason: 'approval',
    message: '等你点头',
    approval: { approval_id: id('a'), ...thing },
    report,
  }),
  'task.unblocked 的 approval': task('task.unblocked', {
    approval: { approval_id: id('a'), decision: 'agreed' },
  }),
  'task.submitted 的 did': task('task.submitted', { ...submitted, did: [] }),
  'task.submitted 的 seen_note': task('task.submitted', { ...submitted, seen_note: id('n') }),
  'task.cancelled 的 basis': task('task.cancelled', { basis: { chat_id: id('h'), msgs: [1] } }),
  'task.created 的 contract.title': created((p) => ({
    ...p,
    contract: { ...p.contract, title: '整理' },
  })),
  'task.created 的 deliverable.spec.acts': created((p) => ({
    ...p,
    deliverable: {
      ...p.deliverable,
      spec: { ...(p.deliverable as { spec: object }).spec, acts: ['publish'] },
    },
  })),
}

test('名单里本变更的每一行都有一条反例', () => {
  // 工作流的几行（add-flows）各有自己的反例。
  const flows = (event: string, path: string, value?: string) =>
    event.startsWith('flow.') || path === 'model' || value === 'doc'
  const mine = UNOPENED.filter(
    ([event, path, value]) => event !== 'inbox.item_created' && !flows(event, path, value),
  )
  expect(mine.map(([e, p, v]) => `${e} 的 ${p}${v === undefined ? '' : `: ${v}`}`)).toEqual(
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
