import { z } from 'zod'
import {
  ASSIGNED_NAME_RE,
  findHighConfidenceSecrets,
  findSuspectedSecrets,
  redactKnownSecrets,
} from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import {
  type Caller,
  isSecretName,
  isWakeSecretUrl,
  PICKUP_MINUTES_DEFAULT,
  type Principal,
  parseRoleActor,
  principalId,
  WAKE_BODY_PLACEHOLDER_RE,
  type WakeConfig,
  wakeSecretPath,
} from './types.ts'
import { canSeeTask, type VisibilityTask } from './visibility.ts'

/**
 * 叫醒（add-bot-access D7–D12）的数据与纯函数。文件格式与校验在 `types.ts` 的 `principalWake`；
 * 这里是编辑语义、写入时的密钥检查、通知格式与常量、结果码、最近记录，以及决定"写不写叫醒计划"
 * （`planWake`）与"叫醒谁"（`wakeTargets`）的两个纯函数。命令行、接口、网页、发送器、账本都只调用它们。
 *
 * 这里只用本文件自己定义的最小输入类型，不引用账本事件联合类型。
 */

// ---------- 编辑语义（D7） ----------

/** 命令行、接口、网页提交的叫醒选项（操作输入的字段名）。 */
export interface WakeEditInput {
  wake_url?: string | undefined
  wake_auth?: string | undefined
  wake_no_auth?: boolean | undefined
  /** 整组替换；空对象清除（add-bot-connect D15）。 */
  wake_headers?: Record<string, string> | undefined
  /** 正文样板；空串清除，改回只发三个字段。 */
  wake_body?: string | undefined
  wake_command?: string | undefined
  wake_arg?: readonly string[] | undefined
  wake_self?: boolean | undefined
  pickup_minutes?: number | undefined
}

/** 使用者本人在账本里的身份。 */
const USER_ACTOR = 'user'

const usage = (message: string): Result<never> => fail('usage', 'invalid_arguments', message)

/**
 * 按 D7 的编辑语义算出新的叫醒方式。返回值：`undefined` 保持原值（不改文件里的 `wake`）；
 * `null` 清除（自己来）；否则是要写进文件的新值。格式本身（地址、引用、命令各项）由写入时的文件校验负责。
 *
 * - 没提供任何叫醒项：保持；
 * - `wake_self`：清除；
 * - 只给 `pickup_minutes`：保留原目标只改时长，原来是自己来则 `wake_not_configured`；
 * - 给了地址或命令：整体替换目标，没给时长时沿用原时长（原来没有则 15）；
 * - 给明文地址时 `wake_auth` 与 `wake_no_auth` 恰好一个；地址是 `secret://` 引用时可以都不给（不带鉴权头），
 *   但不能都给；地址变了绝不沿用旧的 `authorization`；
 * - 只给 `wake_headers`、`wake_body`：保留原地址，只换给了的那一项；原来是运行命令的不能带它们；
 * - 给了地址就不沿用旧的请求头和正文，同一次也给了新的才写新的；清掉了什么由 `wakeCleared` 算。
 *   正文和 `WAKE_BODY_DEFAULT` 逐字相同的除外，照旧沿用；
 * - 孤立或混用的选项一律用法错误。
 */
