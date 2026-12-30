import { z } from 'zod'
import { deliverableName } from '../deliverables/schema.ts'
import { impactSeen, playbookImpact } from '../kb/impact.ts'
import { PRINCIPAL_KINDS, principalId, quotedCapability } from '../principals/types.ts'
import { DATA_FIELD_HINT } from '../provenance/exit.ts'
import { QUERY_SLICE_MAX_BYTES } from '../provenance/sanitize.ts'
import { provenanceSchema } from '../provenance/types.ts'
import { dateString, workspaceRef } from '../schema/common.ts'
import {
  EVIDENCE_INTERRUPTED,
  evidenceCode,
  LOCAL_REASON_CODES,
  libraryId,
  PROBE_OUTCOMES,
  probeCode,
  probeOutcomeOf,
  putDataRequest,
  SAMPLE_FIELDS_MAX,
  SAMPLE_SUBJECT_RE,
  SAMPLE_WRITER_KINDS,
  sampleRef,
  sampleRow,
} from '../sources/samples.ts'
import { sourceFile, sourceId, sourceOrigin } from '../sources/schema.ts'
import {
  KB_DIFF_TIERS,
  kbDiffPath,
  SUGGESTION_TARGET_MAX,
  suggestionCommonShape,
  suggestionCreatedPayload,
  suggestionEffect,
  suggestionId,
  suggestionRejectedPayload,
  suggestionRevertedPayload,
  taskSuggestionContent,
} from '../suggestions/schema.ts'
import { AUTO_HELD_REASONS } from '../write/auto-apply.ts'
import { taskId, timestamp } from './common.ts'
import { submissionId } from './delivery.ts'
import { flowPageName } from './flow-events.ts'
import { EVIDENCE_OUTCOMES, evidenceAck, reportDailyPayload } from './observation-events.ts'

/**
 * 监测与分诊新增 17 个接口的请求与响应模式（add-observations-and-triage D3–D6、D13、D16、D22）。
 *
 * 已挂载的在 `protocol.ts` 的 `ENDPOINTS`（第 2 节：收数据、查数据、数据源管理与接入密钥），
 * 还没挂载的在 `PENDING_ENDPOINTS`。
 * 本文件不在运行时引用 `protocol.ts`（protocol.ts 引用本文件），需要的基础格式在这里各自定义。
 */

/** 接入密钥的编号（与登记表里其他凭据同一格式）。 */
const sourceKeyId = z
  .string()
  .regex(/^tok_[0-9a-f]{12}$/, '密钥编号格式为 tok_ 加 12 位十六进制')
  .meta({ description: '接入密钥的编号（不是密钥本身）' })

// ---------- 收数据与查数据（D3、D5、D12） ----------

export const dataPutRequest = putDataRequest.meta({ title: 'POST /v1/data/:source 请求体' })

export const dataPutData = z
  .strictObject({
    source: sourceId,
    count: z.number().int().min(1).meta({ description: '这次收下的采样条数' }),
    refs: z.strictObject({ lib: libraryId, rows: z.array(sampleRow).min(1) }).meta({
      description: '这批采样在采样库里的位置，按请求里的顺序',
    }),
    judged: z
      .boolean()
      .meta({ description: '这批采样是否参与了自动化判定（只有能触发的写入者才参与）' }),
    note: z
      .string()
      .optional()
      .meta({ description: '给写入方看的固定说明，例如"这次写入不触发自动化"' }),
  })
  .meta({ title: 'POST /v1/data/:source' })
export type DataPutData = z.infer<typeof dataPutData>

/** 查数据每页最多几条。 */
export const DATA_QUERY_LIMIT_MAX = 50
export const DATA_QUERY_LIMIT_DEFAULT = 20
/** 一页响应（含外部内容的包裹）的字节预算。 */
export const DATA_QUERY_BUDGET_BYTES = 64 * 1024

