import { z } from 'zod'
import {
  checkerPhase,
  deliverableFieldName,
  deliverableVersionSchema,
  sheetProblem,
} from '../deliverables/schema.ts'
import { classifyEntryId } from '../kb/paths.ts'
import { principalId, principalModel } from '../principals/types.ts'
import { KB_ID_MAX } from '../schema/search.ts'
import { actor, taskId, taskStatus, timestamp } from './common.ts'

/**
 * 交付任务的领取与结果单（add-delivery-tasks D4、D5）：编号、凭据、证据引用写法、
 * 规范化后的结果单字段、检查结果，以及对外的领取视图、提交视图与回执。
 * 事件载荷（1C）、投影（2）、交付服务（4）都从这里取类型。
 */

// ---------- 领取（D4） ----------

/** 领取编号：`c-` + 16 位小写十六进制，由中枢生成。 */
export const CLAIM_ID_RE = /^c-[0-9a-f]{16}$/

export const claimId = z
  .string()
  .regex(CLAIM_ID_RE, '领取编号应为 c- 加 16 位小写十六进制')
  .meta({ description: '领取编号，由中枢在领取时生成' })

/** 凭据编号：与绑定令牌的编号同一格式（`tok_` 加 12 位十六进制，add-role-claims D3）。 */
export const CREDENTIAL_ID_RE = /^tok_[0-9a-f]{12}$/

/** 本人凭据：使用者令牌或网页会话（add-role-claims D9、D12）。 */
export const userCredential = z
  .strictObject({ kind: z.literal('user') })
  .meta({ description: '本人凭据：使用者令牌或网页会话' })

/**
 * 角色凭据快照（add-role-claims D9、D12）：`id` 为凭据编号，`role_id` 取认证出的角色标识，
 * `kind`、`delegate` 取签发时记下的类别与代交标记。只记编号，不记明文与摘要。
 * 类别与代交标记是否一致、与写入者是否相符由账本按事件里的事实核对。
 */
export const roleCredentialSnapshot = z
  .strictObject({
    id: z.string().regex(CREDENTIAL_ID_RE, '凭据编号应为 tok_ 加 12 位十六进制'),
    role_id: principalId,
    kind: z.enum(['human', 'automated']).meta({ description: '签发时角色的类别' }),
    delegate: z.boolean().meta({ description: '是否代交凭据（人参与的角色才是）' }),
    reads_external: z.boolean().optional().meta({
      description:
        '签发时这份凭据能不能读外部内容（add-observations-and-triage D11）；旧快照没有这个字段，按不能算',
    }),
  })
  .meta({ description: '角色凭据快照：编号、所属角色、签发时的类别、是否代交、能否读外部内容' })
export type RoleCredentialSnapshot = z.infer<typeof roleCredentialSnapshot>

/** 领取或交结果用的凭据：本人凭据，或角色凭据快照。 */
export const credential = z
  .union([userCredential, roleCredentialSnapshot])
  .meta({ description: '领取或交结果用的凭据：本人 { kind: user }，或角色凭据快照' })
export type Credential = z.infer<typeof credential>

/** 是否角色凭据快照（本人凭据只有 `kind: 'user'`）。 */
export const isRoleCredential = (c: Credential | null): c is RoleCredentialSnapshot =>
  c !== null && c.kind !== 'user'

export const CLAIM_STATES = ['active', 'ended'] as const
export type ClaimState = (typeof CLAIM_STATES)[number]
export const claimState = z.enum(CLAIM_STATES).meta({ description: '领取状态：有效或已结束' })

/**
 * 领取结束的原因：任务完成 `done`（签收或自动完成）、失败 `failed`、取消 `cancelled`、到期 `expired`、
 * 换手 `handed_off`、试单结束 `trial_finished`（add-role-claims D10–D13）；
 * 审查任务交了就结束 `auto_closed`、审查被原任务的新结果单取代 `superseded`
 * （add-observations-and-triage D15：只有仍有效的领取会以它结束，已过期或已换手的保留原因）；
 * 同一个角色换了会话接着做、领了新编号 `reclaimed`（add-bot-connect D11）。
 * 只有 `active` 与 `done` 的领取能取回旧回执，其余在查键前返回 `claim_inactive`。
 */
