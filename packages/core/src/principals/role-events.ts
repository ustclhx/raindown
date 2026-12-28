import { z } from 'zod'
import {
  humanConfirmParams,
  pinnedDeliverable,
  requiredFieldsParams,
  rolePinnedDeliverable,
} from '../deliverables/schema.ts'
import type {
  DeliverableCheckSpec,
  DeliverableFieldSpec,
  PinnedDeliverable,
  SheetProblem,
} from '../deliverables/types.ts'
import type { ApprovalDecision, ApprovalRequest, Did } from '../ledger/approval-notes.ts'
import { isSelfClosing } from '../ledger/auto-accept.ts'
import { basisRules, type TaskBasis } from '../ledger/basis.ts'
import { actor, timestamp } from '../ledger/common.ts'
import {
  type CheckResult,
  type Credential,
  docWords,
  type NormalizedField,
  type RoleCredentialSnapshot,
  roleNormalizedField,
  type SubmissionKnowledge,
} from '../ledger/delivery.ts'
import { eventPayloads } from '../ledger/events.ts'
import type { TaskEventOut } from '../ledger/protocol.ts'
import { deliveryContractShape, replyId, replyKind } from '../ledger/task.ts'
import type { ReportQuestion } from '../ledger/worker-report.ts'
import { USER_ACTOR } from '../write/policy.ts'
import { roleActor } from './types.ts'

/**
 * 角色看到的事件（add-role-claims D6）：任务说明的历史与 `section=history` 共用。
 * 按白名单逐类型、逐层挑字段重建（凭据、约定副本、字段、证据、检查结果、问题选项、换手后的领取
 * 这些嵌套对象也一样），账本载荷以后在任何一层加了字段都不会顺带漏给角色；
 * 名单之外的事件（收件箱、试单观察与结束、监测与自动化记录）一律不出现；
 * 监测记到任务上的 `task.observed` 只留种类（越线还是恢复）与时间（add-observations-and-triage D15）。
 */

/** 角色能看到的事件类型（D6），顺序无意义。 */
export const ROLE_VISIBLE_EVENT_TYPES = [
  'task.created',
  'task.claimed',
  'task.reclaimed',
  'task.submitted',
  'task.checked',
  'task.accepted',
  'task.returned',
  'task.auto_accepted',
  'task.blocked',
  'task.replied',
  'task.unblocked',
  'task.failed',
  'task.cancelled',
  'task.requeued',
  'task.handed_off',
  'task.claim_expired',
  'task.observed',
  'task.noted',
  'task.approval_closed',
] as const
export type RoleVisibleEventType = (typeof ROLE_VISIBLE_EVENT_TYPES)[number]

const blocked = eventPayloads['task.blocked'].shape

const fieldsDescription = eventPayloads['task.submitted'].shape.fields.description ?? ''

