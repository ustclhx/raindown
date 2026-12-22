import type { ObservationEventType } from '../../src/index.ts'

/**
 * 监测与分诊 11 种新事件的载荷夹具（add-observations-and-triage 1A.8、D17）。1B 直接复用：
 * - `VALID_PAYLOADS`：每种事件的每个分支一份完整、非空的合法载荷（可省的字段也写上）；
 * - `MISSING_FIELD`：每种事件去掉一个必填字段；
 * - `CROSS_BRANCH`：把一个分支才有的字段放进另一个分支。
 * 编号、时间、摘要都是虚构的固定值。
 */

export const HEX64 = 'a'.repeat(64)
const LIB = '0123456789abcdef'
const TASK = 't-20261221-080000-abc123'
const TASK2 = 't-20261221-090000-def456'
const SUB = 's-0123456789abcdef'
const SUB2 = 's-fedcba9876543210'
const AT = '2026-12-21T08:00:00.000Z'
const DAY = '2026-12-21'

export const KEY = {
  role: 'triage-bot',
  rule: 'site-down',
  cond: '0123456789abcdef',
  // 对象摘要像密钥，运行时拼出来，免得扫描误报。
  subject_key: ['abcdef', '012345'].join(''),
}
const SAMPLES = { lib: LIB, rows: [41, 42, 43], total: 3 }
const BOUND = { received_at: AT, lib: LIB, row: 43 }
export const PROVENANCE = { external: true as const, via: ['source:feed', `task:${TASK}`] }
export const PROBE_SNAPSHOT = {
  id: 'site',
  workspace: 'ws/demo',
  origin: 'internal',
  criteria: HEX64,
}

const counts = (ok: number, fail: number, unknown: number) => ({ ok, fail, unknown })

/** 一个事件的一个分支：名字只用于报错时指出是哪一份夹具。 */
export interface PayloadFixture {
  type: ObservationEventType
  branch: string
  payload: Record<string, unknown>
}