/** 查询游标：`<库标识>.<行号>`，表示从这一行之前继续往旧翻。库换了返回 400 invalid_arguments，提示从头查。 */
export const DATA_CURSOR_RE = /^[0-9a-f]{16}\.[1-9][0-9]{0,15}$/
export const dataCursor = z
  .string()
  .refine((c) => decodeDataCursor(c) !== null, '游标格式不对，请用上一页返回的 next_cursor')
export const encodeDataCursor = (ref: { lib: string; row: number }): string =>
  `${ref.lib}.${ref.row}`
export function decodeDataCursor(cursor: string): { lib: string; row: number } | null {
  if (!DATA_CURSOR_RE.test(cursor)) return null
  const [lib, row] = cursor.split('.')
  const n = Number(row)
  return lib !== undefined && Number.isSafeInteger(n) ? { lib, row: n } : null
}

export const dataQueryRequest = z
  .strictObject({
    subject: z
      .string()
      .regex(SAMPLE_SUBJECT_RE)
      .optional()
      .meta({ description: '只看这个对象的采样' }),
    since: timestamp.optional().meta({ description: '只看这之后收到的采样' }),
    cursor: dataCursor.optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(DATA_QUERY_LIMIT_MAX)
      .default(DATA_QUERY_LIMIT_DEFAULT),
  })
  .meta({ title: 'GET /v1/data/:source 查询参数' })

/** 一段外部内容在 `data` 里的位置（D12）：原文只出现在 `data`，样本里只放下标。 */
const dataSpan = z
  .array(z.number().int().min(0))
  .meta({ description: '按原文顺序列出所有片在 data 里的下标，清洗后为空时给空数组' })

export const dataQuerySample = z.strictObject({
  ref: sampleRef,
  received_at: timestamp,
  observed_at: timestamp.optional(),
  writer: z.enum(SAMPLE_WRITER_KINDS),
  manual: z.boolean().optional().meta({ description: '本人"再探一次"写的采样' }),
  status: z.enum(PROBE_OUTCOMES).optional(),
  code: probeCode.optional().meta({ description: '探测采样的结果码' }),
  value: z.number().optional(),
  subject: dataSpan.optional(),
  fields: z
    .array(
      z.strictObject({
        key: z.number().int().min(0).meta({ description: '键名在 data 里的下标' }),
        value: z.union([z.number(), z.boolean(), dataSpan]),
      }),
    )
    .max(SAMPLE_FIELDS_MAX)
    .optional(),
  text: dataSpan.optional(),
})

export const dataQueryData = z
  .strictObject({
    source: sourceId,
    samples: z.array(dataQuerySample).max(DATA_QUERY_LIMIT_MAX),
    data: z
      .array(
        z.strictObject({
          text: z.string().meta({
            description: `清洗、切片并包裹后的一段，至多 ${QUERY_SLICE_MAX_BYTES} 字节原文`,
          }),
          external: z.boolean().meta({ description: '这段是否来自外部' }),
        }),
      )
      .meta({ description: '采样里的文字部分，按下标引用' }),
    hint: z.literal(DATA_FIELD_HINT),
    provenance: provenanceSchema.optional().meta({ description: '外部数据源才有' }),
    next_cursor: dataCursor
      .nullable()
      .meta({ description: '还有更旧的数据时给出；放不下也会换页' }),
  })
  .meta({ title: 'GET /v1/data/:source' })
export type DataQueryData = z.infer<typeof dataQueryData>

// ---------- 数据源（D2、D4、D6、D7） ----------

export const sourceStateView = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('no_data') }),
  z.strictObject({
    state: z.literal('interrupted'),
    since: timestamp,
    reason: z.enum(LOCAL_REASON_CODES).optional(),
    last_received_at: timestamp,
  }),
  z.strictObject({
    state: z.literal('failing'),
    failing_subjects: z.array(z.string().regex(/^[0-9a-f]{12}$/)).meta({
      description: '失败对象的摘要（不给原名）',
    }),
    last_received_at: timestamp,
  }),
  z.strictObject({ state: z.literal('ok'), last_received_at: timestamp }),
])