/** 每类事件留给角色的载荷。 */
const roleEventPayloads = {
  // 只留合同目标、上下文与约定副本：不含负责人、父任务、幂等键、指派、试单标记和授权依据。
  'task.created': z.strictObject({
    contract: z.strictObject({
      goal: deliveryContractShape.goal,
      context: deliveryContractShape.context,
    }),
    deliverable: rolePinnedDeliverable.optional(),
    readonly: eventPayloads['task.created'].shape.readonly,
  }),
  'task.claimed': eventPayloads['task.claimed'].pick({
    claim_id: true,
    claimant: true,
    credential: true,
    due_at: true,
  }),
  // 接手得来的领取编号只在那次领取的返回里给一次（add-bot-connect D11）：这里不写，别的事件引用到它也不写。
  'task.reclaimed': eventPayloads['task.reclaimed'].pick({
    claimant: true,
    credential: true,
    due_at: true,
  }),
  // 不含提交键与内容摘要。
  'task.submitted': eventPayloads['task.submitted']
    .pick({
      submission_id: true,
      claim_id: true,
      credential: true,
      on_behalf_of: true,
      summary: true,
      fields: true,
      deliverable_version: true,
      knowledge: true,
      did: true,
    })
    .extend({ fields: z.array(roleNormalizedField).meta({ description: fieldsDescription }) })
    .partial({ claim_id: true }),
  'task.checked': eventPayloads['task.checked'].pick({ submission_id: true, results: true }),
  'task.accepted': eventPayloads['task.accepted'].pick({
    submission_id: true,
    self_confirmed: true,
    note: true,
  }),
  'task.returned': eventPayloads['task.returned'].pick({ submission_id: true, reason: true }),
  'task.auto_accepted': eventPayloads['task.auto_accepted'].pick({
    submission_id: true,
    evidence_attempt: true,
  }),
  'task.blocked': z.strictObject({
    reason: z.enum(['question', 'other', 'claim_expired', 'approval']).meta({
      description:
        '卡住原因：question 提问、other 做不下去、claim_expired 领取到期、approval 等使用者点头',
    }),
    message: blocked.message,
    question: blocked.question,
    missing: blocked.missing,
    tried: blocked.tried,
    approval: blocked.approval,
  }),
  'task.replied': z.strictObject({
    reply_id: replyId,
    kind: replyKind,
    text: z.string(),
  }),
  'task.unblocked': eventPayloads['task.unblocked'].pick({
    note: true,
    reply_id: true,
    resumed: true,
    approval: true,
  }),
  'task.failed': z.strictObject({ message: z.string().optional() }),
  'task.cancelled': z.strictObject({ reason: z.string().optional() }),
  'task.requeued': eventPayloads['task.requeued']
    .pick({
      reason: true,
      requested_by: true,
      retry_reason: true,
      note: true,
      // 退回自动完成（add-auto-accept D4）：接手的角色要看得到退的是哪一版、为什么。
      submission_id: true,
      return_reason: true,
    })
    // 工作流的重做和换人不进历史（add-task-sharing-rules D4）：第几轮、看哪几份、谁的意见由说明里给。
    .extend({
      reason: z.enum(['manual', 'owner_return']).meta({
        description:
          'manual：本人重新排队；owner_return：使用者退回了自动完成的、或撤回了在平台上签收的交付任务',
      }),
    }),
  'task.handed_off': eventPayloads['task.handed_off']
    .pick({
      mode: true,
      from_claim_id: true,
      previous_claim_id: true,
      previous_claimant: true,
      stop_confirmed_claim_id: true,
      voided_submission_id: true,
      to_claim: true,
      note: true,
    })
    .partial({ from_claim_id: true, previous_claim_id: true, stop_confirmed_claim_id: true }),
  'task.claim_expired': eventPayloads['task.claim_expired']
    .pick({ claim_id: true, due_at: true })
    .partial({ claim_id: true }),
  // 只留种类：状态键、规则、条件和观察事件的序号都不给角色。
  'task.observed': eventPayloads['task.observed'].pick({ kind: true }),
  // 不含依据哪个对话里的哪几句：角色不一定看得到那个对话。也不含编号：带回编号才算看过，它只和要确认的
  // 那一批正文一起给（领取的说明、交结果被退时），别处拿到就能跳过没给的。
  'task.noted': eventPayloads['task.noted'].pick({ text: true }),
  'task.approval_closed': eventPayloads['task.approval_closed'].pick({ approval_ids: true }),
} satisfies Record<RoleVisibleEventType, z.ZodType>

type RolePayload<T extends RoleVisibleEventType> = z.infer<(typeof roleEventPayloads)[T]>

/** 角色看到的一条事件：账本序号、时间、类型、写入者与净化后的载荷。 */
export type RoleEventView = {
  [T in RoleVisibleEventType]: {
    seq: number
    ts: string
    type: T
    actor: string
    payload: RolePayload<T>
    /** 这条记录带外部标记（add-observations-and-triage D12）：文字已按读者过出口。 */
    external?: true
  }
}[RoleVisibleEventType]

type RolePayloads = Record<RoleVisibleEventType, z.ZodType>
const variantsOf = (payloads: RolePayloads) =>
  ROLE_VISIBLE_EVENT_TYPES.map((type) =>
    z.strictObject({
      seq: z.number().int().min(1),
      ts: timestamp,
      type: z.literal(type),
      actor,
      payload: payloads[type],
      external: z.literal(true).optional().meta({
        description: '这条记录带外部内容：不能读外部内容的角色看到固定提示，能读的在 data 里看原文',
      }),
    }),
  )