export const VALID_PAYLOADS: readonly PayloadFixture[] = [
  {
    type: 'observation.crossed',
    branch: 'opened',
    payload: {
      key: KEY,
      source: 'site',
      workspace: 'ws/demo',
      outcome: 'opened',
      task: TASK,
      n: 3,
      samples: SAMPLES,
      bound: BOUND,
      observed_at: AT,
      day: DAY,
    },
  },
  {
    type: 'observation.crossed',
    branch: 'attached',
    payload: {
      key: KEY,
      source: 'site',
      workspace: 'ws/demo',
      outcome: 'attached',
      task: TASK,
      n: 12,
      samples: { lib: LIB, rows: [44, 45, 46, 47, 48, 49, 50, 51, 52, 53], total: 12 },
      bound: { ...BOUND, row: 53 },
      observed_at: AT,
      day: DAY,
    },
  },
  {
    type: 'observation.recovered',
    branch: 'with-task',
    payload: {
      key: KEY,
      crossed_seq: 120,
      samples: { lib: LIB, rows: [44, 45, 46], total: 3 },
      bound: { ...BOUND, row: 46 },
      observed_at: AT,
      day: DAY,
      task: TASK,
    },
  },
  {
    type: 'observation.recovered',
    branch: 'without-task',
    payload: {
      key: KEY,
      crossed_seq: 120,
      samples: { lib: LIB, rows: [44, 45, 46], total: 3 },
      bound: { ...BOUND, row: 46 },
      observed_at: AT,
      day: DAY,
    },
  },
  {
    type: 'task.observed',
    branch: 'crossed',
    payload: { task: TASK, kind: 'crossed', ref_seq: 121 },
  },
  {
    type: 'task.observed',
    branch: 'recovered',
    payload: { task: TASK, kind: 'recovered', ref_seq: 130 },
  },
  {
    type: 'automation.fired',
    branch: 'data/limit_reached',
    payload: {
      role: 'triage-bot',
      rule: 'site-down',
      day: DAY,
      trigger: 'data',
      target: { source: 'site' },
      outcome: 'limit_reached',
    },
  },
  {
    type: 'automation.fired',
    branch: 'data/observation_limit',
    payload: {
      role: 'triage-bot',
      rule: 'site-down',
      day: DAY,
      trigger: 'data',
      target: { source: 'site' },
      outcome: 'observation_limit',
    },
  },
  {
    type: 'automation.fired',
    branch: 'data/misconfigured',
    payload: {
      role: 'triage-bot',
      rule: 'site-down',
      day: DAY,
      trigger: 'data',
      target: { source: 'site' },
      outcome: 'misconfigured',
      detail_code: 'act_capability',
    },
  },
  {
    type: 'automation.fired',
    branch: 'delivered/opened',
    payload: {
      role: 'reviewer',
      rule: 'audit',
      day: DAY,
      trigger: 'delivered',
      target: { task: TASK, submission_id: SUB },
      outcome: 'opened',
      task: TASK2,
    },
  },
  {
    type: 'automation.fired',
    branch: 'delivered/skipped_limit',
    payload: {
      role: 'reviewer',
      rule: 'audit',
      day: DAY,
      trigger: 'delivered',
      target: { task: TASK, submission_id: SUB },
      outcome: 'skipped_limit',
    },
  },
  {
    type: 'automation.fired',
    branch: 'delivered/misconfigured',
    payload: {
      role: 'reviewer',
      rule: 'audit',
      day: DAY,
      trigger: 'delivered',
      target: { task: TASK, submission_id: SUB },
      outcome: 'misconfigured',
      detail_code: 'external_reader_required',
    },
  },
  {
    type: 'automation.fired',
    branch: 'schedule/opened',
    payload: {
      role: 'weekly-bot',
      rule: 'weekly',
      day: DAY,
      trigger: 'schedule',
      target: { workspace: 'ws/demo' },
      planned_at: AT,
      outcome: 'opened',
      task: TASK2,
    },
  },
  {
    type: 'automation.fired',
    branch: 'schedule/limit_reached',
    payload: {
      role: 'weekly-bot',
      rule: 'weekly',
      day: DAY,
      trigger: 'schedule',
      target: { workspace: 'ws/demo' },
      planned_at: AT,
      outcome: 'limit_reached',
    },
  },
  {
    type: 'automation.fired',
    branch: 'schedule/misconfigured',
    payload: {
      role: 'weekly-bot',
      rule: 'weekly',
      day: DAY,
      trigger: 'schedule',
      target: { workspace: 'ws/demo' },
      planned_at: AT,
      outcome: 'misconfigured',
      detail_code: 'workspace_not_allowed',
    },
  },
  {
    type: 'suggestion.created',
    branch: 'task',
    payload: {
      id: 'sg-0123456789ab',
      workspace: 'ws/demo',
      by: 'triage-bot',
      kind: 'task',
      task: { goal: '复核状态', deliverable: 'triage', assignee: 'fixer' },
      why: '连续失败',
      touches: ['config', 'code'],
      target: '站点配置',
      from_task: TASK,
      replaces: 'sg-0123456789aa',
      provenance: PROVENANCE,
      digest: HEX64,
    },
  },
  {
    type: 'suggestion.approved',
    branch: 'task',
    payload: {
      id: 'sg-0123456789ab',
      fingerprint: HEX64,
      effect: { kind: 'task', task: TASK2, readonly: false },
      provenance_cleared: true,
    },
  },
  {
    type: 'suggestion.rejected',
    branch: 'with-reason',
    payload: { id: 'sg-0123456789ab', reason: '已处理' },
  },
  {
    type: 'suggestion.superseded',
    branch: 'by',
    payload: { id: 'sg-0123456789ab', by: 'sg-0123456789ac' },
  },
  {
    type: 'report.daily',
    branch: 'attention',
    payload: {
      date: '2026-12-20',
      planned_at: AT,
      sources: [
        {
          id: 'site',
          workspace: 'ws/demo',
          kind: 'probe',
          planned: counts(280, 5, 3),
          manual: counts(1, 0, 0),
          expected: 288,
          unknown_reasons: [{ code: 'secret_missing', count: 3 }],
          gaps: [{ from: '2026-12-20T02:00:00.000Z', to: '2026-12-20T03:00:00.000Z' }],
          insufficient: false,
        },
        {
          id: 'feed',
          workspace: 'ws/demo',
          kind: 'push',
          pushed: counts(40, 2, 0),
          expected: 48,
          unknown_reasons: [],
          gaps: [{ from: '2026-12-20T10:00:00.000Z', to: '2026-12-20T12:00:00.000Z' }],
          insufficient: true,
        },
      ],
      invalid_sources: ['broken-site'],
      automation: {
        opened: [
          { role: 'triage-bot', rule: 'site-down', task: TASK, subject_key: KEY.subject_key },
        ],
        observations: 4,
        limit_reached: [{ role: 'triage-bot', rule: 'site-down', count: 1 }],
        misconfigured: [{ role: 'reviewer', rule: 'audit', count: 1 }],
        observation_limit: [{ role: 'triage-bot', rule: 'site-down', count: 1 }],
      },
      tasks: { created: 3, done: 2, failed: [TASK2] },
      waiting: { verifying: 1, questions: 1, suggestions: 2, unclaimed: 1 },
      other: {
        policy: 1,
        retries: 1,
        quiet_blocked: 1,
        quiet_pickups: 1,
        decision_reviews: 1,
        supervisor_replies: 1,
        supervisor_cost_usd: 0.42,
        decide_items: 2,
        stale_knowledge: 3,
        patrol_reports: 1,
      },
      attention: true,
      attention_reasons: [
        'gap',
        'limit_reached',
        'misconfigured',
        'observation_limit',
        'task_failed',
        'insufficient',
        'invalid_source',
      ],
      insufficient: true,
    },
  },
  {
    type: 'task.auto_closed',
    branch: 'review_submitted',
    payload: { task: TASK2, reason: 'review_submitted', submission_id: SUB2 },
  },
  {
    type: 'task.auto_closed',
    branch: 'superseded',
    payload: { task: TASK2, reason: 'superseded', by_task: TASK, by_submission: SUB2 },
  },
  {
    type: 'task.evidence_checked',
    branch: 'started',
    payload: {
      task: TASK,
      submission_id: SUB,
      attempt: 2,
      phase: 'started',
      trigger: 'manual',
      source: PROBE_SNAPSHOT,
    },
  },
  {
    type: 'task.evidence_checked',
    branch: 'finished/fail',
    payload: {
      task: TASK,
      submission_id: SUB,
      attempt: 2,
      phase: 'finished',
      outcome: 'fail',
      code: 'http_503',
      http_status: 503,
      duration_ms: 120,
    },
  },
  {
    type: 'task.evidence_checked',
    branch: 'finished/unknown',
    payload: {
      task: TASK,
      submission_id: SUB,
      attempt: 1,
      phase: 'finished',
      outcome: 'unknown',
      code: 'source_changed',
      duration_ms: 0,
    },
  },
  {
    type: 'task.evidence_checked',
    branch: 'finished/pass',
    payload: {
      task: TASK,
      submission_id: SUB,
      attempt: 3,
      phase: 'finished',
      outcome: 'pass',
      code: 'ok',
      http_status: 200,
      duration_ms: 80,
    },
  },
]

