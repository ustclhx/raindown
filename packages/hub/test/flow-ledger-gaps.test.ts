import { afterEach, describe, expect, test } from 'bun:test'
import {
  DOC_FIELD_MAX_BYTES,
  deliverableVersion,
  openDatabase,
  type Provenance,
  pinnedSpec,
  roleActor,
  withDeliverableDefaults,
} from '@raindown/core'
import { type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import { RETIRED_TABLES } from '../src/ledger/schema.ts'
import {
  claimStep,
  ensureRunsOf,
  finishStep,
  flowEvent,
  putFlow,
  stepDraft,
  submitStep,
} from './flow-ledger-fixtures.ts'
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

/** 工作流放开以后仍要核的（add-flows 3.1、3.3）：模型只有工作流的任务能带、长文的大小、结束前收干净、
 * 必有经手人和只读、不能放回和普通重试、上游没被退回；重做时把上游的外部标记并进来（D2）。 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const specWith = (docs: string[]) => ({
  title: '方案',
  fields: [
    { name: 'output', label: '产出在哪', type: 'text' as const, max_length: 2000 },
    ...docs.map((name) => ({ name, label: '方案', type: 'doc' as const })),
  ],
  checks: [{ checker: 'required_fields', params: { fields: ['output'] } }],
  observation: null,
})
const docSpec = withDeliverableDefaults(pinnedSpec.parse(specWith(['plan'])) as never)
const pinnedDoc = { name: 'general', version: deliverableVersion(docSpec), spec: docSpec }

const over = (draft: EventInput, o: object) =>
  ({ ...draft, payload: { ...(draft.payload as object), ...o } }) as EventInput
const model = { registered: 'model-a' }
const fieldsOf = (doc: string) => [
  { name: 'output', type: 'text', text: 'x' },
  { name: 'plan', type: 'doc', doc },
]
/** 四字节的字正好卡在上限上：8192 个是 32768 字节。 */
const FULL = '𠮷'.repeat(DOC_FIELD_MAX_BYTES / 4)
const RUN_A = `r-${'0'.repeat(15)}1`
const PLACE = { workspace: WS, run_id: RUN_A, step: 'draft' }
const REWORK = { reason: 'flow_rework', assignee: 'aa', round: 2, inputs: [], missing: [] }

/** 说明 → 准备到交之前的一步，返回出问题的那条、写的人、报错里要有的词。 */
const BAD: [string, (store: LedgerStore) => [EventInput, string, string]][] = [
  [
    '不是工作流的任务带模型',
    (store) => {
      const d = deliveryDrafts('t-1')
      must(store.appendMany([d['task.created'], d['task.claimed']], { actor: 'user' }))
      return [over(d['task.submitted'], { model }), 'user', '只有工作流的任务']
    },
  ],
  [
    '固定副本里有两个长文字段',
    () => {
      const spec = { ...docSpec, fields: specWith(['plan', 'more']).fields }
      const two = { ...pinnedDoc, spec }
      return [over(deliveryDrafts('t-1')['task.created'], { deliverable: two }), 'user', '长文']
    },
  ],
  ...(
    [
      ['长文多一个字节', `${FULL}a`],
      ['长文多一个四字节的字，字数没超', `${FULL}𠮷`],
    ] as const
  ).map(([name, doc]): (typeof BAD)[number] => [
    name,
    (store) => {
      docStep(store)
      const { drafts } = submitStep(store, 't-1', { payload: { fields: fieldsOf(doc) } })
      return [drafts[0] as EventInput, 'role:aa', '不能超过 32768 字节']
    },
  ]),
  ...(['done', 'stopped'] as const).map((how): (typeof BAD)[number] => [
    `还有没结束的任务就结束运行（${how}）`,
    (store) => {
      plainStep(store)
      return [ended(how), 'hub', '还有没结束的任务']
    },
  ]),
  [
    '工作流的任务没有指派',
    (store) => {
      const d = plainStep(store, 't-0', 2)
      const { assignee: _gone, ...contract } = (d.payload as { contract: Record<string, unknown> })
        .contract
      return [over(stepDraft('t-1', PLACE), { contract }), 'hub', '指给哪个角色']
    },
  ],
  [
    '工作流的任务不是只读',
    (store) => {
      plainStep(store, 't-0', 2)
      return [over(stepDraft('t-1', PLACE), { readonly: undefined }), 'hub', '必须是只读的']
    },
  ],
  [
    '工作流的任务放回待领',
    (store) => {
      plainStep(store)
      const claim_id = claimStep(store, 't-1')
      const payload = {
        mode: 'release',
        from_claim_id: claim_id,
        previous_claim_id: claim_id,
        previous_claimant: 'role:aa',
        stop_confirmed_claim_id: claim_id,
        to_claim: null,
      }
      return [on('task.handed_off', payload), 'user', '不能放回待领']
    },
  ],
  [
    '工作流的任务普通重试',
    (store) => {
      failed(store)
      return [on('task.requeued', { reason: 'manual' }), 'user', '只能因重做或换人']
    },
  ],
  [
    '工作流的任务由本人退回重做',
    (store) => {
      plainStep(store)
      const submission_id = finishStep(store, 't-1')
      const payload = { reason: 'owner_return', submission_id, return_reason: '短', assignee: 'aa' }
      return [on('task.requeued', payload), 'user', '只能因重做或换人']
    },
  ],
  ...(
    [
      ['重做', REWORK, 'hub'],
      ['换人', { reason: 'flow_backup', assignee: 'bb' }, 'hub'],
      ['普通重试', { reason: 'manual' }, 'user'],
    ] as const
  ).map(([name, payload, actor]): (typeof BAD)[number] => [
    `运行结束以后${name}`,
    (store) => {
      if (name === '重做') {
        plainStep(store)
        finishStep(store, 't-1')
      } else failed(store)
      putFlow(store, ended('stopped'))
      return [on('task.requeued', payload), actor, '已经结束']
    },
  ]),
  [
    '看的上游已经退回',
    (store) => {
      append(store, stepDraft('t-up', { ...PLACE, step: 'merge' }))
      const old = finishStep(store, 't-up')
      append(store, { ...on('task.requeued', REWORK), task_id: 't-up' })
      return [stepDraft('t-1', { ...PLACE, inputs: upstream(old) }), 'hub', '已经退回、作废']
    },
  ],
  [
    '看的上游已经作废',
    (store) => {
      // 要亲自看的才会停在待验收，这时取消就作废。
      const contract = deliveryContractOf({ assignee: 'aa', owner_sign_off: true })
      append(store, stepDraft('t-up', { ...PLACE, step: 'merge', payload: { contract } }))
      claimStep(store, 't-up')
      const { drafts, actors, submission_id } = submitStep(store, 't-up')
      must(store.appendMany(drafts.slice(0, 2), { actor: 'hub', actors: actors.slice(0, 2) }))
      append(store, { type: 'task.cancelled', task_id: 't-up', payload: {} })
      const inputs = upstream(submission_id)
      return [stepDraft('t-1', { ...PLACE, inputs }), 'hub', '已经退回、作废']
    },
  ],
]
const upstream = (submission_id: string) => [
  { step: 'merge', seat: 1, task_id: 't-up', submission_id },
]
const ended = (how: string) => flowEvent('flow.ended', RUN_A, { how }, WS)
const on = (type: string, payload: object) =>
  ({ type, task_id: 't-1', workspace: WS, payload }) as EventInput
function plainStep(store: LedgerStore, id = 't-1', seat = 1) {
  const draft = stepDraft(id, { ...PLACE, seat })
  append(store, draft)
  return draft
}
function failed(store: LedgerStore) {
  plainStep(store)
  claimStep(store, 't-1')
  append(store, deliveryDrafts('t-1')['task.failed'], 'role:aa')
}
function docStep(store: LedgerStore) {
  const step = { workspace: WS, run_id: RUN_A, step: 'draft', payload: { deliverable: pinnedDoc } }
  append(store, stepDraft('t-1', step))
  claimStep(store, 't-1')
}

describe('放开以后仍要核的', () => {
  for (const [name, prepare] of BAD) {
    test(`${name}：写入被拒，同批前面的也不留；账本里已经有了，重建和打开时的重放都拒绝`, async () => {
      const { store, path, cleanup } = await tempLedger()
      cleanups.push(cleanup)
      const [bad, actor, what] = prepare(store)
      const [seq, snapshot] = [store.seq(), store.snapshot()]
      const r = store.appendMany([deliveryDrafts('t-other')['task.created'], bad], {
        actor: 'user',
        actors: ['user', actor],
      })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(JSON.stringify(r.error)).toContain(what)
      expect(store.seq()).toBe(seq)
      expect(store.snapshot()).toEqual(snapshot)

      const db = await openDatabase(path)
      db.prepare(
        'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        '2026-10-24T00:30:00.000Z',
        bad.type,
        WS,
        bad.task_id ?? null,
        actor,
        JSON.stringify(bad.payload),
      )
      const again = store.rebuild()
      expect(again).toMatchObject({ ok: false, error: { code: 'ledger_inconsistent' } })
      if (!again.ok) expect(JSON.stringify(again.error)).toContain(what)
      expect(store.snapshot()).toEqual(snapshot)
      // 有不再用的旧表，打开时就要重放。
      db.exec(`CREATE TABLE ${RETIRED_TABLES[0]} (id TEXT)`)
      db.close()
      store.close()
      const opened = await openLedger(path).then(
        (l) => {
          l.close()
          return '打开了'
        },
        (e: Error) => e.message,
      )
      expect(opened).toContain('账本升级失败')
      expect(opened).toContain(what)
    })
  }

  test('工作流的任务能带模型；长文正好 32768 字节收下，一字不少，重建后一样', async () => {
    const { store, cleanup } = await tempLedger()
    cleanups.push(cleanup)
    docStep(store)
    const { drafts, actors } = submitStep(store, 't-1', {
      payload: { model, fields: fieldsOf(FULL) },
    })
    must(store.appendMany(drafts, { actor: 'hub', actors }))
    expect(store.taskSubmissions('t-1')[0]?.fields).toEqual(fieldsOf(FULL) as never)
    expect(store.flowFacts(RUN_A)?.facts.at(-1)).toMatchObject({ kind: 'submitted', model })
    replays(store)
  })
})

// ---------- 外部来源 ----------

const RUN = `r-${'0'.repeat(15)}7`
let n = 0
const cred = (role: string) =>
  ({ kind: 'automated', id: credId(1), role_id: role, delegate: false }) as const
const external = (via: string): Provenance => ({ external: true, via: [via] })
const append = (store: LedgerStore, e: object, actor = 'hub') => {
  const draft = { workspace: WS, ...e } as EventInput
  ensureRunsOf(store, draft)
  return must(store.append(draft, { actor }))
}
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

  test.each(['建单', '重做'])('缺席的那份报失败时带来外部内容，下一步也带标记：%s', async (how) => {
    const { store, cleanup } = await tempLedger()
    cleanups.push(cleanup)
    const at = { workspace: WS, run_id: RUN, step: 'merge' }
    const clean = [{ step: 'draft', seat: 2, why: '报失败：额度用完' }]
    const missing = [...clean, { step: 'draft', seat: 1, why: '报失败：网页上写着停用' }]
    step(store, 't-clean', 'draft', 2, 'bb')
    claim(store, 't-clean', 'bb')
    append(store, deliveryDrafts('t-clean')['task.failed'], roleActor('bb'))
    step(store, 't-gone', 'draft', 1, 'aa')
    if (how === '重做') {
      append(store, stepDraft('t-merge', { ...at, role: 'cc', missing: clean }))
      finish(store, 't-merge', 'cc')
      expect(markOf(store, 't-merge')).toBeNull()
    }
    claim(store, 't-gone', 'aa')
    const failed = over(deliveryDrafts('t-gone')['task.failed'], {
      provenance: external('role:aa'),
    })
    append(store, failed, roleActor('aa'))
    if (how === '重做')
      append(store, {
        type: 'task.requeued',
        task_id: 't-merge',
        payload: { reason: 'flow_rework', assignee: 'cc', round: 2, inputs: [], missing },
      })
    else append(store, stepDraft('t-merge', { ...at, role: 'cc', missing }))
    // 只并带标记的那一份。
    expect(markOf(store, 't-merge')).toEqual(external('task:t-gone'))
    finish(store, 't-merge', 'cc')
    const last = () => store.flowFacts(RUN)?.facts.at(-1)
    expect(last()).toMatchObject({ kind: 'submitted', task_id: 't-merge', external: true })
    replays(store)
    expect(last()).toMatchObject({ external: true })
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