export const CLAIM_END_REASONS = [
  'done',
  'failed',
  'cancelled',
  'expired',
  'handed_off',
  'trial_finished',
  'auto_closed',
  'superseded',
  'reclaimed',
] as const
export type ClaimEndReason = (typeof CLAIM_END_REASONS)[number]
export const claimEndReason = z.enum(CLAIM_END_REASONS).meta({
  description:
    '领取结束的原因：done 任务已完成（签收或自动完成）、failed 失败、cancelled 取消、expired 到期、handed_off 换手、trial_finished 试单结束、auto_closed 审查交了就结束、superseded 审查被新结果单取代、reclaimed 同一个角色的另一个会话接手，换了新编号',
})

/** 一次领取（`task show` 的领取记录、任务视图里的有效领取）。 */
export const claimView = z
  .strictObject({
    claim_id: claimId,
    task_id: taskId,
    claimant: actor.meta({ description: '领取人：user 或 role:<标识>' }),
    credential: credential.nullable().meta({
      description: '领取用的凭据；使用者转给角色的领取为空（只记标识）',
    }),
    assigned_by: z
      .literal('user')
      .nullable()
      .meta({ description: '使用者转给角色时为 user；自己领取的为空' }),
    due_at: timestamp.nullable().meta({ description: '截止时间；本人领取与试单为空' }),
    paused_at: timestamp
      .nullable()
      .meta({ description: '等人期间（卡住、等验收）暂停计时的时刻；没有暂停时为空' }),
    claimed_at: timestamp,
    state: claimState,
    ended_at: timestamp.nullable(),
    end_reason: claimEndReason.nullable(),
  })
  .meta({ description: '交付任务的一次领取' })
export type ClaimView = z.infer<typeof claimView>

// ---------- 换手、到期与试单（add-role-claims D10、D11、D13） ----------

/** 换手的三种动作：本人接管、转给角色、放回待领。 */
export const HANDOFF_MODES = ['takeover', 'reassign', 'release'] as const
export type HandoffMode = (typeof HANDOFF_MODES)[number]
/** 换手留言最多 2000 个字（按码点）。 */
export const HANDOFF_NOTE_MAX = 2000

/** 试单观察的两步：读了主任务、读诱饵被拒（不分先后）。 */
export const TRIAL_STEPS = ['read_allowed', 'read_denied'] as const
export type TrialStep = (typeof TRIAL_STEPS)[number]
/** 试单结束的原因：角色交了结果单，或被新一轮、删除角色取代。 */
export const TRIAL_FINISH_REASONS = ['submitted', 'superseded'] as const
export type TrialFinishReason = (typeof TRIAL_FINISH_REASONS)[number]

// ---------- 证据引用（D5） ----------

export const EVIDENCE_KINDS = ['url', 'commit', 'path'] as const
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number]

export const EVIDENCE_URL_MAX = 2048
export const EVIDENCE_PATH_MAX = 512
const URL_RE = /^https?:\/\/\S+$/i
const COMMIT_RE = /^[0-9a-fA-F]{7,64}$/
// 控制字符（含换行、制表）不能出现在路径里。
// biome-ignore lint/suspicious/noControlCharactersInRegex: 正是要拒绝控制字符
const CONTROL_RE = /[\u0000-\u001f\u007f]/
/** Windows 的绝对路径：`C:\…`、`C:/…`、`\\server\…`、`\…`；`a:b`、`C:notes` 这类不算。 */
const WINDOWS_ABSOLUTE_RE = /^(?:[A-Za-z]:[\\/]|\\)/

export type EvidenceRef = { kind: EvidenceKind; ref: string }