const valid = (type: ObservationEventType, branch: string) => {
  const f = VALID_PAYLOADS.find((v) => v.type === type && v.branch === branch)
  if (!f) throw new Error(`没有 ${type} ${branch} 的合法夹具`)
  return f.payload
}
const without = (o: Record<string, unknown>, key: string) => {
  const { [key]: _drop, ...rest } = o
  return rest
}

/** 每种事件去掉一个必填字段（day、ref_seq 这类参与计数与配对的字段优先）。 */
export const MISSING_FIELD: readonly PayloadFixture[] = [
  {
    type: 'observation.crossed',
    branch: '缺 day',
    payload: without(valid('observation.crossed', 'opened'), 'day'),
  },
  {
    type: 'observation.recovered',
    branch: '缺 crossed_seq',
    payload: without(valid('observation.recovered', 'with-task'), 'crossed_seq'),
  },
  {
    type: 'task.observed',
    branch: '缺 ref_seq',
    payload: without(valid('task.observed', 'crossed'), 'ref_seq'),
  },
  {
    type: 'automation.fired',
    branch: '缺 day',
    payload: without(valid('automation.fired', 'data/limit_reached'), 'day'),
  },
  {
    type: 'suggestion.created',
    branch: '缺 digest',
    payload: without(valid('suggestion.created', 'task'), 'digest'),
  },
  {
    type: 'suggestion.approved',
    branch: '缺 fingerprint',
    payload: without(valid('suggestion.approved', 'task'), 'fingerprint'),
  },
  {
    type: 'suggestion.rejected',
    branch: '缺 id',
    payload: without(valid('suggestion.rejected', 'with-reason'), 'id'),
  },
  {
    type: 'suggestion.superseded',
    branch: '缺 by',
    payload: without(valid('suggestion.superseded', 'by'), 'by'),
  },
  {
    type: 'report.daily',
    branch: '缺 other',
    payload: without(valid('report.daily', 'attention'), 'other'),
  },
  {
    type: 'task.auto_closed',
    branch: '缺 submission_id',
    payload: without(valid('task.auto_closed', 'review_submitted'), 'submission_id'),
  },
  {
    type: 'task.evidence_checked',
    branch: '开始缺 source',
    payload: without(valid('task.evidence_checked', 'started'), 'source'),
  },
  {
    type: 'task.evidence_checked',
    branch: '完成缺 code',
    payload: without(valid('task.evidence_checked', 'finished/fail'), 'code'),
  },
  {
    type: 'automation.fired',
    branch: 'schedule 缺 planned_at',
    payload: without(valid('automation.fired', 'schedule/opened'), 'planned_at'),
  },
  {
    type: 'automation.fired',
    branch: 'opened 缺 task',
    payload: without(valid('automation.fired', 'delivered/opened'), 'task'),
  },
]