export function applyWakeEdit(
  old: WakeConfig | undefined,
  input: WakeEditInput,
): Result<WakeConfig | null | undefined> {
  const url = input.wake_url !== undefined
  const auth = input.wake_auth !== undefined
  const noAuth = input.wake_no_auth === true
  const command = input.wake_command !== undefined
  const args = (input.wake_arg ?? []).length > 0
  const self = input.wake_self === true
  const minutes = input.pickup_minutes !== undefined
  const extras = input.wake_headers !== undefined || input.wake_body !== undefined

  if (self && (url || auth || noAuth || command || args || minutes || extras)) {
    return usage('--wake-self（自己来）不能和其他通知选项一起用')
  }
  if (url && command) return usage('--wake-url 和 --wake-command 只能选一个')
  if (command && extras) return usage('请求头和正文只用于调用地址，不能和 --wake-command 一起用')
  if (args && !command) return usage('--wake-arg 要和 --wake-command 一起用')
  if ((auth || noAuth) && !url) return usage('--wake-auth 和 --wake-no-auth 要和 --wake-url 一起用')
  if (auth && noAuth) return usage('--wake-auth 和 --wake-no-auth 只能选一个')
  if (url && !auth && !noAuth && !isWakeSecretUrl(input.wake_url as string)) {
    return usage(
      '网址本身就能通知到 bot 时，先存进密钥库，这里只填位置：--wake-url=secret://<路径>。普通地址要写明鉴权：--wake-auth=secret://<路径> 或 --wake-no-auth，二者选一个',
    )
  }

  if (self) return ok(null)
  const pickup = input.pickup_minutes ?? old?.pickup_minutes ?? PICKUP_MINUTES_DEFAULT
  if (url) {
    // 默认正文没有使用者自己写的东西，换了地址照样能用；别的都不带过去。
    const kept = old !== undefined && 'url' in old && old.body === WAKE_BODY_DEFAULT
    return ok({
      url: input.wake_url as string,
      ...(auth ? { authorization: input.wake_auth as string } : {}),
      ...wakeExtras(input, kept ? { body: WAKE_BODY_DEFAULT } : undefined),
      pickup_minutes: pickup,
    })
  }
  if (command) {
    return ok({
      command: [input.wake_command as string, ...(input.wake_arg ?? [])],
      pickup_minutes: pickup,
    })
  }
  if (minutes || extras) {
    if (!old) {
      return fail(
        'failure',
        'wake_not_configured',
        extras
          ? '这个角色是自己来的，没有通知地址，不能只写请求头或正文；请同时填地址'
          : '这个角色是自己来的，没有通知方式，不能只改等待时长；请先登记地址或命令',
      )
    }
    if (!('url' in old)) {
      if (extras) return usage('请求头和正文只用于调用地址；这个角色现在是运行本机命令')
      return ok({ ...structuredClone(old), pickup_minutes: pickup })
    }
    return ok({
      url: old.url,
      ...(old.authorization === undefined ? {} : { authorization: old.authorization }),
      ...wakeExtras(input, old),
      pickup_minutes: pickup,
    })
  }
  return ok(undefined)
}

/** 网页上还没有通知地址时先填上的正文：和不写正文时发的一样，多了一句给 bot 看的话。 */
export const WAKE_BODY_DEFAULT =
  '{"type":"raindown.wake","version":1,"role":"{{role}}","text":"{{text}}"}'

type WakeExtras = Pick<Extract<WakeConfig, { url: string }>, 'headers' | 'body'>

/** 请求头与正文样板的新值：给了就用给的（空的表示清除），没给沿用 `old`。 */
function wakeExtras(input: WakeEditInput, old: WakeExtras | undefined): WakeExtras {
  const headers = input.wake_headers ?? old?.headers
  const body = input.wake_body ?? old?.body
  return {
    ...(headers === undefined || Object.keys(headers).length === 0
      ? {}
      : { headers: { ...headers } }),
    ...(body === undefined || body === '' ? {} : { body }),
  }
}

/** 换掉叫醒目标时一起清掉、使用者又没有给新值的请求头（只有名字）与正文样板。 */
export interface WakeCleared {
  headers: string[]
  body: boolean
}

/**
 * 这次修改顺带清掉了什么（add-bot-connect D15）：换地址、换成命令或自己来时，旧的请求头和改过的正文不会带过去，
 * 要告诉本人重填。使用者这次自己给了那一项（包括给空的来清除）就不算。什么都没清掉时为 null。
 */
export function wakeCleared(
  before: WakeConfig | undefined,
  after: WakeConfig | undefined,
  input: WakeEditInput,
): WakeCleared | null {
  if (before === undefined || !('url' in before)) return null
  const now: WakeExtras = after !== undefined && 'url' in after ? after : {}
  const headers =
    input.wake_headers === undefined && now.headers === undefined
      ? Object.keys(before.headers ?? {})
      : []
  const body = input.wake_body === undefined && before.body !== undefined && now.body === undefined
  return headers.length > 0 || body ? { headers, body } : null
}