export const sourceKeyView = z.strictObject({
  id: sourceKeyId,
  issued_at: timestamp,
  note: z.string().optional(),
  last_used_at: timestamp.nullable(),
  revoked_at: timestamp.nullable(),
})

export const sourceSummaryView = z.strictObject({
  id: sourceId,
  name: z.string().nullable().meta({ description: '文件不合法时为 null' }),
  workspace: workspaceRef.nullable(),
  origin: sourceOrigin.nullable(),
  kind: z.enum(['probe', 'push']).nullable(),
  status: sourceStateView
    .nullable()
    .meta({ description: '文件不合法时为 null；角色只能写、不能查这个数据源时也为 null' }),
  problems: z.array(z.strictObject({ path: z.string(), message: z.string() })),
})

export const sourcesListRequest = z
  .strictObject({ workspace: workspaceRef.optional() })
  .meta({ title: 'GET /v1/sources 查询参数' })
export const sourcesListData = z
  .strictObject({ sources: z.array(sourceSummaryView) })
  .meta({ title: 'GET /v1/sources' })
export type SourcesListData = z.infer<typeof sourcesListData>

export const sourceDetailData = z
  .strictObject({
    id: sourceId,
    file: z.string().meta({ description: '数据源文件的位置' }),
    source: sourceFile.nullable().meta({ description: '文件不合法时为 null' }),
    problems: z.array(z.strictObject({ path: z.string(), message: z.string() })),
    status: sourceStateView.nullable(),
    keys: z.array(sourceKeyView),
    used_by: z
      .array(z.strictObject({ role: principalId, rule: z.string() }))
      .meta({ description: '引用这个数据源的自动化规则' }),
  })
  .meta({ title: 'GET /v1/sources/:id' })
export type SourceDetailData = z.infer<typeof sourceDetailData>

export const sourcesAddRequest = sourceFile
  .safeExtend({ id: sourceId })
  .meta({ title: 'POST /v1/sources 请求体' })
export const sourcesEditRequest = sourceFile.meta({
  title: 'POST /v1/sources/:id 请求体',
  description: '整份新内容；项目不能改（与原来不同返回 invalid_data_source）',
})
export const sourcesRemoveRequest = z
  .strictObject({})
  .meta({ title: 'POST /v1/sources/:id/remove 请求体' })
export const sourcesRemoveData = z
  .strictObject({
    id: sourceId,
    revoked_keys: z.array(sourceKeyId).meta({ description: '随数据源一起撤销的接入密钥' }),
  })
  .meta({ title: 'POST /v1/sources/:id/remove' })
export type SourcesRemoveData = z.infer<typeof sourcesRemoveData>

export const sourceKeyIssueRequest = z
  .strictObject({ note: z.string().trim().min(1).max(200).optional() })
  .meta({ title: 'POST /v1/sources/:id/keys 请求体' })
export const sourceKeyIssueData = z
  .strictObject({
    source: sourceId,
    key: sourceKeyView,
    secret: z.string().meta({ description: '密钥明文，只在这一次响应里出现' }),
    credential_file: z.string().meta({ description: '明文另存的位置' }),
  })
  .meta({ title: 'POST /v1/sources/:id/keys' })
export const sourceKeyRevokeRequest = z
  .strictObject({})
  .meta({ title: 'POST /v1/source-keys/:key/revoke 请求体' })
export const sourceKeyRevokeData = z
  .strictObject({ key: sourceKeyView })
  .meta({ title: 'POST /v1/source-keys/:key/revoke' })
export type SourceKeyIssueData = z.infer<typeof sourceKeyIssueData>
export type SourceKeyRevokeData = z.infer<typeof sourceKeyRevokeData>

export const sourceProbeRequest = z
  .strictObject({})
  .meta({ title: 'POST /v1/sources/:id/probe 请求体' })