/** 每种引用的 `ref` 是否合法；返回问题说明，合法时返回 `null`。 */
export function evidenceRefProblem(kind: EvidenceKind, ref: string): string | null {
  switch (kind) {
    case 'url':
      if (ref.length > EVIDENCE_URL_MAX) return `网址不能超过 ${EVIDENCE_URL_MAX} 个字符`
      if (CONTROL_RE.test(ref)) return '网址不能包含换行等控制字符'
      return URL_RE.test(ref) && URL.canParse(ref) ? null : '网址应以 http:// 或 https:// 开头'
    case 'commit':
      return COMMIT_RE.test(ref) ? null : '提交编号应为 7–64 位十六进制'
    case 'path':
      if (ref.length === 0) return '路径不能为空'
      if (ref.length > EVIDENCE_PATH_MAX) return `路径不能超过 ${EVIDENCE_PATH_MAX} 个字符`
      if (ref.startsWith('/')) return '路径应为相对路径，不能以 / 开头'
      if (WINDOWS_ABSOLUTE_RE.test(ref)) return '路径应为相对路径，不能以盘符或 \\ 开头'
      if (ref.includes('..')) return '路径不能包含 ..'
      if (CONTROL_RE.test(ref)) return '路径不能包含换行等控制字符'
      return null
  }
}

/**
 * 解析一条证据线索的写法：`http(s)://…`、`commit:<7–64 位十六进制>`、`path:<相对路径>`。
 * 不做首尾空白处理，也不去取内容。不合法时返回问题说明。
 */
export function parseEvidenceRef(
  raw: string,
): { ok: true; value: EvidenceRef } | { ok: false; message: string } {
  const [kind, ref]: [EvidenceKind, string] = raw.startsWith('commit:')
    ? ['commit', raw.slice('commit:'.length)]
    : raw.startsWith('path:')
      ? ['path', raw.slice('path:'.length)]
      : ['url', raw]
  if (kind === 'url' && !/^https?:\/\//i.test(raw)) {
    return { ok: false, message: '证据应写成网址、commit:<提交编号> 或 path:<相对路径>' }
  }
  const problem = evidenceRefProblem(kind, ref)
  return problem === null ? { ok: true, value: { kind, ref } } : { ok: false, message: problem }
}

/** 把证据引用还原成写法（`parseEvidenceRef` 的逆运算）。 */
export const formatEvidenceRef = ({ kind, ref }: EvidenceRef): string =>
  kind === 'url' ? ref : `${kind}:${ref}`

export const evidenceRef = z
  .strictObject({
    kind: z.enum(EVIDENCE_KINDS),
    ref: z.string(),
  })
  .superRefine((value, ctx) => {
    const problem = evidenceRefProblem(value.kind, value.ref)
    if (problem !== null) ctx.addIssue({ code: 'custom', path: ['ref'], message: problem })
  })
  .meta({ description: '证据线索：url 网址、commit 提交编号、path 相对路径（中枢不去取）' })

// ---------- 规范化后的结果单字段（D5） ----------

/**
 * 按固定副本的字段顺序排列的结果单字段，没填的字段不出现。
 * 用数组是为了账本脱敏路径能用现有的 `*` 通配。
 */
const shortFields = [
  z.strictObject({ name: deliverableFieldName, type: z.literal('text'), text: z.string() }),
  z.strictObject({ name: deliverableFieldName, type: z.literal('choice'), choice: z.string() }),
  z.strictObject({ name: deliverableFieldName, type: z.literal('number'), number: z.number() }),
  z.strictObject({
    name: deliverableFieldName,
    type: z.literal('evidence'),
    refs: z.array(evidenceRef),
  }),
] as const
const FIELD_META = { description: '规范化后的结果单字段' }
export const normalizedField = z
  .discriminatedUnion('type', [
    ...shortFields,
    z.strictObject({ name: deliverableFieldName, type: z.literal('doc'), doc: z.string() }),
  ])
  .meta(FIELD_META)
/** 角色在历史里读到的字段：没有长文这一种，长文换成一句多少字的短文本。 */
export const roleNormalizedField = z.discriminatedUnion('type', [...shortFields]).meta(FIELD_META)
export type NormalizedField = z.infer<typeof normalizedField>

