import { afterEach, describe, expect, test } from 'bun:test'
import {
  deliverableVersion,
  openDatabase,
  type Provenance,
  pinnedSpec,
  roleActor,
  withDeliverableDefaults,
} from '@raindown/core'
import { type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import {
  claimIdOf,
  deliveryContractOf,
  deliveryDrafts,
  must,
  pinnedPlain,
  submissionIdOf,
  tempLedger,
  WS,
} from './ledger-helpers.ts'
import { credId } from './roles-fixtures.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/** 账本不提前收下工作流的新写法（add-flows 1.2–1.4），重做时把上游的外部标记并进来（D2）。 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const docSpec = withDeliverableDefaults(
  pinnedSpec.parse({
    title: '方案',
    fields: [
      { name: 'output', label: '产出在哪', type: 'text' },
      { name: 'plan', label: '方案', type: 'doc' },
    ],
    checks: [{ checker: 'human_confirm', params: {} }],
    observation: null,
  }) as never,
)
const pinnedDoc = { name: 'general', version: deliverableVersion(docSpec), spec: docSpec }

const d = deliveryDrafts('t-1')
const over = (draft: EventInput, o: object) =>
  ({ ...draft, payload: { ...(draft.payload as object), ...o } }) as EventInput
/** 说明 → 出问题的那条、它前面要先有的、报错里要有的词。 */
const EARLY: [string, EventInput, EventInput[], string][] = [
  [
    '提交里的模型',
    over(d['task.submitted'], { model: { registered: 'model-a' } }),
    [d['task.created'], d['task.claimed']],
    'task.submitted 的 model',
  ],
  [
    '固定副本里的长文字段',
    over(d['task.created'], { deliverable: pinnedDoc }),
    [],
    'task.created 的 deliverable.spec.fields.*.type: doc',
  ],
  [
    '结果单里的长文',
    over(d['task.submitted'], {
      fields: [
        { name: 'output', type: 'text', text: 'x' },
        { name: 'plan', type: 'doc', doc: '长'.repeat(11_000) },
      ],
    }),
    [d['task.created'], d['task.claimed']],
    'task.submitted 的 fields.*.type: doc',
  ],
]

describe('现在还不收的写法', () => {
  for (const [name, bad, before, what] of EARLY) {
    test(`${name}：写入被拒，同批前面的也不留`, async () => {
      const { store, cleanup } = await tempLedger()
      cleanups.push(cleanup)
      const [seq, snapshot] = [store.seq(), store.snapshot()]
      const r = store.appendMany([...before, bad], { actor: 'user' })
      expect(r).toMatchObject({ ok: false, error: { code: 'invalid_event' } })
      if (!r.ok) expect(r.error.message).toContain(what)
      expect(store.seq()).toBe(seq)
      expect(store.snapshot()).toEqual(snapshot)
    })

    test(`${name}：账本里已经有了，重建和打开都拒绝`, async () => {
      const { store, path, cleanup } = await tempLedger()
      cleanups.push(cleanup)
      for (const e of before) must(store.append(e, { actor: 'user' }))
      const snapshot = store.snapshot()
      const db = await openDatabase(path)
      db.prepare(
        'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('2026-12-27T00:00:00.000Z', bad.type, WS, 't-1', 'user', JSON.stringify(bad.payload))
      db.close()
      const r = store.rebuild()
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.message).toContain(what)
      expect(store.snapshot()).toEqual(snapshot)
      const opened = await openLedger(path).then(
        (l) => {
          l.close()
          return '打开了'
        },
        (e: Error) => e.message,
      )
      expect(opened).toContain(what)
      expect(opened).toContain('请换回')
    })
  }
})

// ---------- 外部来源 ----------

const RUN = `r-${'0'.repeat(15)}7`
let n = 0
const cred = (role: string) =>
  ({ kind: 'automated', id: credId(1), role_id: role, delegate: false }) as const
const external = (via: string): Provenance => ({ external: true, via: [via] })
const append = (store: LedgerStore, e: object, actor = 'hub') =>
  must(store.append({ workspace: WS, ...e } as EventInput, { actor }))
const markOf = (store: LedgerStore, id: string) => store.taskObservation(id)?.external ?? null