export const sourceProbeData = z
  .strictObject({
    outcome: z.enum(PROBE_OUTCOMES),
    code: probeCode,
    duration_ms: z.number().int().min(0),
    http_status: z.number().int().min(100).max(599).optional(),
    ref: sampleRef.meta({ description: '这次写下的手动采样' }),
  })
  .refine((p) => probeOutcomeOf(p.code) === p.outcome, { message: '探测结果与结果码不一致' })
  .meta({ title: 'POST /v1/sources/:id/probe' })

// ---------- 建议（D13） ----------

/** 提建议的请求：创建载荷去掉中枢填的编号、提议人和摘要，内容先脱敏再入账。 */
export const taskSuggestionCreateRequest = z.strictObject({
  workspace: suggestionCommonShape.workspace,
  kind: z.literal('task'),
  task: taskSuggestionContent,
  why: suggestionCommonShape.why,
  touches: suggestionCommonShape.touches,
  target: suggestionCommonShape.target,
  from_task: suggestionCommonShape.from_task,
  replaces: suggestionCommonShape.replaces,
})

/** 差异全文在请求里的上限（字符数）：按字节的上限另由中枢按目标级核（规范 4 KiB，其余 64 KiB）。 */
export const KB_DIFF_AFTER_MAX_CHARS = 65_536

/** 一份差异最多改几处（add-knowledge-evolution D3）。 */
export const KB_DIFF_EDITS_MAX = 10
export const kbDiffEdits = z
  .array(
    z.strictObject({
      find: z.string().min(1).meta({ description: '原文里的一段，要恰好出现一次' }),
      replace: z.string(),
    }),
  )
  .min(1)
  .max(KB_DIFF_EDITS_MAX)
  .meta({
    description: `只写改哪几处（1–${KB_DIFF_EDITS_MAX} 处），按顺序逐字替换；与 after、append 三选一`,
  })

/** 在已有条目的文末补一段（add-knowledge-evolution D3）；头部由中枢改，提的人不用知道头部怎么写。 */
export const kbDiffAppend = z
  .strictObject({
    text: z.string().min(1).max(KB_DIFF_AFTER_MAX_CHARS),
    // 几条、每条多长由目标的头部模式核，这里不重复写给角色看。
    sources: z.array(z.string()).optional(),
    aliases: z.array(z.string()).optional(),
    verified_on: dateString.optional(),
  })
  .meta({
    description:
      '在已有条目文末补一段；sources、aliases 只写要增加的，verified_on 写新的核实日期；与 after、edits 三选一',
  })

/**
 * 提一份知识差异（add-reviewed-knowledge D5）：只写目标、新全文（或改哪几处）与理由。项目、基线、涉及什么与
 * `target` 由中枢推导，请求里带这些键按格式错误拒绝。路径是否属于可信三级由中枢核（`invalid_path`）。
 */
export const kbDiffSuggestionCreateRequest = z.strictObject({
  kind: z.literal('kb_diff'),
  kb_diff: z
    .strictObject({
      path: z.string().min(1).max(SUGGESTION_TARGET_MAX).meta({
        description: '条目标识：norms/<名>、internal/<名>、skills/<名> 或 skills/<名>/<文件>',
      }),
      after: z
        .string()
        .min(1)
        .max(KB_DIFF_AFTER_MAX_CHARS)
        .optional()
        .meta({ description: '改完后的完整文件内容（含头部）；与 edits、append 三选一' }),
      edits: kbDiffEdits.optional(),
      append: kbDiffAppend.optional(),
    })
    .refine((d) => [d.after, d.edits, d.append].filter((x) => x !== undefined).length === 1, {
      message: 'after、edits、append 要写而且只能写一个',
    }),
  why: suggestionCommonShape.why,
  from_task: suggestionCommonShape.from_task,
  replaces: suggestionCommonShape.replaces,
})

export const suggestionsCreateRequest = z
  .discriminatedUnion('kind', [taskSuggestionCreateRequest, kbDiffSuggestionCreateRequest])
  .meta({
    title: 'POST /v1/suggestions 请求体',
    description: `按 kind 区分：task 要开了${quotedCapability('task_propose')}的角色，kb_diff 要开了${quotedCapability('kb_propose')}的角色；字段限制与 suggestion.created 相同，由中枢按事件模式核`,
  })

