import { describe, expect, test } from 'bun:test'
import {
  CLAIM_END_REASONS,
  canTransition,
  checkTaskEvent,
  deliverableVersion,
  EVENT_SCOPES,
  EVENT_TYPES,
  type EventType,
  isTaskEventType,
  ledgerEvent,
  ledgerEventDraft,
  parseLedgerEventDraft,
  TASK_EVENT_RULES,
  TASK_STATUSES,
  type TaskStatus,
  TERMINAL_STATUSES,
  trialMark,
  UNAVAILABLE_KNOWLEDGE,
  withDeliverableDefaults,
} from '../src/index.ts'
import { MISSING_FIELD, VALID_PAYLOADS } from './fixtures/observation-events.ts'
import { fixedOf, tallied } from './fixtures/outcome-events.ts'

const ts = '2026-10-24T08:00:00.000Z'
const task = { workspace: 'ws/product-app', task_id: 't_1' }
const sha = 'a'.repeat(64)

// 交付任务：固定副本、领取、结果单与检查结果（add-delivery-tasks D2、D4、D5）。
const spec = withDeliverableDefaults({
  title: '通用交付',
  fields: [
    { name: 'output', label: '产出在哪', type: 'text' },
    { name: 'evidence', label: '证据线索', type: 'evidence' },
  ],
  checks: [
    { checker: 'required_fields', params: { fields: ['output'] } },
    { checker: 'human_confirm', params: {} },
  ],
  observation: null,
})
const pinned = { name: 'general', version: deliverableVersion(spec), spec }
const deliveryContract = {
  kind: 'delivery',
  goal: '整理对比',
  workspace: 'ws/product-app',
  owner: 'user',
  deliverable: 'general',
}
const claim_id = 'c-0123456789abcdef'
const flowStarted = {
  run_id: 'r-0123456789abcdef',
  flow_id: 'demo-flow',
  version: '0123456789abcdef',
  definition: {
    id: 'demo-flow',
    name: '写一份',
    use_when: '要写一份的时候',
    places: { writer: { who: ['aa'] } },
    limits: { hours: 24, parallel: 4 },
    steps: [{ id: 'draft', by: 'writer', goal: '写', gives: { text: 'doc' } }],
  },
  ask: '写一份',
  key: 'k-1',
}
const submission_id = 's-0123456789abcdef'
const submitted = {
  submission_id,
  claim_id,
  submit_key: `d:${sha}`,
  credential: { kind: 'user' },
  on_behalf_of: null,
  digest: sha,
  summary: '对比表已整理好',
  fields: [
    { name: 'output', type: 'text', text: 'docs/compare.md' },
    { name: 'evidence', type: 'evidence', refs: [{ kind: 'path', ref: 'docs/compare.md' }] },
  ],
  deliverable_version: pinned.version,
}
const checkResults = [
  { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
  {
    index: 1,
    checker: 'human_confirm',
    phase: 'review',
    outcome: 'needs_human',
    prompt: '对照任务目标，看一眼产出是否符合',
  },
]

const sg = 'sg-0123456789ab'
const hex = 'a'.repeat(64)
const missed = {
  reader: 'role:curator',
  workspace: 'ws/demo',
  query: '发票抬头怎么改',
  day: '2026-12-27',
}
const kbEffect = {
  kind: 'kb_diff',
  path: 'internal/note',
  commit: 'c'.repeat(40),
  after_digest: hex,
}

const chat_id = 'h-0123456789abcdef'
const turn_id = 'q-0123456789abcdef'

const reclaimed = {
  from_claim_id: claim_id,
  claim_id: 'c-fedcba9876543210',
  claimant: 'role:demo-bot',
  credential: { id: 'tok_0123456789ab', role_id: 'demo-bot', kind: 'automated', delegate: false },
  due_at: ts,
}

/** 每种事件一个合法样例（只写 type 之外的信封字段与载荷）与一个非法样例。 */
const samples: Record<
  EventType,
  { valid: Record<string, unknown>; invalid: Record<string, unknown> }
> = {
  'task.created': {
    valid: {
      ...task,
      payload: {
        contract: deliveryContract,
        deliverable: pinned,
        knowledge: UNAVAILABLE_KNOWLEDGE,
      },
    },
    invalid: {
      ...task,
      payload: { contract: { ...deliveryContract, workspace: undefined }, deliverable: pinned },
    },
  },
  'task.claimed': {
    valid: {
      ...task,
      payload: { claim_id, claimant: 'user', credential: { kind: 'user' }, due_at: null },
    },
    invalid: {
      ...task,
      payload: { claim_id: 'c-1', claimant: 'user', credential: { kind: 'user' }, due_at: null },
    },
  },
  'task.reclaimed': {
    valid: { ...task, actor: 'role:demo-bot', payload: reclaimed },
    invalid: { ...task, payload: { ...reclaimed, credential: { kind: 'user' } } },
  },
  'task.page_read': {
    valid: {
      ...task,
      payload: { claim_id, id: 'internal/report-terms', version: 2, content: 'b'.repeat(40) },
    },
    invalid: {
      ...task,
      payload: { claim_id, id: 'norms/x', version: 2, content: 'b'.repeat(40) },
    },
  },
  'task.submitted': {
    valid: { ...task, payload: submitted },
    invalid: { ...task, payload: { ...submitted, submit_key: 'plain-key' } },
  },
  'task.checked': {
    valid: { ...task, payload: { submission_id, results: checkResults } },
    invalid: { ...task, payload: { submission_id, results: [] } },
  },
  'task.accepted': {
    valid: { ...task, payload: { submission_id, self_confirmed: true, note: '看过了' } },
    invalid: { ...task, payload: { submission_id } },
  },
  'task.returned': {
    valid: { ...task, payload: { submission_id, reason: '缺少价格一栏' } },
    invalid: { ...task, payload: { submission_id, reason: '' } },
  },
  'task.auto_accepted': {
    valid: { ...task, payload: { submission_id, evidence_attempt: 2 } },
    // 只引用结果单与取证次数，不能带签收人或检查结果。
    invalid: { ...task, payload: { submission_id, self_confirmed: false } },
  },
  'task.handed_off': {
    valid: {
      ...task,
      payload: {
        mode: 'reassign',
        from_claim_id: null,
        previous_claim_id: null,
        previous_claimant: null,
        stop_confirmed_claim_id: null,
        to_claim: { claim_id, claimant: 'role:helper', due_at: ts },
        note: '交给你了',
      },
    },
    invalid: {
      ...task,
      payload: {
        mode: 'pass',
        from_claim_id: null,
        previous_claim_id: null,
        previous_claimant: null,
        stop_confirmed_claim_id: null,
        to_claim: null,
      },
    },
  },
  'task.claim_expired': {
    valid: { ...task, payload: { claim_id, due_at: ts } },
    invalid: { ...task, payload: { claim_id } },
  },
  'task.pickup_overdue': {
    valid: { ...task, payload: { queued_seq: 3, role: 'aa' } },
    invalid: { ...task, payload: { queued_seq: 0, role: 'aa' } },
  },
  'task.trial_observed': {
    valid: { ...task, payload: { run_id: 'tr-0123456789ab', step: 'read_allowed', claim_id } },
    invalid: { ...task, payload: { run_id: 'tr-0123456789ab', step: 'read_other', claim_id } },
  },
  'task.trial_finished': {
    valid: {
      ...task,
      payload: { run_id: 'tr-0123456789ab', part: 'main', passed: false, reason: 'superseded' },
    },
    invalid: {
      ...task,
      payload: { run_id: 'tr-1', part: 'main', passed: false, reason: 'superseded' },
    },
  },
  'task.failed': {
    valid: { ...task, payload: { message: '用户放弃' } },
    invalid: { ...task, payload: {} },
  },
  'task.blocked': {
    valid: { ...task, payload: { reason: 'question', message: '哪个分支？' } },
    invalid: { ...task, payload: { reason: 'tired', message: 'x' } },
  },
  'task.unblocked': {
    valid: { ...task, payload: { resumed: true } },
    invalid: { ...task, payload: { resumed: false } },
  },
  // 补话，与断开时关闭点头（add-conversation D11、D13）。
  'task.noted': {
    valid: { ...task, payload: { note_id: 'n-0123456789abcdef', text: '顺便把标题也改了' } },
    invalid: { ...task, payload: { note_id: 'n-0123456789abcdef', text: ' ' } },
  },
  'task.approval_closed': {
    valid: { ...task, payload: { approval_ids: ['a-0123456789abcdef'] } },
    invalid: { ...task, payload: { approval_ids: [] } },
  },
  'task.replied': {
    valid: { ...task, payload: { reply_id: 'r-1', kind: 'text', text: '用 main' } },
    invalid: { ...task, payload: { reply_id: 'r-1', kind: 'text' } },
  },
  'task.requeued': {
    valid: { ...task, payload: { reason: 'manual' } },
    invalid: { ...task, payload: { reason: 'lease_expired' } },
  },
  'task.cancelled': {
    valid: { ...task, payload: { reason: '不需要了' } },
    invalid: { ...task, payload: { node_id: 'n1' } },
  },
  'hub.started': {
    valid: { payload: { version: '0.0.0', pid: 123, runtime: 'bun', port: 7477 } },
    invalid: { payload: { version: '0.0.0', pid: 123, runtime: 'deno', port: 7477 } },
  },
  'hub.resumed': {
    valid: { payload: { slept_ms: 3_600_000 } },
    invalid: { payload: { slept_ms: -1 } },
  },
  'hub.backup_done': {
    valid: { payload: { path: 'state/backups/raindown-x.db', size_bytes: 10, duration_ms: 3 } },
    invalid: { payload: { size_bytes: 10, duration_ms: 3 } },
  },
  'hub.rebuilt': {
    valid: { payload: { events_replayed: 10, duration_ms: 3 } },
    invalid: { payload: { events_replayed: 10, duration_ms: 3, extra: true } },
  },
  'inbox.item_created': {
    valid: {
      ...task,
      payload: {
        item_id: 'blk.12',
        level: 'interrupt',
        source: 'task',
        source_ref: 't_1',
        reason: 'question',
        title: '需要确认',
        actions: ['reply'],
        source_seq: 12,
      },
    },
    invalid: {
      payload: { item_id: 'blk.12', level: 'urgent', source: 'task', source_ref: 't', title: 'x' },
    },
  },
  'inbox.item_updated': {
    valid: { payload: { item_id: 'blk.12', level: 'digest' } },
    invalid: { payload: { item_id: 'blk.12' } },
  },
  'inbox.item_closed': {
    valid: { ...task, payload: { item_id: 'blk.12', reason: 'task_running', cause_seq: 13 } },
    invalid: { payload: { item_id: 'blk.12', reason: 'whatever' } },
  },
  'inbox.pushed': {
    valid: { payload: { channel: 'telegram', ref: '42:7', item_ids: ['blk.12'] } },
    invalid: { payload: { channel: 'Tele Gram', ref: '42:7', item_ids: [] } },
  },
  'channel.rebound': {
    valid: {
      payload: {
        channel: 'telegram',
        from_chat: '0123456789abcdef',
        to_chat: 'fedcba9876543210',
        via: 'telegram',
      },
    },
    invalid: {
      payload: { channel: 'telegram', from_chat: '7001', to_chat: '9009', via: 'telegram' },
    },
  },
  'channel.unlinked': {
    valid: { payload: { channel: 'telegram', chat: '0123456789abcdef', via: 'cli' } },
    invalid: { payload: { channel: 'telegram', chat: 7001, via: 'cli' } },
  },
  // 监测与分诊的 11 种新事件（add-observations-and-triage 1B）：载荷取 1A 的夹具，信封按作用域固定。
  ...observationSamples(),
  // 决策成效的 3 种事件（add-decision-outcomes 4.1）：项目作用域，信封不带任务编号。
  'outcome.fixed': {
    valid: { workspace: 'ws/demo', payload: fixedOf() },
    invalid: { workspace: 'ws/demo', task_id: 't_1', payload: fixedOf() },
  },
  'outcome.tallied': {
    valid: { workspace: 'ws/demo', payload: tallied() },
    invalid: { workspace: 'ws/demo', payload: { ...tallied(), value: 1 } },
  },
  'outcome.judged': {
    valid: {
      workspace: 'ws/demo',
      payload: { record: 'oc-0123456789ab', verdict: 'met', judged_on: '2026-12-23' },
    },
    invalid: {
      payload: { record: 'oc-0123456789ab', verdict: 'met', judged_on: '2026-12-23' },
    },
  },
  // 知识演进的 6 种事件（add-knowledge-evolution D8）：开关全局，其余项目作用域。
  'kb.missed': {
    valid: { workspace: 'ws/demo', payload: missed },
    invalid: { workspace: 'ws/demo', payload: { ...missed, reader: 'user' } },
  },
  'suggestion.auto_approved': {
    valid: { workspace: 'ws/demo', payload: { id: sg, fingerprint: hex, effect: kbEffect } },
    invalid: {
      workspace: 'ws/demo',
      payload: {
        id: sg,
        fingerprint: hex,
        effect: { kind: 'task', task: 't_1', readonly: false },
      },
    },
  },
  'suggestion.judged': {
    valid: { workspace: 'ws/demo', payload: { id: sg, counted: true, verdict: 'wrong' } },
    invalid: { workspace: 'ws/demo', payload: { id: sg, counted: true, verdict: 'not_needed' } },
  },
  'suggestion.reverted': {
    valid: { workspace: 'ws/demo', payload: { id: sg, kind: 'wrong', note: '数字写错了' } },
    invalid: { workspace: 'ws/demo', payload: { id: sg, kind: 'right' } },
  },
  'suggestion.restored': {
    valid: { workspace: 'ws/demo', payload: { id: sg, restored: true, commit: 'c'.repeat(40) } },
    invalid: { workspace: 'ws/demo', payload: { id: sg, restored: false } },
  },
  'knowledge.auto_apply': {
    valid: { payload: { state: 'on', by: 'user' } },
    invalid: { payload: { state: 'on', by: 'hub' } },
  },
  // 对话的事件：带项目、不带任务编号，没有正文（add-conversation D1）。
  'chat.sent': {
    valid: {
      workspace: 'ws/demo',
      payload: { chat_id, turn_id, to: 'aa', msgs: [1], refs: [], key: `k:${'a'.repeat(64)}` },
    },
    invalid: {
      workspace: 'ws/demo',
      payload: { chat_id, turn_id, to: 'aa', msgs: [], refs: [], key: `k:${'a'.repeat(64)}` },
    },
  },
  'chat.claimed': {
    valid: {
      workspace: 'ws/demo',
      payload: {
        chat_id,
        turn_id,
        claim_id,
        role: 'aa',
        credential: reclaimed.credential,
        due_at: ts,
        entry: false,
      },
    },
    invalid: {
      workspace: 'ws/demo',
      payload: { chat_id, turn_id, claim_id, role: 'aa', due_at: ts, entry: false },
    },
  },
  'chat.ended': {
    valid: {
      workspace: 'ws/demo',
      payload: { chat_id, turn_id, how: 'replied', claim_id, reply: 2 },
    },
    invalid: { workspace: 'ws/demo', payload: { chat_id, turn_id, how: 'replied', claim_id } },
  },
  'chat.deleted': {
    valid: { workspace: 'ws/demo', payload: { chat_id } },
    invalid: { workspace: 'ws/demo', task_id: 't_1', payload: { chat_id } },
  },
  // 工作流的 5 种事件（add-flows 1.2）：项目作用域，信封不带任务编号。
  'flow.started': {
    valid: { workspace: 'ws/demo', payload: flowStarted },
    invalid: { workspace: 'ws/demo', payload: { ...flowStarted, ask: '' } },
  },
  'flow.missed': {
    valid: {
      workspace: 'ws/demo',
      payload: {
        ...{ page: 'daily-check', planned: '2026-12-30T09:00', reason: 'still_running' },
        key: 'every:daily-check:2026-12-30T09:00',
      },
    },
    invalid: {
      workspace: 'ws/demo',
      payload: { page: 'daily-check', planned: '09:00', reason: 'still_running', key: 'every:x' },
    },
  },
  'flow.decided': {
    valid: {
      workspace: 'ws/demo',
      payload: { run_id: flowStarted.run_id, seen: 12, op: 'seen', step: 'draft' },
    },
    invalid: {
      workspace: 'ws/demo',
      payload: { run_id: flowStarted.run_id, op: 'seen', step: 'draft' },
    },
  },
  'flow.paused': {
    valid: { workspace: 'ws/demo', payload: { run_id: flowStarted.run_id, reason: 'deadline' } },
    invalid: { workspace: 'ws/demo', payload: { run_id: flowStarted.run_id, reason: 'tired' } },
  },
  'flow.pause_cleared': {
    valid: {
      workspace: 'ws/demo',
      payload: { run_id: flowStarted.run_id, reason: 'person_unfit', step: 'draft', seat: 1 },
    },
    invalid: {
      workspace: 'ws/demo',
      payload: { run_id: flowStarted.run_id, reason: 'person_unfit', step: 'draft' },
    },
  },
  'flow.ended': {
    valid: { workspace: 'ws/demo', payload: { run_id: flowStarted.run_id, how: 'done' } },
    invalid: {
      workspace: 'ws/demo',
      task_id: 't_1',
      payload: { run_id: flowStarted.run_id, how: 'done' },
    },
  },
}

/** 新事件的样例：合法取每种事件的第一份夹具，非法取缺字段的那份；信封按作用域收紧（D17）。 */
function observationSamples() {
  const ws = 'ws/demo'
  const envelopeOf = (type: string, payload: Record<string, unknown>) => {
    const scope = EVENT_SCOPES[type as EventType]
    return scope === 'task'
      ? { workspace: ws, task_id: String(payload.task), payload }
      : scope === 'workspace'
        ? { workspace: ws, payload }
        : { payload }
  }
  const out: Record<string, { valid: Record<string, unknown>; invalid: Record<string, unknown> }> =
    {}
  for (const f of VALID_PAYLOADS) {
    if (out[f.type]) continue
    const missing = MISSING_FIELD.find((m) => m.type === f.type)
    if (!missing) throw new Error(`${f.type} 没有缺字段夹具`)
    out[f.type] = {
      valid: envelopeOf(f.type, f.payload),
      invalid: envelopeOf(f.type, missing.payload),
    }
  }
  return out as Record<
    | 'observation.crossed'
    | 'observation.recovered'
    | 'task.observed'
    | 'automation.fired'
    | 'suggestion.created'
    | 'suggestion.approved'
    | 'suggestion.rejected'
    | 'suggestion.superseded'
    | 'report.daily'
    | 'task.auto_closed'
    | 'task.evidence_checked',
    { valid: Record<string, unknown>; invalid: Record<string, unknown> }
  >
}

const envelope = (type: EventType, body: Record<string, unknown>) => ({
  seq: 1,
  ts,
  type,
  actor: 'hub',
  ...body,
})

describe('事件 schema', () => {
  test('事件类型清单', () => {
    expect(EVENT_TYPES).toEqual(Object.keys(samples) as EventType[])
  })

  test.each(EVENT_TYPES)('%s：合法样例通过，非法样例被拒', (type) => {
    const { valid, invalid } = samples[type]
    const ok = ledgerEvent.safeParse(envelope(type, valid))
    if (!ok.success) throw new Error(ok.error.message)
    expect(ledgerEvent.safeParse(envelope(type, invalid)).success).toBe(false)
    // 草稿没有 seq/ts
    const { seq: _s, ts: _t, ...draft } = envelope(type, valid)
    expect(ledgerEventDraft.safeParse(draft).success).toBe(true)
  })

  test('task.requeued 校验重试身份与理由，不接受以前托管任务的字段', () => {
    const parse = (payload: Record<string, unknown>) =>
      ledgerEvent.safeParse(envelope('task.requeued', { ...task, payload })).success
    expect(parse({ reason: 'manual', note: '旧理由' })).toBe(true)
    expect(parse({ reason: 'manual', requested_by: 'user', retry_reason: '  已恢复目录  ' })).toBe(
      true,
    )
    expect(parse({ reason: 'manual', requested_by: 'codex' })).toBe(false)
    expect(parse({ reason: 'manual', policy_version: '012345abcdef' })).toBe(false)
    expect(parse({ reason: 'input', pr_event_seq: 3 })).toBe(false)
    for (const retry_reason of ['', '   ', 'x'.repeat(8193)])
      expect(parse({ reason: 'manual', retry_reason })).toBe(false)
  })

  test('旧账本里的写法仍读得出来：中枢启动带策略版本、唤醒带延长租约数、卡住带 lease_held', () => {
    const parse = (type: EventType, body: Record<string, unknown>) =>
      ledgerEvent.safeParse(envelope(type, body)).success
    const started = samples['hub.started'].valid.payload as Record<string, unknown>
    expect(
      parse('hub.started', {
        payload: { ...started, policy_version: '012345abcdef', policy_rules: [sha] },
      }),
    ).toBe(true)
    expect(parse('hub.resumed', { payload: { slept_ms: 1, extended_leases: 2 } })).toBe(true)
    const blocked = (lease_held: boolean) =>
      parse('task.blocked', {
        ...task,
        payload: { reason: 'question', message: 'x', lease_held },
      })
    expect(blocked(false)).toBe(true)
    expect(blocked(true)).toBe(false)
  })

  test('信封：seq、ts、actor 与未知 type', () => {
    const good = envelope('hub.rebuilt', samples['hub.rebuilt'].valid)
    expect(ledgerEvent.safeParse({ ...good, seq: 0 }).success).toBe(false)
    expect(ledgerEvent.safeParse({ ...good, ts: '昨天' }).success).toBe(false)
    expect(ledgerEvent.safeParse({ ...good, actor: '' }).success).toBe(false)
    expect(ledgerEvent.safeParse({ ...good, type: 'node.registered' }).success).toBe(false)
    expect(ledgerEvent.safeParse({ ...good, extra: 1 }).success).toBe(false)
  })

  test('task.created 可带固定的约定副本', () => {
    const created = (payload: Record<string, unknown>) =>
      ledgerEvent.safeParse(envelope('task.created', { ...task, payload }))
    const r = created({
      contract: deliveryContract,
      deliverable: pinned,
      knowledge: UNAVAILABLE_KNOWLEDGE,
    })
    if (!r.success) throw new Error(r.error.message)
    expect(r.data.type === 'task.created' && 'deliverable' in r.data.payload).toBe(true)
    expect((r.data.payload as { deliverable?: unknown }).deliverable).toEqual(pinned)
    // 版本必须是 16 位十六进制，副本里的约定按 strict 全文校验。
    expect(
      created({ contract: deliveryContract, deliverable: { ...pinned, version: 'v1' } }).success,
    ).toBe(false)
    expect(
      created({
        contract: deliveryContract,
        deliverable: { ...pinned, spec: { ...spec, extra: 1 } },
      }).success,
    ).toBe(false)
  })

  test('交付事件的载荷：领取、提交键、检查结果与决定', () => {
    const parse = (type: EventType, payload: Record<string, unknown>) =>
      ledgerEvent.safeParse(envelope(type, { ...task, actor: 'user', payload }))
    const claimed = samples['task.claimed'].valid.payload as Record<string, unknown>
    // 凭据是本人凭据或角色凭据快照，不能为空、不能带 assigned_by；截止时间是时间或 null，不能省略。
    expect(parse('task.claimed', { ...claimed, credential: { kind: 'role' } }).success).toBe(false)
    const snapshot = { id: 'tok_0123456789ab', role_id: 'helper', kind: 'human', delegate: true }
    expect(
      parse('task.claimed', { ...claimed, claimant: 'role:helper', credential: snapshot }).success,
    ).toBe(true)
    expect(parse('task.claimed', { ...claimed, credential: null }).success).toBe(false)
    expect(parse('task.claimed', { ...claimed, assigned_by: 'user' }).success).toBe(false)
    expect(
      parse('task.claimed', { ...claimed, credential: { ...snapshot, id: 'fhr_secret' } }).success,
    ).toBe(false)
    expect(
      parse('task.claimed', { ...claimed, credential: { ...snapshot, role_id: 'Bad' } }).success,
    ).toBe(false)
    // 结果单的凭据与代交对象必填。
    const { credential: _c, ...noCredential } = submitted
    expect(parse('task.submitted', noCredential).success).toBe(false)
    const { on_behalf_of: _o, ...noBehalf } = submitted
    expect(parse('task.submitted', noBehalf).success).toBe(false)
    expect(
      parse('task.submitted', { ...submitted, credential: snapshot, on_behalf_of: 'user' }).success,
    ).toBe(true)
    expect(parse('task.submitted', { ...submitted, on_behalf_of: 'claude' }).success).toBe(false)
    expect(parse('task.claimed', { ...claimed, due_at: undefined }).success).toBe(false)
    expect(parse('task.claimed', { ...claimed, due_at: ts }).success).toBe(true)
    expect(parse('task.claimed', { ...claimed, extra: 1 }).success).toBe(false)
    // 提交键两类分开编码；摘要是 64 位小写十六进制。
    expect(parse('task.submitted', { ...submitted, submit_key: `k:${sha}` }).success).toBe(true)
    expect(parse('task.submitted', { ...submitted, submit_key: sha }).success).toBe(false)
    expect(parse('task.submitted', { ...submitted, digest: 'A'.repeat(64) }).success).toBe(false)
    expect(parse('task.submitted', { ...submitted, summary: '' }).success).toBe(false)
    expect(parse('task.submitted', { ...submitted, summary: 'x'.repeat(2001) }).success).toBe(false)
    expect(parse('task.submitted', { ...submitted, deliverable_version: 'v1' }).success).toBe(false)
    expect(
      parse('task.submitted', {
        ...submitted,
        fields: [{ name: 'evidence', type: 'evidence', refs: [{ kind: 'path', ref: '/etc' }] }],
      }).success,
    ).toBe(false)
    // 只有 intake 会不通过，只有 review 会要人看。
    const review = checkResults[1] as Record<string, unknown>
    expect(
      parse('task.checked', {
        submission_id,
        results: [{ ...review, outcome: 'fail', problems: [] }],
      }).success,
    ).toBe(false)
    expect(
      parse('task.checked', {
        submission_id,
        results: [
          {
            index: 0,
            checker: 'required_fields',
            phase: 'intake',
            outcome: 'needs_human',
            prompt: 'x',
          },
        ],
      }).success,
    ).toBe(false)
    expect(
      parse('task.checked', {
        submission_id,
        results: Array.from({ length: 11 }, (_, index) => ({ ...review, index })),
      }).success,
    ).toBe(false)
    expect(parse('task.accepted', { submission_id, self_confirmed: true }).success).toBe(true)
    expect(
      parse('task.accepted', { submission_id, self_confirmed: true, note: 'x'.repeat(2001) })
        .success,
    ).toBe(false)
    expect(parse('task.returned', { submission_id: 'bad', reason: '缺项' }).success).toBe(false)
    expect(parse('task.returned', { submission_id, reason: 'x'.repeat(2001) }).success).toBe(false)
  })

  test('parse 辅助函数返回 invalid_event', () => {
    const r = parseLedgerEventDraft({ type: 'task.failed', actor: 'hub', payload: {} })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe('invalid_event')
  })

  test('接入与领取的新字段都是可选的：带上合法的能读，不合法的被拒（add-bot-connect D11–D17）', () => {
    const parses = (type: EventType, extra: Record<string, unknown>) =>
      ledgerEvent.safeParse(
        envelope(type, {
          ...samples[type].valid,
          payload: { ...(samples[type].valid.payload as object), ...extra },
        }),
      ).success
    const report = { key: `k:${hex}`, digest: hex }
    const pickup = { role: 'demo-bot', minutes: 30 }
    for (const type of ['task.blocked', 'task.failed'] as const) {
      expect([type, parses(type, {}), parses(type, { report })]).toEqual([type, true, true])
      // 明文键、缺摘要、多余字段都不收。
      expect(parses(type, { report: { ...report, key: 'retry-1' } })).toBe(false)
      expect(parses(type, { report: { key: report.key } })).toBe(false)
      expect(parses(type, { report: { ...report, at: ts } })).toBe(false)
    }
    for (const type of ['task.unblocked', 'task.returned', 'task.handed_off'] as const) {
      expect([type, parses(type, {}), parses(type, { await_pickup: pickup })]).toEqual([
        type,
        true,
        true,
      ])
      for (const bad of [
        { ...pickup, minutes: 0 },
        { ...pickup, minutes: 1.5 },
        { ...pickup, minutes: 10_081 },
        { ...pickup, role: 'Bad Name' },
        { role: 'demo-bot' },
      ]) {
        expect(parses(type, { await_pickup: bad })).toBe(false)
      }
    }
    expect(parses('task.pickup_overdue', { claim_id })).toBe(true)
    expect(parses('task.pickup_overdue', { claim_id: 'c-1' })).toBe(false)
    expect(parses('task.reclaimed', { due_at: null })).toBe(true)
    expect(parses('task.reclaimed', { from_claim_id: undefined })).toBe(false)
    expect(CLAIM_END_REASONS).toContain('reclaimed')
    const mark = { run_id: 'tr-0123456789ab', part: 'main' }
    expect(trialMark.safeParse({ ...mark }).success).toBe(true)
    expect(trialMark.safeParse({ ...mark, credential_id: 'tok_0123456789ab' }).success).toBe(true)
    expect(trialMark.safeParse({ ...mark, credential_id: 'demo' }).success).toBe(false)
  })
})

describe('事件触发的状态转换', () => {
  /** 期望表：事件 → 允许的当前状态（null=任务不存在）→ 之后的状态。独立于实现手写。 */
  const expected: Record<string, [TaskStatus | null, TaskStatus][]> = {
    'task.created': [[null, 'queued']],
    // 交付任务（add-delivery-tasks D9）。
    'task.claimed': [['queued', 'running']],
    // 卡住时只有等点头的能换会话，由账本核（add-conversation D11）。
    'task.reclaimed': [
      ['running', 'running'],
      ['blocked', 'blocked'],
    ],
    'task.submitted': [['running', 'verifying']],
    'task.checked': [['verifying', 'verifying']],
    'task.accepted': [['verifying', 'done']],
    'task.returned': [['verifying', 'running']],
    'task.auto_accepted': [['verifying', 'done']],
    // 角色领取（add-role-claims D17）：样例是转给角色（去向 running）与被取代的主任务（去向 cancelled）。
    'task.handed_off': [
      ['queued', 'running'],
      ['running', 'running'],
      ['blocked', 'running'],
      ['verifying', 'running'],
    ],
    'task.claim_expired': [['running', 'blocked']],
    'task.trial_observed': [
      ['running', 'running'],
      ['blocked', 'blocked'],
      ['verifying', 'verifying'],
    ],
    'task.trial_finished': [
      ['queued', 'cancelled'],
      ['running', 'cancelled'],
      ['blocked', 'cancelled'],
      ['verifying', 'cancelled'],
    ],
    'task.failed': [
      ['running', 'failed'],
      ['verifying', 'failed'],
      ['blocked', 'failed'],
    ],
    'task.blocked': [['running', 'blocked']],
    'task.unblocked': [['blocked', 'running']],
    'task.replied': [['blocked', 'blocked']],
    'task.requeued': [
      ['failed', 'queued'],
      ['done', 'queued'],
    ],
    'task.cancelled': [
      ['queued', 'cancelled'],
      ['running', 'cancelled'],
      ['verifying', 'cancelled'],
      ['blocked', 'cancelled'],
    ],
    'task.pickup_overdue': [['queued', 'queued']],
    // 补话在没交、没结束时；断开时关闭手上在等的和同意了还没用的点头（add-conversation D11、D13）。
    'task.page_read': [
      ['running', 'running'],
      ['blocked', 'blocked'],
      ['verifying', 'verifying'],
    ],
    'task.noted': [
      ['queued', 'queued'],
      ['running', 'running'],
      ['blocked', 'blocked'],
    ],
    'task.approval_closed': [
      ['running', 'running'],
      ['blocked', 'blocked'],
      ['verifying', 'verifying'],
    ],
    // 监测与分诊（add-observations-and-triage D15、D22）：观察不改状态；交了就结束只在等验收时
    // （样例是 review_submitted），被取代从任何没结束的状态结束；取证记录不改状态。
    'task.observed': [
      ['queued', 'queued'],
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
    ],
    'task.auto_closed': [['verifying', 'done']],
    'task.evidence_checked': TASK_STATUSES.map((status) => [status, status]),
  }

  test('规则覆盖全部任务事件', () => {
    expect(Object.keys(TASK_EVENT_RULES).sort()).toEqual(Object.keys(expected).sort())
    expect(EVENT_TYPES.filter(isTaskEventType).sort() as string[]).toEqual(
      Object.keys(expected).sort(),
    )
  })

  const states: (TaskStatus | null)[] = [null, ...TASK_STATUSES]
  const cases = Object.keys(expected).flatMap((type) =>
    states.map((from) => [type as EventType, from] as const),
  )

  const payloadFor = (type: EventType, from: TaskStatus | null) => {
    if (type === 'task.requeued') return { reason: from === 'done' ? 'owner_return' : 'manual' }
    return samples[type].valid.payload
  }

  test.each(cases)('%s 作用于 %s', (type, from) => {
    const hit = expected[type]?.find(([f]) => f === from)
    const r = checkTaskEvent(from, { type, payload: payloadFor(type, from) } as never)
    if (hit) {
      expect(r).toEqual({ ok: true, data: hit[1] })
      if (from !== null && hit[1] !== from) expect(canTransition(from, hit[1])).toBe(true)
    } else {
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.code).toBe('invalid_transition')
    }
  })

  test('没人来领只在待领，没来取只在进行中（add-bot-connect D16）', () => {
    const waiting = { queued_seq: 3, role: 'aa', claim_id }
    for (const from of TASK_STATUSES) {
      const r = checkTaskEvent(from, { type: 'task.pickup_overdue', payload: waiting } as never)
      if (from === 'running') expect(r).toEqual({ ok: true, data: 'running' })
      else if (!r.ok) expect(r.error.code).toBe('invalid_transition')
      else throw new Error(`${from} 不该收下没来取`)
    }
  })

  test('verifying → running 只能由 task.returned 或换手触发', () => {
    for (const type of EVENT_TYPES.filter(isTaskEventType)) {
      const r = checkTaskEvent('verifying', {
        type,
        payload: payloadFor(type, 'verifying'),
      } as never)
      if (r.ok && r.data === 'running') expect(['task.returned', 'task.handed_off']).toContain(type)
    }
    expect(
      checkTaskEvent('verifying', {
        type: 'task.returned',
        payload: { submission_id, reason: '缺少价格一栏' },
      }),
    ).toEqual({ ok: true, data: 'running' })
    // 状态机允许验收中失败；等本人验收时不许改报失败由 store 另行拦。
    expect(
      checkTaskEvent('verifying', { type: 'task.failed', payload: { message: '放弃' } } as never),
    ).toEqual({ ok: true, data: 'failed' })
  })

  test('自动结束的去向由原因算出：被取代的审查从任何没结束的状态取消', () => {
    const superseded = {
      task: 't-1',
      reason: 'superseded',
      by_task: 't-2',
      by_submission: 's-0123456789abcdef',
    }
    for (const from of TASK_STATUSES) {
      const r = checkTaskEvent(from, { type: 'task.auto_closed', payload: superseded } as never)
      if ((TERMINAL_STATUSES as readonly string[]).includes(from)) expect(r.ok).toBe(false)
      else expect(r).toEqual({ ok: true, data: 'cancelled' })
    }
  })

  test('换手与试单结束的去向由载荷算出（add-role-claims D17）', () => {
    const handoff = samples['task.handed_off'].valid.payload as Record<string, unknown>
    const mode = (m: string, to: unknown = null) =>
      ({ type: 'task.handed_off', payload: { ...handoff, mode: m, to_claim: to } }) as never
    const mine = { claim_id, claimant: 'user', due_at: null }
    // 放回待领 → queued；接管 → running；待领只能转给角色。
    for (const from of ['running', 'blocked', 'verifying'] as const) {
      expect(checkTaskEvent(from, mode('release'))).toEqual({ ok: true, data: 'queued' })
      expect(checkTaskEvent(from, mode('takeover', mine))).toEqual({ ok: true, data: 'running' })
    }
    expect(checkTaskEvent('queued', mode('release')).ok).toBe(false)
    expect(checkTaskEvent('queued', mode('takeover', mine)).ok).toBe(false)
    // 终态不能换手。
    for (const from of ['done', 'failed', 'cancelled'] as const) {
      expect(checkTaskEvent(from, mode('reassign', handoff.to_claim)).ok).toBe(false)
    }
    const finished = (part: string, passed: boolean) =>
      ({
        type: 'task.trial_finished',
        payload: { run_id: 'tr-0123456789ab', part, passed, reason: 'submitted' },
      }) as never
    // 主任务通过 → done，没通过 → cancelled；不从 failed 出发（不加 failed → cancelled）。
    expect(checkTaskEvent('verifying', finished('main', true))).toEqual({ ok: true, data: 'done' })
    expect(checkTaskEvent('verifying', finished('main', false))).toEqual({
      ok: true,
      data: 'cancelled',
    })
    expect(checkTaskEvent('failed', finished('main', false)).ok).toBe(false)
    // 诱饵只从待领结束。
    expect(checkTaskEvent('queued', finished('decoy', true))).toEqual({
      ok: true,
      data: 'cancelled',
    })
    expect(checkTaskEvent('running', finished('decoy', false)).ok).toBe(false)
    // 卡住原因 claim_expired 只能由 task.claim_expired 产生。
    const expiredBlock = {
      type: 'task.blocked',
      payload: { reason: 'claim_expired', message: 'x' },
    } as never
    expect(checkTaskEvent('running', expiredBlock).ok).toBe(false)
  })

  test('已完成的任务不能再运行（task-ledger 场景）', () => {
    const r = checkTaskEvent('done', {
      type: 'task.claimed',
      payload: samples['task.claimed'].valid.payload,
    } as never)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe('invalid_transition')
  })

  test('卡住只从执行中进入，不能在卡住时再卡一次', () => {
    const blocked = { type: 'task.blocked', payload: { reason: 'question', message: 'x' } } as never
    expect(checkTaskEvent('running', blocked)).toEqual({ ok: true, data: 'blocked' })
    for (const from of ['queued', 'verifying', 'blocked'] as const)
      expect(checkTaskEvent(from, blocked).ok).toBe(false)
  })

  test('task.requeued 的 reason 必须与来源状态匹配', () => {
    const manual = { type: 'task.requeued', payload: { reason: 'manual' } } as never
    const returned = { type: 'task.requeued', payload: { reason: 'owner_return' } } as never
    expect(checkTaskEvent('failed', manual)).toEqual({ ok: true, data: 'queued' })
    expect(checkTaskEvent('failed', returned)).toMatchObject({
      error: { message: '任务状态为 failed，task.requeued 的 reason 应为 manual' },
    })
    expect(checkTaskEvent('done', returned)).toEqual({ ok: true, data: 'queued' })
    expect(checkTaskEvent('done', manual)).toMatchObject({
      error: { message: '任务状态为 done，task.requeued 的 reason 应为 owner_return' },
    })
    const rework = { type: 'task.requeued', payload: { reason: 'flow_rework' } } as never
    const backup = { type: 'task.requeued', payload: { reason: 'flow_backup' } } as never
    expect(checkTaskEvent('done', rework)).toEqual({ ok: true, data: 'queued' })
    expect(checkTaskEvent('failed', backup)).toEqual({ ok: true, data: 'queued' })
    expect(checkTaskEvent('failed', rework).ok).toBe(false)
    expect(checkTaskEvent('done', backup).ok).toBe(false)
    for (const from of ['queued', 'running', 'verifying', 'blocked', 'cancelled'] as const)
      for (const event of [manual, returned, rework, backup])
        expect(checkTaskEvent(from, event).ok).toBe(false)
  })

  test('非任务事件不涉及状态', () => {
    expect(checkTaskEvent(null, { type: 'hub.rebuilt', payload: {} } as never)).toEqual({
      ok: true,
      data: null,
    })
  })
})
