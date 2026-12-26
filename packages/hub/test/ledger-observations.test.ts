import { afterEach, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDeliveryTaskRequest,
  deliverableVersion,
  openDatabase,
  reviewGroup,
  scheduleGroup,
  subjectKey,
  triageGroup,
  UNAVAILABLE_KNOWLEDGE,
  withDeliverableDefaults,
} from '@raindown/core'
import { VALID_PAYLOADS } from '../../core/test/fixtures/observation-events.ts'
import { createDeliveryService } from '../src/delivery/service.ts'
import { type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import {
  claimIdOf,
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  must,
  pinnedGeneral,
  platformAnswerOf,
  stepClock,
  submissionIdOf,
  tempLedger,
  WS,
} from './ledger-helpers.ts'

/**
 * 监测与分诊的账本（add-observations-and-triage 1B.1、1B.2；task-ledger 规格）：11 种新事件的写入者与引用、
 * 同批配对只在写入收口核对、重放只验此前的固定事实、取证的编号与作废、签收的取证确认、审查自动结束、
 * 叫醒计划放宽的那一处、三张新投影可重建、旧数据目录升级两张约束改过的表。
 * 生产入口按 D21 分节开放，这里直接写合法事件（夹具）。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})
async function ledger() {
  const t = await tempLedger()
  cleanups.push(t.cleanup)
  return t
}

const user = { actor: 'user' }
const hub = { actor: 'hub' }
const codeOf = (r: { ok: boolean; error?: { code: string } }) =>
  r.ok ? null : (r.error?.code ?? 'unknown')

/** 断言这次写入被拒绝、账本序号不变；返回错误码。 */
function rejected(store: LedgerStore, write: () => { ok: boolean; error?: { code: string } }) {
  const seq = store.seq()
  const before = store.snapshot()
  const r = write()
  expect(r.ok).toBe(false)
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
  return codeOf(r)
}

const COND = '0123456789abcdef'
const COND2 = 'fedcba9876543210'
const LIB = '0123456789abcdef'
const AT = '2026-12-21T08:00:00.000Z'
const DAY = '2026-12-21'
const TRIAGE_ROLE = 'triage-bot'
const RULE = 'site-down'
const KEY = { role: TRIAGE_ROLE, rule: RULE, cond: COND, subject_key: subjectKey('home') }
const HEX64 = 'a'.repeat(64)

// ---------- 夹具：事件草稿 ----------

function triageCreated(id: string, cond = COND, over: Record<string, unknown> = {}): EventInput {
  return {
    type: 'task.created',
    task_id: id,
    workspace: WS,
    payload: {
      contract: deliveryContractOf({ assignee: TRIAGE_ROLE }),
      deliverable: pinnedGeneral,
      knowledge: UNAVAILABLE_KNOWLEDGE,
      readonly: true,
      automation: {
        role: TRIAGE_ROLE,
        rule: RULE,
        open: 'triage',
        group: triageGroup(TRIAGE_ROLE, RULE, cond),
        cond,
      },
      ...over,
    },
  } as EventInput
}
const samples = (from: number) => ({ lib: LIB, rows: [from, from + 1, from + 2], total: 3 })
function crossed(outcome: 'opened' | 'attached', task: string, key = KEY): EventInput {
  return {
    type: 'observation.crossed',
    workspace: WS,
    payload: {
      key,
      source: 'site',
      workspace: WS,
      outcome,
      task,
      n: 3,
      samples: samples(1),
      bound: { received_at: AT, lib: LIB, row: 3 },
      observed_at: AT,
      day: DAY,
    },
  } as EventInput
}
function recovered(crossed_seq: number, task?: string): EventInput {
  return {
    type: 'observation.recovered',
    workspace: WS,
    payload: {
      key: KEY,
      crossed_seq,
      samples: samples(4),
      bound: { received_at: AT, lib: LIB, row: 6 },
      observed_at: AT,
      day: DAY,
      ...(task === undefined ? {} : { task }),
    },
  } as EventInput
}
const observed = (task: string, kind: 'crossed' | 'recovered', ref_seq: number): EventInput =>
  ({
    type: 'task.observed',
    task_id: task,
    workspace: WS,
    payload: { task, kind, ref_seq },
  }) as EventInput

/** 分诊任务与开它的越线同批写入，返回越线的序号。 */
function openTriage(store: LedgerStore, id: string): number {
  const [, c] = must(store.appendMany([triageCreated(id), crossed('opened', id)], hub))
  return (c as { seq: number }).seq
}

// 审查：原任务 O 交了结果单，自动化开审查任务 R。
const REVIEWER = 'reviewer'
function reviewCreated(id: string, of: string, sub: string, rule = 'audit') {
  return {
    type: 'task.created',
    task_id: id,
    workspace: WS,
    payload: {
      contract: deliveryContractOf({ assignee: REVIEWER, context: [`task:${of}`] }),
      deliverable: pinnedGeneral,
      knowledge: UNAVAILABLE_KNOWLEDGE,
      readonly: true,
      automation: {
        role: REVIEWER,
        rule,
        open: 'review',
        group: reviewGroup(REVIEWER, rule, of, sub),
        cond: COND,
      },
      review_of: { task: of, submission_id: sub },
    },
  } as EventInput
}
const firedReview = (task: string, of: string, sub: string, rule = 'audit'): EventInput =>
  ({
    type: 'automation.fired',
    workspace: WS,
    payload: {
      role: REVIEWER,
      rule,
      day: DAY,
      trigger: 'delivered',
      target: { task: of, submission_id: sub },
      outcome: 'opened',
      task,
    },
  }) as EventInput

/** 本人领取并交一份结果单（提交与检查同批），n 区分领取与提交编号。 */
function submit(store: LedgerStore, id: string, n: number, claim = true) {
  const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n) })
  if (claim) must(store.append(d['task.claimed'], user))
  must(
    store.appendMany([d['task.submitted'], d['task.checked']], {
      ...user,
      actors: ['user', 'hub'],
    }),
  )
  return d
}
function claimOnly(store: LedgerStore, id: string, n: number) {
  const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n) })
  must(store.append(d['task.claimed'], user))
  return d
}
/** 审查任务 R 交了就结束：提交、检查、自动结束同批。 */
function reviewSubmitted(n: number, id: string) {
  const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n) })
  const closed = {
    type: 'task.auto_closed',
    task_id: id,
    workspace: WS,
    payload: { task: id, reason: 'review_submitted', submission_id: submissionIdOf(n) },
  } as EventInput
  return { d, closed }
}
const superseded = (id: string, by: string, bySub: string): EventInput =>
  ({
    type: 'task.auto_closed',
    task_id: id,
    workspace: WS,
    payload: { task: id, reason: 'superseded', by_task: by, by_submission: bySub },
  }) as EventInput