export const SUGGESTION_STATES = ['pending', 'approved', 'rejected', 'superseded'] as const

export const suggestionSummaryView = z.strictObject({
  id: suggestionId,
  workspace: workspaceRef,
  by: principalId,
  kind: z.enum(['task', 'kb_diff']),
  title: z.string().meta({ description: '经出口函数处理的目标摘要；知识差异是"知识修改：<路径>"' }),
  state: z.enum(SUGGESTION_STATES),
  created_at: timestamp,
  external: z.boolean(),
  auto: z
    .literal(true)
    .optional()
    .meta({ description: '由中枢自动生效的，没有经过本人确认；本人批准的没有这一项' }),
  reverted: z.literal(true).optional().meta({ description: '生效以后又被本人退回了' }),
})

export const suggestionsCreateData = z
  .strictObject({ suggestion: suggestionSummaryView, superseded: suggestionId.optional() })
  .meta({ title: 'POST /v1/suggestions' })

export const suggestionsListRequest = z
  .strictObject({
    workspace: workspaceRef.optional(),
    state: z.enum(SUGGESTION_STATES).optional(),
  })
  .meta({ title: 'GET /v1/suggestions 查询参数' })
export const suggestionsListData = z
  .strictObject({ suggestions: z.array(suggestionSummaryView) })
  .meta({ title: 'GET /v1/suggestions' })

/** 批准时选的执行人：角色标识，或明确写 `none` 表示不指派。 */
export const suggestionAssigneeChoice = z
  .union([z.literal('none'), z.literal('role:none'), principalId])
  .meta({ description: 'none 表示不指派，名为 none 的角色写作 role:none，其余直接写角色标识' })

/** 看详情时可带的候选组合（只对本人有意义）：返回这一组合的展示内容与指纹。 */
export const suggestionsShowRequest = z
  .strictObject({
    assignee: suggestionAssigneeChoice.optional(),
    deliverable: deliverableName.optional(),
    readonly: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    owner_sign_off: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  })
  .meta({ title: 'GET /v1/suggestions/:id 查询参数' })

/**
 * 提议的角色看自己提的知识差异（add-reviewed-knowledge D5"看"）：按它此刻的可见范围构造，不带基线、摘要、
 * 内容摘要，`sources` 里它此刻看不见的外部调研去掉；来源标记的 `via` 也只留它此刻读得到的。
 */
export const kbDiffRoleContent = z
  .strictObject({
    id: suggestionId,
    workspace: workspaceRef,
    by: principalId,
    kind: z.literal('kb_diff'),
    why: z.string(),
    touches: suggestionCommonShape.touches,
    target: z.string(),
    from_task: taskId.optional(),
    replaces: suggestionId.optional(),
    provenance: provenanceSchema.optional(),
    kb_diff: z.strictObject({
      tier: z.enum(KB_DIFF_TIERS),
      path: kbDiffPath,
      after: z
        .string()
        .optional()
        .meta({ description: '按你此刻的可见范围构造的全文；用 edits、append 提的不给' }),
    }),
  })
  .meta({ description: '提议的角色看到的知识差异：不含基线、摘要与提交号' })

/** 审阅一份待批的知识差异时的状态（只给本人）。 */
export const KB_REVIEW_STATES = [
  'ready',
  'base_changed',
  'approval_pending',
  'auto_pending',
  'history_mismatch',
  'unavailable',
] as const