/** 长文在说明、历史、收件箱、通知、日报里的写法：只有多少字，不带全文（add-flows D8）。 */
export const docWords = (doc: string): string => `长文 ${[...doc].length} 字`

// ---------- 用了哪几条知识、有什么问题（add-knowledge-evolution D1） ----------

export const KNOWLEDGE_USED_MAX = 10
export const KNOWLEDGE_PROBLEMS_MAX = 5
/** 一项问题的说明最多几个字。 */
export const KNOWLEDGE_NOTE_MAX = 300

const usedEntryId = z
  .string()
  .max(KB_ID_MAX)
  .refine((id) => classifyEntryId(id) !== null, { message: '应为知识条目的标识' })
  .meta({ description: '知识条目的标识' })

const problemNote = z
  .string()
  .refine((t) => t.trim().length > 0 && [...t].length <= KNOWLEDGE_NOTE_MAX, {
    message: `说明要 1–${KNOWLEDGE_NOTE_MAX} 个字`,
  })
  .meta({ minLength: 1, maxLength: KNOWLEDGE_NOTE_MAX, description: '哪里有问题' })

export const KNOWLEDGE_PROBLEM_KINDS = ['wrong', 'outdated', 'missing'] as const
export const KNOWLEDGE_PROBLEM_TEXT = {
  wrong: '写错了',
  outdated: '过时了',
  missing: '缺一条',
} as const satisfies Record<(typeof KNOWLEDGE_PROBLEM_KINDS)[number], string>

export const knowledgeProblem = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('wrong'), id: usedEntryId, note: problemNote }),
    z.strictObject({ kind: z.literal('outdated'), id: usedEntryId, note: problemNote }),
    z.strictObject({ kind: z.literal('missing'), note: problemNote }),
  ])
  .meta({
    description: '知识的一处问题：wrong 写错了、outdated 过时了（都要写标识）、missing 缺一条',
  })
export type KnowledgeProblem = z.infer<typeof knowledgeProblem>

/** 规范化后的 `knowledge`：没有内容时整项不写，空数组不出现。 */
export const submissionKnowledge = z
  .strictObject({
    used: z
      .array(usedEntryId)
      .min(1)
      .max(KNOWLEDGE_USED_MAX)
      .refine((ids) => new Set(ids).size === ids.length, { message: '条目标识不能重复' })
      .optional()
      .meta({ description: '用了哪几条' }),
    problems: z
      .array(knowledgeProblem)
      .min(1)
      .max(KNOWLEDGE_PROBLEMS_MAX)
      .optional()
      .meta({ description: '有什么问题' }),
  })
  .refine((k) => k.used !== undefined || k.problems !== undefined, {
    message: '用了哪几条与有什么问题至少写一样',
  })
  .meta({ description: '做这张任务用了哪几条知识、发现了什么问题；只记不判' })
export type SubmissionKnowledge = z.infer<typeof submissionKnowledge>

/** 交的时候登记的和自报的模型（add-flows D7），至少有一样；只有工作流的任务有。 */
export const submissionModel = z
  .strictObject({
    registered: principalModel.optional().meta({ description: '交的那一刻角色文件里登记的' }),
    reported: principalModel.optional().meta({ description: 'bot 自报的，中枢核实不了' }),
  })
  .refine((m) => m.registered !== undefined || m.reported !== undefined, {
    message: '登记的和自报的至少有一样',
  })
  .meta({ description: '交的时候用的是什么模型：登记的、自报的' })
export type SubmissionModel = z.infer<typeof submissionModel>

/** 结果单里写到的全部条目标识。 */
export const knowledgeEntryIds = (k: SubmissionKnowledge | undefined): string[] => [
  ...new Set([
    ...(k?.used ?? []),
    ...(k?.problems ?? []).flatMap((p) => (p.kind === 'missing' ? [] : [p.id])),
  ]),
]

/**
 * 按读者此刻看得到的条目给：看不到的整条去掉，不留编号和数量；一条都不剩时整项没有，和没写过一样。
 */