/** 建原任务 O 并交 s(n)，开审查 R，返回 R 的编号。 */
function withReview(store: LedgerStore, o: string, n: number, r: string) {
  createDelivery(store, o)
  submit(store, o, n)
  must(
    store.appendMany(
      [reviewCreated(r, o, submissionIdOf(n)), firedReview(r, o, submissionIdOf(n))],
      hub,
    ),
  )
}

// 建议
const SG = 'sg-0123456789ab'
const SG2 = 'sg-0123456789ac'
function suggestionCreated(id: string, replaces?: string): EventInput {
  return {
    type: 'suggestion.created',
    workspace: WS,
    payload: {
      id,
      workspace: WS,
      by: TRIAGE_ROLE,
      kind: 'task',
      task: { goal: '复核状态', deliverable: 'general' },
      why: '连续失败',
      touches: ['config'],
      target: '站点配置',
      digest: HEX64,
      ...(replaces === undefined ? {} : { replaces }),
    },
  } as EventInput
}
const roleActor = { actor: `role:${TRIAGE_ROLE}` }
function approvedTask(id: string, sg: string): EventInput[] {
  return [
    {
      type: 'task.created',
      task_id: id,
      workspace: WS,
      payload: {
        contract: deliveryContractOf(),
        deliverable: pinnedGeneral,
        knowledge: UNAVAILABLE_KNOWLEDGE,
        suggestion: { id: sg, fingerprint: HEX64 },
      },
    } as EventInput,
    {
      type: 'suggestion.approved',
      workspace: WS,
      payload: { id: sg, fingerprint: HEX64, effect: { kind: 'task', task: id, readonly: false } },
    } as EventInput,
  ]
}

// 日报
const dailyFixture = VALID_PAYLOADS.find((f) => f.type === 'report.daily')?.payload as Record<
  string,
  unknown
>
function daily(date: string, attention: boolean): EventInput {
  return {
    type: 'report.daily',
    payload: {
      ...dailyFixture,
      date,
      ...(attention
        ? {}
        : { attention: false, attention_reasons: [], insufficient: false, sources: [] }),
    },
  } as unknown as EventInput
}
const dailyItem = (date: string): EventInput =>
  ({
    type: 'inbox.item_created',
    payload: {
      item_id: `rpt.${date}`,
      level: 'digest',
      source: 'digest',
      source_ref: date,
      title: `日报 ${date}`,
    },
  }) as unknown as EventInput

// 中枢取证：约定里有一项 hub_probe。
const probeSpec = withDeliverableDefaults({
  title: '站点修复',
  fields: [{ name: 'output', label: '说明', type: 'text', max_length: 2000 }],
  checks: [
    { checker: 'required_fields', params: { fields: ['output'] } },
    { checker: 'hub_probe', params: { source: 'site' } },
  ],
  observation: null,
})
const pinnedProbe = { name: 'site-fix', version: deliverableVersion(probeSpec), spec: probeSpec }
const SNAPSHOT = { id: 'site', workspace: WS, origin: 'internal', criteria: HEX64 }
function probeTask(
  store: LedgerStore,
  id: string,
  n: number,
  contract: Record<string, unknown> = {},
) {
  must(
    store.append(
      {
        type: 'task.created',
        task_id: id,
        workspace: WS,
        payload: {
          contract: deliveryContractOf({ deliverable: 'site-fix', ...contract }),
          deliverable: pinnedProbe,
          knowledge: UNAVAILABLE_KNOWLEDGE,
          probe_snapshot: SNAPSHOT,
        },
      } as EventInput,
      user,
    ),
  )
  const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n) })
  must(store.append(d['task.claimed'], user))
  const sub = submissionIdOf(n)
  must(
    store.appendMany(
      [
        {
          ...d['task.submitted'],
          payload: {
            ...d['task.submitted'].payload,
            fields: [{ name: 'output', type: 'text', text: '修好了' }],
            deliverable_version: pinnedProbe.version,
          },
        },
        {
          ...d['task.checked'],
          payload: {
            submission_id: sub,
            results: [
              { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
              { index: 1, checker: 'hub_probe', phase: 'review', outcome: 'pending' },
            ],
          },
        },
      ] as EventInput[],
      { ...user, actors: ['user', 'hub'] },
    ),
  )
  return sub
}
const evidence = (id: string, sub: string, payload: Record<string, unknown>): EventInput =>
  ({
    type: 'task.evidence_checked',
    task_id: id,
    workspace: WS,
    payload: { task: id, submission_id: sub, ...payload },
  }) as EventInput
const started = (id: string, sub: string, attempt: number) =>
  evidence(id, sub, { attempt, phase: 'started', trigger: 'manual', source: SNAPSHOT })
const finished = (id: string, sub: string, attempt: number, outcome = 'fail', code = 'http_503') =>
  evidence(id, sub, { attempt, phase: 'finished', outcome, code, duration_ms: 10 })
const hubStarted: EventInput = {
  type: 'hub.started',
  payload: { version: '0.0.0', pid: 1, runtime: 'bun', port: 7000 },
} as EventInput
const accepted = (id: string, sub: string, ack?: { attempt: number; outcome: string }) =>
  ({
    type: 'task.accepted',
    task_id: id,
    workspace: WS,
    payload: { submission_id: sub, self_confirmed: true, ...(ack ? { evidence_ack: ack } : {}) },
  }) as EventInput
const evidenceOf = (store: LedgerStore, id: string) =>
  (store.snapshot().tasks as { id: string; evidence: string | null }[]).find((t) => t.id === id)
    ?.evidence

// ---------- 场景 ----------

describe('不合规的观察事件', () => {
  test('角色写越线、已越线再越线、没越线就恢复、opened 指向普通任务、同日第二份日报、单独一条 opened、接入密钥写事件', async () => {
    const { store } = await ledger()
    expect(
      rejected(store, () =>
        store.appendMany([triageCreated('t_a'), crossed('opened', 't_a')], {
          ...hub,
          actors: ['hub', `role:${TRIAGE_ROLE}`],
        }),
      ),
    ).toBe('actor_mismatch')
    expect(rejected(store, () => store.append(recovered(1), hub))).toBe('invalid_event')
    const c = openTriage(store, 't_a')
    // 已越线：再写一次越线（带观察）被拒。
    expect(
      rejected(store, () =>
        store.appendMany(
          [crossed('attached', 't_a'), observed('t_a', 'crossed', store.seq() + 1)],
          hub,
        ),
      ),
    ).toBe('invalid_event')
    // 恢复（不带任务），状态回到正常；单独写一条 opened 指向已经开过的任务、同批没有建单：被拒。
    must(store.append(recovered(c), hub))
    expect(rejected(store, () => store.append(crossed('opened', 't_a'), hub))).toBe('invalid_event')
    createDelivery(store, 't_plain')
    expect(rejected(store, () => store.appendMany([crossed('opened', 't_plain')], hub))).toBe(
      'invalid_event',
    )
    must(store.append(daily('2026-12-20', false), hub))
    expect(rejected(store, () => store.append(daily('2026-12-20', false), hub))).toBe(
      'invalid_event',
    )
    // 接入密钥身份不能写任何账本事件。
    expect(
      rejected(store, () =>
        store.append(daily('2026-12-21', false), { actor: 'key:tok_00000000beef' }),
      ),
    ).not.toBeNull()
  })
})