/** 本人审阅知识差异（D5"看"）：当前提交里的全文、到 after 的完整差异、能不能批与指纹。 */
export const kbDiffReview = z
  .strictObject({
    state: z.enum(KB_REVIEW_STATES).meta({
      description:
        'ready 可以批；base_changed 差异提出后条目又改过，不能再批准；approval_pending 已写进知识库、只差补记批准记录；auto_pending 已自动写进知识库、只差补记，不能批准或驳回；history_mismatch 知识库历史与批准记录对不上；unavailable 现在读不到知识库',
    }),
    current: z.string().nullable().meta({ description: '当前提交里这份文件的全文；新建为 null' }),
    diff: z.string().meta({ description: '当前提交到 after 的完整差异（含末尾换行的变化）' }),
    fingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .meta({ description: '批准时带的指纹（ready、approval_pending 时给出）' }),
    research: z
      .array(z.string())
      .meta({ description: '来源提示：差异 sources 里列出的外部调研（未核实）' }),
    auto: z.enum(AUTO_HELD_REASONS).optional().meta({
      description:
        '按规则可以自动生效、现在却在等本人批的原因：trial 还在试判，其余是开启之后没写成的原因',
    }),
    impact: playbookImpact.optional().meta({
      description: '改的是一页在用的做法：会影响哪里；没有哪里在用就没有这一项',
    }),
  })
  .meta({ description: '只给本人：知识差异的审阅内容' })

/** 退回之后文件怎么样了。 */
export const KB_REVERT_FILES = ['restored', 'not_restored', 'unfinished'] as const

/** 一份知识差异的退回（add-knowledge-evolution D7）；没退过就没有这一项。 */
export const kbRevertView = z
  .strictObject({
    kind: suggestionRevertedPayload.shape.kind,
    note: suggestionRevertedPayload.shape.note,
    at: timestamp,
    file: z.enum(KB_REVERT_FILES).meta({
      description:
        'restored 文件已经恢复；not_restored 没有恢复，文件没动；unfinished 已记下，文件还没恢复完，可以接着恢复',
    }),
    commit: z.string().optional().meta({ description: '恢复文件的那次提交（只给本人）' }),
    reason: z.string().optional().meta({ description: '为什么没恢复、去哪里改（只给本人）' }),
  })
  .meta({ description: '本人退回的判断与文件恢复了没有' })
export type KbRevertView = z.infer<typeof kbRevertView>