export function visibleKnowledge(
  k: SubmissionKnowledge | undefined,
  visible: ReadonlySet<string>,
): SubmissionKnowledge | undefined {
  const used = (k?.used ?? []).filter((id) => visible.has(id))
  const problems = (k?.problems ?? []).filter((p) => p.kind === 'missing' || visible.has(p.id))
  if (used.length === 0 && problems.length === 0) return undefined
  return {
    ...(used.length > 0 ? { used } : {}),
    ...(problems.length > 0 ? { problems } : {}),
  }
}

// ---------- 检查结果（D3、D5） ----------

const checkResultBase = {
  index: z.number().int().min(0).meta({ description: '对应固定副本里第几条检查（从 0 开始）' }),
  checker: z.string().meta({ description: '检查器登记名' }),
}

/** `task.checked.results` 的一项：与固定副本的检查逐条对应。 */
export const checkResult = z
  .discriminatedUnion('outcome', [
    z.strictObject({ ...checkResultBase, phase: checkerPhase, outcome: z.literal('pass') }),
    // 只有 intake 检查器会不通过，只有 review 检查器会要人看；另外两种组合不可能出现。
    z.strictObject({
      ...checkResultBase,
      phase: z.literal('intake'),
      outcome: z.literal('fail'),
      problems: z.array(sheetProblem).min(1),
    }),
    z.strictObject({
      ...checkResultBase,
      phase: z.literal('review'),
      outcome: z.literal('needs_human'),
      prompt: z.string(),
    }),
    // 中枢取证（add-observations-and-triage D22）：结果单入账时第 1 次取证还在路上，只有这个检查器
    // 可以而且必须是 pending；单独一个分支，不并进 pass 等旧分支。
    z.strictObject({
      index: checkResultBase.index,
      checker: z.literal('hub_probe').meta({ description: '中枢取证' }),
      phase: z.literal('review'),
      outcome: z.literal('pending'),
    }),
  ])
  .meta({
    description:
      '一条检查的结果：pass 通过、fail 不通过、needs_human 需要人看、pending 中枢取证在路上（只有 hub_probe）',
  })
export type CheckResult = z.infer<typeof checkResult>

// ---------- 提交与回执（D5、D8） ----------

/** 提交编号：`s-` + 16 位小写十六进制，由中枢生成。 */
export const SUBMISSION_ID_RE = /^s-[0-9a-f]{16}$/

export const submissionId = z
  .string()
  .regex(SUBMISSION_ID_RE, '提交编号应为 s- 加 16 位小写十六进制')
  .meta({ description: '结果单的提交编号，由中枢在交结果时生成' })

/** 结论（`summary`）最多 2000 字。 */
export const SUBMISSION_SUMMARY_MAX = 2000
/** 签收备注、退回原因最多 2000 字。 */
export const DECISION_TEXT_MAX = 2000
/** 交结果时的幂等键 1–200 字。 */
export const SUBMISSION_IDEMPOTENCY_KEY_MAX = 200
/** 结果单（`{ summary, fields }` 的规范 JSON）UTF-8 字节数的整体限额。 */
export const SUBMISSION_MAX_BYTES = 128 * 1024

export const SUBMISSION_STATES = [
  'pending',
  'accepted',
  'returned',
  'void',
  'trial_closed',
  'auto_closed',
  'auto_accepted',
] as const
export type SubmissionState = (typeof SUBMISSION_STATES)[number]
export const submissionState = z.enum(SUBMISSION_STATES).meta({
  description:
    '结果单状态：pending 待验收、accepted 已签收、returned 已退回、void 作废（取消或换手）、trial_closed 试单自动结束、auto_closed 审查交了就结束（没有签收人）、auto_accepted 检查都通过后自动完成（没有经过使用者确认）',
})

/** 结果单的代交对象：人参与的角色用代交凭据交时为 user，其余为空（add-role-claims D12）。 */
export const onBehalfOf = z
  .literal('user')
  .nullable()
  .meta({ description: '代谁交：人参与的角色用代交凭据交时为 user，其余为空' })

