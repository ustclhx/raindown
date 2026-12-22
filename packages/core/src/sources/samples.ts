import { z } from 'zod'
import { fail, ok, type Result } from '../result.ts'

/**
 * 采样与收数据请求（add-observations-and-triage D3、D5、D6）。
 *
 * - 收数据请求 `{ samples: Sample[] }` 严格：任何未知键（含 `origin`、`source`、`writer` 这类想冒充来源的）
 *   整批拒绝；来源只由数据源文件决定。
 * - 出错说明只给固定的字段名和位置：`fields` 的键是推送方随便写的文字，任何值也都是，二者都不回显。
 * - 探测结果码与分类表（D6）；采样引用 `{lib, row}`（库标识，行号，D5）。
 */

export const SAMPLES_PER_REQUEST_MAX = 100
export const SAMPLE_SUBJECT_RE = /^[A-Za-z0-9._:/-]{1,64}$/
export const SAMPLE_FIELDS_MAX = 16
export const SAMPLE_FIELD_KEY_RE = /^[a-z0-9_]{1,32}$/
export const SAMPLE_FIELD_TEXT_MAX = 256
export const SAMPLE_TEXT_MAX_BYTES = 4096
/** 收数据请求体整体上限（D3）：超过返回 413 `body_too_large`。 */
export const DATA_PUT_BODY_MAX_BYTES = 256 * 1024
/** `observed_at` 最早能早于中枢时间多久、最晚能晚于多久（D3）。 */
export const OBSERVED_AT_PAST_MAX_MS = 7 * 24 * 60 * 60 * 1000
export const OBSERVED_AT_FUTURE_MAX_MS = 5 * 60 * 1000

const utf8Bytes = (text: string) => Buffer.byteLength(text, 'utf8')
const codePoints = (text: string) => [...text].length

export const SAMPLE_STATUSES = ['ok', 'fail'] as const
export type SampleStatus = (typeof SAMPLE_STATUSES)[number]

const fieldValue = z.union([
  z.number().refine(Number.isFinite),
  z.boolean(),
  z.string().refine((t) => codePoints(t) <= SAMPLE_FIELD_TEXT_MAX),
])

/** 一条采样（D3）。四项内容（status、value、fields、text）至少一个。 */
export const sampleInput = z
  .strictObject({
    subject: z.string().regex(SAMPLE_SUBJECT_RE).optional().meta({
      description: '被测对象：1–64 个字母、数字或 ._:/-；不写表示数据源整体',
    }),
    observed_at: z.iso.datetime({ offset: true }).optional().meta({
      description: '观测时间（ISO 8601）；早于中枢时间 7 天或晚于 5 分钟拒绝，缺省为收到的时间',
    }),
    status: z.enum(SAMPLE_STATUSES).optional().meta({ description: 'ok 正常、fail 失败' }),
    value: z.number().refine(Number.isFinite).optional().meta({ description: '数值（有限数）' }),
    fields: z
      .preprocess(
        (raw, ctx) => {
          // JSON 里的 `__proto__` 是自有键，而 record 解析时会静默丢掉它；必须在 record 之前拒绝。
          if (raw !== null && typeof raw === 'object' && Object.hasOwn(raw, '__proto__')) {
            ctx.addIssue({ code: 'custom', message: 'fields' })
          }
          return raw
        },
        z.record(z.string(), fieldValue).superRefine((rec, ctx) => {
          // 问题都记在 fields 这一级：键是推送方写的文字，不能出现在路径和说明里。
          const keys = Object.keys(rec)
          if (keys.length > SAMPLE_FIELDS_MAX) ctx.addIssue({ code: 'custom', message: 'fields' })
          if (keys.some((k) => !SAMPLE_FIELD_KEY_RE.test(k)))
            ctx.addIssue({ code: 'custom', message: 'fields' })
        }),
      )
      .optional()
      .meta({
        description: `最多 ${SAMPLE_FIELDS_MAX} 个键，键 [a-z0-9_]{1,32}，值为数字、布尔或不超过 ${SAMPLE_FIELD_TEXT_MAX} 字的文字`,
      }),
    text: z
      .string()
      .refine((t) => utf8Bytes(t) <= SAMPLE_TEXT_MAX_BYTES)
      .optional()
      .meta({ description: `原文，不超过 ${SAMPLE_TEXT_MAX_BYTES} 字节` }),
  })
  .refine(
    (s) =>
      s.status !== undefined ||
      s.value !== undefined ||
      s.fields !== undefined ||
      s.text !== undefined,
    { message: 'empty' },
  )
  .meta({ description: '一条采样；来源由数据源登记决定，请求里不能写' })
export type SampleInput = z.infer<typeof sampleInput>

export const putDataRequest = z
  .strictObject({
    samples: z.array(sampleInput).min(1).max(SAMPLES_PER_REQUEST_MAX),
  })
  .meta({ title: 'POST /v1/data/:source', description: '一批采样，1–100 条，整批原子' })