export const suggestionsShowData = z
  .strictObject({
    suggestion: suggestionSummaryView,
    content: z.union([suggestionCreatedPayload, kbDiffRoleContent]),
    by_in_scope: z.boolean().meta({ description: '提议的角色是否还在这个项目' }),
    candidate: z
      .strictObject({
        assignee: suggestionAssigneeChoice,
        assignee_kind: z.enum(PRINCIPAL_KINDS).nullable(),
        deliverable: z.strictObject({ name: deliverableName, version: z.string() }),
        readonly: z.boolean(),
        owner_sign_off: z.boolean().meta({
          description: '建出的任务要不要你亲自看：提议里要求的或你选的，有一个要就是要',
        }),
        goal: z.string().meta({ description: '要建的任务的目标，与入账内容同一份净化后的文字' }),
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .optional()
      .meta({ description: '只给本人：这一组合的展示内容与指纹；角色看不到' }),
    kb_review: kbDiffReview.optional(),
    effect: suggestionEffect
      .optional()
      .meta({ description: '已批准时的效果（知识差异的效果只给本人）' }),
    revert: kbRevertView.optional(),
    revert_impact: playbookImpact.optional().meta({
      description: '只给本人：已写进知识库、现在退回（或接着恢复）会影响哪里；没有哪里在用就没有',
    }),
  })
  .meta({ title: 'GET /v1/suggestions/:id' })

/** 批准任务建议：带本人选的组合。 */
export const taskSuggestionApproveRequest = z.strictObject({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  assignee: suggestionAssigneeChoice.optional(),
  deliverable: deliverableName.optional(),
  readonly: z.boolean().optional(),
  owner_sign_off: z.boolean().optional().meta({
    description: '你要亲自看过才算完成；提议里已经要求的不能去掉',
  }),
})

/** 批准知识差异：带指纹（建议编号在路径里），改在用的做法另带看到的影响，不接受正文（D5"批的就是显示的那份"）。 */
export const kbDiffApproveRequest = z.strictObject({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  impact: impactSeen.optional().meta({
    description: '详情里 kb_review.impact.seen，没有就不带；影响变了返回 impact_changed',
  }),
})

export const suggestionsApproveRequest = z
  .union([taskSuggestionApproveRequest, kbDiffApproveRequest])
  .meta({
    title: 'POST /v1/suggestions/:id/approve 请求体',
    description: '任务建议带指纹与组合；知识差异带指纹，改在用的做法另带看到的影响',
  })
export const suggestionsApproveData = z
  .strictObject({ id: suggestionId, effect: suggestionEffect })
  .meta({ title: 'POST /v1/suggestions/:id/approve' })

/** 驳回可以自动生效的修改时，为什么驳回（add-knowledge-evolution D5）。 */
export const REJECT_VERDICTS = ['wrong', 'not_needed'] as const
export type RejectVerdict = (typeof REJECT_VERDICTS)[number]
export const REJECT_VERDICT_TEXT: Readonly<Record<RejectVerdict, string>> = {
  wrong: '内容有误',
  not_needed: '不需要',
}

export const suggestionsRejectRequest = z
  .strictObject({
    reason: suggestionRejectedPayload.shape.reason,
    verdict: z.enum(REJECT_VERDICTS).optional().meta({
      description:
        '按规则可以自动生效的知识修改必须带：wrong 内容有误，not_needed 不需要；其余建议不能带',
    }),
  })
  .meta({ title: 'POST /v1/suggestions/:id/reject 请求体' })
export const suggestionsRejectData = z
  .strictObject({ id: suggestionId, state: z.literal('rejected') })
  .meta({ title: 'POST /v1/suggestions/:id/reject' })

// ---------- 退回（add-knowledge-evolution D7） ----------

const revertImpact = impactSeen.optional().meta({
  description: '详情里 revert_impact.seen，没有就不带；影响变了返回 impact_changed',
})
export const suggestionsRevertRequest = z
  .union([
    z.strictObject({
      kind: suggestionRevertedPayload.shape.kind,
      note: suggestionRevertedPayload.shape.note,
      impact: revertImpact,
    }),
    z.strictObject({
      resume: z.literal(true).meta({ description: '接着恢复上次没恢复完的文件，判断不变' }),
      impact: revertImpact,
    }),
  ])
  .meta({
    title: 'POST /v1/suggestions/:id/revert 请求体',
    description: '退回一份已生效的知识差异（选原因，可附理由），或接着恢复没恢复完的',
  })
export const suggestionsRevertData = z
  .strictObject({
    id: suggestionId,
    revert: kbRevertView,
    auto_apply_off: z
      .string()
      .optional()
      .meta({ description: '这次退回让自动生效停用了：停用的原因' }),
  })
  .meta({ title: 'POST /v1/suggestions/:id/revert' })

// ---------- 自动生效的开关（add-knowledge-evolution D5） ----------

const autoCount = z.number().int().min(0)

/** 自动生效此刻的状态，全部从账本现算。 */
export const autoApplyStatus = z
  .strictObject({
    state: z.enum(['trial', 'on']).meta({ description: 'trial 试判，on 已开启' }),
    judged: autoCount.meta({ description: '这一轮判过的样本，最多取最近 50 条' }),
    wrong: autoCount.meta({ description: '其中内容有误几条' }),
    missing: autoCount.meta({ description: '还差几条判满' }),
    ready: z.boolean().meta({ description: '判满且错的不超过 1 条' }),
    recent: z
      .strictObject({ applied: autoCount, wrong: autoCount })
      .meta({ description: '上次开启之后、最近 30 天自动生效几条，其中内容有误几条' }),
    last_off: z
      .strictObject({
        by: z.enum(['user', 'hub']),
        at: timestamp,
        reason: z.string().optional(),
      })
      .nullable()
      .meta({ description: '最近一次停用是谁停的、为什么；没停用过为 null' }),
  })
  .meta({ description: '自动生效的状态' })
export type AutoApplyStatus = z.infer<typeof autoApplyStatus>

export const autoApplyShowRequest = z
  .strictObject({})
  .meta({ title: 'GET /v1/knowledge/auto-apply 查询参数' })
export const autoApplyShowData = z
  .strictObject({ auto_apply: autoApplyStatus })
  .meta({ title: 'GET /v1/knowledge/auto-apply' })
export const autoApplySetRequest = z
  .strictObject({ state: z.enum(['on', 'off']) })
  .meta({ title: 'POST /v1/knowledge/auto-apply 请求体' })
export const autoApplySetData = z
  .strictObject({
    auto_apply: autoApplyStatus,
    changed: z.boolean().meta({ description: '这次有没有改变开关；原来就是这样的为 false' }),
  })
  .meta({ title: 'POST /v1/knowledge/auto-apply' })

// ---------- 日报（D16） ----------

export const reportsDailyRequest = z
  .strictObject({
    date: dateString.optional(),
    today: z.literal('true').optional().meta({ description: '现算今天到现在，不存' }),
  })
  .refine((q) => !(q.date !== undefined && q.today !== undefined), {
    message: 'date 与 today 只能给一个',
  })
  .meta({ title: 'GET /v1/reports/daily 查询参数' })
/** 没等到回答就自动完成的任务的那一问（显示用）。 */
export const reportTaskQuestion = z.strictObject({
  text: z.string().meta({ description: '最后一问，写成一行，太长的截短' }),
  count: z.number().int().min(1).meta({ description: '一共几问没等到回答' }),
  external: z.boolean().meta({ description: '这一问带外部内容' }),
})
/** 日报里自动生效的一条知识修改（显示用）。 */
export const reportKnowledgeChange = z.strictObject({
  title: z.string().meta({ description: '标题' }),
  by: z.string().meta({ description: '谁提的：角色的名字，读不到时是标识' }),
})
export const reportsDailyData = z
  .strictObject({
    report: reportDailyPayload.nullable().meta({ description: '这一天还没有日报时为 null' }),
    stored: z.boolean().meta({ description: '是否已入账（today 现算的为 false）' }),
    digest_time: z.string().meta({ description: '现在设的每天算日报的时间（HH:MM）' }),
    task_titles: z.record(taskId, z.string()).meta({
      description: '日报里自动完成的任务的标题（显示时按编号现取，不在日报里存）',
    }),
    task_questions: z.record(taskId, reportTaskQuestion).meta({
      description: '日报里没等到回答就自动完成的任务：最后一问与一共几问（显示时现取）',
    }),
    knowledge_changes: z.record(suggestionId, reportKnowledgeChange).meta({
      description: '日报里自动生效的知识修改：标题与谁提的（显示时按编号现取）',
    }),
    playbook_titles: z.record(flowPageName, z.string()).meta({
      description:
        '日报里自己开始的做法的标题，按页的文件名（显示时现取）；读不到的不写，显示文件名',
    }),
  })
  .meta({ title: 'GET /v1/reports/daily' })

// ---------- 取证（D22） ----------

export const taskEvidenceRecheckRequest = z
  .strictObject({})
  .meta({ title: 'POST /v1/tasks/:id/evidence 请求体' })
export const taskEvidenceView = z.strictObject({
  submission_id: submissionId,
  attempt: z.number().int().min(1),
  state: z.enum(['running', ...EVIDENCE_OUTCOMES]).meta({
    description: 'running 正在查；pass 通过；fail 没通过；unknown 没测成',
  }),
  code: z.union([evidenceCode, z.literal(EVIDENCE_INTERRUPTED)]).optional(),
})
export const taskEvidenceRecheckData = z
  .strictObject({
    task: taskId,
    evidence: taskEvidenceView,
    reused: z.boolean().meta({ description: '已有一次在途时返回当前这次，不另开' }),
  })
  .meta({ title: 'POST /v1/tasks/:id/evidence' })

/** 签收请求新增的确认字段（D22），1B 并进 `acceptTaskRequest`。 */
export const ACCEPT_EVIDENCE_EXTENSION = { evidence_ack: evidenceAck.optional() } as const