describe('伪造的配对：整批回滚', () => {
  test('自动建单单独入账；attached 没有观察；观察指向不同分组；普通任务带 review_of', async () => {
    const { store } = await ledger()
    expect(rejected(store, () => store.append(triageCreated('t_a'), hub))).toBe('invalid_event')
    const c = openTriage(store, 't_a')
    must(
      store.appendMany([recovered(c, 't_a'), observed('t_a', 'recovered', store.seq() + 1)], hub),
    )
    expect(rejected(store, () => store.append(crossed('attached', 't_a'), hub))).toBe(
      'invalid_event',
    )
    // 另一个条件的分诊任务：越线的状态键与它的分组不同。
    must(
      store.appendMany(
        [triageCreated('t_b', COND2), crossed('opened', 't_b', { ...KEY, cond: COND2 })],
        hub,
      ),
    )
    expect(
      rejected(store, () =>
        store.appendMany(
          [crossed('attached', 't_b'), observed('t_b', 'crossed', store.seq() + 1)],
          hub,
        ),
      ),
    ).toBe('invalid_event')
    // 观察事件指向别的任务的越线。
    expect(
      rejected(store, () =>
        store.appendMany(
          [crossed('attached', 't_a'), observed('t_b', 'crossed', store.seq() + 1)],
          hub,
        ),
      ),
    ).toBe('invalid_event')
    // 普通任务（不带 automation）冒用 review_of。
    createDelivery(store, 't_o')
    submit(store, 't_o', 1)
    const plain = reviewCreated('t_fake', 't_o', submissionIdOf(1))
    const { automation: _a, ...noAuto } = plain.payload as Record<string, unknown>
    expect(
      rejected(store, () => store.append({ ...plain, payload: noAuto } as EventInput, hub)),
    ).toBe('invalid_event')
    expect(
      rejected(store, () => store.append({ ...plain, payload: noAuto } as EventInput, user)),
    ).toBe('actor_mismatch')
  })

  test('被取代：by_task 不是审查对象、by_submission 不是新提交、两张没结束的旧审查只取代一张', async () => {
    const { store } = await ledger()
    withReview(store, 't_o', 1, 't_r1')
    must(
      store.appendMany(
        [
          reviewCreated('t_r2', 't_o', submissionIdOf(1), 'second-audit'),
          firedReview('t_r2', 't_o', submissionIdOf(1), 'second-audit'),
        ],
        hub,
      ),
    )
    claimOnly(store, 't_r1', 11)
    createDelivery(store, 't_x')
    submit(store, 't_x', 5)
    // O 退回后交第二份结果单 s2。
    must(
      store.append(deliveryDrafts('t_o', { submission: submissionIdOf(1) })['task.returned'], user),
    )
    const d2 = deliveryDrafts('t_o', {
      claim: claimIdOf(1),
      submission: submissionIdOf(2),
      key: 'ef',
    })
    const resubmit = (extra: EventInput[]) =>
      store.appendMany([d2['task.submitted'], d2['task.checked'], ...extra], {
        ...user,
        actors: ['user', 'hub', ...extra.map(() => 'hub')],
      })
    // 没有取代任何旧审查：缺配对。
    expect(rejected(store, () => resubmit([]))).toBe('invalid_event')
    // 只取代一张。
    expect(rejected(store, () => resubmit([superseded('t_r1', 't_o', submissionIdOf(2))]))).toBe(
      'invalid_event',
    )
    // by_task 不是审查对象。
    expect(
      rejected(store, () =>
        resubmit([
          superseded('t_r1', 't_x', submissionIdOf(5)),
          superseded('t_r2', 't_o', submissionIdOf(2)),
        ]),
      ),
    ).toBe('invalid_event')
    // by_submission 是被审的那份、不是这批的新提交。
    expect(
      rejected(store, () =>
        resubmit([
          superseded('t_r1', 't_o', submissionIdOf(1)),
          superseded('t_r2', 't_o', submissionIdOf(2)),
        ]),
      ),
    ).toBe('invalid_event')
    // 正向：两张都取代。领取还有效的那张领取结束原因为 superseded。
    must(
      resubmit([
        superseded('t_r1', 't_o', submissionIdOf(2)),
        superseded('t_r2', 't_o', submissionIdOf(2)),
      ]),
    )
    expect(store.getTask('t_r1')?.status).toBe('cancelled')
    expect(store.getTask('t_r2')?.status).toBe('cancelled')
    const claims = store.snapshot().task_claims as { claim_id: string; end_reason: string | null }[]
    expect(claims.find((c) => c.claim_id === claimIdOf(11))?.end_reason).toBe('superseded')
  })

  test('未知的建议种类不能写进账本', async () => {
    const { store } = await ledger()
    const event = suggestionCreated(SG)
    const unknown = {
      ...event,
      payload: { ...event.payload, kind: 'unknown' },
    } as unknown as EventInput
    expect(rejected(store, () => store.append(unknown, roleActor))).toBe('invalid_event')
    must(store.append(event, roleActor))
  })

  test('反方向：按建议建的任务没写批准、批准没有建单、需要提醒的日报没有收件箱条目、取代旧建议没写被取代', async () => {
    const { store } = await ledger()
    must(store.append(suggestionCreated(SG), roleActor))
    const [created, approved] = approvedTask('t_s', SG) as [EventInput, EventInput]
    expect(rejected(store, () => store.append(created, user))).toBe('invalid_event')
    expect(rejected(store, () => store.append(approved, user))).toBe('invalid_event')
    must(store.appendMany([created, approved], user))
    expect(rejected(store, () => store.append(daily('2026-12-20', true), hub))).toBe(
      'invalid_event',
    )
    must(store.appendMany([daily('2026-12-20', true), dailyItem('2026-12-20')], hub))
    must(store.append(suggestionCreated(SG2), roleActor))
    expect(
      rejected(store, () => store.append(suggestionCreated('sg-0123456789ad', SG2), roleActor)),
    ).toBe('invalid_event')
    must(
      store.appendMany(
        [
          suggestionCreated('sg-0123456789ad', SG2),
          {
            type: 'suggestion.superseded',
            workspace: WS,
            payload: { id: SG2, by: 'sg-0123456789ad' },
          } as EventInput,
        ],
        roleActor,
      ),
    )
    const rows = store.snapshot().suggestions as { id: string; state: string }[]
    expect(rows.map((r) => `${r.id} ${r.state}`)).toEqual([
      `${SG} approved`,
      `${SG2} superseded`,
      'sg-0123456789ad pending',
    ])
  })
})