export type PutDataRequest = z.infer<typeof putDataRequest>

/** 采样里写法固定的字段名：说明里只会出现这几个名字。 */
const SAMPLE_KEYS = ['subject', 'observed_at', 'status', 'value', 'fields', 'text'] as const
type SampleKey = (typeof SAMPLE_KEYS)[number]

/** 每个字段出错时的固定说明（不含任何写进来的值）。 */
export const SAMPLE_FIELD_MESSAGES: Readonly<Record<SampleKey, string>> = {
  subject: '对象名只能是 1–64 个字母、数字或 ._:/-',
  observed_at: '观测时间要写成 2026-12-23T08:00:00+08:00 这样，且不能早于 7 天、不能晚于 5 分钟',
  status: '状态只能是 ok 或 fail',
  value: '数值要是有限的数字',
  fields: `fields 最多 ${SAMPLE_FIELDS_MAX} 项，项名只能用 1–32 个小写字母、数字或下划线，值只能是数字、true 或 false，或不超过 ${SAMPLE_FIELD_TEXT_MAX} 字的文字`,
  text: `原文不能超过 ${SAMPLE_TEXT_MAX_BYTES} 字节`,
}

/** 收数据请求的一条问题：路径只由固定部分组成（`samples`、序号、固定字段名）。 */
export interface SampleProblem {
  path: string
  message: string
}

/**
 * 把模式校验的问题换成不回显任何写进来内容的说明：路径截到固定字段名为止（`fields` 下面的键不出现），
 * 说明一律取固定文字，不用模式库自带的说明（那里可能带写进来的键名）。
 */
export function sampleProblemsOf(issues: readonly z.core.$ZodIssue[]): SampleProblem[] {
  const out = new Map<string, string>()
  const add = (path: string, message: string) => {
    if (!out.has(path)) out.set(path, message)
  }
  for (const issue of issues) {
    const p = issue.path
    if (p.length === 0) {
      add(
        '',
        issue.code === 'unrecognized_keys'
          ? '请求里只能有 samples'
          : '请求体要是 { samples: [...] }',
      )
      continue
    }
    if (p[0] !== 'samples') {
      add('', '请求里只能有 samples')
      continue
    }
    if (p.length === 1) {
      add('samples', `samples 要有 1–${SAMPLES_PER_REQUEST_MAX} 条`)
      continue
    }
    const index = typeof p[1] === 'number' ? p[1] : null
    if (index === null) {
      add('samples', `samples 要有 1–${SAMPLES_PER_REQUEST_MAX} 条`)
      continue
    }
    const key = p[2]
    if (key === undefined) {
      add(
        `samples.${index}`,
        issue.code === 'unrecognized_keys'
          ? '这条数据有不认识的字段：只能写 subject、observed_at、status、value、fields、text，来源由数据源登记决定'
          : issue.code === 'custom'
            ? 'status、value、fields、text 至少要写一个'
            : '每条数据要用大括号写成 {…}',
      )
      continue
    }
    if (typeof key === 'string' && (SAMPLE_KEYS as readonly string[]).includes(key)) {
      add(`samples.${index}.${key}`, SAMPLE_FIELD_MESSAGES[key as SampleKey])
    } else {
      add(`samples.${index}`, '这条数据有不认识的字段')
    }
  }
  return [...out].map(([path, message]) => ({ path, message }))
}

/**
 * 解析并检查一批采样（D3）：模式、再按中枢此刻的时间核对 `observed_at`。
 * 不合法时整批拒绝（`invalid_arguments`），`details.problems` 只有固定的路径与说明。
 */
export function parsePutDataRequest(raw: unknown, nowMs: number): Result<PutDataRequest> {
  const parsed = putDataRequest.safeParse(raw)
  const problems = parsed.success ? [] : sampleProblemsOf(parsed.error.issues)
  if (parsed.success) {
    parsed.data.samples.forEach((s, i) => {
      if (s.observed_at === undefined) return
      const at = Date.parse(s.observed_at)
      if (at < nowMs - OBSERVED_AT_PAST_MAX_MS || at > nowMs + OBSERVED_AT_FUTURE_MAX_MS) {
        problems.push({
          path: `samples.${i}.observed_at`,
          message: SAMPLE_FIELD_MESSAGES.observed_at,
        })
      }
    })
  }
  if (problems.length > 0 || !parsed.success) {
    return fail(
      'usage',
      'invalid_arguments',
      `这批数据有 ${problems.length} 处不合法，整批没有收下：${problems.map((p) => (p.path ? `${p.path}：${p.message}` : p.message)).join('；')}`,
      { problems },
    )
  }
  return ok(parsed.data)
}

// ---------- 采样引用（D5） ----------

