import { describe, expect, test } from 'bun:test'
import {
  BRIEF_CONTEXT_TOTAL_MAX_BYTES,
  BRIEF_GOAL_MAX_BYTES,
  BRIEF_LIST_GOAL_MAX_CHARS,
  BRIEF_LIST_ITEM_MAX_BYTES,
  BRIEF_MAX_BYTES,
  BRIEF_MORE,
  BRIEF_MORE_CONTRACT_FIRST,
  BRIEF_PINNED_ITEM_MAX_BYTES,
  type BriefHistoryPage,
  type BriefTask,
  briefHistoryPage,
  briefHistoryPageSchema,
  briefListItem,
  briefListItemSchema,
  type DeliverableSpec,
  deliverableSpec,
  EVENT_TYPES,
  HISTORY_PAGE_MAX_BYTES,
  type HistoryCursor,
  jsonBytes,
  type LedgerEvent,
  ledgerEvent,
  type Principal,
  ROLE_VISIBLE_EVENT_TYPES,
  type RoleEventView,
  roleEventView,
  roleEventViewSchema,
  type TaskBrief,
  type TaskEventOut,
  taskBrief,
  taskBriefSchema,
  taskView,
} from '../src/index.ts'

/**
 * 角色领到的任务说明、历史分页与列表项（add-role-claims 第 3 节，D6、D8）。
 * 全部是纯函数测试：事件夹具都先过账本的落账模式，保证是合法数据。
 */

const TASK = 't_brief'
const WS = 'ws/demo'
const VERSION = '0123456789abcdef'
const SHA = 'a'.repeat(64)
const POLICY = 'abcdef012345'
// 凭据编号在运行时拼出，不写成整段字面量。
const tokId = (n: number) => `tok_${n.toString(16).padStart(12, '0')}`
const claimId = (n: number) => `c-${n.toString(16).padStart(16, '0')}`
const subId = (n: number) => `s-${n.toString(16).padStart(16, '0')}`
const replyIdOf = (n: number) => `r-${n.toString(16).padStart(16, '0')}`

const principal = (id: string): Principal => ({
  id,
  name: id,
  kind: 'automated',
  owner: 'user',
  workspaces: [WS],
  can: [],
  claim_minutes: 120,
})
const ALPHA = principal('alpha')
const BETA = principal('beta')

// ---------- 夹具 ----------

const GENERAL: DeliverableSpec = deliverableSpec.parse({
  title: '通用结果单',
  fields: [
    { name: 'note', label: '说明', type: 'text', help: '写清楚做了什么' },
    { name: 'link', label: '证据', type: 'evidence' },
  ],
  checks: [
    { checker: 'required_fields', params: { fields: ['note'] } },
    { checker: 'human_confirm' },
  ],
})

interface TaskOptions {
  goal?: string
  context?: string[]
  spec?: DeliverableSpec
  status?: BriefTask['status']
  claim?: { claimant: string; claim: number; due_at?: string | null } | null
  assignee?: string
}

function makeTask(o: TaskOptions = {}): BriefTask {
  const t = taskView.parse({
    id: TASK,
    workspace: WS,
    status: o.status ?? 'running',
    contract: {
      kind: 'delivery',
      goal: o.goal ?? '整理对比表',
      workspace: WS,
      owner: 'user',
      deliverable: 'general',
      ...(o.context === undefined ? {} : { context: o.context }),
      ...(o.assignee === undefined ? {} : { assignee: o.assignee }),
    },
    deliverable: { name: 'general', version: VERSION, spec: o.spec ?? GENERAL },
    claim:
      o.claim === null || o.claim === undefined
        ? null
        : {
            claim_id: claimId(o.claim.claim),
            task_id: TASK,
            claimant: o.claim.claimant,
            credential: null,
            assigned_by: 'user',
            due_at: o.claim.due_at ?? null,
            paused_at: null,
            claimed_at: '2026-12-01T00:00:00.000Z',
            state: 'active',
            ended_at: null,
            end_reason: null,
          },
    attempt: 0,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    started_at: null,
    finished_at: null,
    cancel_requested: false,
    blocked: null,
    lease: null,
    result: null,
    created_by: 'user',
    origin: null,
    branch: null,
    last_activity_at: null,
  })
  return { ...t, stage: 'working' }
}