// ---------- 写入时查密钥（D7） ----------

/** 引用和占位不是密钥：检查前把 `secret://` 换成断行（后面的位置照查），把占位去掉。 */
const withoutReferences = (text: string): string =>
  text.replaceAll('secret://', '\n').replace(WAKE_BODY_PLACEHOLDER_RE, '')

/** `名字=值`、`名字: 值`：前瞻取值，后面紧跟的另一个名字照样看得到。 */
const ASSIGNMENT_RE =
  /([?&]?)([A-Za-z0-9_-]{1,128})["']?[ \t]{0,5}[:=][ \t]{0,5}["']?(?=([^\s"',;]{8,512}))/g

/**
 * 有没有给放密钥的名字写了值。遮蔽文字的 `assignment` 规则宁可多遮，这里命中就存不了，所以按完整的名字认：
 * `access_token`、`api_key` 算，`tokenizer`、`token_count` 不算；网址参数的值只到下一个 `&` 为止。
 */
const assignsSecret = (text: string): boolean =>
  [...text.matchAll(ASSIGNMENT_RE)].some(([, param, name = '', rest = '']) => {
    const value = param === '' ? rest : (rest.split('&')[0] ?? '')
    return value.length >= 8 && ASSIGNED_NAME_RE.test(name) && isSecretName(name)
  })

/** 命令的参数名和值分成两项写的，合成 `--名字=值`。 */
const splitOptions = (command: readonly string[]): string[] =>
  command.flatMap((arg, i) => {
    const next = command[i + 1]
    return /^--?[A-Za-z][\w-]*$/.test(arg) && next !== undefined && !next.startsWith('-')
      ? [`${arg}=${next}`]
      : []
  })

/**
 * 地址、鉴权引用、请求头、正文与命令里命中的疑似密钥规则，去重；不返回命中的值。比建任务时查得多：
 * Bearer、Basic、赋值这类按写法猜的也算（D15）。写入时命中就拒绝，`raindown doctor` 用它查手改的文件。
 */
export function wakeSecretRules(wake: WakeConfig): string[] {
  const texts =
    'url' in wake
      ? [
          wake.url,
          wake.authorization ?? '',
          // `Basic …` 要接在 Authorization 后面才认得出。
          ...Object.entries(wake.headers ?? {}).flatMap(([name, value]) => [
            name,
            value,
            `Authorization: ${value}`,
          ]),
          ...bodyTexts(wake.body),
        ]
      : // 参数名和值可以分成两项写，连起来再看一遍。
        [...wake.command, ...splitOptions(wake.command), wake.command.join(' ')]
  const rules = texts.flatMap(textForms).flatMap((t) => {
    const rest = withoutReferences(t)
    return [
      ...findHighConfidenceSecrets(t),
      ...findSuspectedSecrets(rest).filter((rule) => rule !== 'assignment'),
      ...(assignsSecret(rest) ? ['assignment'] : []),
    ]
  })
  return [...new Set(rules)]
}

/** 正文样板的原文，加上解开 JSON 转义后的样子：换个写法存下来的仍是同一把钥匙。 */
function bodyTexts(body: string | undefined): string[] {
  if (body === undefined) return []
  try {
    const texts = [body]
    const visit = (value: unknown): void => {
      if (typeof value === 'string') texts.push(value)
      else if (Array.isArray(value)) value.forEach(visit)
      else if (value !== null && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
          texts.push(key)
          if (typeof item === 'string') texts.push(`${key}: ${item}`)
          visit(item)
        }
      }
    }
    visit(JSON.parse(body))
    return texts
  } catch {
    return [body]
  }
}

/** 命中疑似密钥时的说明（不含命中的值）。 */
export const wakeSecretMessage = (rules: readonly string[]) =>
  `地址、请求头、正文或命令里像是有密钥（${rules.join('、')}）。请把整条网址存进密钥库、地址改写成 secret://<路径>，或改用 authorization 引用，请求头的值也可以整个写成 secret://<路径>，或让你信任的脚本从安全的位置读取密钥`

