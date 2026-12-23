import { describe, expect, test } from 'bun:test'
import {
  canTransition,
  checkTaskEvent,
  DELIVERY_ONLY_EVENT_TYPES,
  DELIVERY_TASK_EVENT_TYPES,
  deliverableVersion,
  EVENT_SCOPES,
  EVENT_TYPES,
  type EventType,
  isTaskEventType,
  ledgerEvent,
  ledgerEventDraft,
  parseLedgerEvent,
  parseLedgerEventDraft,
  TASK_EVENT_RULES,
  TASK_STATUSES,
  type TaskStatus,
  TERMINAL_STATUSES,
  UNAVAILABLE_KNOWLEDGE,
  withDeliverableDefaults,
} from '../src/index.ts'
import { MISSING_FIELD, VALID_PAYLOADS } from './fixtures/observation-events.ts'
import { fixedOf, tallied } from './fixtures/outcome-events.ts'

const ts = '2026-10-24T08:00:00.000Z'
const contract = { goal: 'g', workspace: 'ws/product-res', role: 'developer', executor: 'fake' }
const result = { summary: 's', executor: 'fake', node_id: 'n1' }
const task = { workspace: 'ws/product-res', task_id: 't_1' }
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
  workspace: 'ws/product-res',
  owner: 'user',
  deliverable: 'general',
}
const claim_id = 'c-0123456789abcdef'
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

/** 每种事件一个合法样例（只写 type 之外的信封字段与载荷）与一个非法样例。 */
const samples: Record<
  EventType,
  { valid: Record<string, unknown>; invalid: Record<string, unknown> }