/** 按顺序造合法的账本事件（每条都过落账模式）。 */
class Ledger {
  events: LedgerEvent[] = []
  private n = 0
  push(type: string, actor: string, payload: unknown, scope: 'task' | 'none' = 'task') {
    this.n += 1
    const event = ledgerEvent.parse({
      seq: this.n,
      ts: new Date(Date.UTC(2026, 11, 1) + this.n * 1000).toISOString(),
      type,
      ...(scope === 'task' ? { workspace: WS, task_id: TASK } : { task_id: TASK }),
      actor,
      payload,
    }) as LedgerEvent
    this.events.push(event)
    return event
  }
  created(o: TaskOptions = {}) {
    return this.push('task.created', 'user', {
      contract: {
        kind: 'delivery',
        goal: o.goal ?? '整理对比表',
        workspace: WS,
        owner: 'user',
        deliverable: 'general',
        parent: 't_parent',
        idempotency_key: 'k-1',
        ...(o.context === undefined ? {} : { context: o.context }),
        ...(o.assignee === undefined ? {} : { assignee: o.assignee }),
      },
      mandate: { created_by: 'user', origin: 'user', policy_version: POLICY },
      deliverable: { name: 'general', version: VERSION, spec: o.spec ?? GENERAL },
    })
  }
  claimed(role: string, claim: number, cred = 1) {
    return this.push('task.claimed', `role:${role}`, {
      claim_id: claimId(claim),
      claimant: `role:${role}`,
      credential: { id: tokId(cred), role_id: role, kind: 'automated', delegate: false },
      due_at: '2026-12-02T00:00:00.000Z',
    })
  }
  question(role: string, text: string) {
    return this.push('task.blocked', `role:${role}`, {
      reason: 'question',
      message: '需要确认',
      question: {
        text,
        options: [
          { label: '甲', description: '按甲做' },
          { label: '乙', description: '按乙做' },
        ],
        recommended: '甲',
      },
      basis: 'reported',
      no_delegate: true,
    })
  }
  reply(n: number, text: string) {
    this.push('task.replied', 'user', { reply_id: replyIdOf(n), kind: 'text', text, via: 'web' })
    return this.push('task.unblocked', 'user', { reply_id: replyIdOf(n), note: '已回答' })
  }
  handoff(to: string, from: number | null, claim: number, note?: string) {
    return this.push('task.handed_off', 'user', {
      mode: 'reassign',
      from_claim_id: from === null ? null : claimId(from),
      previous_claim_id: from === null ? null : claimId(from),
      previous_claimant: from === null ? null : 'role:x',
      stop_confirmed_claim_id: from === null ? null : claimId(from),
      to_claim: {
        claim_id: claimId(claim),
        claimant: `role:${to}`,
        due_at: '2026-12-03T00:00:00.000Z',
      },
      ...(note === undefined ? {} : { note }),
    })
  }
  submitted(role: string, claim: number, sub: number, summary: string, fields: unknown[] = []) {
    return this.push('task.submitted', `role:${role}`, {
      submission_id: subId(sub),
      claim_id: claimId(claim),
      submit_key: `d:${SHA}`,
      credential: { id: tokId(1), role_id: role, kind: 'automated', delegate: false },
      on_behalf_of: null,
      digest: SHA,
      summary,
      fields,
      deliverable_version: VERSION,
    })
  }
  checked(sub: number) {
    return this.push('task.checked', 'hub', {
      submission_id: subId(sub),
      results: [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }],
    })
  }
  returned(sub: number, reason: string) {
    return this.push('task.returned', 'user', { submission_id: subId(sub), reason })
  }
}

const measure = (brief: TaskBrief) => jsonBytes(brief)

const storedQuestion = (event: LedgerEvent): string =>
  event.type === 'task.blocked' ? (event.payload.question?.text ?? '') : ''

/** 不含落单的代理项：截短没有切开任何字符。 */
const wellFormed = (s: string) =>
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)