type Variant = ReturnType<typeof variantsOf>[number]

const viewOf = (payloads: RolePayloads) =>
  z.discriminatedUnion('type', variantsOf(payloads) as [Variant, ...Variant[]]).meta({
    title: 'Role event view',
    description: '角色看到的事件：只含交付任务的领取、提交、检查、签收等记录，载荷经过净化',
  }) as unknown as z.ZodType<RoleEventView, RoleEventView>

/** 角色看到的事件的模式（历史页、任务说明的响应模式引用它）。 */
export const roleEventViewSchema = viewOf(roleEventPayloads)
/** 同上，建任务那条的约定里可以有长文（add-flows）；第 6 块打开时只留这一份。 */
export const docRoleEventViewSchema = viewOf({
  ...roleEventPayloads,
  'task.created': roleEventPayloads['task.created'].extend({
    deliverable: pinnedDeliverable.optional(),
  }),
})

export const isRoleVisibleEventType = (type: string): type is RoleVisibleEventType =>
  (ROLE_VISIBLE_EVENT_TYPES as readonly string[]).includes(type)

const defined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T

// ---------- 逐层重建：只挑公开字段 ----------

const publicRoleCredential = (c: RoleCredentialSnapshot): RoleCredentialSnapshot => ({
  id: c.id,
  role_id: c.role_id,
  kind: c.kind,
  delegate: c.delegate,
})
const publicCredential = (c: Credential): Credential =>
  c.kind === 'user' ? { kind: 'user' } : publicRoleCredential(c)

function publicFieldSpec(f: DeliverableFieldSpec): DeliverableFieldSpec {
  const base = { name: f.name, label: f.label, help: f.help }
  switch (f.type) {
    case 'text':
      return { ...base, type: 'text', max_length: f.max_length }
    case 'choice':
      return { ...base, type: 'choice', options: [...f.options] }
    case 'number':
      return defined({
        ...base,
        type: 'number' as const,
        min: f.min,
        max: f.max,
        integer: f.integer,
      })
    case 'doc':
      return { ...base, type: 'doc' }
    default:
      return { ...base, type: 'evidence', max_items: f.max_items }
  }
}

/**
 * 检查器参数是开放字典：认识的检查器只挑它自己的参数键再按模式校验（以后多出的键不影响），
 * 不认识的检查器不带参数。任务说明算必填字段和人工确认提示也用它。
 */
export function knownCheckParams(c: DeliverableCheckSpec): Record<string, unknown> {
  const params = c.params as Record<string, unknown>
  if (c.checker === 'required_fields') {
    const p = requiredFieldsParams.safeParse({ fields: params.fields })
    return p.success ? { fields: [...p.data.fields] } : {}
  }
  if (c.checker === 'human_confirm') {
    const p = humanConfirmParams.safeParse({ prompt: params.prompt })
    return p.success ? { prompt: p.data.prompt } : {}
  }
  return {}
}

const publicCheck = (c: DeliverableCheckSpec): DeliverableCheckSpec => ({
  checker: c.checker,
  params: knownCheckParams(c),
})

const publicDeliverable = (d: PinnedDeliverable): PinnedDeliverable => ({
  name: d.name,
  version: d.version,
  spec: {
    title: d.spec.title,
    description: d.spec.description,
    fields: d.spec.fields.map(publicFieldSpec),
    checks: d.spec.checks.map(publicCheck),
    observation: d.spec.observation === null ? null : { days: d.spec.observation.days },
  },
})

function publicField(f: NormalizedField): NormalizedField {
  switch (f.type) {
    case 'text':
      return { name: f.name, type: 'text', text: f.text }
    case 'choice':
      return { name: f.name, type: 'choice', choice: f.choice }
    case 'number':
      return { name: f.name, type: 'number', number: f.number }
    // 全文按页单独取（add-flows D8），历史和说明里只写多少字。
    case 'doc':
      return { name: f.name, type: 'text', text: docWords(f.doc) }
    default:
      return {
        name: f.name,
        type: 'evidence',
        refs: f.refs.map((r) => ({ kind: r.kind, ref: r.ref })),
      }
  }
}