/** 库标识：每次新建 `state/observations.db` 时随机生成，16 位小写十六进制（D5）。 */
export const LIBRARY_ID_RE = /^[0-9a-f]{16}$/
export const libraryId = z
  .string()
  .regex(LIBRARY_ID_RE, '库标识应为 16 位小写十六进制')
  .meta({ description: '采样库标识：每次新建采样文件时随机生成；换库后旧引用一律不可用' })
export const sampleRow = z.number().int().min(1).meta({ description: '采样在本库里的行号，不复用' })

/** 一条采样的引用：（库标识，行号）。库标识与当前不同时显示"原始数据不可用"。 */
export const sampleRef = z.strictObject({ lib: libraryId, row: sampleRow })
export type SampleRef = z.infer<typeof sampleRef>

/** 引用此刻还能不能解出来：库标识必须与当前相同（行号是否仍在、是否过期另由读取判断）。 */
export const sampleRefUsable = (ref: SampleRef, currentLib: string): boolean =>
  ref.lib === currentLib

// ---------- 探测结果码与分类（D6） ----------

export const PROBE_OUTCOMES = ['ok', 'fail', 'unknown'] as const
export type ProbeOutcome = (typeof PROBE_OUTCOMES)[number]

/** 固定写法的结果码及其分类；`http_<码>` 另由 `HTTP_CODE_RE` 认，归失败。 */
export const PROBE_CODE_CLASS = {
  ok: 'ok',
  text_missing: 'fail',
  encoding_unsupported: 'fail',
  timeout: 'fail',
  refused: 'fail',
  dns_not_found: 'fail',
  tls_error: 'fail',
  reset: 'fail',
  unreachable: 'fail',
  secret_missing: 'unknown',
  local_network: 'unknown',
} as const satisfies Record<string, ProbeOutcome>
export type FixedProbeCode = keyof typeof PROBE_CODE_CLASS

/** 返回的状态码不在期望里：`http_<码>`，例如 `http_302`、`http_503`。 */
export const HTTP_CODE_RE = /^http_[1-5][0-9]{2}$/

/** 本机原因（D6、D7）：没测成是本机的事，不算对方出错；监测状态只在最近一条自带它时写原因。 */
export const LOCAL_REASON_CODES = ['secret_missing', 'local_network'] as const
export type LocalReasonCode = (typeof LOCAL_REASON_CODES)[number]

/** 本机原因给人看的说法。 */
export const LOCAL_REASON_TEXT: Readonly<Record<LocalReasonCode, string>> = {
  secret_missing: '取不到登记的密钥',
  local_network: '本机网络不通',
}

export const isProbeCode = (code: string): boolean =>
  Object.hasOwn(PROBE_CODE_CLASS, code) || HTTP_CODE_RE.test(code)

/** 结果码的分类；不认识的码返回 null。 */
export function probeOutcomeOf(code: string): ProbeOutcome | null {
  if (Object.hasOwn(PROBE_CODE_CLASS, code)) return PROBE_CODE_CLASS[code as FixedProbeCode]
  return HTTP_CODE_RE.test(code) ? 'fail' : null
}

export const probeCode = z
  .string()
  .refine(isProbeCode, { message: '不认识的探测结果码' })
  .meta({ description: '探测结果码：ok、http_<码>、text_missing 等（D6）' })

/**
 * 中枢取证的完成结果码（D22）：探测结果码，外加出发与返回时数据源不一致的 `source_changed`（没测成）。
 * "中枢在查的时候停了"（`interrupted`）是投影规则，没有完成事件，所以不在这里。
 */
export const EVIDENCE_EXTRA_CODES = { source_changed: 'unknown' } as const
export const evidenceOutcomeOf = (code: string): ProbeOutcome | null =>
  Object.hasOwn(EVIDENCE_EXTRA_CODES, code) ? 'unknown' : probeOutcomeOf(code)
export const evidenceCode = z
  .string()
  .refine((c) => evidenceOutcomeOf(c) !== null, { message: '不认识的取证结果码' })
  .meta({ description: '取证结果码：探测结果码或 source_changed' })

/** 投影作废开始了没完成的尝试时记的原因（D22）：不是事件里的码。 */
export const EVIDENCE_INTERRUPTED = 'interrupted'

// ---------- 写入者（D3、D9） ----------

/** 采样的写入者种类：读取器 `hub`、本人 `user`、角色 `role`、接入密钥 `key`。 */
export const SAMPLE_WRITER_KINDS = ['hub', 'user', 'role', 'key'] as const
export type SampleWriterKind = (typeof SAMPLE_WRITER_KINDS)[number]

/** 能触发规则的写入者（D9、D10）：读取器、接入密钥、本人；角色写的采样不触发任何规则（一跳）。 */
export const TRIGGERING_WRITERS: readonly SampleWriterKind[] = ['hub', 'key', 'user']