/** 跨分支串字段：每一份都是某个合法分支加上（或换成）另一个分支才有的字段。 */
export const CROSS_BRANCH: readonly PayloadFixture[] = [
  {
    type: 'observation.crossed',
    branch: '参与条数不等于 n',
    payload: { ...valid('observation.crossed', 'opened'), n: 2 },
  },
  {
    type: 'observation.crossed',
    branch: '行号重复',
    payload: {
      ...valid('observation.crossed', 'opened'),
      samples: { ...SAMPLES, rows: [41, 41, 43] },
    },
  },
  {
    type: 'observation.crossed',
    branch: '不足十条却漏列',
    payload: { ...valid('observation.crossed', 'opened'), samples: { ...SAMPLES, rows: [42, 43] } },
  },
  {
    type: 'observation.crossed',
    branch: '边界错库',
    payload: {
      ...valid('observation.crossed', 'opened'),
      bound: { ...BOUND, lib: '1234567890abcdef' },
    },
  },
  {
    type: 'observation.crossed',
    branch: '边界不是最后一行',
    payload: { ...valid('observation.crossed', 'opened'), bound: { ...BOUND, row: 42 } },
  },
  // automation.fired：三种触发各自的 target、结果、planned_at、task、detail_code 不能互串。
  {
    type: 'automation.fired',
    branch: 'data 带审查的 target',
    payload: {
      ...valid('automation.fired', 'data/limit_reached'),
      target: { task: TASK, submission_id: SUB },
    },
  },
  {
    type: 'automation.fired',
    branch: 'data 用 opened',
    payload: { ...valid('automation.fired', 'data/limit_reached'), outcome: 'opened', task: TASK },
  },
  {
    type: 'automation.fired',
    branch: 'data 带 planned_at',
    payload: { ...valid('automation.fired', 'data/limit_reached'), planned_at: AT },
  },
  {
    type: 'automation.fired',
    branch: 'delivered 用 limit_reached',
    payload: { ...valid('automation.fired', 'delivered/skipped_limit'), outcome: 'limit_reached' },
  },
  {
    type: 'automation.fired',
    branch: 'delivered 带 planned_at',
    payload: { ...valid('automation.fired', 'delivered/opened'), planned_at: AT },
  },
  {
    type: 'automation.fired',
    branch: 'schedule 用 skipped_limit',
    payload: { ...valid('automation.fired', 'schedule/limit_reached'), outcome: 'skipped_limit' },
  },
  {
    type: 'automation.fired',
    branch: 'schedule 用数据源 target',
    payload: { ...valid('automation.fired', 'schedule/opened'), target: { source: 'site' } },
  },
  {
    type: 'automation.fired',
    branch: 'skipped_limit 带 task',
    payload: { ...valid('automation.fired', 'delivered/skipped_limit'), task: TASK2 },
  },
  {
    type: 'automation.fired',
    branch: 'opened 带 detail_code',
    payload: { ...valid('automation.fired', 'schedule/opened'), detail_code: 'role_invalid' },
  },
  {
    type: 'automation.fired',
    branch: 'limit_reached 带 detail_code',
    payload: { ...valid('automation.fired', 'data/limit_reached'), detail_code: 'role_invalid' },
  },
  // 取证：开始与完成的字段不能互串。
  {
    type: 'task.evidence_checked',
    branch: '开始带 outcome',
    payload: { ...valid('task.evidence_checked', 'started'), outcome: 'pass' },
  },
  {
    type: 'task.evidence_checked',
    branch: '完成带 source',
    payload: { ...valid('task.evidence_checked', 'finished/fail'), source: PROBE_SNAPSHOT },
  },
  {
    type: 'task.evidence_checked',
    branch: '完成带 trigger',
    payload: { ...valid('task.evidence_checked', 'finished/fail'), trigger: 'manual' },
  },
  {
    type: 'task.evidence_checked',
    branch: '手动开始写成第 1 次',
    payload: { ...valid('task.evidence_checked', 'started'), attempt: 1 },
  },
  {
    type: 'task.evidence_checked',
    branch: '结果与结果码分类不一致',
    payload: { ...valid('task.evidence_checked', 'finished/fail'), outcome: 'pass' },
  },
  // 审查自动结束：两种原因的字段不能互串。
  {
    type: 'task.auto_closed',
    branch: 'review_submitted 带 by_task',
    payload: { ...valid('task.auto_closed', 'review_submitted'), by_task: TASK },
  },
  {
    type: 'task.auto_closed',
    branch: 'superseded 带 submission_id',
    payload: { ...valid('task.auto_closed', 'superseded'), submission_id: SUB2 },
  },
  // 观察：恢复的 crossed_seq 不进越线，越线的 outcome 不进 task.observed。
  {
    type: 'observation.crossed',
    branch: '越线带 crossed_seq',
    payload: { ...valid('observation.crossed', 'opened'), crossed_seq: 120 },
  },
  {
    type: 'observation.recovered',
    branch: '恢复带 outcome',
    payload: { ...valid('observation.recovered', 'with-task'), outcome: 'opened' },
  },
  {
    type: 'task.observed',
    branch: 'task.observed 用越线的 outcome',
    payload: { ...valid('task.observed', 'crossed'), kind: 'opened' },
  },
  // 日报：推送类不带计划与手动，探测类不带推送计数。
  {
    type: 'report.daily',
    branch: '设置有问题的数据源只收标识',
    payload: {
      ...valid('report.daily', 'attention'),
      invalid_sources: ['写坏的文件内容'],
    },
  },
  {
    type: 'report.daily',
    branch: '推送类带 planned',
    payload: {
      ...valid('report.daily', 'attention'),
      sources: [
        {
          id: 'feed',
          workspace: 'ws/demo',
          kind: 'push',
          pushed: counts(1, 0, 0),
          planned: counts(1, 0, 0),
          unknown_reasons: [],
          gaps: [],
          insufficient: false,
        },
      ],
    },
  },
  {
    type: 'report.daily',
    branch: '探测类带 pushed',
    payload: {
      ...valid('report.daily', 'attention'),
      sources: [
        {
          id: 'site',
          workspace: 'ws/demo',
          kind: 'probe',
          planned: counts(1, 0, 0),
          manual: counts(0, 0, 0),
          pushed: counts(1, 0, 0),
          unknown_reasons: [],
          gaps: [],
          insufficient: false,
        },
      ],
    },
  },
  {
    type: 'report.daily',
    branch: '有提醒却没有理由',
    payload: { ...valid('report.daily', 'attention'), attention_reasons: [] },
  },
  // 建议：效果里的任务编号只在 kind: task；没定义的 kind 一律拒绝。
  {
    type: 'suggestion.approved',
    branch: '效果用没定义的 kind',
    payload: {
      ...valid('suggestion.approved', 'task'),
      effect: { kind: 'kb_diff', task: TASK2, readonly: false },
    },
  },
  {
    type: 'suggestion.approved',
    branch: '任务编号放在外层',
    payload: { ...valid('suggestion.approved', 'task'), task: TASK2 },
  },
  {
    type: 'suggestion.created',
    branch: '内容用没定义的 kind',
    payload: { ...valid('suggestion.created', 'task'), kind: 'kb_diff' },
  },
]