const publicKnowledge = (k: SubmissionKnowledge): SubmissionKnowledge =>
  defined({
    used: k.used === undefined ? undefined : [...k.used],
    problems: k.problems?.map((p) =>
      p.kind === 'missing'
        ? { kind: p.kind, note: p.note }
        : { kind: p.kind, id: p.id, note: p.note },
    ),
  }) as SubmissionKnowledge

const publicProblem = (p: SheetProblem): SheetProblem =>
  p.target === 'field'
    ? { target: 'field', field: p.field, label: p.label, code: p.code, message: p.message }
    : { target: p.target, field: null, label: p.label, code: p.code, message: p.message }

function publicCheckResult(r: CheckResult): CheckResult {
  const base = { index: r.index, checker: r.checker }
  if (r.outcome === 'fail') {
    return { ...base, phase: 'intake', outcome: 'fail', problems: r.problems.map(publicProblem) }
  }
  if (r.outcome === 'needs_human') {
    return { ...base, phase: 'review', outcome: 'needs_human', prompt: r.prompt }
  }
  if (r.outcome === 'pending') {
    return { index: r.index, checker: r.checker, phase: 'review', outcome: 'pending' }
  }
  return { ...base, phase: r.phase, outcome: 'pass' }
}

const publicQuestion = (q: ReportQuestion): ReportQuestion => ({
  text: q.text,
  options: q.options.map((o) => ({ label: o.label, description: o.description })),
  recommended: q.recommended,
})

const publicApproval = (a: ApprovalRequest): ApprovalRequest => ({
  approval_id: a.approval_id,
  action: a.action,
  target: a.target,
  detail: a.detail,
})
const publicDecision = (a: ApprovalDecision): ApprovalDecision =>
  defined({ approval_id: a.approval_id, decision: a.decision, note: a.note }) as ApprovalDecision
const publicDid = (d: Did): Did =>
  'approval_id' in d
    ? { approval_id: d.approval_id }
    : { action: d.action, target: d.target, detail: d.detail }