/**
 * 地址、鉴权引用、请求头、正文样板或命令里是不是含有已登记的密钥值（中枢进程内的名单，密钥库读不了时名单为空、不拦）。
 * 原文、网址的规范写法和解开百分号编码后的样子（只有一部分编码、夹着写坏的编码也算）都查：换个写法存下来的仍是同一把钥匙。
 */
export function wakeHasKnownSecret(wake: WakeConfig): boolean {
  const texts =
    'url' in wake
      ? [
          wake.url,
          wake.authorization ?? '',
          ...Object.entries(wake.headers ?? {}).flat(),
          ...bodyTexts(wake.body),
        ]
      : wake.command
  return texts.flatMap(textForms).some((t) => redactKnownSecrets(t) !== t)
}

/** 百分号编码最多解几层：编码过的内容再编码一次也认得。 */
const PERCENT_ROUNDS = 3

/** 一段文字的几种等价写法：原文、网址的规范写法，以及逐层解开百分号编码后的样子。 */
function textForms(text: string): string[] {
  const forms = new Set(URL.canParse(text) ? [text, new URL(text).href] : [text])
  let layer = [...forms]
  for (let i = 0; i < PERCENT_ROUNDS; i++) {
    layer = layer.map(percentDecoded).filter((t) => !forms.has(t))
    for (const t of layer) forms.add(t)
  }
  return [...forms]
}

/** 只解开合法的百分号片段，不合法的原样留着：夹一个单独的 `%` 不会让整段都不查。 */
const percentDecoded = (text: string): string =>
  text.replace(PERCENT_CHAR_RE, (part) => {
    try {
      return decodeURIComponent(part)
    } catch {
      return part
    }
  })
/** 一个 UTF-8 字符的百分号编码：按首字节定长度，凑不齐的只当一个字节、解不开就留着。 */
const PERCENT_CHAR_RE =
  /%[c-d][0-9a-f](?:%[89ab][0-9a-f])|%e[0-9a-f](?:%[89ab][0-9a-f]){2}|%f[0-4](?:%[89ab][0-9a-f]){3}|%[0-9a-f]{2}/gi

/** 含有已登记的密钥值时的说明（不含值，也不说是哪一条）。 */
export const WAKE_KNOWN_SECRET_MESSAGE =
  '地址、请求头、正文或命令里有密钥库里已经存着的内容，不能直接写。地址和请求头请填它在密钥库里的位置（secret://<路径>）；命令请让脚本自己从安全的位置读取'

/** 引用都有值时的说法（doctor、角色页共用；中枢状态分不出有没有引用，另写）：只查有没有值，合不合格要试发才知道。 */
export const WAKE_SECRETS_OK_TEXT = '引用的位置都有值，能否发送请试一次通知'

/** 叫醒方式里的一条密钥引用：来自哪个字段、密钥库里的路径。 */
export interface WakeSecretRef {
  field: 'url' | 'authorization' | 'headers'
  path: string
}

/**
 * 叫醒方式引用的全部密钥（`url`、`authorization` 与 `headers` 各项的值，同一路径只列一次）。诊断（中枢状态、doctor、角色页）都用它；
 * 命令参数里像引用的文字不算。
 */
export function wakeSecretRefs(
  wake:
    | {
        url: string
        authorization?: string | undefined
        headers?: Readonly<Record<string, string>> | undefined
      }
    | { command: string[] }
    | null
    | undefined,
): WakeSecretRef[] {
  if (!wake || !('url' in wake)) return []
  const refs: WakeSecretRef[] = []
  const values: [WakeSecretRef['field'], string][] = [
    ['url', wake.url],
    ['authorization', wake.authorization ?? ''],
    ...Object.values(wake.headers ?? {}).map((v): [WakeSecretRef['field'], string] => [
      'headers',
      v,
    ]),
  ]
  for (const [field, value] of values) {
    const path = wakeSecretPath(value)
    if (path !== null && !refs.some((r) => r.path === path)) refs.push({ field, path })
  }
  return refs
}

// ---------- 通知格式与常量（D9–D12） ----------

export const WAKE_NOTIFICATION_TYPE = 'raindown.wake'
export const WAKE_NOTIFICATION_VERSION = 1

