import { randomBytes, randomUUID } from 'node:crypto'
import {
  DATA_PUT_BODY_MAX_BYTES,
  type DeliverableSpec,
  fail,
  findHighConfidenceSecrets,
  ok,
  type Result,
  SUBMISSION_MAX_BYTES,
} from '@raindown/core'
import { DRAFTS_FIELD } from '@raindown/ui'
import type { Context } from 'hono'
import { z } from 'zod'

/**
 * 网页表单的读取与转换（add-delivery-tasks D14）。
 *
 * - 读取前先看 Content-Length，再边读边按实际字节计数，超过硬上限立即停止，不解析；
 * - 交结果表单里结果单字段一律叫 `field.<字段名>`，控制字段是 `_summary`、`_key`、`_claim`、
 *   `_submission`、`_note`，两者不会冲突，约定字段可以叫任何合法名字（包括 `summary`、`idempotency_key`）；
 * - 结果单整体的 128 KiB 限额由交付服务按规范 JSON 字节数判定，这里只限传输大小。
 */

/** 结果单字段在表单里的名字前缀。 */
export const FIELD_PREFIX = 'field.'

/**
 * 交结果表单的硬上限：结果单整体限额（128 KiB）再加 64 KiB 传输开销（分隔线、各段的头、控制字段）。
 * `multipart/form-data` 按原始 UTF-8 传输，中文不会像百分号编码那样膨胀三倍。
 */
export const SUBMIT_FORM_MAX_BYTES = SUBMISSION_MAX_BYTES + 64 * 1024
/** 其他表单（建任务、回答、签收、退回、领取、取消）的硬上限。 */
export const SMALL_FORM_MAX_BYTES = 96 * 1024
/** 数据源页"上传"表单的硬上限：一批数据的上限（256 KiB）再加传输开销。 */
export const DATA_PUT_FORM_MAX_BYTES = DATA_PUT_BODY_MAX_BYTES + 16 * 1024
/** 一张表单最多多少项：约定最多 20 个字段，加上控制字段与提交按钮还很宽裕。 */
const FORM_PARTS_MAX = 64

/** 每次渲染表单时生成的新提交键：同一张表单重复提交得到同一份回执，重新打开的表单是另一次提交。 */
export const newFormKey = (): string => `web-${randomUUID()}`

const ONCE_MAX = 256
/** 给一张表单发一个一次性随机值，记在 `map` 里；最多留 `ONCE_MAX` 个，先发的先忘。 */
export const issueOnce = <T>(map: Map<string, T>, fresh: T): string => {
  while (map.size >= ONCE_MAX) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  const value = randomBytes(16).toString('hex')
  map.set(value, fresh)
  return value
}

/** 表单里的一项：只接受文字，同名多项按出现顺序保留。 */
export type FormValues = Map<string, string[]>

/**
 * 全站网页表单里允许同名出现多次的项（多选框、参数格子）。其余的项只能出现一次：
 * 重复时整张表单按不合法拒绝，不由出现顺序替人决定取哪一个。新增多值项时在这里登记。
 * 结果单的字段（`field.` 开头）不在此列：重复是否合法由交付服务按字段类型判定。
 */
export const MULTI_VALUE_FIELDS: ReadonlySet<string> = new Set([
  'workspaces',
  'can',
  'wake_arg',
  // 通知的请求头：每行一个名字、一个值，按次序对上（add-bot-connect）。
  'wake_header_name',
  'wake_header_value',
  'writers',
  // 知识页的规范表单（适用的交付约定）与新建任务页的技能（add-reviewed-knowledge 8B）。
  'deliverables',
  'skills',
  // 退回 bot 的文件：选中的行、已经展开看全的文件（add-bot-restore D6）。
  'line',
  'seen',
  // 岗位由谁担任，按先后；新建任务页上每个项目每页做法看到的是哪一版（add-playbook-flows F5）。
  'who',
  '_seen',
  // 对话：选中的几句；总入口能派给谁（add-conversation）。
  '_msgs',
  'send_to',
])
const mayRepeat = (name: string) => MULTI_VALUE_FIELDS.has(name) || name.startsWith(FIELD_PREFIX)

/** 超过硬上限：错误码与 JSON 接口一致（`invalid_arguments`），路由按 `TOO_LARGE` 标记返回 413。 */
export const TOO_LARGE = 'too_large'
const tooLarge = (max: number) =>
  fail(
    'usage',
    'invalid_arguments',
    `提交的内容太长，超过了一次能提交的上限（约 ${Math.floor(max / 1024)} KB），这次没有处理。请精简后再试`,
    {
      reason: TOO_LARGE,
    },
  )
const badForm = () =>
  fail('usage', 'invalid_arguments', '提交的内容格式不对，这次没有生效。请刷新页面后再试')

/**
 * 读取有硬上限的表单（multipart 或普通编码），在解析前限制内存；文件一律拒收。
 * `maxParts` 缺省为 64 项；每个选中的项目单占一项的角色表单另给上限。
 */