function payloadFor(
  event: TaskEventOut,
  { reclaimed, self_closing }: RolePastFacts,
): RoleEventView['payload'] | null {
  /** 接手得来的编号不给，其余照写。 */
  const shown = <T extends string | null>(id: T): T | undefined =>
    id !== null && reclaimed.has(id) ? undefined : id
  switch (event.type) {
    case 'task.created': {
      const { contract, deliverable, readonly } = event.payload
      return defined({
        contract: defined({
          goal: contract.goal,
          context: contract.context === undefined ? undefined : [...contract.context],
        }),
        deliverable: deliverable === undefined ? undefined : publicDeliverable(deliverable),
        readonly,
      })
    }
    case 'task.claimed': {
      const { claim_id, claimant, credential, due_at } = event.payload
      return { claim_id, claimant, credential: publicCredential(credential), due_at }
    }
    case 'task.reclaimed': {
      const { claimant, credential, due_at } = event.payload
      return { claimant, credential: publicRoleCredential(credential), due_at }
    }
    case 'task.submitted': {
      const p = event.payload
      return defined({
        submission_id: p.submission_id,
        claim_id: shown(p.claim_id),
        credential: publicCredential(p.credential),
        on_behalf_of: p.on_behalf_of,
        summary: p.summary,
        fields: p.fields.map(publicField),
        deliverable_version: p.deliverable_version,
        ...(p.knowledge === undefined ? {} : { knowledge: publicKnowledge(p.knowledge) }),
        ...(p.did === undefined ? {} : { did: p.did.map(publicDid) }),
      })
    }
    case 'task.checked':
      return {
        submission_id: event.payload.submission_id,
        // 交了就自动结束的，没有人要看：和回执、任务说明一样不列。
        results: event.payload.results
          .filter((r) => !self_closing || r.outcome !== 'needs_human')
          .map(publicCheckResult),
      }
    case 'task.accepted': {
      const { submission_id, self_confirmed, note } = event.payload
      return defined({ submission_id, self_confirmed, note })
    }
    case 'task.returned':
      return { submission_id: event.payload.submission_id, reason: event.payload.reason }
    case 'task.auto_accepted': {
      const { submission_id, evidence_attempt } = event.payload
      return defined({ submission_id, evidence_attempt })
    }
    case 'task.blocked': {
      const { reason, message, question, missing, tried, approval } = event.payload
      return defined({
        reason,
        message,
        question: question === undefined ? undefined : publicQuestion(question),
        missing,
        tried,
        approval: approval === undefined ? undefined : publicApproval(approval),
      })
    }
    case 'task.replied': {
      const { reply_id, kind, text } = event.payload
      return defined({ reply_id, kind, text })
    }
    case 'task.unblocked': {
      const { note, reply_id, resumed, approval } = event.payload
      return defined({
        note,
        reply_id,
        resumed,
        approval: approval === undefined ? undefined : publicDecision(approval),
      })
    }
    case 'task.failed':
      return defined({ message: event.payload.message })
    case 'task.cancelled':
      return defined({ reason: event.payload.reason })
    case 'task.requeued': {
      const { reason, requested_by, retry_reason, note, submission_id, return_reason } =
        event.payload
      if (reason !== 'manual' && reason !== 'owner_return') return null
      return defined({ reason, requested_by, retry_reason, note, submission_id, return_reason })
    }
    case 'task.handed_off': {
      const p = event.payload
      return defined({
        mode: p.mode,
        from_claim_id: shown(p.from_claim_id),
        previous_claim_id: shown(p.previous_claim_id),
        previous_claimant: p.previous_claimant,
        stop_confirmed_claim_id: shown(p.stop_confirmed_claim_id),
        voided_submission_id: p.voided_submission_id,
        to_claim:
          p.to_claim === null
            ? null
            : {
                claim_id: p.to_claim.claim_id,
                claimant: p.to_claim.claimant,
                due_at: p.to_claim.due_at,
              },
        note: p.note,
      })
    }
    case 'task.claim_expired':
      return defined({ claim_id: shown(event.payload.claim_id), due_at: event.payload.due_at })
    case 'task.observed':
      return { kind: event.payload.kind }
    case 'task.noted':
      return { text: event.payload.text }
    case 'task.approval_closed':
      return { approval_ids: [...event.payload.approval_ids] }
    default:
      return null
  }
}

/** 这张任务里由接手得来的领取编号（add-bot-connect D11）。`events` 是它的全部事件。 */
const reclaimedClaimIds = (
  events: readonly { type: string; payload: unknown }[],
): ReadonlySet<string> =>
  new Set(
    events.flatMap((e) =>
      e.type === 'task.reclaimed' ? [(e.payload as { claim_id: string }).claim_id] : [],
    ),
  )

/** 要看过全部事件才认得出的事：去掉一部分事件之后再推，会推错。 */
export interface RolePastFacts {
  /** 接手得来的领取编号。 */
  reclaimed: ReadonlySet<string>
  /** 交了就自动结束的任务：看建单时的标记，建单的可能是别的角色。 */
  self_closing: boolean
  /** 本人的这几条答复，答的是没给它看的提问。 */
  answers_to_hidden: ReadonlySet<number>
}

/** 从一张任务的全部事件算出上面这些；一条都没去掉，就没有答给看不到的提问的。 */
export function pastFactsOf(events: readonly { type: string; payload: unknown }[]): RolePastFacts {
  const created = events.find((e) => e.type === 'task.created')?.payload as
    | Parameters<typeof isSelfClosing>[0]
    | undefined
  return {
    reclaimed: reclaimedClaimIds(events),
    self_closing: created !== undefined && isSelfClosing(created, events),
    answers_to_hidden: new Set(),
  }
}

/** 答复里点选的部分换成第几项：选项是提问的人写的，不是本人的话。 */
export const chosenOptionText = (n: number): string => `我选择上一个问题的第 ${n} 项`