/** 地址方式的请求体：只有"有活"和角色标识（D9）。 */
export const wakeNotification = z
  .strictObject({
    type: z.literal(WAKE_NOTIFICATION_TYPE),
    version: z.literal(WAKE_NOTIFICATION_VERSION),
    role: principalId,
  })
  .meta({ title: '通知', description: '地址方式收到的请求体：只有"有活"和角色标识' })
export type WakeNotification = z.infer<typeof wakeNotification>

/** 请求体的字节：恰好是 `{"type":"raindown.wake","version":1,"role":"<标识>"}`。 */
export const wakeNotificationBody = (role: string): string =>
  JSON.stringify({ type: WAKE_NOTIFICATION_TYPE, version: WAKE_NOTIFICATION_VERSION, role })

/** 正文样板里 `{{text}}` 填的话，固定不变（add-bot-connect D15）。 */
export const WAKE_NOTIFICATION_TEXT = 'Raindown 有事要你处理，请调用 task_claim。'

/** JSON 里的一个字符串（含两边的引号）。合法 JSON 里引号只用来写字符串，逐个取出不会错位。 */
const JSON_STRING_RE = /"(?:[^"\\]|\\.)*"/g

/**
 * 这次通知的请求体（add-bot-connect D15）：没写正文样板时就是 `wakeNotificationBody`，逐字节不变；写了就先按
 * JSON 核对，再逐个字符串解开、填占位、重新转义，所以填的内容改不了结构，数字和排版也保持原样。
 * 占位只有三个、只在字符串值里，由文件校验保证。
 */
export function wakeRequestBody(wake: WakeConfig, role: string, id: string): string {
  if (!('url' in wake) || wake.body === undefined) return wakeNotificationBody(role)
  JSON.parse(wake.body)
  const values: Record<string, string> = { role, text: WAKE_NOTIFICATION_TEXT, id }
  return wake.body.replace(JSON_STRING_RE, (literal) => {
    const text = JSON.parse(literal) as string
    const filled = text.replace(
      WAKE_BODY_PLACEHOLDER_RE,
      (all, name: string) => values[name] ?? all,
    )
    return filled === text ? literal : JSON.stringify(filled)
  })
}

/** 角色文件里另写的请求头（add-bot-connect D15）：写明文的带 `value`，写引用的带密钥库里的位置 `path`。 */
export function wakeHeaderEntries(
  wake: WakeConfig,
): { name: string; value: string; path: string | null }[] {
  if (!('url' in wake) || wake.headers === undefined) return []
  return Object.entries(wake.headers).map(([name, value]) => ({
    name,
    value,
    path: wakeSecretPath(value),
  }))
}

/** 地址方式：连接加等响应头的总超时（D10）。 */
export const WAKE_HTTP_TIMEOUT_MS = 10_000
/** 命令方式：多久没结束就对整组 SIGTERM（D11）。 */
export const WAKE_COMMAND_TIMEOUT_MS = 30_000
/** 命令行请求"试一次叫醒"的超时（D12）。 */
export const WAKE_TEST_CLI_TIMEOUT_MS = 45_000
/** 每个角色在内存里保留的最近记录条数（D12）。 */
export const WAKE_RECENT_MAX = 20

/** 地址方式由应用设置的固定请求头（小写）；`authorization` 只在登记了引用时出现（D9），另有 `wake.headers` 里写的。 */
export const WAKE_APP_HEADERS = ['content-type', 'user-agent', 'authorization'] as const

/**
 * 运行时自动加的传输头（小写）允许名单（D9）：收到的请求里除了 `WAKE_APP_HEADERS`，其余请求头都只能在这里。
 */
export const WAKE_TRANSPORT_HEADERS = [
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'accept',
  'accept-encoding',
] as const

// ---------- 结果码与最近记录（D10–D12、D17） ----------