describe('普通任务不能自动结束', () => {
  test('普通任务、分诊任务、写入者不是中枢、交了就结束没紧跟提交与检查：都被拒，普通任务仍等验收，审查仍在进行', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_p')
    submit(store, 't_p', 1)
    const close = (id: string, n: number) =>
      ({
        type: 'task.auto_closed',
        task_id: id,
        workspace: WS,
        payload: { task: id, reason: 'review_submitted', submission_id: submissionIdOf(n) },
      }) as EventInput
    expect(rejected(store, () => store.append(close('t_p', 1), hub))).toBe('invalid_transition')
    expect(store.getTask('t_p')?.status).toBe('verifying')
    openTriage(store, 't_t')
    submit(store, 't_t', 2)
    expect(rejected(store, () => store.append(close('t_t', 2), hub))).toBe('invalid_transition')
    expect(store.getTask('t_t')?.status).toBe('verifying')
    withReview(store, 't_o', 3, 't_r')
    const { d, closed } = reviewSubmitted(4, 't_r')
    must(store.append(d['task.claimed'], user))
    // 写入者不是中枢。
    expect(
      rejected(store, () =>
        store.appendMany([d['task.submitted'], d['task.checked'], closed], {
          ...user,
          actors: ['user', 'hub', 'user'],
        }),
      ),
    ).toBe('actor_mismatch')
    // 不在同一批里紧跟提交与检查。
    expect(
      rejected(store, () =>
        store.appendMany([d['task.submitted'], d['task.checked']], {
          ...user,
          actors: ['user', 'hub'],
        }),
      ),
    ).toBe('invalid_event')
    expect(rejected(store, () => store.append(closed, hub))).toBe('invalid_transition')
    expect(store.getTask('t_r')?.status).toBe('running')
  })

  test('审查任务交了就结束：领取与结果单记为 auto_closed，任务完成', async () => {
    const { store } = await ledger()
    withReview(store, 't_o', 1, 't_r')
    const { d, closed } = reviewSubmitted(2, 't_r')
    must(store.append(d['task.claimed'], user))
    must(
      store.appendMany([d['task.submitted'], d['task.checked'], closed], {
        ...user,
        actors: ['user', 'hub', 'hub'],
      }),
    )
    expect(store.getTask('t_r')?.status).toBe('done')
    const snap = store.snapshot()
    const claim = (snap.task_claims as { claim_id: string; end_reason: string }[]).find(
      (c) => c.claim_id === claimIdOf(2),
    )
    const sub = (snap.task_submissions as { submission_id: string; state: string }[]).find(
      (s) => s.submission_id === submissionIdOf(2),
    )
    expect([claim?.end_reason, sub?.state]).toEqual(['auto_closed', 'auto_closed'])
  })
})

describe('中枢取证', () => {
  test('取证在途时停机：第 2 次作废为没测成，完成被拒；签收确认要与当前一致；重放得出同样的状态', async () => {
    const { store } = await ledger()
    const sub = probeTask(store, 't_e', 1)
    expect(evidenceOf(store, 't_e')).toBe(
      JSON.stringify({ submission_id: sub, attempt: 1, outcome: 'pending', code: null }),
    )
    // 第 1 次（检查结果里的 pending）还在途：不能开始第 2 次；签收要带确认。
    expect(rejected(store, () => store.append(started('t_e', sub, 2), hub))).toBe('invalid_event')
    expect(rejected(store, () => store.append(accepted('t_e', sub), user))).toBe('invalid_event')
    must(store.append(finished('t_e', sub, 1), hub))
    // 同一次不能完成两回；编号跳号不行。
    expect(rejected(store, () => store.append(finished('t_e', sub, 1), hub))).toBe('invalid_event')
    expect(rejected(store, () => store.append(started('t_e', sub, 3), hub))).toBe('invalid_event')
    // 签收：不带确认、确认的状态或编号与当前不符都被拒。
    expect(rejected(store, () => store.append(accepted('t_e', sub), user))).toBe('invalid_event')
    expect(
      rejected(store, () =>
        store.append(accepted('t_e', sub, { attempt: 1, outcome: 'unknown' }), user),
      ),
    ).toBe('invalid_event')
    must(store.append(started('t_e', sub, 2), hub))
    must(store.append(hubStarted, hub))
    expect(evidenceOf(store, 't_e')).toBe(
      JSON.stringify({ submission_id: sub, attempt: 2, outcome: 'unknown', code: 'interrupted' }),
    )
    expect(rejected(store, () => store.append(finished('t_e', sub, 2, 'pass', 'ok'), hub))).toBe(
      'invalid_event',
    )
    const before = store.snapshot({ includeSoft: false })
    must(store.rebuild())
    expect(store.snapshot({ includeSoft: false })).toEqual(before)
    // 作废之后可以再查一次。
    must(store.append(started('t_e', sub, 3), hub))
    must(store.append(finished('t_e', sub, 3, 'unknown', 'source_changed'), hub))
    expect(
      rejected(store, () =>
        store.append(accepted('t_e', sub, { attempt: 2, outcome: 'unknown' }), user),
      ),
    ).toBe('invalid_event')
    must(store.append(accepted('t_e', sub, { attempt: 3, outcome: 'unknown' }), user))
    expect(store.getTask('t_e')?.status).toBe('done')
  })

  test('签收的取证确认与事实不符：最新取证已通过却说没通过、约定里没有中枢取证却带了它', async () => {
    const { store } = await ledger()
    const sub = probeTask(store, 't_e', 1)
    must(store.append(finished('t_e', sub, 1, 'pass', 'ok'), hub))
    expect(
      rejected(store, () =>
        store.append(accepted('t_e', sub, { attempt: 1, outcome: 'fail' }), user),
      ),
    ).toBe('invalid_event')
    createDelivery(store, 't_p')
    submit(store, 't_p', 2)
    expect(
      rejected(store, () =>
        store.append(accepted('t_p', submissionIdOf(2), { attempt: 1, outcome: 'fail' }), user),
      ),
    ).toBe('invalid_event')
    // 已通过：不带确认就能签收。
    must(store.append(accepted('t_e', sub), user))
  })

  test('平台签收：取证没通过、没查完都不收，也不能拿确认顶替；通过后才收；退回不等取证', async () => {
    const { store } = await ledger()
    const platform = { ...user, platformSignOff: true as const }
    const signed = (id: string, sub: string, ack?: { attempt: number; outcome: string }) => {
      const e = accepted(id, sub, ack)
      return {
        ...e,
        payload: { ...e.payload, platform_answer: platformAnswerOf(store, id) },
      } as EventInput
    }
    const sub = probeTask(store, 't_e', 1)
    const refused = (ack?: { attempt: number; outcome: string }) =>
      rejected(store, () => store.append(signed('t_e', sub, ack), platform))
    expect(refused()).toBe('invalid_event')
    expect(refused({ attempt: 1, outcome: 'pending' })).toBe('invalid_event')
    must(store.append(finished('t_e', sub, 1), hub))
    expect(refused()).toBe('invalid_event')
    expect(refused({ attempt: 1, outcome: 'fail' })).toBe('invalid_event')
    must(store.append(started('t_e', sub, 2), hub))
    must(store.append(finished('t_e', sub, 2, 'pass', 'ok'), hub))
    must(store.append(signed('t_e', sub), platform))
    expect(store.getTask('t_e')?.status).toBe('done')

    const back = (id: string, submission_id: string) =>
      ({
        type: 'task.returned',
        task_id: id,
        workspace: WS,
        payload: { submission_id, reason: '再改', platform_answer: platformAnswerOf(store, id) },
      }) as EventInput
    const second = probeTask(store, 't_f', 2)
    must(store.append(back('t_f', second), platform))
    expect(store.getTask('t_f')?.status).toBe('running')
    // 不用本人看、只在等中枢查完的：平台上不能替它签收，也不能退回。
    const waiting = probeTask(store, 't_w', 3, { owner_sign_off: false })
    expect(rejected(store, () => store.append(back('t_w', waiting), platform))).toBe(
      'invalid_event',
    )
  })

  test('取证快照与约定要对得上：约定含取证必须带快照，快照的数据源与约定一致', async () => {
    const { store } = await ledger()
    const base = {
      type: 'task.created',
      task_id: 't_e',
      workspace: WS,
      payload: {
        contract: deliveryContractOf({ deliverable: 'site-fix' }),
        deliverable: pinnedProbe,
        knowledge: UNAVAILABLE_KNOWLEDGE,
      },
    } as EventInput
    expect(rejected(store, () => store.append(base, user))).toBe('invalid_event')
    const withSnap = (snap: Record<string, unknown>) =>
      ({ ...base, payload: { ...(base.payload as object), probe_snapshot: snap } }) as EventInput
    expect(rejected(store, () => store.append(withSnap({ ...SNAPSHOT, id: 'other' }), user))).toBe(
      'invalid_event',
    )
    expect(
      rejected(store, () => store.append(withSnap({ ...SNAPSHOT, workspace: 'ws/other' }), user)),
    ).toBe('invalid_event')
    // 没有取证的约定不能带快照。
    const plain = deliveryDrafts('t_p')['task.created']
    expect(
      rejected(store, () =>
        store.append(
          { ...plain, payload: { ...plain.payload, probe_snapshot: SNAPSHOT } } as EventInput,
          user,
        ),
      ),
    ).toBe('invalid_event')
  })
})