function step(store: LedgerStore, id: string, at: string, seat: number, role: string) {
  append(store, {
    type: 'task.created',
    task_id: id,
    payload: {
      ...(createdDraft(id).payload as object),
      contract: deliveryContractOf({ assignee: role, owner_sign_off: false }),
      deliverable: pinnedPlain,
      readonly: true,
      basis: { kind: 'flow', run_id: RUN, step: at, seat, round: 1, inputs: [], missing: [] },
    },
  })
}
function claim(store: LedgerStore, id: string, role: string) {
  const claim_id = claimIdOf(++n)
  append(
    store,
    {
      type: 'task.claimed',
      task_id: id,
      payload: {
        claim_id,
        claimant: roleActor(role),
        credential: cred(role),
        due_at: new Date(Date.parse(store.latestEvent()?.ts ?? '') + 3_600_000).toISOString(),
      },
    },
    roleActor(role),
  )
  return claim_id
}
/** 交齐、自动完成（同一批），返回这一份的编号。`mark` 是交的那条带的标记。 */
function submit(
  store: LedgerStore,
  id: string,
  role: string,
  claim_id: string,
  mark?: Provenance,
  resumed = false,
) {
  const submission_id = submissionIdOf(++n)
  const drafts = deliveryDrafts(id, { claim: claim_id, submission: submission_id })
  must(
    store.appendMany(
      [
        ...(resumed ? [{ ...drafts['task.unblocked'], payload: { resumed: true } }] : []),
        over(drafts['task.submitted'], {
          credential: cred(role),
          deliverable_version: pinnedPlain.version,
          submit_key: `d:${n.toString(16).padStart(64, '0')}`,
          ...(mark === undefined ? {} : { provenance: mark }),
        }),
        over(drafts['task.checked'], {
          results: [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }],
        }),
        { type: 'task.auto_accepted', task_id: id, workspace: WS, payload: { submission_id } },
      ] as EventInput[],
      {
        actor: 'hub',
        actors: [...(resumed ? [roleActor(role)] : []), roleActor(role), 'hub', 'hub'],
      },
    ),
  )
  return submission_id
}
const finish = (store: LedgerStore, id: string, role: string, mark?: Provenance) =>
  submit(store, id, role, claim(store, id, role), mark)
const input = (at: string, task_id: string, submission_id: string) => ({
  step: at,
  seat: 1,
  task_id,
  submission_id,
})
const rework = (store: LedgerStore, id: string, role: string, round: number, inputs: object[]) =>
  append(store, {
    type: 'task.requeued',
    task_id: id,
    payload: { reason: 'flow_rework', assignee: role, round, inputs, missing: [] },
  })
/** 从头重放一遍，投影要一样。 */
const replays = (store: LedgerStore) => {
  const before = store.snapshot()
  must(store.rebuild())
  expect(store.snapshot()).toEqual(before)
}

describe('重做时的外部标记', () => {
  test('先干净、重做的上游后来带了外部内容：并进这张，只增不减，再往下传，换人不洗掉', async () => {
    const { store, cleanup } = await tempLedger()
    cleanups.push(cleanup)
    step(store, 't-draft', 'draft', 1, 'aa')
    const first = finish(store, 't-draft', 'aa')
    step(store, 't-merge', 'merge', 1, 'bb')
    finish(store, 't-merge', 'bb')
    step(store, 't-last', 'last', 1, 'cc')
    finish(store, 't-last', 'cc')
    // 上游都干净：不带。
    rework(store, 't-merge', 'bb', 2, [input('draft', 't-draft', first)])
    expect(markOf(store, 't-merge')).toBeNull()
    finish(store, 't-merge', 'bb')

    rework(store, 't-draft', 'aa', 2, [])
    const second = finish(store, 't-draft', 'aa', external('role:aa'))
    rework(store, 't-merge', 'bb', 3, [input('draft', 't-draft', second)])
    expect(markOf(store, 't-merge')).toEqual(external('task:t-draft'))

    // 换人：先报失败，换给 dd；标记还在。
    claim(store, 't-merge', 'bb')
    append(store, deliveryDrafts('t-merge')['task.failed'], roleActor('bb'))
    append(store, {
      type: 'task.requeued',
      task_id: 't-merge',
      payload: { reason: 'flow_backup', assignee: 'dd' },
    })
    expect(markOf(store, 't-merge')).toEqual(external('task:t-draft'))
    const merged = finish(store, 't-merge', 'dd')
    rework(store, 't-last', 'cc', 2, [input('merge', 't-merge', merged)])
    expect(markOf(store, 't-last')).toEqual(external('task:t-merge'))

    // 之后上游换成干净的，也不减。
    finish(store, 't-last', 'cc')
    rework(store, 't-last', 'cc', 3, [])
    expect(markOf(store, 't-last')).toEqual(external('task:t-merge'))
    replays(store)
  })

  test('提意见的那份带外部内容，连同提问时带来的，也并进来', async () => {
    const { store, cleanup } = await tempLedger()
    cleanups.push(cleanup)
    step(store, 't-merge', 'merge', 1, 'aa')
    finish(store, 't-merge', 'aa')
    step(store, 't-review', 'review', 1, 'bb')
    const claim_id = claim(store, 't-review', 'bb')
    const drafts = deliveryDrafts('t-review', { claim: claim_id })
    append(
      store,
      over(drafts['task.blocked:question'], { provenance: external('role:bb') }),
      roleActor('bb'),
    )
    // 提问时带来的已经算在复核这张任务上，它之后交的就带着。
    expect(markOf(store, 't-review')).toEqual(external('role:bb'))
    // 还没交就在：换人要看它，重建后也一样。
    replays(store)
    expect(markOf(store, 't-review')).toEqual(external('role:bb'))
    const submission_id = submit(store, 't-review', 'bb', claim_id, undefined, true)
    rework(store, 't-merge', 'aa', 2, [input('review', 't-review', submission_id)])
    expect(markOf(store, 't-merge')).toEqual(external('task:t-review'))
    replays(store)
  })
})