> = {
  'policy.changed': {
    valid: { payload: { from: null, to: '012345abcdef', added: [sha], removed: [] } },
    invalid: { payload: { from: null, to: 'invalid', added: [sha], removed: [] } },
  },
  'policy.decided': {
    valid: {
      ...task,
      payload: {
        task_id: task.task_id,
        request: { tool: 'Bash', actions: ['tool:Bash', 'git.push'], command: 'git push' },
        level: 'user',
        matched_rules: [],
        actions: [{ action: 'git.push', level: 'user', matched_rules: [], guarded: false }],
      },
    },
    invalid: { ...task, payload: { level: 'always' } },
  },
  'task.created': {
    valid: { ...task, payload: { contract: { kind: 'managed', ...contract } } },
    invalid: {
      ...task,
      payload: { contract: { kind: 'managed', ...contract, workspace: undefined } },
    },
  },
  'task.policy_changed': {
    valid: { ...task, payload: { policy_seq: 10, rules: [sha] } },
    invalid: { ...task, payload: { policy_seq: 0, rules: [sha] } },
  },
  'task.started': {
    valid: { ...task, payload: { node_id: 'n1', lease_id: 'l1', attempt: 1 } },
    invalid: { ...task, payload: { node_id: 'n1', lease_id: 'l1', attempt: 0 } },
  },
  'task.attempt_ended': {
    valid: { ...task, payload: { attempt: 1, reason: 'failed', last_report: '执行器退出' } },
    invalid: { ...task, payload: { attempt: 1, reason: 'unknown' } },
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
  'task.verifying': {
    valid: { ...task, payload: { node_id: 'n1' } },
    invalid: { workspace: 'ws/product-res', payload: { node_id: 'n1' } },
  },
  'task.done': {
    valid: { ...task, payload: { result } },
    invalid: { ...task, payload: {} },
  },
  'task.failed': {
    valid: { ...task, payload: { message: '用户放弃' } },
    invalid: { ...task, payload: {} },
  },
  'task.reported': {
    valid: {
      ...task,
      payload: { attempt: 1, lease_id: 'l1', status: 'progress', summary: '完成数据层' },
    },
    invalid: {
      ...task,
      payload: { attempt: 1, lease_id: 'l1', status: 'question', summary: '缺少问题' },
    },
  },
  'task.report_consumed': {
    valid: { ...task, payload: { attempt: 1, lease_id: 'l1', report_seq: 1 } },
    invalid: { ...task, payload: { attempt: 1, lease_id: 'l1', report_seq: 0 } },
  },
  'task.report_conflict': {
    valid: { ...task, payload: { attempt: 1, lease_id: 'l1', report_seq: 1, observed: 'idle' } },
    invalid: {
      ...task,
      payload: { attempt: 1, lease_id: 'l1', report_seq: 1, observed: 'unknown' },
    },
  },
  'task.blocked': {
    valid: { ...task, payload: { reason: 'question', message: '哪个分支？', tail: ['> ?'] } },
    invalid: { ...task, payload: { reason: 'tired', message: 'x' } },
  },
  'task.reply_dropped': {
    valid: {
      ...task,
      payload: { reply_id: 'r-1', reason: 'round_closed', message: '授权回合已关闭' },
    },
    invalid: { ...task, payload: { reply_id: 'r-1', reason: 'unknown', message: '拒收' } },
  },
  'task.out_of_band': {
    valid: { ...task, payload: { id: 'oob-1', kind: 'session_removed' } },
    invalid: { ...task, payload: { id: 'oob-1', kind: 'approval_outside_raindown' } },
  },
  'task.unblocked': {
    valid: { ...task, payload: { note: '用 main', reply_id: 'r-1' } },
    invalid: { ...task, payload: { note: 1 } },
  },
  'task.reply_fetched': {
    valid: { ...task, payload: { reply_id: 'r-1', lease_id: 'l1' } },
    invalid: { ...task, payload: { reply_id: 'bad', lease_id: 'l1' } },
  },
  'task.replied': {
    valid: { ...task, payload: { reply_id: 'r-1', kind: 'text', text: '用 main' } },
    invalid: { ...task, payload: { reply_id: 'r-1', kind: 'text' } },
  },
  'task.requeued_with_reply': {
    valid: { ...task, payload: { reply_id: 'r-1', session: 'sess-1' } },
    invalid: { ...task, payload: { reply_id: 'bad' } },
  },
  'task.requeued': {
    valid: { ...task, payload: { reason: 'lease_expired' } },
    invalid: { ...task, payload: { reason: 'because' } },
  },
  'task.cancel_requested': {
    valid: { ...task, payload: { reason: '不需要了' } },
    invalid: { task_id: 't_1', payload: {} },
  },
  'task.cancelled': {
    valid: { ...task, payload: { node_id: 'n1' } },
    invalid: { ...task, payload: { node_id: 'bad id' } },
  },
  'task.lease_expired': {
    valid: { ...task, payload: { lease_id: 'l1', node_id: 'n1', expired_at: ts, attempt: 1 } },
    invalid: { ...task, payload: { lease_id: 'l1', node_id: 'n1', attempt: 1 } },
  },
  'task.reply_delegated': {
    valid: {
      ...task,
      payload: { task_id: 't_1', block_seq: 7, kind: 'question', deadline: ts },
    },
    invalid: {
      ...task,
      payload: { task_id: 't_1', block_seq: 7, kind: 'no_progress', deadline: ts },
    },
  },
  'task.reply_escalated': {
    valid: { ...task, payload: { reason: 'timeout', block_seq: 7 } },
    invalid: { ...task, payload: { reason: 'bored' } },
  },
  'task.reply_observed': {
    valid: {
      workspace: 'ws/product-res',
      payload: {
        task_id: 't-1',
        block_seq: 7,
        delegation_seq: 8,
        kind: 'awaiting_approval',
        decision_id: 6,
        decision: 'approve',
        reason: '只读检查',
      },
    },
    invalid: {
      workspace: 'ws/product-res',
      payload: {
        task_id: 't-1',
        block_seq: 7,
        delegation_seq: 8,
        kind: 'question',
        decision: 'maybe',
        reason: 'x',
      },
    },
  },
  'task.branch_reported': {
    valid: { ...task, payload: { branch: 'ustclhx/t-1' } },
    invalid: { ...task, payload: { branch: 'feature/../main' } },
  },
  'lease.granted': {
    valid: {
      ...task,
      payload: { lease_id: 'l1', node_id: 'n1', token_sha256: sha, ttl_s: 60, expires_at: ts },
    },
    invalid: {
      ...task,
      payload: {
        lease_id: 'l1',
        node_id: 'n1',
        token_sha256: 'plain-token',
        ttl_s: 60,
        expires_at: ts,
      },
    },
  },
  'node.registered': {
    valid: {
      payload: {
        node_id: 'n1',
        hostname: 'mac',
        version: '0.0.0',
        capabilities: ['executor:fake'],
        executors: [{ type: 'fake', mode: 'headless' }],
        concurrency: 1,
      },
    },
    invalid: {
      payload: {
        node_id: 'n1',
        hostname: 'mac',
        version: '0',
        capabilities: ['X'],
        concurrency: 1,
      },
    },
  },
  'schedule.fired': {
    valid: {
      workspace: 'ws/global',
      payload: { rule_id: 'daily', planned_at: ts, missed: true, payload: { kind: 'patrol' } },
    },
    invalid: { payload: { rule_id: 'daily', planned_at: ts } },
  },
  'hub.started': {
    valid: { payload: { version: '0.0.0', pid: 123, runtime: 'bun', port: 7477 } },
    invalid: { payload: { version: '0.0.0', pid: 123, runtime: 'deno', port: 7477 } },
  },
  'hub.resumed': {
    valid: { payload: { slept_ms: 3_600_000, extended_leases: 2 } },
    invalid: { payload: { slept_ms: -1, extended_leases: 0 } },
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
  'user.instruction': {
    valid: { workspace: 'ws/global', payload: { text: '看看昨天的部署', via: 'telegram' } },
    invalid: { payload: { text: '缺少 workspace', via: 'telegram' } },
  },
  'supervisor.wake_started': {
    valid: {
      ...task,
      payload: {
        task_id: 't_1',
        workspace: 'ws/product-res',
        origin: 'reply',
        events: [3, 5],
        generation: 2,
      },
    },
    invalid: {
      ...task,
      payload: { task_id: 't_1', workspace: 'ws/product-res', origin: 'patrol', events: [] },
    },
  },
  'supervisor.answered': {
    valid: { ...task, payload: { item_id: 'sup.12', text: 'B', via: 'telegram' } },
    invalid: { payload: { item_id: 'sup.12', text: 'B' } },
  },
  'supervisor.release': {
    valid: { workspace: 'ws/product-res', payload: { queue: 'autonomous' } },
    invalid: { workspace: 'ws/product-res', payload: { queue: 'reply' } },
  },
  'supervisor.scheduler_initialized': {
    valid: { payload: { up_to_seq: 0 } },
    invalid: { payload: { up_to_seq: -1 } },
  },
  'supervisor.observed_action': {
    valid: {
      workspace: 'ws/product-res',
      payload: { wake_task_id: 't-1', action: 'task_create', args: '{}', reason: 'observe' },
    },
    invalid: {
      workspace: 'ws/product-res',
      payload: { wake_task_id: 't-1', action: 'task_retry', args: '{}', reason: 'observe' },
    },
  },
  'supervisor.queue_dropped': {
    valid: {
      workspace: 'ws/product-res',
      payload: { queue: 'instruction', up_to_seq: 12, reason: 'disabled' },
    },
    invalid: {
      workspace: 'ws/product-res',
      payload: { queue: 'reply', up_to_seq: 12, reason: 'disabled' },
    },
  },
  'task_proposal.created': {
    valid: {
      workspace: 'ws/product-res',
      payload: {
        proposal_id: 'tp-1',
        wake_task_id: 't_1',
        draft: contract,
        decision: {
          title: '加缓存',
          expected_outcome: 'p95 降到 200ms',
          metric: 'p95 延迟',
          review_date: '2026-11-30',
        },
      },
    },
    invalid: {
      workspace: 'ws/product-res',
      payload: { proposal_id: 'p-1', wake_task_id: 't_1', draft: contract },
    },
  },
  'task_proposal.accepted': {
    valid: {
      workspace: 'ws/product-res',
      payload: {
        proposal_id: 'tp-1',
        task_id: 't_2',
        decision_path: 'internal/decisions/2026-10-26-cache.md',
      },
    },
    invalid: {
      workspace: 'ws/product-res',
      payload: { proposal_id: 'tp-1', task_id: 't_2', decision_path: '../x.md' },
    },
  },
  'task_proposal.rejected': {
    valid: { workspace: 'ws/product-res', payload: { proposal_id: 'tp-1', via: 'web' } },
    invalid: { payload: { proposal_id: 'tp-1' } },
  },
  'decision.review_due': {
    valid: { payload: { path: 'decisions/2026-10-26-cache.md', review_date: '2026-11-30' } },
    invalid: { payload: { path: 'decisions/x.md', review_date: '11/30' } },
  },
  'merge_request.created': {
    valid: {
      workspace: 'ws/product-res',
      payload: {
        request_id: 'mr-1a2b',
        wake_task_id: 't_1',
        pr: 'https://github.com/o/r/pull/12',
        review_task: 't_3',
        dev_task: 't_2',
        reviewed_sha: 'a'.repeat(40),
        auto_merge: false,
        item_id: 'mr.1a2b',
      },
    },
    invalid: {
      workspace: 'ws/product-res',
      payload: {
        request_id: 'x-1',
        wake_task_id: 't_1',
        pr: 'https://github.com/o/r/pull/12',
        review_task: 't_3',
        dev_task: 't_2',
        reviewed_sha: 'abc',
        auto_merge: true,
      },
    },
  },
  'merge_request.approved': {
    valid: {
      workspace: 'ws/product-res',
      payload: {
        item_id: 'mr.9',
        pr: 'https://github.com/o/r/pull/12',
        review_task: 't_3',
        approved_by: 'user',
        via: 'telegram',
      },
    },
    invalid: {
      workspace: 'ws/product-res',
      payload: { pr: 'https://github.com/o/r/issues/12', review_task: 't_3', approved_by: 'user' },
    },
  },
  'merge_request.rejected': {
    valid: {
      workspace: 'ws/product-res',
      payload: {
        item_id: 'mr.9',
        pr: 'https://github.com/o/r/pull/12',
        review_task: 't_3',
        note: '先别合',
        via: 'web',
      },
    },
    invalid: { workspace: 'ws/product-res', payload: { pr: 'https://github.com/o/r/pull/12' } },
  },
  'pr.subscribed': {
    valid: { ...task, payload: { pr: 'https://github.com/o/r/pull/12', role: 'author' } },
    invalid: { ...task, payload: { pr: 'https://github.com/o/r/pull/12', role: 'owner' } },
  },
  'pr.unsubscribed': {
    valid: { ...task, payload: { pr: 'https://github.com/o/r/pull/12', reason: 'user' } },
    invalid: {
      workspace: 'ws/product-res',
      payload: { pr: 'https://github.com/o/r/pull/12', reason: 'user' },
    },
  },
  'task.input_added': {
    valid: { ...task, payload: { source: 'pr', pr_event_seq: 7 } },
    invalid: { ...task, payload: { source: 'email', pr_event_seq: 7 } },
  },
  'task.input_delivered': {
    valid: { ...task, payload: { input_seqs: [8], lease_id: 'l1' } },
    invalid: { ...task, payload: { input_seqs: [], lease_id: 'l1' } },
  },
  'pr.wake_requested': {
    valid: {
      workspace: 'ws/product-res',
      task_id: 't_1',
      payload: { pr_event_seq: 7, reason: 'handback', note: '超出范围' },
    },
    invalid: { workspace: 'ws/product-res', payload: { pr_event_seq: 7, reason: 'please' } },
  },
  'pr.dispatched': {
    valid: { workspace: 'ws/product-res', payload: { pr_event_seq: 7 } },
    invalid: { workspace: 'ws/product-res', payload: { pr_event_seq: 0 } },
  },
  'pr.event': {
    valid: {
      workspace: 'ws/product-res',
      payload: {
        pr: 'https://github.com/o/r/pull/12',
        kind: 'issue_comment',
        actor: 'octo',
        actor_kind: 'human',
        allowed: false,
        text: '顺便把 X 删掉',
        url: 'https://github.com/o/r/pull/12#issuecomment-1',
        cursor: '2026-10-24T08:00:00.000Z|1',
      },
    },
    invalid: {
      workspace: 'ws/product-res',
      payload: {
        pr: 'https://github.com/o/r/pull/12',
        kind: 'issue_comment',
        actor: 'octo',
        actor_kind: 'human',
        allowed: false,
        text: 'x',
        url: 'https://evil.example/x',
        cursor: '2026-10-24T08:00:00.000Z|1',
      },
    },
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

  test('task.requeued 兼容旧载荷并校验重试身份、理由与策略版本', () => {
    const parse = (payload: Record<string, unknown>) =>
      ledgerEvent.safeParse(envelope('task.requeued', { ...task, payload }))
    expect(parse({ reason: 'manual', note: '旧理由' }).success).toBe(true)
    expect(
      parse({
        reason: 'manual',
        requested_by: 'supervisor',
        retry_reason: '  已恢复目录  ',
        policy_version: '012345abcdef',
      }).success,
    ).toBe(true)
    expect(parse({ reason: 'manual', requested_by: 'user' }).success).toBe(true)
    expect(parse({ reason: 'manual', requested_by: 'hub' }).success).toBe(false)
    for (const policy_version of ['invalid', '012345abcde', '012345abcdeF']) {
      expect(parse({ reason: 'manual', policy_version }).success).toBe(false)
    }
    for (const retry_reason of ['', '   ', 'x'.repeat(8193)]) {
      expect(parse({ reason: 'manual', retry_reason }).success).toBe(false)
    }
  })

  test('策略变化转交保留原判定版本，并校验新版本与撤回回复 id', () => {
    const payload = {
      reason: 'policy_changed',
      block_seq: 7,
      policy_version: '012345abcdef',
      to_version: 'abcdef012345',
      dropped_reply_id: 'r-policy',
    }
    const event = envelope('task.reply_escalated', { ...task, payload })
    expect(ledgerEvent.parse(event).payload).toEqual(payload)
    expect(
      ledgerEvent.safeParse({ ...event, payload: { ...payload, to_version: 'invalid' } }).success,
    ).toBe(false)
    expect(
      ledgerEvent.safeParse({ ...event, payload: { ...payload, dropped_reply_id: 'bad' } }).success,
    ).toBe(false)
  })

  test('信封：seq、ts、actor 与未知 type', () => {
    const good = envelope('hub.rebuilt', samples['hub.rebuilt'].valid)
    expect(ledgerEvent.safeParse({ ...good, seq: 0 }).success).toBe(false)
    expect(ledgerEvent.safeParse({ ...good, ts: '昨天' }).success).toBe(false)
    expect(ledgerEvent.safeParse({ ...good, actor: '' }).success).toBe(false)
    expect(ledgerEvent.safeParse({ ...good, type: 'lease.renewed' }).success).toBe(false)
    expect(ledgerEvent.safeParse({ ...good, extra: 1 }).success).toBe(false)
  })

  test('task.created 的合同补齐默认值', () => {
    const r = parseLedgerEvent(envelope('task.created', samples['task.created'].valid))
    expect(r.ok).toBe(true)
    if (r.ok && r.data.type === 'task.created' && r.data.payload.contract.kind === 'managed')
      expect(r.data.payload.contract.timeout_s).toBe(3600)
    expect(r.ok && r.data.type === 'task.created' && r.data.payload.contract.kind).toBe('managed')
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

  test('交付任务允许的事件名单只含作用域为 task 的事件', () => {
    expect([...DELIVERY_ONLY_EVENT_TYPES]).toEqual([
      'task.claimed',
      'task.submitted',
      'task.checked',
      'task.accepted',
      'task.returned',
      'task.handed_off',
      'task.claim_expired',
      'task.pickup_overdue',
      'task.trial_observed',
      'task.trial_finished',
      'task.observed',
      'task.auto_closed',
      'task.evidence_checked',
    ])
    expect([...DELIVERY_TASK_EVENT_TYPES].sort() as string[]).toEqual(
      [
        ...DELIVERY_ONLY_EVENT_TYPES,
        'task.blocked',
        'task.replied',
        'task.unblocked',
        'task.failed',
        'task.cancelled',
        'task.requeued',
      ].sort(),
    )
    for (const type of DELIVERY_TASK_EVENT_TYPES) expect(EVENT_SCOPES[type]).toBe('task')
    // 带任务编号但作用域为 none 的收件箱事件不在名单里，store 不按种类拦它们。
    expect(EVENT_SCOPES['inbox.item_created']).toBe('none')
    expect(EVENT_SCOPES['inbox.item_closed']).toBe('none')
    expect(DELIVERY_TASK_EVENT_TYPES as readonly string[]).not.toContain('inbox.item_created')
    // 托管派工专用的事件不在名单里。
    for (const type of [
      'task.started',
      'lease.granted',
      'task.verifying',
      'task.done',
      'task.reported',
    ])
      expect(DELIVERY_TASK_EVENT_TYPES as readonly string[]).not.toContain(type)
  })

  test('parse 辅助函数返回 invalid_event', () => {
    const r = parseLedgerEventDraft({ type: 'task.done', actor: 'hub', payload: {} })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe('invalid_event')
  })
})

describe('事件触发的状态转换', () => {
  /** 期望表：事件 → 允许的当前状态（null=任务不存在）→ 之后的状态。独立于实现手写。 */
  const expected: Record<string, [TaskStatus | null, TaskStatus][]> = {
    'policy.decided': TASK_STATUSES.map((status) => [status, status]),
    'task.created': [[null, 'queued']],
    'task.policy_changed': [
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
    ],
    'task.started': [['queued', 'running']],
    'task.attempt_ended': TASK_STATUSES.map((status) => [status, status]),
    'lease.granted': [['running', 'running']],
    // 交付任务（add-delivery-tasks D9）。
    'task.claimed': [['queued', 'running']],
    'task.submitted': [['running', 'verifying']],
    'task.checked': [['verifying', 'verifying']],
    'task.accepted': [['verifying', 'done']],
    'task.returned': [['verifying', 'running']],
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
    'task.reported': [['running', 'running']],
    'task.report_consumed': [
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
    ],
    'task.report_conflict': [
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
    ],
    'task.verifying': [['running', 'verifying']],
    'task.done': [
      ['running', 'done'],
      ['verifying', 'done'],
    ],
    'task.failed': [
      ['running', 'failed'],
      ['verifying', 'failed'],
      ['blocked', 'failed'],
    ],
    'task.blocked': [
      // 仅中枢的 isolation_unavailable（store 另行校验身份与消息，worker-credential-isolation 6.1）。
      ['queued', 'blocked'],
      ['running', 'blocked'],
      ['verifying', 'blocked'],
      ['blocked', 'blocked'],
    ],
    'task.out_of_band': TASK_STATUSES.map((status) => [status, status]),
    'task.reply_dropped': TASK_STATUSES.map((status) => [status, status]),
    'task.unblocked': [['blocked', 'running']],
    'task.replied': [['blocked', 'blocked']],
    'task.reply_fetched': [['blocked', 'blocked']],
    'task.requeued_with_reply': [['blocked', 'queued']],
    'task.requeued': [
      ['blocked', 'queued'],
      ['running', 'queued'],
      ['verifying', 'queued'],
      ['failed', 'queued'],
      ['done', 'queued'],
    ],
    'task.input_added': [
      ['queued', 'queued'],
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
      ['done', 'done'],
      ['failed', 'failed'],
    ],
    'task.input_delivered': [
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
    ],
    'task.cancel_requested': [
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
    ],
    'task.cancelled': [
      ['queued', 'cancelled'],
      ['running', 'cancelled'],
      ['verifying', 'cancelled'],
      ['blocked', 'cancelled'],
    ],
    'task.lease_expired': [
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
    ],
    'task.reply_delegated': [['blocked', 'blocked']],
    'task.reply_escalated': [['blocked', 'blocked']],
    'task.branch_reported': [
      ['running', 'running'],
      ['verifying', 'verifying'],
      ['blocked', 'blocked'],
    ],
    'supervisor.wake_started': [['queued', 'queued']],
    'task.pickup_overdue': [['queued', 'queued']],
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
    if (type === 'task.requeued')
      return {
        reason:
          from === 'done'
            ? 'input'
            : from === 'blocked' || from === 'failed'
              ? 'manual'
              : 'lease_expired',
      }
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
    // 托管任务验收中报失败照常（交付任务的拒绝在 store 按种类判断）。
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
      type: 'task.started',
      payload: samples['task.started'].valid.payload,
    } as never)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe('invalid_transition')
  })

  test('blocked → blocked 只接受 lease_held=false（本轮结束）', () => {
    const held = {
      type: 'task.blocked',
      payload: { reason: 'question', message: 'x', lease_held: true },
    } as never
    const ended = {
      type: 'task.blocked',
      payload: { reason: 'crashed', message: 'x', lease_held: false },
    } as never
    expect(checkTaskEvent('blocked', held).ok).toBe(false)
    expect(checkTaskEvent('blocked', ended)).toEqual({ ok: true, data: 'blocked' })
    expect(checkTaskEvent('running', held)).toEqual({ ok: true, data: 'blocked' })
  })

  test('task.requeued 的 reason 必须与来源状态匹配', () => {
    const manual = { type: 'task.requeued', payload: { reason: 'manual' } } as never
    const expired = { type: 'task.requeued', payload: { reason: 'lease_expired' } } as never
    expect(checkTaskEvent('running', manual).ok).toBe(false)
    expect(checkTaskEvent('blocked', expired).ok).toBe(false)
    expect(checkTaskEvent('failed', expired).ok).toBe(false)
    expect(checkTaskEvent('failed', manual)).toEqual({ ok: true, data: 'queued' })
    expect(checkTaskEvent('done', manual).ok).toBe(false)
    expect(checkTaskEvent('cancelled', manual).ok).toBe(false)
    // 因 PR 评论恢复（input）只用于已结束的 done / failed。
    const input = { type: 'task.requeued', payload: { reason: 'input', pr_event_seq: 3 } } as never
    expect(checkTaskEvent('done', input)).toEqual({ ok: true, data: 'queued' })
    expect(checkTaskEvent('failed', input)).toEqual({ ok: true, data: 'queued' })
    expect(checkTaskEvent('blocked', input).ok).toBe(false)
    expect(checkTaskEvent('running', input).ok).toBe(false)
    expect(checkTaskEvent('cancelled', input).ok).toBe(false)
  })

  test('非任务事件不涉及状态', () => {
    expect(checkTaskEvent(null, { type: 'hub.rebuilt', payload: {} } as never)).toEqual({
      ok: true,
      data: null,
    })
  })
})