describe('建单的新字段与叫醒计划', () => {
  test('只读只能本人或中枢写；自动化、审查、来源只能中枢写；按建议建只能本人写', async () => {
    const { store } = await ledger()
    const plain = deliveryDrafts('t_ro')['task.created']
    const ro = { ...plain, payload: { ...plain.payload, readonly: true } } as EventInput
    expect(rejected(store, () => store.append(ro, { actor: `role:${TRIAGE_ROLE}` }))).toBe(
      'actor_mismatch',
    )
    expect(rejected(store, () => store.append(ro, { actor: 'codex' }))).toBe('actor_mismatch')
    expect(rejected(store, () => store.append(triageCreated('t_u'), user))).toBe('actor_mismatch')
    expect(
      rejected(store, () =>
        store.append(
          {
            ...plain,
            payload: { ...plain.payload, provenance: { external: true, via: ['source:site'] } },
          } as EventInput,
          user,
        ),
      ),
    ).toBe('actor_mismatch')
    const [created] = approvedTask('t_s', SG) as [EventInput]
    expect(rejected(store, () => store.append(created, hub))).toBe('actor_mismatch')
    // 正向对照：本人带只读建任务，写入者为 user。
    const ok = must(store.append(ro, user))
    expect([ok.actor, store.getTask('t_ro')?.status]).toEqual(['user', 'queued'])
    // 使用者建任务的请求体带 automation：请求格式就不接受。
    expect(
      createDeliveryTaskRequest.safeParse({
        goal: '整理',
        workspace: WS,
        automation: { role: TRIAGE_ROLE },
      }).success,
    ).toBe(false)
  })

  test('自动化开的任务带叫醒计划：中枢写、带 automation 的建单接受；不带 automation、重新排队都拒绝', async () => {
    const { store } = await ledger()
    const plan = { role: TRIAGE_ROLE, pickup_minutes: 30 }
    const auto = triageCreated('t_w', COND, { wake_plan: plan })
    must(store.appendMany([auto, crossed('opened', 't_w')], hub))
    const plainHub = {
      type: 'task.created',
      task_id: 't_h',
      workspace: WS,
      payload: {
        contract: deliveryContractOf({ assignee: TRIAGE_ROLE }),
        deliverable: pinnedGeneral,
        knowledge: UNAVAILABLE_KNOWLEDGE,
        wake_plan: plan,
      },
    } as EventInput
    expect(rejected(store, () => store.append(plainHub, hub))).toBe('actor_mismatch')
    // 定时规则开的任务：分组按项目。
    const scheduled = triageCreated('t_sch', COND, {
      automation: {
        role: TRIAGE_ROLE,
        rule: 'weekly',
        open: 'task',
        group: scheduleGroup(TRIAGE_ROLE, 'weekly', WS),
        cond: COND,
      },
      wake_plan: plan,
    })
    must(
      store.appendMany(
        [
          scheduled,
          {
            type: 'automation.fired',
            workspace: WS,
            payload: {
              role: TRIAGE_ROLE,
              rule: 'weekly',
              day: DAY,
              trigger: 'schedule',
              target: { workspace: WS },
              planned_at: AT,
              outcome: 'opened',
              task: 't_sch',
            },
          } as EventInput,
        ],
        hub,
      ),
    )
    expect(store.getTask('t_w')?.status).toBe('queued')
    expect(store.getTask('t_sch')?.status).toBe('queued')
  })
})