export async function readLimitedForm(
  c: Context,
  max: number,
  maxParts = FORM_PARTS_MAX,
): Promise<Result<FormValues>> {
  const type = c.req.header('content-type') ?? ''
  if (!/^(multipart\/form-data|application\/x-www-form-urlencoded)\b/i.test(type)) return badForm()
  const length = c.req.header('content-length')
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > max)) return tooLarge(max)
  // 一项内容都没有的表单（只有一个按钮），浏览器交上来没有正文：就是一张空表单。
  const reader = c.req.raw.body?.getReader()
  if (!reader) return ok(new Map())
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) {
        await reader.cancel()
        return tooLarge(max)
      }
      chunks.push(value)
    }
  } catch {
    return badForm()
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  let entries: [string, unknown][]
  try {
    const form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData()
    entries = [...(form as unknown as Iterable<[string, unknown]>)]
  } catch {
    return badForm()
  }
  const values: FormValues = new Map()
  let parts = 0
  for (const [name, value] of entries) {
    if (++parts > maxParts || typeof value !== 'string') return badForm()
    const list = values.get(name) ?? []
    if (list.length > 0 && !mayRepeat(name)) return badForm()
    // 浏览器提交多行文本时换行是 CRLF，统一成 LF，与命令行交的内容一致。
    list.push(value.replace(/\r\n?/g, '\n'))
    values.set(name, list)
  }
  return ok(values)
}

/** 取一个单值项（读表单时已保证它至多出现一次）；没有时为 undefined。 */
export const formValue = (form: FormValues, name: string): string | undefined => form.get(name)?.[0]

/** 一行一条的多行文本：去掉每行首尾空白，丢掉空行。 */
export const formLines = (text: string | undefined): string[] =>
  (text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/

/** 原样带上的字段类型。 */
const PLAIN_FIELDS: ReadonlySet<string> = new Set(['text', 'choice', 'doc'])

/**
 * 把交结果表单转成交付上报的请求体（`status: 'ready'`）。按固定副本的字段类型转换：
 * 短文本、长文、选项原样；数值去掉空白后能读成有限数的转成数字，读不成的原样交给服务报错，空的不填；
 * 证据一行一条。`field.` 开头但约定里没有的字段原样带上，由服务报"约定里没有这个字段"；
 * 其他不认识的项忽略。是否合法、是否疑似密钥全部由交付服务判定，这里不另做一套校验。
 */
export function sheetRequestFromForm(
  form: FormValues,
  spec: DeliverableSpec,
): Record<string, unknown> {
  const types = new Map(spec.fields.map((f) => [f.name, f.type]))
  // 没有原型的对象：字段名可以是 `__proto__`、`constructor` 这类自有键。
  const fields: Record<string, unknown> = Object.create(null)
  const put = (name: string, value: unknown) =>
    Object.defineProperty(fields, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  for (const [key, list] of form) {
    if (!key.startsWith(FIELD_PREFIX)) continue
    const name = key.slice(FIELD_PREFIX.length)
    const raw = list.length === 1 ? (list[0] as string) : list
    const type = types.get(name)
    if (typeof raw !== 'string' || type === undefined || PLAIN_FIELDS.has(type)) {
      put(name, raw)
    } else if (type === 'number') {
      const trimmed = raw.trim()
      if (trimmed.length === 0) continue
      // 只把能读成有限数的转成数字（例如 1e309 会变成无穷大），其余原样交给服务，提示出现在字段旁。
      const n = NUMBER_RE.test(trimmed) ? Number(trimmed) : Number.NaN
      put(name, Number.isFinite(n) ? n : raw)
    } else {
      put(name, formLines(raw))
    }
  }
  const key = formValue(form, '_key')
  return {
    claim_id: formValue(form, '_claim') ?? '',
    status: 'ready',
    summary: formValue(form, '_summary') ?? '',
    fields,
    ...(key ? { idempotency_key: key } : {}),
  }
}

/** 看板的三种排列，按切换入口上的次序；第一个是没选过时用的。 */
export const BOARD_LAYOUTS = ['columns', 'list', 'projects'] as const
export type BoardLayout = (typeof BOARD_LAYOUTS)[number]
export const BOARD_LAYOUT_COOKIE = 'rd_board_layout'
export const isBoardLayout = (value: string | undefined): value is BoardLayout =>
  value !== undefined && (BOARD_LAYOUTS as readonly string[]).includes(value)

/**
 * 决定这次用哪种排列：合法的参数优先（并要求记住），其次是已记住的 cookie，都没有或不合法时按状态排。
 * 不合法的参数不报错、不记住。
 */
export function resolveBoardLayout(
  param: string | undefined,
  cookie: string | undefined,
): { layout: BoardLayout; remember: boolean } {
  if (isBoardLayout(param)) return { layout: param, remember: true }
  return { layout: isBoardLayout(cookie) ? cookie : 'columns', remember: false }
}

/** 没送达、要写回页面的字：像密钥的不留。 */
export const keepable = (text: string): string =>
  findHighConfidenceSecrets(text).length > 0 ? '' : text

const carriedSchema = z
  .array(z.object({ form: z.string(), fields: z.record(z.string(), z.string()) }))
  .max(200)
export type CarriedDraft = z.infer<typeof carriedSchema>[number]
/**
 * 别的表单里写了没交的，由页面脚本随这次提交一起带上（`packages/ui/src/drafts.ts`），像密钥的已经去掉。
 * 读不懂的当没带，不挡这次提交。
 */
export function carriedDrafts(form: FormValues): CarriedDraft[] {
  let raw: unknown
  try {
    raw = JSON.parse(formValue(form, DRAFTS_FIELD) ?? '[]')
  } catch {
    return []
  }
  const list = carriedSchema.safeParse(raw)
  if (!list.success) return []
  return list.data.map(({ form: name, fields }) => ({
    form: name,
    fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, keepable(v)])),
  }))
}