export {
  isChatTrigger,
  isRunTrigger,
  WAKE_METHODS,
  WAKE_RECENT_TRIGGERS_MAX,
  WAKE_RESULT_CODES,
  WAKE_TRIGGER_EVENTS,
  type WakeMethod,
  type WakeRecentRecord,
  type WakeResultCode,
  type WakeTestDetail,
  type WakeTestSecretReason,
  type WakeTriggerEvent,
  wakeAddressProblem,
  wakeRecentRecord,
  wakeResultCode,
  wakeResultPhrase,
  wakeTestHint,
} from './wake-result.ts'

// ---------- 叫醒计划与叫醒谁（D8） ----------

/** 入队事件上的叫醒计划：叫醒谁、等多久。中枢计算，调用方不能提供。 */
export interface WakePlan {
  role: string
  pickup_minutes: number
}

/** 谁写这条入队事件：取自 `callerFrom` 的结果（本人、角色或其他），或者中枢自己。 */
export type WakeCallerKind = Caller['kind'] | 'hub'

/** 计算叫醒计划与叫醒对象时用到的角色字段：此刻合法的角色文件。 */
export type WakeRole = Pick<Principal, 'id' | 'workspaces' | 'wake'>

/** 入队草稿的最小形态：事件类型，`task.handed_off` 另看载荷里的 `mode`。 */
export interface WakeQueueDraft {
  type: string
  payload?: unknown
}

/**
 * 入队时的任务事实：种类、现在指给的角色（退回自动完成时是重新指给的角色）与试单部位。新建任务时取自要写入的合同。
 */
export interface WakeQueueTask {
  assignee: string | null
  trial_part: string | null
  /** 任务有来源（add-task-sharing-rules D7）：不是本人写的也带计划。 */
  sourced?: boolean
  /** bot 给自己起、同一批里就领走了：不用通知它。 */
  taken?: boolean
}

const handoffMode = z.object({ mode: z.string() })

/** 这条草稿是不是进入待领的事件：交付任务新建、重试、放回待领（`release`）。 */
function isQueueDraft(draft: WakeQueueDraft): boolean {
  if (draft.type === 'task.created' || draft.type === 'task.requeued') return true
  if (draft.type !== 'task.handed_off') return false
  const mode = handoffMode.safeParse(draft.payload)
  return mode.success && mode.data.mode === 'release'
}

/**
 * 这条入队事件要不要带叫醒计划（D8）：同时满足才写——① 任务有指派；② 该角色此刻文件合法且登记了 `wake`
 * （`role` 为此刻读到的合法角色文件，读不到或不合法传 null）；③ 调用方经 `callerFrom` 判定是本人，或任务有来源；
 * ④ 不是试单的对照任务。`pickup_minutes` 取此刻文件里的值。
 */
export function planWake(
  draft: WakeQueueDraft,
  caller: WakeCallerKind,
  task: WakeQueueTask,
  role: WakeRole | null,
): WakePlan | null {
  if (!isQueueDraft(draft)) return null
  if (task.assignee === null) return null
  if (caller !== 'user' && task.sourced !== true) return null
  if (task.taken === true) return null
  if (task.trial_part === 'decoy') return null
  if (role === null || role.id !== task.assignee || role.wake === undefined) return null
  return { role: role.id, pickup_minutes: role.wake.pickup_minutes }
}

/** 已提交事件的最小形态。 */
export interface WakeEvent {
  seq: number
  type: string
  actor: string
  task_id?: string | undefined
  payload: unknown
}

/** 事件提交之后的任务：可见性判定字段与当前的有效领取。 */
export interface WakeTask {
  task: VisibilityTask
  claim: { claim_id: string; claimant: string } | null
}

/**
 * 一个触发：入队触发按入队事件序号核对，持有触发按领取编号核对（D12 的补发前重核）。
 */
export type WakeTrigger =
  | {
      kind: 'queued'
      event: 'task.created' | 'task.requeued' | 'task.handed_off'
      seq: number
      task_id: string
    }
  | {
      kind: 'held'
      event: 'task.handed_off' | 'task.unblocked' | 'task.returned'
      seq: number
      task_id: string
      claim_id: string
    }
  | {
      kind: 'chat'
      event: 'chat.sent' | 'chat.ended'
      seq: number
      /** 那一轮的编号（`q-…`）。 */
      task_id: string
    }
  | {
      /** 告诉总入口的（add-playbook-flows F7）：`flow.paused` 是第一次停下来等本人，轮到本人看稿也算。 */
      kind: 'run'
      event: 'flow.paused' | 'flow.ended' | 'flow.missed'
      seq: number
      /** 运行的编号（`r-…`），或没开成的（`miss-…`）。 */
      task_id: string
      workspace: string
    }