/** 一组覆盖新事件与新投影的历史：越线、恢复、再越线、建议与批准、取代、日报、审查交了就结束与被取代、取证作废。 */
function richHistory(store: LedgerStore) {
  const c = openTriage(store, 't_a')
  must(store.appendMany([recovered(c, 't_a'), observed('t_a', 'recovered', store.seq() + 1)], hub))
  must(
    store.appendMany(
      [crossed('attached', 't_a'), observed('t_a', 'crossed', store.seq() + 1)],
      hub,
    ),
  )
  must(store.append(suggestionCreated(SG), roleActor))
  must(store.appendMany(approvedTask('t_s', SG), user))
  must(store.append(suggestionCreated(SG2), roleActor))
  must(
    store.appendMany(
      [
        suggestionCreated('sg-0123456789ad', SG2),
        {
          type: 'suggestion.superseded',
          workspace: WS,
          payload: { id: SG2, by: 'sg-0123456789ad' },
        } as EventInput,
      ],
      roleActor,
    ),
  )
  must(store.appendMany([daily('2026-12-20', true), dailyItem('2026-12-20')], hub))
  withReview(store, 't_o', 1, 't_r1')
  const { d, closed } = reviewSubmitted(2, 't_r1')
  must(store.append(d['task.claimed'], user))
  must(
    store.appendMany([d['task.submitted'], d['task.checked'], closed], {
      ...user,
      actors: ['user', 'hub', 'hub'],
    }),
  )
  must(
    store.appendMany(
      [
        reviewCreated('t_r2', 't_o', submissionIdOf(1), 'second-audit'),
        firedReview('t_r2', 't_o', submissionIdOf(1), 'second-audit'),
      ],
      hub,
    ),
  )
  claimOnly(store, 't_r2', 3)
  must(
    store.append(deliveryDrafts('t_o', { submission: submissionIdOf(1) })['task.returned'], user),
  )
  const d2 = deliveryDrafts('t_o', {
    claim: claimIdOf(1),
    submission: submissionIdOf(4),
    key: 'ef',
  })
  must(
    store.appendMany(
      [d2['task.submitted'], d2['task.checked'], superseded('t_r2', 't_o', submissionIdOf(4))],
      {
        ...user,
        actors: ['user', 'hub', 'hub'],
      },
    ),
  )
  const sub = probeTask(store, 't_e', 5)
  must(store.append(finished('t_e', sub, 1), hub))
  must(store.append(started('t_e', sub, 2), hub))
  must(store.append(hubStarted, hub))
}

describe('重建与重放', () => {
  test('重建：新投影逐行相同；账本超过 1000 行、配对跨过分页边界；换时区重放结果不变', async () => {
    const { store } = await ledger()
    // 垫到序号 999：分诊建单落在第 1000 行、开它的越线落在第 1001 行，跨过重放的分页边界。
    const filler = Array.from({ length: 999 }, (_, i) => deliveryDrafts(`t_f${i}`)['task.created'])
    must(store.appendMany(filler, user))
    expect(store.seq()).toBe(999)
    richHistory(store)
    const created = store.eventsAfter(999, {}, 2)
    expect(created.map((e) => `${e.seq} ${e.type}`)).toEqual([
      '1000 task.created',
      '1001 observation.crossed',
    ])
    expect(store.seq() > 1000).toBe(true)
    const before = store.snapshot({ includeSoft: false })
    for (const table of ['monitor_states', 'suggestions', 'daily_reports'] as const) {
      expect([table, (before[table] ?? []).length > 0]).toEqual([table, true])
    }
    const tz = process.env.TZ
    try {
      for (const zone of ['Pacific/Kiritimati', 'America/Adak']) {
        process.env.TZ = zone
        must(store.rebuild())
        expect(store.snapshot({ includeSoft: false })).toEqual(before)
      }
    } finally {
      if (tz === undefined) delete process.env.TZ
      else process.env.TZ = tz
    }
  })
})

const FIXTURE = join(import.meta.dir, 'fixtures', 'claims-v1', 'ledger.db')