/** 通用断言：上限、模式、计数与截短标记都对得上原文。 */
function checkBrief(brief: TaskBrief, task: BriefTask, events: readonly TaskEventOut[]) {
  expect(measure(brief)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
  expect(taskBriefSchema.parse(JSON.parse(JSON.stringify(brief)))).toEqual(brief)
  const goal = task.contract.goal
  expect(goal.startsWith(brief.goal)).toBe(true)
  expect(brief.goal_truncated).toBe(brief.goal !== goal)
  expect(wellFormed(brief.goal)).toBe(true)
  expect(jsonBytes(brief.goal)).toBeLessThanOrEqual(BRIEF_GOAL_MAX_BYTES)
  const context = task.contract.kind === 'delivery' ? (task.contract.context ?? []) : []
  expect(brief.context_omitted).toBe(context.length - brief.context.length)
  brief.context.forEach((item, i) => {
    const raw = context[i] as string
    expect(raw.startsWith(item.text)).toBe(true)
    expect(item.truncated).toBe(item.text !== raw)
  })
  expect(brief.context.reduce((n, c) => n + jsonBytes(c), 0)).toBeLessThanOrEqual(
    BRIEF_CONTEXT_TOTAL_MAX_BYTES,
  )
  const visible = events.map(roleEventView).filter((v) => v !== null)
  expect(brief.history_omitted).toBe(visible.length - brief.history.length)
  // 新的在前、连续：放进来的是最新的那几条。
  expect(brief.history.map((h) => h.seq)).toEqual(
    visible
      .slice(visible.length - brief.history.length)
      .map((v) => v.seq)
      .reverse(),
  )
  for (const item of Object.values(brief.pinned)) {
    expect(jsonBytes(item)).toBeLessThanOrEqual(BRIEF_PINNED_ITEM_MAX_BYTES)
  }
  const reducedOrOmitted = brief.deliverable_omitted || brief.deliverable?.fields_reduced === true
  expect(brief.more).toBe(reducedOrOmitted ? BRIEF_MORE_CONTRACT_FIRST : BRIEF_MORE)
  expect(brief.deliverable_omitted).toBe(brief.deliverable === null && task.deliverable !== null)
  expect(JSON.stringify(brief)).not.toContain(SHA)
}

/** 从头翻到底，核对每页上限、前进与拼接还原。新事件可以在第一页之后追加。 */
function readAll(
  events: () => readonly TaskEventOut[],
  afterFirst?: () => void,
): { pages: BriefHistoryPage[]; restored: RoleEventView[] } {
  const pages: BriefHistoryPage[] = []
  let cursor: HistoryCursor | undefined
  for (;;) {
    const result = briefHistoryPage(events(), cursor)
    if (!result.ok) throw new Error(result.error.message)
    const page = result.data
    expect(jsonBytes(page)).toBeLessThanOrEqual(HISTORY_PAGE_MAX_BYTES)
    expect(briefHistoryPageSchema.parse(JSON.parse(JSON.stringify(page)))).toEqual(page)
    expect(page.items.length).toBeGreaterThan(0)
    pages.push(page)
    if (pages.length === 1) afterFirst?.()
    if (page.next === null) break
    cursor = { until_seq: page.until_seq, next: page.next }
    expect(pages.length).toBeLessThan(10_000)
  }
  const restored: RoleEventView[] = []
  let chunks: string[] = []
  for (const page of pages) {
    expect(page.until_seq).toBe(pages[0]?.until_seq as number)
    for (const item of page.items) {
      if ('event' in item) {
        restored.push(item.event)
        continue
      }
      expect(wellFormed(item.chunk)).toBe(true)
      expect(item.part).toBe(chunks.length)
      chunks.push(item.chunk)
      if (chunks.length === item.parts) {
        restored.push(roleEventViewSchema.parse(JSON.parse(chunks.join(''))))
        chunks = []
      }
    }
  }
  expect(chunks).toEqual([])
  return { pages, restored }
}

const visibleViews = (events: readonly TaskEventOut[], until = Number.POSITIVE_INFINITY) =>
  events
    .filter((e) => e.seq <= until)
    .map(roleEventView)
    .filter((v) => v !== null)

// ---------- 白名单 ----------

describe('角色看到的事件经过净化（D6）', () => {
  test('白名单之外的事件全部滤掉：收件箱、主管、策略、试单、托管执行', () => {
    const hidden = EVENT_TYPES.filter(
      (t) => !(ROLE_VISIBLE_EVENT_TYPES as readonly string[]).includes(t),
    )
    for (const name of [
      'inbox.item_created',
      'inbox.item_closed',
      'supervisor.answered',
      'policy.decided',
      'task.trial_observed',
      'task.trial_finished',
      'task.reported',
      'task.reply_fetched',
    ]) {
      expect(hidden).toContain(name as never)
    }
    for (const type of hidden) {
      const event = { seq: 9, ts: '2026-12-01T00:00:00.000Z', type, task_id: TASK, actor: 'hub' }
      expect(roleEventView({ ...event, payload: {} } as unknown as TaskEventOut)).toBeNull()
    }
  })

  test('白名单里的每类都留下，载荷只含挑出的字段', () => {
    const l = new Ledger()
    l.created({ context: ['brain/a.md'], assignee: 'alpha' })
    l.claimed('alpha', 1)
    l.question('alpha', '用哪个版本？')
    l.reply(1, '用新版')
    l.submitted('alpha', 1, 1, '做完了', [{ name: 'note', type: 'text', text: '已改' }])
    l.checked(1)
    l.returned(1, '缺证据')
    l.push('task.blocked', 'role:alpha', {
      reason: 'other',
      message: '缺权限',
      missing: '仓库权限',
      basis: 'reported',
      no_delegate: true,
    })
    l.push('task.unblocked', 'user', {})
    l.submitted('alpha', 1, 2, '补了证据')
    l.checked(2)
    l.push('task.accepted', 'user', { submission_id: subId(2), self_confirmed: false, note: '好' })
    l.push('task.failed', 'user', { message: '放弃' })
    l.push('task.requeued', 'user', {
      reason: 'manual',
      requested_by: 'user',
      policy_version: POLICY,
    })
    l.handoff('beta', 1, 2, '接着做')
    l.push('task.claim_expired', 'hub', {
      claim_id: claimId(2),
      due_at: '2026-12-03T00:00:00.000Z',
    })
    l.push('task.cancelled', 'user', { reason: '不做了', node_id: 'n1' })
    const views = l.events.map(roleEventView)
    expect(views.every((v) => v !== null)).toBe(true)
    expect(new Set(views.map((v) => v?.type))).toEqual(new Set(ROLE_VISIBLE_EVENT_TYPES))
    for (const v of views) expect(roleEventViewSchema.parse(v)).toEqual(v as RoleEventView)

    const byType = (t: string) =>
      views.find((v) => v?.type === t)?.payload as Record<string, unknown>
    // 建任务只留目标、上下文与约定副本。
    expect(Object.keys(byType('task.created'))).toEqual(['contract', 'deliverable'])
    expect(byType('task.created').contract).toEqual({ goal: '整理对比表', context: ['brain/a.md'] })
    // 结果单没有提交键与摘要。
    const submitted = byType('task.submitted')
    expect(submitted).not.toHaveProperty('submit_key')
    expect(submitted).not.toHaveProperty('digest')
    expect(submitted.summary).toBe('做完了')
    // 回复不带回复渠道、策略与代回复理由。
    expect(byType('task.replied')).toEqual({ reply_id: replyIdOf(1), kind: 'text', text: '用新版' })
    expect(byType('task.requeued')).toEqual({ reason: 'manual', requested_by: 'user' })
    expect(byType('task.cancelled')).toEqual({ reason: '不做了' })
    expect(byType('task.blocked')).not.toHaveProperty('no_delegate')
    const all = JSON.stringify(views)
    for (const secret of [SHA, POLICY, 't_parent', 'k-1', 'mandate', 'assignee', 'via']) {
      expect(all).not.toContain(secret)
    }
  })

  test('任务说明与历史页里也没有提交键、摘要和白名单外的事件', () => {
    const l = new Ledger()
    l.created()
    l.claimed('alpha', 1)
    l.push(
      'inbox.item_created',
      'hub',
      { item_id: 'blk.1', level: 'decide', source: 'task', source_ref: TASK, title: '收件箱条目' },
      'none',
    )
    l.submitted('alpha', 1, 1, '做完了')
    const task = makeTask({ claim: { claimant: 'role:alpha', claim: 1 } })
    const brief = taskBrief(task, l.events, ALPHA)
    const page = briefHistoryPage(l.events)
    for (const text of [JSON.stringify(brief), JSON.stringify(page)]) {
      expect(text).not.toContain(SHA)
      expect(text).not.toContain('submit_key')
      expect(text).not.toContain('inbox')
    }
    expect(brief.history.map((h) => h.kind)).toEqual([
      'task.submitted',
      'task.claimed',
      'task.created',
    ])
  })
})

// ---------- 任务说明 ----------

/** 一个 4000 字的目标，按编码 12,011 字节以上（D8 的反例）。 */
const LONG_GOAL = `${'目'.repeat(3990)}${'"'.repeat(5)}${'\u0007'.repeat(5)}`

/** 一份合法约定：5 个选择字段、每个 20 个长选项，只算字段数组就有 11,246 字节以上（D8 的反例）。 */
function bigSpec(): DeliverableSpec {
  return deliverableSpec.parse({
    title: '大约定',
    fields: Array.from({ length: 5 }, (_, f) => ({
      name: `pick_${f}`,
      label: `选择 ${f}`,
      type: 'choice',
      help: '从下面的选项里挑一个最符合的'.repeat(4),
      options: Array.from({ length: 20 }, (_, o) =>
        `${f}-${o} ${'option text '.repeat(8)}`.slice(0, 100),
      ),
    })),
    checks: [{ checker: 'required_fields', params: { fields: ['pick_0', 'pick_1'] } }],
  })
}

describe('领到的任务说明不超过 8 KB（D8）', () => {
  test('两个反例：11,246 字节的字段数组、4000 字的目标', () => {
    const spec = bigSpec()
    expect(jsonBytes(spec.fields)).toBeGreaterThanOrEqual(11_246)
    expect(jsonBytes(spec)).toBeLessThan(16 * 1024)
    expect(LONG_GOAL.length).toBe(4000)
    expect(jsonBytes(LONG_GOAL)).toBeGreaterThanOrEqual(12_011)

    // 只有大约定。
    const l1 = new Ledger()
    l1.created({ spec })
    const t1 = makeTask({ spec })
    const b1 = taskBrief(t1, l1.events, ALPHA)
    checkBrief(b1, t1, l1.events)
    expect(b1.deliverable?.fields_reduced).toBe(true)
    expect(b1.deliverable?.fields).toEqual(
      spec.fields.map((f) => ({
        name: f.name,
        type: 'choice',
        required: ['pick_0', 'pick_1'].includes(f.name),
      })),
    )
    expect(b1.more).toContain('交结果前先用 task_show 加 section=contract')

    // 只有长目标。
    const l2 = new Ledger()
    l2.created({ goal: LONG_GOAL })
    const t2 = makeTask({ goal: LONG_GOAL })
    const b2 = taskBrief(t2, l2.events, ALPHA)
    checkBrief(b2, t2, l2.events)
    expect(b2.goal_truncated).toBe(true)
    expect(b2.deliverable?.fields_reduced).toBe(false)
    expect(b2.more).toBe(BRIEF_MORE)
    expect(b2.more).toContain('section=contract')

    // 两个都有：仍不超过，标明目标截短、约定精简或省略。
    const l3 = new Ledger()
    l3.created({ goal: LONG_GOAL, spec })
    const t3 = makeTask({ goal: LONG_GOAL, spec })
    const b3 = taskBrief(t3, l3.events, ALPHA)
    checkBrief(b3, t3, l3.events)
    expect(b3.goal_truncated).toBe(true)
    expect(b3.deliverable === null || b3.deliverable.fields_reduced).toBe(true)
    expect(b3.more).toBe(BRIEF_MORE_CONTRACT_FIRST)
  })

  test('放不下精简约定时整段省略，并提示先读 contract', () => {
    // 超出合法范围的输入只对纯函数测：40 个长字段名。
    const spec = {
      ...GENERAL,
      fields: Array.from({ length: 300 }, (_, i) => ({
        name: `field_${'x'.repeat(30)}_${i}`,
        label: '字段',
        type: 'text' as const,
        help: '',
        max_length: 10,
      })),
    }
    const l = new Ledger()
    l.created()
    const t = { ...makeTask(), deliverable: { name: 'general', version: VERSION, spec } }
    const b = taskBrief(t, l.events, ALPHA)
    expect(measure(b)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
    expect(b.deliverable).toBeNull()
    expect(b.deliverable_omitted).toBe(true)
    expect(b.more).toBe(BRIEF_MORE_CONTRACT_FIRST)
  })

  test('超范围的输入（目标 20000 字、上下文 50 条）仍不超过', () => {
    const goal = '长"\n'.repeat(6667).slice(0, 20_000)
    const context = Array.from({ length: 50 }, (_, i) => `上下文 ${i} ${'说明'.repeat(250)}`)
    const t = { ...makeTask(), contract: { ...makeTask().contract, goal, context } } as BriefTask
    const b = taskBrief(t, [], ALPHA)
    checkBrief(b, t, [])
    expect(b.goal_truncated).toBe(true)
    expect(b.context.every((c) => c.truncated)).toBe(true)
    expect(b.context_omitted).toBeGreaterThan(40)
  })

  test('100 轮往返后，最早没回答的提问仍置顶，换手留言与三行记录都在', () => {
    const l = new Ledger()
    l.created({
      goal: LONG_GOAL,
      context: Array.from({ length: 20 }, (_, i) => `ctx-${i}-${'路'.repeat(150)}`),
    })
    l.claimed('alpha', 1)
    const question = l.question('alpha', '数据源用 A 还是 B？')
    l.handoff('beta', 1, 2, '前一位卡在数据源上，先按 A 做')
    for (let i = 0; i < 100; i++) {
      l.submitted('beta', 2, i + 1, `第 ${i} 版"结论"\n${'内容'.repeat(60)}`)
      l.checked(i + 1)
      l.returned(i + 1, `第 ${i} 次退回：${'还差一点'.repeat(30)}`)
    }
    const t = makeTask({
      goal: LONG_GOAL,
      context: Array.from({ length: 20 }, (_, i) => `ctx-${i}-${'路'.repeat(150)}`),
      claim: { claimant: 'role:beta', claim: 2, due_at: '2026-12-03T00:00:00.000Z' },
    })
    const b = taskBrief(t, l.events, BETA)
    checkBrief(b, t, l.events)
    expect(b.pinned.open_question).toEqual({
      seq: question.seq,
      at: question.ts,
      by: 'role:alpha',
      text: '数据源用 A 还是 B？',
      truncated: false,
    })
    expect(b.pinned.last_handoff_note?.text).toBe('前一位卡在数据源上，先按 A 做')
    expect(b.pinned.last_return_reason?.text).toStartWith('第 99 次退回')
    expect(b.claim).toEqual({
      claim_id: claimId(2),
      claimant: 'role:beta',
      mine: true,
      due_at: '2026-12-03T00:00:00.000Z',
    })
    expect(b.record).toEqual({
      handled_by: '你（角色 beta）',
      submitted_by: `凭据 ${tokId(1)}，你（角色 beta）自己交`,
      signed_by: '使用者（退回了这份结果单）',
    })
    expect(b.goal_truncated).toBe(true)
    expect(b.context_omitted).toBeGreaterThan(0)
    expect(b.history_omitted).toBeGreaterThan(9)
  })

  test('超过 600 字节的提问被截短并标明，历史能还原原文', () => {
    const long = `${'这个问题很长'.repeat(40)}😀结尾`
    expect(jsonBytes(long)).toBeGreaterThan(BRIEF_PINNED_ITEM_MAX_BYTES)
    const l = new Ledger()
    l.created()
    l.claimed('alpha', 1)
    const q = l.question('alpha', long)
    const stored = storedQuestion(q)
    const b = taskBrief(makeTask({ status: 'blocked' }), l.events, ALPHA)
    const pinned = b.pinned.open_question
    expect(pinned?.truncated).toBe(true)
    expect(jsonBytes(pinned)).toBeLessThanOrEqual(BRIEF_PINNED_ITEM_MAX_BYTES)
    expect(stored.startsWith(pinned?.text ?? 'x')).toBe(true)
    expect(wellFormed(pinned?.text ?? '')).toBe(true)
    const restored = readAll(() => l.events).restored.find((v) => v.seq === q.seq)
    expect(restored?.type === 'task.blocked' && restored.payload.question?.text).toBe(stored)
  })

  test('原文不到 600 字节但转义后超过的提问按最终编码截短', () => {
    const tricky = '"\\\n'.repeat(180).trim()
    expect(new TextEncoder().encode(tricky).length).toBeLessThan(BRIEF_PINNED_ITEM_MAX_BYTES)
    expect(jsonBytes(tricky)).toBeGreaterThan(BRIEF_PINNED_ITEM_MAX_BYTES)
    const l = new Ledger()
    l.created()
    l.claimed('alpha', 1)
    const q = l.question('alpha', tricky)
    expect(storedQuestion(q)).toBe(tricky)
    const b = taskBrief(makeTask({ status: 'blocked' }), l.events, ALPHA)
    expect(b.pinned.open_question?.truncated).toBe(true)
    expect(jsonBytes(b.pinned.open_question)).toBeLessThanOrEqual(BRIEF_PINNED_ITEM_MAX_BYTES)
    expect(tricky.startsWith(b.pinned.open_question?.text ?? 'x')).toBe(true)
    const restored = readAll(() => l.events).restored.find((v) => v.seq === q.seq)
    expect(restored?.type === 'task.blocked' && restored.payload.question?.text).toBe(tricky)
  })

  test('换手后：新一任的提问没答时置顶它，答了恢复旧的提问，回答作为最近的回答', () => {
    const l = new Ledger()
    l.created()
    l.claimed('alpha', 1)
    const qa = l.question('alpha', 'A 的问题')
    l.handoff('beta', 1, 2, '交给 B')
    const t = makeTask({ claim: { claimant: 'role:beta', claim: 2 } })
    expect(taskBrief(t, l.events, BETA).pinned.open_question?.seq).toBe(qa.seq)

    const qb = l.question('beta', 'B 的问题')
    const blocked = taskBrief({ ...t, status: 'blocked' }, l.events, BETA)
    expect(blocked.pinned.open_question?.seq).toBe(qb.seq)
    expect(blocked.pinned.last_answer).toBeUndefined()

    l.reply(1, '回答 B')
    const answered = taskBrief(t, l.events, BETA)
    expect(answered.pinned.open_question?.seq).toBe(qa.seq)
    expect(answered.pinned.open_question?.text).toBe('A 的问题')
    expect(answered.pinned.last_answer?.text).toBe('回答 B')
  })

  test('同时有多个没回答的问题时置顶最近的那个', () => {
    const l = new Ledger()
    l.created()
    l.claimed('alpha', 1)
    l.question('alpha', '问题一')
    l.handoff('beta', 1, 2)
    const q2 = l.question('beta', '问题二')
    l.handoff('gamma', 2, 3)
    l.question('gamma', '问题三')
    const t = makeTask({ claim: { claimant: 'role:gamma', claim: 3 } })
    expect(taskBrief(t, l.events, principal('gamma')).pinned.open_question?.text).toBe('问题三')
    l.reply(1, '答问题三')
    const b = taskBrief(t, l.events, principal('gamma'))
    expect(b.pinned.open_question?.seq).toBe(q2.seq)
    // 换手没有留言时不算换手留言。
    expect(b.pinned.last_handoff_note).toBeUndefined()
  })

  test('目标在表情和多字节字符处截短时不切开字符', () => {
    for (const unit of ['😀', '中', 'é', '"', '\u0001']) {
      const goal = unit.repeat(Math.floor(4000 / unit.length))
      const t = makeTask({ goal })
      const b = taskBrief(t, [], ALPHA)
      checkBrief(b, t, [])
      expect(b.goal_truncated).toBe(true)
      expect([...b.goal].every((c) => c === unit)).toBe(true)
    }
  })

  test('省略计数从 9 升到 10 时仍不超过', () => {
    const seen = new Set<number>()
    for (let rounds = 10; rounds < 40; rounds++) {
      const l = new Ledger()
      l.created({ goal: LONG_GOAL })
      l.claimed('alpha', 1)
      for (let i = 0; i < rounds; i++) l.returned(i + 1, `原因 ${'很长'.repeat(80)}`)
      const t = makeTask({ goal: LONG_GOAL, claim: { claimant: 'role:alpha', claim: 1 } })
      const b = taskBrief(t, l.events, ALPHA)
      checkBrief(b, t, l.events)
      seen.add(b.history_omitted)
    }
    expect(seen.has(9)).toBe(true)
    expect(seen.has(10)).toBe(true)
  })

  test('三行记录：代交与本人确认', () => {
    const l = new Ledger()
    l.created()
    l.push('task.claimed', 'role:alpha', {
      claim_id: claimId(1),
      claimant: 'role:alpha',
      credential: { id: tokId(7), role_id: 'alpha', kind: 'human', delegate: true },
      due_at: '2026-12-02T00:00:00.000Z',
    })
    l.push('task.submitted', 'role:alpha', {
      submission_id: subId(1),
      claim_id: claimId(1),
      submit_key: `d:${SHA}`,
      credential: { id: tokId(7), role_id: 'alpha', kind: 'human', delegate: true },
      on_behalf_of: 'user',
      digest: SHA,
      summary: '代交',
      fields: [],
      deliverable_version: VERSION,
    })
    l.push('task.accepted', 'user', { submission_id: subId(1), self_confirmed: true })
    const b = taskBrief(makeTask({ status: 'done' }), l.events, BETA)
    expect(b.record).toEqual({
      handled_by: '角色 alpha（领取已结束）',
      submitted_by: `凭据 ${tokId(7)}，角色 alpha代使用者交`,
      signed_by: '使用者，本人确认（由 agent 代交）',
    })
    const none = taskBrief(makeTask({ status: 'queued' }), [], ALPHA)
    expect(none.record).toEqual({
      handled_by: '还没有人领',
      submitted_by: '还没有交结果',
      signed_by: '使用者（还没有结果单要签收）',
    })
    expect(none.claim).toBeNull()
  })
})

// ---------- 历史分页 ----------

describe('历史分页能读完（D8）', () => {
  test('20 KB 的单条事件切成几片，切点不切开字符，拼起来逐字相同；期间新写入的不进这次翻页', () => {
    const l = new Ledger()
    l.created()
    l.claimed('alpha', 1)
    // 字段写满：中文、表情、引号、反斜杠、换行交错，切点必然落在它们附近。
    const text = Array.from({ length: 3200 }, (_, i) =>
      ['中', '😀', '"', '\\', '\n', 'a'][i % 6]?.repeat(3),
    ).join('')
    const big = l.submitted('alpha', 1, 1, '大结果单', [{ name: 'note', type: 'text', text }])
    expect(jsonBytes(roleEventView(big))).toBeGreaterThan(20_000)
    const { pages, restored } = readAll(
      () => l.events,
      () => {
        l.checked(1)
        l.returned(1, '翻页期间写入')
      },
    )
    expect(pages[0]?.until_seq).toBe(big.seq)
    expect(pages.length).toBeGreaterThanOrEqual(3)
    expect(restored).toEqual(visibleViews(l.events, big.seq))
    const parts = pages.flatMap((p) => p.items).filter((i) => i.seq === big.seq)
    expect(parts.length).toBeGreaterThanOrEqual(3)
    // 每页都前进：片号连续、没有重复。
    expect(parts.map((p) => p.part)).toEqual(parts.map((_, i) => i))
  })

  test('最后一条恰好落在页边界', () => {
    const build = (padding: number) => {
      const l = new Ledger()
      l.created()
      l.claimed('alpha', 1)
      l.submitted('alpha', 1, 1, '填充', [
        { name: 'note', type: 'text', text: 'x'.repeat(padding) },
      ])
      return l.events
    }
    // 找到最后一条刚好放得下和刚好放不下的分界。
    let lo = 1
    let hi = 9000
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      const page = briefHistoryPage(build(mid))
      if (page.ok && page.data.next === null) lo = mid
      else hi = mid - 1
    }
    const fit = readAll(() => build(lo))
    expect(fit.pages.length).toBe(1)
    expect(fit.restored).toEqual(visibleViews(build(lo)))

    const over = readAll(() => build(lo + 1))
    expect(over.pages.length).toBe(2)
    expect(over.pages[1]?.items).toHaveLength(1)
    expect(over.pages[1]?.items[0]).toHaveProperty('event')
    expect(over.restored).toEqual(visibleViews(build(lo + 1)))
  })

  test('游标对不上时返回 invalid_arguments', () => {
    const l = new Ledger()
    l.created()
    const result = briefHistoryPage(l.events, { until_seq: 1, next: { seq: 1, part: 3 } })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_arguments')
  })

  test('没有可见事件时一页就结束', () => {
    const result = briefHistoryPage([])
    expect(result.ok && result.data).toEqual({ until_seq: 0, items: [], next: null })
  })
})

// ---------- 列表项 ----------

describe('列表项不超过 1 KB（D8）', () => {
  test('目标截到 200 字；转义后仍太长时按编码再截', () => {
    const short = briefListItem(makeTask({ goal: '短目标' }))
    expect(short.goal).toBe('短目标')
    expect(short.goal_truncated).toBe(false)

    const long = briefListItem(makeTask({ goal: LONG_GOAL, assignee: 'alpha' }))
    expect([...long.goal]).toHaveLength(BRIEF_LIST_GOAL_MAX_CHARS)
    expect(long.goal_truncated).toBe(true)
    expect(long.assignee).toBe('alpha')

    const escaped = briefListItem(
      makeTask({
        goal: '\u0001'.repeat(400),
        claim: { claimant: 'role:alpha', claim: 1, due_at: '2026-12-02T00:00:00.000Z' },
      }),
    )
    expect(jsonBytes(escaped)).toBeLessThanOrEqual(BRIEF_LIST_ITEM_MAX_BYTES)
    expect(jsonBytes(escaped)).toBeGreaterThan(BRIEF_LIST_ITEM_MAX_BYTES - 6)
    expect([...escaped.goal].length).toBeLessThan(BRIEF_LIST_GOAL_MAX_CHARS)
    expect(escaped.goal_truncated).toBe(true)
    expect(escaped.claimant).toBe('role:alpha')

    for (const unit of ['😀', '中', '"']) {
      const item = briefListItem(makeTask({ goal: unit.repeat(2000) }))
      expect(jsonBytes(item)).toBeLessThanOrEqual(BRIEF_LIST_ITEM_MAX_BYTES)
      expect(briefListItemSchema.parse(item)).toEqual(item)
      expect(wellFormed(item.goal)).toBe(true)
    }
  })
})

// ---------- 合法数据的性质测试 ----------

/** 固定种子的随机数，失败时能复现。 */
function rng(seed: number) {
  let s = seed >>> 0
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const ALPHABET = ['a', 'Z', '0', ' ', '中', '文', '😀', '👍🏽', '"', '\\', '\n', '\t', 'é', '/']
  const text = (min: number, max: number) => {
    let out = ''
    const target = int(min, max)
    while (out.length < target) {
      const c = ALPHABET[int(0, ALPHABET.length - 1)] as string
      if (out.length + c.length > target) break
      out += c
    }
    return out.trim() === '' ? `x${out}`.slice(0, Math.max(1, target)) : out
  }
  return { int, text, pick: <T>(xs: readonly T[]) => xs[int(0, xs.length - 1)] as T }
}

function randomSpec(r: ReturnType<typeof rng>): DeliverableSpec {
  for (;;) {
    const count = r.int(0, 20)
    const fields = Array.from({ length: count }, (_, i) => {
      const type = r.pick(['text', 'choice', 'number', 'evidence'] as const)
      const base = { name: `f_${i}`, label: r.text(1, 60), help: r.text(0, 200) }
      if (type === 'choice') {
        return {
          ...base,
          type,
          options: Array.from({ length: r.int(2, 20) }, (_, o) => `${o}-${r.text(1, 90)}`),
        }
      }
      if (type === 'text') return { ...base, type, max_length: r.int(1, 1000) }
      if (type === 'number') return { ...base, type, min: 0, max: r.int(0, 100), integer: true }
      return { ...base, type, max_items: r.int(1, 10) }
    })
    const required = fields.slice(0, r.int(0, count)).map((f) => f.name)
    const spec = deliverableSpec.safeParse({
      title: r.text(1, 60),
      fields,
      checks: [
        ...(required.length > 0
          ? [{ checker: 'required_fields', params: { fields: required } }]
          : []),
        { checker: 'human_confirm' },
      ],
    })
    // 只要能正常加载的约定（文件不超过 16 KiB）。
    if (spec.success && jsonBytes(spec.data) <= 16 * 1024) return spec.data
  }
}

function randomCase(seed: number) {
  const r = rng(seed)
  const spec = randomSpec(r)
  const goal = r.text(1, 4000)
  const context = Array.from({ length: r.int(0, 20) }, () => r.text(1, 512))
  const l = new Ledger()
  l.created({ goal, context, spec })
  l.claimed('alpha', 1)
  const rounds = r.int(0, 500)
  let claim = 1
  let sub = 0
  let reply = 0
  while (l.events.length < rounds) {
    switch (r.int(0, 4)) {
      case 0:
        l.question('alpha', r.text(1, 900))
        if (r.int(0, 1) === 1) l.reply(++reply, r.text(1, 900))
        break
      case 1:
        sub += 1
        l.submitted('alpha', claim, sub, r.text(1, 2000), [
          { name: 'f_0', type: 'text', text: r.text(0, r.pick([10, 4000, 30_000])) },
        ])
        l.checked(sub)
        if (r.int(0, 1) === 1) l.returned(sub, r.text(1, 2000))
        break
      case 2:
        claim += 1
        l.handoff(
          r.pick(['alpha', 'beta']),
          claim - 1,
          claim,
          r.int(0, 1) === 1 ? r.text(1, 2000) : undefined,
        )
        break
      case 3:
        l.push('task.blocked', 'role:alpha', {
          reason: 'other',
          message: r.text(1, 3000),
          basis: 'reported',
          no_delegate: true,
        })
        l.push('task.unblocked', 'user', {})
        break
      default:
        l.push(
          'inbox.item_created',
          'hub',
          {
            item_id: `blk.${l.events.length}`,
            level: 'decide',
            source: 'task',
            source_ref: TASK,
            title: 'x',
          },
          'none',
        )
    }
  }
  const task = makeTask({ goal, context, spec, claim: { claimant: 'role:alpha', claim } })
  return { task, events: l.events }
}

describe('性质：合法数据下说明不超过 8 KB、分页能还原', () => {
  test('任务说明', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { task, events } = randomCase(seed)
      const brief = taskBrief(task, events, ALPHA)
      checkBrief(brief, task, events)
    }
  })

  test('历史分页', () => {
    for (let seed = 101; seed <= 130; seed++) {
      const { events } = randomCase(seed)
      const { restored } = readAll(() => events)
      expect(restored).toEqual(visibleViews(events))
    }
  })
})