export interface WakeTarget {
  role: string
  trigger: WakeTrigger
}

const planCarrier = z.object({
  wake_plan: z.object({ role: z.string(), pickup_minutes: z.number() }).optional(),
})
const reassignPayload = z.object({
  mode: z.literal('reassign'),
  to_claim: z.object({ claim_id: z.string(), claimant: z.string() }),
})
/** 使用者答了：回答提问，或对点头的决定（add-conversation D11，沿用提问那条路）。 */
const replyPayload = z.union([
  z.object({ reply_id: z.string() }),
  z.object({ approval: z.object({ approval_id: z.string() }) }),
])

/**
 * 叫醒谁（D8 的表）。`principals` 按标识返回此刻合法的角色文件（读不到或不合法为 null）。
 *
 * | 事件 | 叫醒谁 |
 * |---|---|
 * | 带 `wake_plan` 的入队事件 | `wake_plan.role` |
 * | `task.handed_off` 的 `reassign` | 新领取的角色，若它此刻登记了 `wake` 且看得见任务 |
 * | `task.unblocked`，回答或点头的决定来自本人 | 有效领取的持有角色，若它此刻登记了 `wake` 且看得见任务 |
 * | `task.returned`（本人退回，或规范没做到由中枢退回） | 同上 |
 * | 其他 | 无 |
 *
 * 持有角色按有效领取人算，不按原合同指派。
 */
export function wakeTargets(
  event: WakeEvent,
  task: WakeTask,
  principals: (id: string) => WakeRole | null,
): WakeTarget[] {
  if (event.task_id === undefined || event.task_id !== task.task.id) return []
  const task_id = event.task_id
  const seq = event.seq

  if (
    event.type === 'task.created' ||
    event.type === 'task.requeued' ||
    event.type === 'task.handed_off'
  ) {
    const plan = planCarrier.safeParse(event.payload)
    if (plan.success && plan.data.wake_plan && isQueueDraft(event)) {
      return [
        {
          role: plan.data.wake_plan.role,
          trigger: { kind: 'queued', event: event.type, seq, task_id },
        },
      ]
    }
  }

  const registered = (actor: string): WakeRole | null => {
    const id = parseRoleActor(actor)
    const role = id === null ? null : principals(id)
    return role && role.id === id && role.wake !== undefined ? role : null
  }

  if (event.type === 'task.handed_off') {
    const moved = reassignPayload.safeParse(event.payload)
    if (!moved.success) return []
    const role = registered(moved.data.to_claim.claimant)
    if (!role || !canSeeTask(role, task.task)) return []
    const claim_id = moved.data.to_claim.claim_id
    return [{ role: role.id, trigger: { kind: 'held', event: event.type, seq, task_id, claim_id } }]
  }

  const answered =
    event.type === 'task.unblocked' &&
    event.actor === USER_ACTOR &&
    replyPayload.safeParse(event.payload).success
  // 从平台读来的退回不叫醒（add-platform-signoff D9）：本人就在平台上答的，bot 看得到。
  const returned =
    event.type === 'task.returned' &&
    // 规范没做到的由中枢退回（add-playbook-pages P7），一样要叫它来改。
    (event.actor === USER_ACTOR || event.actor === 'hub') &&
    (event.payload as { platform_answer?: unknown }).platform_answer === undefined
  if ((answered || returned) && task.claim) {
    const role = registered(task.claim.claimant)
    if (!role || !canSeeTask(role, task.task)) return []
    const claim_id = task.claim.claim_id
    return [
      {
        role: role.id,
        trigger: {
          kind: 'held',
          event: event.type as 'task.unblocked' | 'task.returned',
          seq,
          task_id,
          claim_id,
        },
      },
    ]
  }
  return []
}