describe('旧数据目录升级', () => {
  test('升级前的库：两张表按新约束重建；审查真的自动结束与被取代；重启、重建后全部投影逐行相同', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raindown-obs-upgrade-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'ledger.db')
    copyFileSync(FIXTURE, path)
    const ddl = async () => {
      const raw = await openDatabase(path)
      const rows = raw
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE name IN ('task_claims', 'task_submissions')",
        )
        .all() as { name: string; sql: string }[]
      raw.close()
      return Object.fromEntries(rows.map((r) => [r.name, r.sql]))
    }
    const raw = await openDatabase(path)
    const oldRows = {
      claims: raw
        .prepare('SELECT task_id, state, end_reason FROM task_claims ORDER BY claim_id')
        .all(),
      subs: raw.prepare('SELECT task_id, state FROM task_submissions ORDER BY submission_id').all(),
    }
    raw.close()
    // 夹具含已结束的领取与已签收、已退回的结果单。
    expect(oldRows).toEqual({
      claims: [
        { task_id: 't-acc', state: 'ended', end_reason: 'done' },
        { task_id: 't-ret', state: 'ended', end_reason: 'cancelled' },
        { task_id: 't-run', state: 'active', end_reason: null },
      ],
      subs: [
        { task_id: 't-acc', state: 'accepted' },
        { task_id: 't-ret', state: 'returned' },
      ],
    })
    const old = await ddl()
    // 夹具真的是旧约束。
    expect([
      old.task_claims?.includes("'superseded'"),
      old.task_submissions?.includes("'auto_closed'"),
    ]).toEqual([false, false])
    let store = await openLedger(path, { now: stepClock(Date.parse('2026-12-21T00:00:00.000Z')) })
    const upgraded = await ddl()
    // 升级前的领取与结果单原样重放出来。
    const replayed = store.snapshot()
    expect({
      claims: (replayed.task_claims as Record<string, unknown>[]).map(
        ({ task_id, state, end_reason }) => ({
          task_id,
          state,
          end_reason,
        }),
      ),
      subs: (replayed.task_submissions as Record<string, unknown>[]).map(({ task_id, state }) => ({
        task_id,
        state,
      })),
    }).toEqual(oldRows as never)
    expect([
      upgraded.task_claims?.includes("'superseded'"),
      upgraded.task_submissions?.includes("'auto_closed'"),
    ]).toEqual([true, true])
    withReview(store, 't_o', 101, 't_r1')
    const { d, closed } = reviewSubmitted(102, 't_r1')
    must(store.append(d['task.claimed'], user))
    must(
      store.appendMany([d['task.submitted'], d['task.checked'], closed], {
        ...user,
        actors: ['user', 'hub', 'hub'],
      }),
    )
    must(
      store.appendMany(
        [
          reviewCreated('t_r2', 't_o', submissionIdOf(101), 'second-audit'),
          firedReview('t_r2', 't_o', submissionIdOf(101), 'second-audit'),
        ],
        hub,
      ),
    )
    claimOnly(store, 't_r2', 103)
    must(
      store.append(
        deliveryDrafts('t_o', { submission: submissionIdOf(101) })['task.returned'],
        user,
      ),
    )
    const d2 = deliveryDrafts('t_o', {
      claim: claimIdOf(101),
      submission: submissionIdOf(104),
      key: 'ef',
    })
    must(
      store.appendMany(
        [d2['task.submitted'], d2['task.checked'], superseded('t_r2', 't_o', submissionIdOf(104))],
        {
          ...user,
          actors: ['user', 'hub', 'hub'],
        },
      ),
    )
    const snap = store.snapshot()
    const claims = snap.task_claims as { claim_id: string; end_reason: string | null }[]
    const subs = snap.task_submissions as { submission_id: string; state: string }[]
    expect([
      claims.find((c) => c.claim_id === claimIdOf(102))?.end_reason,
      subs.find((s) => s.submission_id === submissionIdOf(102))?.state,
      claims.find((c) => c.claim_id === claimIdOf(103))?.end_reason,
    ]).toEqual(['auto_closed', 'auto_closed', 'superseded'])
    const seq = store.seq()
    const baseline = store.snapshot({ includeSoft: false })
    store.close()
    // 重启一次（不再升级），再重建一次：全部投影逐行相同。
    store = await openLedger(path, { now: stepClock(Date.parse('2026-12-21T01:00:00.000Z')) })
    cleanups.push(() => store.close())
    expect(store.seq()).toBe(seq)
    expect(store.snapshot({ includeSoft: false })).toEqual(baseline)
    must(store.rebuild())
    expect(store.snapshot({ includeSoft: false })).toEqual(baseline)
  })

  test('升级时重放失败：整体回滚，两张表保持旧定义、数据不变，打开账本报错（中枢不启动）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raindown-obs-upgrade-fail-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'ledger.db')
    copyFileSync(FIXTURE, path)
    // 注入一条自相矛盾的事件：领取一张不存在的任务，重放时校验失败。
    const raw = await openDatabase(path)
    raw
      .prepare(
        'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        '2026-12-21T00:00:00.000Z',
        'task.claimed',
        WS,
        't_missing',
        'user',
        JSON.stringify({
          claim_id: claimIdOf(9),
          claimant: 'user',
          credential: { kind: 'user' },
          due_at: null,
        }),
      )
    const read = () => ({
      ddl: raw
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name IN ('task_claims', 'task_submissions') ORDER BY name",
        )
        .all(),
      claims: raw.prepare('SELECT * FROM task_claims ORDER BY claim_id').all(),
      subs: raw.prepare('SELECT * FROM task_submissions ORDER BY submission_id').all(),
      tasks: raw.prepare('SELECT id, status FROM tasks ORDER BY id').all(),
    })
    const before = read()
    raw.close()
    let threw = false
    try {
      const s = await openLedger(path)
      s.close()
    } catch {
      threw = true
    }
    expect(threw).toBe(true)
    const again = await openDatabase(path)
    const after = {
      ddl: again
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name IN ('task_claims', 'task_submissions') ORDER BY name",
        )
        .all(),
      claims: again.prepare('SELECT * FROM task_claims ORDER BY claim_id').all(),
      subs: again.prepare('SELECT * FROM task_submissions ORDER BY submission_id').all(),
      tasks: again.prepare('SELECT id, status FROM tasks ORDER BY id').all(),
    }
    again.close()
    expect(after).toEqual(before)
  })
})

test('不能把分诊说成定时、把开单当附加观察，或拿别的项目恢复', async () => {
  const { store } = await ledger()
  const fake = {
    type: 'automation.fired',
    workspace: WS,
    payload: {
      trigger: 'schedule',
      role: TRIAGE_ROLE,
      rule: RULE,
      day: DAY,
      planned_at: AT,
      target: { workspace: WS },
      outcome: 'opened',
      task: 't_a',
    },
  } as EventInput
  rejected(store, () => store.appendMany([triageCreated('t_a'), fake], hub))
  rejected(store, () =>
    store.appendMany(
      [triageCreated('t_a', COND, { readonly: undefined }), crossed('opened', 't_a')],
      hub,
    ),
  )
  rejected(store, () =>
    store.appendMany(
      [triageCreated('t_a'), crossed('opened', 't_a'), observed('t_a', 'crossed', store.seq() + 2)],
      hub,
    ),
  )
  const seq = openTriage(store, 't_a')
  rejected(store, () => store.append({ ...recovered(seq), workspace: 'ws/other' }, hub))
  rejected(store, () => store.append(observed('t_a', 'crossed', seq), hub))
  rejected(store, () =>
    store.appendMany(
      [recovered(seq, 't_a'), hubStarted, observed('t_a', 'recovered', store.seq() + 1)],
      hub,
    ),
  )
  const written = must(
    store.appendMany(
      [
        hubStarted,
        recovered(seq, 't_a'),
        {
          type: 'task.observed',
          task_id: 't_a',
          workspace: WS,
          payload: { task: 't_a', kind: 'recovered' },
        },
      ],
      hub,
    ),
  )
  expect(written[2]?.payload).toMatchObject({ ref_seq: written[1]?.seq })
  expect(store.taskObservation('t_a')?.readonly).toBe(true)
})

test('审查必须对应本次触发的原任务与结果单，同规则不能重复审同一份', async () => {
  const { store } = await ledger()
  withReview(store, 't_o', 1, 't_r1')
  createDelivery(store, 't_x')
  submit(store, 't_x', 5)
  const sub = submissionIdOf(1)
  rejected(store, () =>
    store.appendMany(
      [reviewCreated('t_again', 't_o', sub), firedReview('t_again', 't_o', sub)],
      hub,
    ),
  )
  rejected(store, () =>
    store.appendMany(
      [
        reviewCreated('t_r2', 't_o', sub, 'second-audit'),
        firedReview('t_r2', 't_x', submissionIdOf(5), 'second-audit'),
      ],
      hub,
    ),
  )
  rejected(store, () =>
    store.appendMany(
      [
        reviewCreated('t_r2', 't_o', sub, 'second-audit'),
        firedReview('t_r2', 't_o', submissionIdOf(5), 'second-audit'),
      ],
      hub,
    ),
  )
})

test('建议不能跨项目处理，批准必须紧跟建单；日报条目也要有对应日报', async () => {
  const { store } = await ledger()
  must(store.append(suggestionCreated(SG), roleActor))
  const [c, a] = approvedTask('t_s', SG) as [EventInput, EventInput]
  rejected(store, () => store.appendMany([c, { ...a, workspace: 'ws/other' }], user))
  rejected(store, () => store.appendMany([c, deliveryDrafts('t_s')['task.claimed'], a], user))
  rejected(store, () => store.append(dailyItem(DAY), hub))
  rejected(store, () => store.appendMany([daily(DAY, false), dailyItem(DAY)], hub))
})