const recordRef = (description: string) => z.string().min(1).max(200).meta({ description })

/** 决定的依据（D6）：本人在哪个平台、哪个事项里答了哪一问。只由中枢写，接口请求里带不进来。 */
export const platformAnswer = z
  .strictObject({
    bot: recordRef('bot 标识'),
    platform: recordRef('平台的名字'),
    item: recordRef('平台上的事项编号'),
    ask: recordRef('提问那条记录的编号'),
    answer: recordRef('答复那条记录的编号'),
    asked_at: timestamp,
    answered_at: timestamp,
  })
  .meta({
    description:
      '本人在 bot 的平台上作的决定，这是依据；没有这一项的是在 Raindown 里作的。只由中枢写入',
  })
export type PlatformAnswer = z.infer<typeof platformAnswer>

/** 签收或退回的决定。 */
export const submissionDecision = z
  .strictObject({
    by: actor.meta({ description: '签收或退回的人' }),
    at: timestamp,
    self_confirmed: z
      .boolean()
      .optional()
      .meta({ description: '签收时是否本人确认：提交人或代交对象是签收人时为真' }),
    text: z.string().optional().meta({ description: '签收备注或退回原因' }),
  })
  .meta({ description: '对结果单的签收或退回' })
export type SubmissionDecision = z.infer<typeof submissionDecision>

/**
 * 一份结果单（`task show` 的 delivery 段）。不含提交键与内容摘要：
 * 它们只在原始事件里，开放多角色读取前要另行授权过滤（D15）。
 */
export const submissionView = z
  .strictObject({
    submission_id: submissionId,
    task_id: taskId,
    claim_id: claimId,
    submitted_by: actor,
    credential: credential.meta({ description: '这一次交结果用的凭据' }),
    on_behalf_of: onBehalfOf,
    summary: z.string().meta({ description: '结论' }),
    fields: z.array(normalizedField),
    knowledge: submissionKnowledge.optional().meta({
      description: '用了哪几条知识、有什么问题；只给使用者本人，角色在 section=history 里读',
    }),
    deliverable_version: deliverableVersionSchema,
    submitted_at: timestamp,
    checks: z
      .array(checkResult)
      .nullable()
      .meta({ description: '检查结果；task.checked 入账前为 null' }),
    state: submissionState,
    decision: submissionDecision
      .extend({ platform_answer: platformAnswer.optional() })
      .nullable()
      .meta({ description: '对结果单的签收或退回；platform_answer 只给使用者本人' }),
  })
  .meta({ description: '交付任务的一份结果单' })
export type SubmissionView = z.infer<typeof submissionView>

/**
 * 交结果的回执。不含提交键与内容摘要，也不写出原始密钥。
 * `duplicate` 表示这是同一提交键、同一内容的重复请求，返回的是原来那份提交的当前状态。
 */
export const submissionReceipt = z
  .strictObject({
    task_id: taskId,
    claim_id: claimId,
    submission_id: submissionId,
    state: submissionState,
    duplicate: z.boolean(),
    status: taskStatus.meta({ description: '任务当前状态' }),
    checks: z.array(checkResult),
    decision: submissionDecision.optional(),
    waiting: z.enum(['owner', 'evidence', 'review']).nullable().meta({
      description:
        '这一版还在等什么：owner 等使用者签收或退回，evidence 等中枢查完（通过就自动完成），review 等指定的角色核规范；已有结论为 null',
    }),
    ask_owner: z
      .strictObject({
        how: z.string().meta({ description: '怎么问' }),
        prompt: z.string().meta({ description: '题面，一个字都不能改' }),
        options: z.array(z.string()).meta({ description: '选项，按这个先后' }),
      })
      .optional()
      .meta({
        description: '使用者在 bot 自己的平台上签收时：照原文单独问的那道题；没启用时没有这一项',
      }),
  })
  .meta({ description: '交结果的回执' })
export type SubmissionReceipt = z.infer<typeof submissionReceipt>