/** 选项后面跟着这些，才算点了它再补充；连着写的是本人自己的话。 */
const AFTER_OPTION = /^[\s，。；：、！？,;:!?（(]/u

/** 每一行里整行就是选项、或以选项开头再接着写的，把选项换成第几项；其余一字不动。 */
export function withoutOptionLabels(text: string, labels: readonly string[]): string {
  // 长的先比：一个选项可能是另一个的开头。
  const byLength = labels
    .map((label, i) => ({ label: label.trim(), n: i + 1 }))
    .filter((o) => o.label !== '')
    .sort((a, b) => b.label.length - a.label.length)
  if (byLength.length === 0) return text
  // 选项自己可能有好几行，先整段比。
  const replaced = (part: string): string | null => {
    const body = part.trimStart()
    for (const { label, n } of byLength) {
      if (!body.startsWith(label)) continue
      const rest = body.slice(label.length)
      if (rest.trim() === '') return chosenOptionText(n)
      if (AFTER_OPTION.test(rest)) return `${chosenOptionText(n)}${rest}`
    }
    return null
  }
  const lines = (replaced(text) ?? text).split('\n')
  return lines.map((line) => replaced(line) ?? line).join('\n')
}

/**
 * 一个角色读得到这张任务的哪些事件（add-task-sharing-rules D4）。来源要求换人后看不到前一个人的，去掉别的角色写的：
 * 提问、结果单、失败原因都在内，只留它自己、使用者和中枢写的；本人答复里照抄前一个人选项的部分换成第几项。
 * `events` 是这张任务的全部事件；没有这项要求的原样返回。`facts` 在去掉之前算好，历史和说明都用它，不自己再推。
 */
export function rolePast<T extends { seq: number; type: string; actor: string; payload: unknown }>(
  events: readonly T[],
  roleId: string,
): { events: readonly T[]; facts: RolePastFacts } {
  const created = events.find((e) => e.type === 'task.created')?.payload as
    | { basis?: TaskBasis }
    | undefined
  const answers_to_hidden = new Set<number>()
  const facts = { ...pastFactsOf(events), answers_to_hidden }
  if (basisRules(created?.basis?.kind ?? null).past === 'all') return { events, facts }
  const keep: readonly string[] = [roleActor(roleId), USER_ACTOR, 'hub']
  const out: T[] = []
  let asked: T | null = null
  for (const e of events) {
    if (e.type === 'task.blocked') asked = e
    if (!keep.includes(e.actor)) continue
    if (e.type !== 'task.replied' || asked === null || keep.includes(asked.actor)) {
      out.push(e)
      continue
    }
    answers_to_hidden.add(e.seq)
    const labels = (
      asked.payload as { question?: { options: { label: string }[] } }
    ).question?.options.map((o) => o.label)
    const payload = e.payload as { text: string }
    out.push({
      ...e,
      payload: { ...payload, text: withoutOptionLabels(payload.text, labels ?? []) },
    })
  }
  return { events: out, facts }
}

/**
 * 一张任务的全部事件 → 角色看到的历史，次序不变。角色读历史只走这里：接手得来的领取编号要看过全部事件
 * 才认得出，逐条转换会漏。`events` 已经去掉过一部分的，`facts` 要传 `rolePast` 在去掉之前算好的那份。
 */
export function roleEventViews(
  events: readonly TaskEventOut[],
  facts: RolePastFacts = pastFactsOf(events),
): RoleEventView[] {
  return events.flatMap((event) => roleEventView(event, facts) ?? [])
}

/**
 * 把一条账本事件转成角色看到的样子；不在白名单里的返回 `null`。
 * 只做净化，不判断角色能不能看这张任务（那是 `visibility.ts` 的事，第 4 节）。
 * `facts.reclaimed` 是这张任务里由接手得来的领取编号，引用到它们的地方不写编号。
 */
function roleEventView(event: TaskEventOut, facts: RolePastFacts): RoleEventView | null {
  const payload = payloadFor(event, facts)
  if (payload === null) return null
  const marked =
    event.type !== 'task.created' &&
    (event.payload as { provenance?: unknown }).provenance !== undefined
  return {
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    actor: event.actor,
    payload,
    ...(marked ? { external: true } : {}),
  } as RoleEventView
}