test('旧取证晚到不覆盖新结果单，签收后完成不改确认，重建相同', async () => {
  const { store } = await ledger()
  const id = 't_probe',
    s1 = probeTask(store, id, 1)
  must(store.append(deliveryDrafts(id, { submission: s1 })['task.returned'], user))
  const s2 = submissionIdOf(2)
  const d = deliveryDrafts(id, { claim: claimIdOf(1), submission: s2, key: 'ef' })
  const events = store.taskEvents(id)
  const old = events.find((e) => e.type === 'task.submitted')
  const check = events.find((e) => e.type === 'task.checked')
  if (old?.type !== 'task.submitted' || check?.type !== 'task.checked')
    throw new Error('缺提交或检查')
  const second = {
    ...d['task.submitted'],
    payload: {
      ...old.payload,
      submission_id: s2,
      submit_key: d['task.submitted'].payload.submit_key,
    },
  }
  rejected(store, () => store.append(second, user))
  must(
    store.appendMany(
      [second, { ...d['task.checked'], payload: { ...check.payload, submission_id: s2 } }],
      { ...user, actors: ['user', 'hub'] },
    ),
  )
  must(store.append(finished(id, s1, 1), hub))
  expect(store.taskObservation(id)?.evidence).toMatchObject({
    submission_id: s2,
    outcome: 'pending',
  })
  const ack = { attempt: 1, outcome: 'pending' }
  must(store.append(accepted(id, s2, ack), user))
  must(store.append(finished(id, s2, 1, 'pass', 'ok'), hub))
  expect(store.latestTaskEvent(id, 'task.accepted')?.payload).toMatchObject({ evidence_ack: ack })
  expect(store.evidenceAttempts(id).map((a) => a.finished?.outcome)).toEqual(['fail', 'pass'])
  const before = store.snapshot()
  must(store.rebuild())
  expect(store.snapshot()).toEqual(before)
})

test('取代不改旧领取的到期、换手原因，已完结不能再取代', async () => {
  for (const mode of ['expired', 'handed_off', 'active'] as const) {
    const { store, dir } = await ledger()
    withReview(store, 't_o', 1, 't_r')
    const claim = claimIdOf(10),
      due = '2026-10-25T00:00:00.000Z',
      base = { task_id: 't_r', workspace: WS }
    const actor = 'role:reviewer'
    if (mode === 'active') claimOnly(store, 't_r', 10)
    else
      must(
        store.append(
          {
            ...base,
            type: 'task.claimed',
            payload: {
              claim_id: claim,
              claimant: actor,
              credential: {
                kind: 'automated',
                delegate: false,
                role_id: REVIEWER,
                id: `tok_${'c'.repeat(12)}`,
              },
              due_at: due,
            },
          },
          { actor },
        ),
      )
    if (mode === 'expired')
      must(
        store.append(
          { ...base, type: 'task.claim_expired', payload: { claim_id: claim, due_at: due } },
          { ...hub, at: Date.parse(due) },
        ),
      )
    if (mode === 'handed_off')
      must(
        store.append(
          {
            ...base,
            type: 'task.handed_off',
            payload: {
              mode: 'reassign',
              from_claim_id: claim,
              previous_claim_id: claim,
              previous_claimant: actor,
              stop_confirmed_claim_id: claim,
              to_claim: { claim_id: claimIdOf(11), claimant: 'role:other', due_at: due },
            },
          },
          user,
        ),
      )
    must(store.append(deliveryDrafts('t_o')['task.returned'], user))
    const d = deliveryDrafts('t_o', { submission: submissionIdOf(2), key: 'ef' })
    const sub = [d['task.submitted'], d['task.checked']]
    const close = superseded('t_r', 't_o', submissionIdOf(2))
    const resubmit = (extra: EventInput[]) =>
      store.appendMany([...sub, ...extra], {
        ...user,
        actors: ['user', 'hub', ...extra.map(() => 'hub')],
      })
    rejected(store, () => resubmit([close, close]))
    rejected(store, () =>
      store.appendMany([...sub, deliveryDrafts('t_r')['task.cancelled']], {
        ...user,
        actors: ['user', 'hub', 'user'],
      }),
    )
    expect(store.openReviewTaskIds('t_o')).toEqual(['t_r'])
    must(resubmit([close]))
    expect(store.openReviewTaskIds('t_o')).toEqual([])
    rejected(store, () => store.append(close, hub))
    const ends = store
      .taskClaims('t_r')
      .map((c) => c.end_reason)
      .sort()
    expect(ends).toEqual(
      mode === 'handed_off'
        ? ['handed_off', 'superseded']
        : [mode === 'expired' ? 'expired' : 'superseded'],
    )
    if (mode === 'active') {
      const service = createDeliveryService({
        ledger: store,
        home: dir,
        workspaceExists: () => true,
      })
      for (const status of ['ready', 'progress', 'blocked', 'failed']) {
        const result = await service.report(
          't_r',
          { claim_id: claim, status },
          { caller: { kind: 'user' } },
        )
        expect(result).toMatchObject({
          ok: false,
          error: { code: 'claim_inactive', details: { reason: 'superseded' } },
        })
      }
    }
    const before = store.snapshot()
    must(store.rebuild())
    expect(store.snapshot()).toEqual(before)
  }
})

test('重建也按严格结构解析全局观察事件，失败时保留原投影', async () => {
  const { store, path } = await ledger()
  const valid = daily('2026-10-23', false)
  must(store.append(valid, hub))
  const db = await openDatabase(path)
  try {
    db.prepare('INSERT INTO events (ts,type,actor,payload_json) VALUES (?,?,?,?)').run(
      '2026-10-24T00:00:00.000Z',
      'report.daily',
      'hub',
      JSON.stringify({ ...valid.payload, date: '2026-10-24', unexpected: true }),
    )
  } finally {
    db.close()
  }
  expect(rejected(store, () => store.rebuild())).toBe('ledger_inconsistent')
})

test('已有日报缺少后来加入的 invalid_sources 仍能重放，新写入仍严格校验', async () => {
  const { store, path } = await ledger()
  const date = '2026-10-23'
  const old = JSON.parse(JSON.stringify(daily(date, false).payload))
  delete old.invalid_sources
  const db = await openDatabase(path)
  try {
    db.prepare('INSERT INTO events (ts,type,actor,payload_json) VALUES (?,?,?,?)').run(
      '2026-10-24T00:00:00.000Z',
      'report.daily',
      'hub',
      JSON.stringify(old),
    )
  } finally {
    db.close()
  }
  must(store.rebuild())
  expect(store.dailyReport(date)?.invalid_sources).toEqual([])
  expect(
    store.append({ type: 'report.daily', payload: { ...old, date: '2026-10-24' } }, hub).ok,
  ).toBe(false)
})
