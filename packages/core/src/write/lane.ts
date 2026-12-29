import { isDeepStrictEqual } from 'node:util'
import { parseDocument } from 'yaml'
import { type TrustedEntry, trustedEntryOf } from '../entries.ts'
import { kbFilePath } from '../kb/diff.ts'
import { isResearchSource } from '../kb/links.ts'
import {
  BOT_ARCHIVE_DIR,
  classifyEntryId,
  pathToEntryId,
  RESERVED_DIRS,
  tierOf,
} from '../kb/paths.ts'
import { aliasesOf } from '../kb/schema.ts'
import { LEDGER_ID_RE } from '../ledger/common.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { headerComments, headerSource } from './edits.ts'

/**
 * 一份知识差异能不能自动生效（add-knowledge-evolution design D4）。纯函数：不读文件、账本和时钟，要用的事实全部由参数传进来
 * （`lane-facts.ts` 读知识库，中枢读任务）。程序判不了的两件事不在这里：内容和别的条目矛不矛盾、写的和出处一不一致。
 */

// ---------- 原因 ----------

/** 要本人批的原因 → 给本人看的一句话。`reasons` 按这里的次序给。 */
export const LANE_REASON_TEXT = {
  kind_not_allowed: '规范、技能、决策、计划、项目说明、账号和资料库的改动都要你批',
  new_resource: '新建资源要你批：它的标题和摘要会写进项目的 AGENTS.md',
  not_readable: '这份文件的格式读不出来，要你看过再定',
  body_changed: '改动了原来的正文，不只是在文末补充',
  not_appended: '新内容没有在文末另起一段，或者可能和原文最后的列表、引用、表格连在一起',
  header_changed: '改了头部里不能自动改的内容，自动生效只能增加出处和常见问法、把核实日期往后改',
  superseded_by: '写了被哪一条取代',
  verified_on: '核实日期写得不对：不能晚于今天，也不能比原来早',
  external_mark: '这份修改带外部来源标记',
  reads_external: '提议的角色能读外部内容',
  external_task: '出自或引用了带外部内容的任务',
  research_source: '引用了没核实过的外部调研',
  from_task_unavailable: '出自的任务不存在，或者提议的角色看不到它',
  from_task_other_workspace: '出自的任务不属于这条知识的项目',
  source_unavailable: '有一条出处不存在，或者提议的角色看不到它',
  source_unscoped: '出处里有原件或日志，看不出它属于哪个项目',
  source_other_workspace: '有一条出处不属于这条知识的项目',
  no_reliable_source: '新写的出处里，没有你签收过的任务，也没有你写过或批过的条目',
  sensitive_words: '新增的文字可能涉及钱、账号、密钥、权限、发布、对外发送或删除',
  duplicate_name: '标题或常见问法和已有的条目相同',
  not_plain_text:
    '标题、摘要、问法或出处不是单行文字，或者正文里有注释、网页代码、链接定义、控制字符、看不准有没有收尾的代码块',
} as const satisfies Record<string, string>
export type LaneReason = keyof typeof LANE_REASON_TEXT
export const LANE_REASONS = Object.keys(LANE_REASON_TEXT) as LaneReason[]

export type Lane = { auto: true } | { auto: false; reasons: LaneReason[] }

// ---------- 事实 ----------

/** 一张任务，按提议的角色此刻看：看不到与不存在都是 null。 */
export type LaneTask = {
  workspace: string
  external: boolean
  /** 当前有效的那版结果单由本人签收。 */
  accepted_by_owner: boolean
} | null

/** 引用的一条可信条目，按提议的角色此刻看：看不到与不存在都是 null。 */
export type LaneEntry = {
  workspace: string
  /** 当前这一版由本人写或批准。 */
  written_by_owner: boolean
} | null

/** 同一项目及全局里、提议的角色读得到的一条现行条目。 */
export interface LanePeer {
  id: string
  names: readonly string[]
}

export interface LaneInput {
  id: string
  /** 原来的全文；新建为 null。 */
  before: string | null
  after: string
  /** 目标的项目；全局是 `ws/global`。 */
  workspace: string
  /** 本机当天，`YYYY-MM-DD`。 */
  today: string
  /** 这份差异带来源标记。 */
  external: boolean
  reads_external: boolean
  /** 出自的任务；没写是 undefined。 */
  from_task?: LaneTask
  /** 按编号取引用的任务、按标识取引用的条目；没有的当作看不到。 */
  tasks: ReadonlyMap<string, LaneTask>
  entries: ReadonlyMap<string, LaneEntry>
  peers: readonly LanePeer[]
}

// ---------- 出处 ----------

export type LaneSourceRef =
  | { kind: 'task'; id: string }
  | { kind: 'entry'; id: string }
  | { kind: 'research' }
  /** 原件、日志、bot 的存档：没记是哪个项目的。 */
  | { kind: 'unscoped' }
  /** 网址、"用户确认"等文字。 */
  | { kind: 'text' }

const UNSCOPED_DIRS = ['raw', BOT_ARCHIVE_DIR, ...RESERVED_DIRS]

/** 一条出处指的是什么。同一个对象的几种写法（带 `.md`、带 `brain/`、首尾空白）认成同一个。 */
export function laneSourceRef(value: string): LaneSourceRef {
  const s = value.trim().replace(/^brain\//, '')
  if (isResearchSource(s)) return { kind: 'research' }
  const task = /^task:\s*([\s\S]*)$/i.exec(s)
  if (task) return { kind: 'task', id: task[1] as string }
  const id = classifyEntryId(s) === null ? pathToEntryId(s) : s
  if (id !== null) return { kind: 'entry', id }
  if (UNSCOPED_DIRS.some((d) => s.startsWith(`${d}/`))) return { kind: 'unscoped' }
  return { kind: 'text' }
}

const sourcesOf = (e: TrustedEntry | null): string[] =>
  (e?.header as { sources?: string[] } | undefined)?.sources ?? []

/** 一份全文引用的任务与条目（去重），读事实时用。 */
export function laneRefsOf(id: string, after: string): { tasks: string[]; entries: string[] } {
  const refs = sourcesOf(parse(id, after)).map(laneSourceRef)
  const ids = (kind: 'task' | 'entry') => [
    ...new Set(refs.flatMap((r) => (r.kind === kind ? [r.id] : []))),
  ]
  return { tasks: ids('task').filter((t) => LEDGER_ID_RE.test(t)), entries: ids('entry') }
}

const refKey = (value: string): string => {
  const r = laneSourceRef(value)
  return 'id' in r ? `${r.kind} ${r.id}` : `${r.kind} ${value}`
}

// ---------- 归一与词表 ----------

/** 折叠全半角、大小写与不可见字符。 */
const fold = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .toLowerCase()
/** 查词用：折叠全半角，去掉不可见字符与组合标记，拆开连写的英文词（`apiKey`、`APIKey`），最后才转小写。 */
const foldWords = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{Default_Ignorable_Code_Point}|\p{M}/gu, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
/** 再去掉字与字之间的空格、标点等分隔。 */
const squeeze = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '')

/** 标题与问法比对用；全是符号的没有字可比，按折叠后的原文比。 */
const laneName = (text: string): string => {
  const folded = fold(text).trim()
  return squeeze(folded) || folded
}

/** 出现就由本人批的词，宁可多拦。去掉分隔后按子串找；四个字母以内的英文词另按整词找。 */
const SENSITIVE_WORDS = [
  // 钱
  ...'钱 价格 價格 定价 定價 报价 報價 付款 支付 收款 付费 付費 收费 收費 费用 費用 退款 扣款 充值 余额 餘額 金额 金額 预算 預算 账单 帳單 發票 发票 工资 工資 薪 转账 轉帳 汇款 匯款 结算 結算 提现 提現 订阅费 优惠券 折扣 成本 采购 採購 购买 購買 合同 税 稅 银行 銀行 信用卡 人民币 美元'.split(
    ' ',
  ),
  ...'payment payout paypal stripe refund invoice billing price pricing budget salary checkout purchase subscription pay paid fee fees cost bill bank tax usd cny rmb'.split(
    ' ',
  ),
  // 账号
  ...'账号 帐号 帳號 账户 帐户 帳戶 登录 登陆 登錄 登入 用户名 用戶名 注册 註冊 实名 實名 验证码 驗證碼 两步验证 兩步驗證'.split(
    ' ',
  ),
  ...'account login logon signin signup username oauth 2fa otp sso'.split(' '),
  // 密钥
  ...'密钥 密鑰 秘钥 密码 密碼 口令 令牌 凭据 憑據 凭证 憑證 证书 證書 私钥 私鑰 公钥 公鑰'.split(
    ' ',
  ),
  ...'secret password passwd passphrase passcode token credential apikey privatekey accesskey cookie certificate pwd key keys ssh pem'.split(
    ' ',
  ),
  // 权限
  ...'权限 權限 授权 授權 许可 許可 管理员 管理員 提权 白名单 白名單 黑名单 黑名單'.split(' '),
  ...'permission authoriz privilege admin sudo chmod chown grant acl'.split(' '),
  // 发布上线
  ...'发布 發布 發佈 上线 上線 下线 下線 部署 发版 發版 回滚 回滾 生产环境 生產環境 灰度 切换流量'.split(
    ' ',
  ),
  ...'deploy release publish rollback production golive launch prod'.split(' '),
  // 对外发送
  ...'发送 發送 群发 群發 发信 發信 发给 發給 邮件 郵件 邮箱 郵箱 短信 簡訊 推送 通知 对外 對外 公告 发帖 發帖 发文 评论 評論 私信 回复 回覆'.split(
    ' ',
  ),
  ...'email webhook notify notification newsletter broadcast tweet send sent mail sms post dm'.split(
    ' ',
  ),
  // 删除
  ...'删除 刪除 删掉 刪掉 删去 清空 清除 清理 移除 销毁 銷毀 注销 註銷 抹掉 作废 作廢 卸载 卸載'.split(
    ' ',
  ),
  ...'delete remove truncate purge destroy unlink erase uninstall drop wipe rm'.split(' '),
]
const isShortLatin = (w: string) => /^[a-z0-9]{1,4}$/.test(w)
const SUBSTRINGS = SENSITIVE_WORDS.filter((w) => !isShortLatin(w)).map(foldWords)
const SHORT_RE = new RegExp(
  `(?<![a-z])(?:${SENSITIVE_WORDS.filter(isShortLatin)
    .map((w) => [...w].join('[^\\p{L}\\p{N}]*'))
    .join('|')})(?![a-z])`,
  'u',
)
const MONEY_RE = /[¥€£$]\s*\d|\d\s*[¥€£$元]/u

/** 一段文字里有没有词表里的词。 */
export function hasSensitiveWord(text: string): boolean {
  const folded = foldWords(text)
  const squeezed = squeeze(folded)
  return (
    SUBSTRINGS.some((w) => squeezed.includes(w)) || SHORT_RE.test(folded) || MONEY_RE.test(folded)
  )
}

// ---------- 头部与正文 ----------

function parse(id: string, text: string | null): TrustedEntry | null {
  if (text === null) return null
  const r = trustedEntryOf(kbFilePath(id), Buffer.from(text, 'utf8'))
  return r.ok ? r.entry : null
}

/** 补充时头部只许动的三项。 */
const GROWING_FIELDS: readonly string[] = ['sources', 'aliases', 'verified_on']

/** 头部原文去掉那三项以后的样子：其余字段要原样保留，写法也不能变。 */
function fixedHeader(source: string): string {
  const doc = parseDocument(source)
  const items = (doc.contents as { items?: { key: unknown }[] } | null)?.items ?? []
  const starts = items.map((i) => {
    const { range, value } = i.key as { range: [number, number, number]; value: unknown }
    return { at: range[0], name: String(value) }
  })
  let out = source.slice(0, starts[0]?.at ?? source.length)
  for (const [i, { at, name }] of starts.entries()) {
    if (!GROWING_FIELDS.includes(name)) out += source.slice(at, starts[i + 1]?.at ?? source.length)
  }
  return out
}

/** 原有的项一项不少、次序不变。 */
const keepsItems = (before: readonly string[], after: readonly string[]) =>
  isDeepStrictEqual(
    after.filter((x) => before.includes(x)),
    [...before],
  )

// 正文里的空白只认空格、制表符和换行；全角空格、不换行空格在排版时是字，不能用 `\s`、`trim`。
const BLANK_RE = /^[ \t\r\n]*$/
const trimBlank = (text: string) => text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '')

/**
 * 代码围栏以外的正文；看不准就是 null，由本人批：围栏没有顶格写、没有收尾、像收尾又带着别的字，或者围栏以外有一行以网页标签开头
 * （有的标签会把后面的内容一直吞到收尾处）。
 */
function outsideFences(text: string): string | null {
  const out: string[] = []
  let open: string | null = null
  for (const line of text.split(/\r\n|\r|\n/)) {
    const [, mark = '', rest = ''] = /^(`{3,}|~{3,})(.*)$/.exec(line) ?? []
    if (/`{3}|~{3}/.test(mark === '' ? line : rest)) return null
    if (open === null) {
      if (/^[ \t]*<(?!https?:)[a-z/!?]/i.test(line)) return null
      if (mark === '') out.push(line)
      else if (mark.startsWith('`') && rest.includes('`')) return null
      else open = mark
    } else if (mark[0] === open[0]) {
      if (!/^[ \t]*$/.test(rest)) return null
      if (mark.length >= open.length) open = null
    }
  }
  return open === null ? out.join('\n') : null
}

/** 原文最后一块是列表、引用、表格或缩进的内容：后面接的东西可能并进去。 */
function endsInContainer(body: string): boolean {
  const last =
    trimBlank(`.\n${body}`)
      .split(/\r?\n[ \t]*\r?\n/)
      .at(-1) ?? ''
  return last
    .split(/\r?\n/)
    .some((l) => /^[ \t]|^[>|]|^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)|\|/.test(l))
}
/** 顶格的普通文字或标题。 */
const startsPlain = (text: string) => {
  const first = /^[^\r\n]*/.exec(text)?.[0] ?? ''
  return !/^[\s>|<`~]|^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)|^([-*_])(?:[ \t]*\1){2,}[ \t]*$|\|/.test(
    first,
  )
}

const singleLine = (text: string) => !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)
/** 新增正文是看得见的平常文字，也不会改掉别处的意思（链接和脚注的定义会）。 */
const plainBody = (added: string) => {
  const outside = outsideFences(added)
  return (
    outside !== null &&
    !/(?![\n\t\r])[\p{Cc}\p{Cf}]/u.test(added) &&
    !/<!--|-->/.test(added) &&
    !outside.includes(']:')
  )
}

// ---------- 判定 ----------

export function judgeLane(input: LaneInput): Lane {
  const found = new Set<LaneReason>()
  const only = (reason: LaneReason): Lane => ({ auto: false, reasons: [reason] })
  const target = classifyEntryId(input.id)
  if (target === null || tierOf(target) !== 'internal') return only('kind_not_allowed')
  const next = parse(input.id, input.after)
  const prev = parse(input.id, input.before)
  if (next?.tier !== 'internal' || (input.before !== null && prev?.tier !== 'internal'))
    return only('not_readable')

  // 1. 只许新建笔记，或补充笔记与账号、资料库以外的资源。
  const allowed = (e: TrustedEntry) => {
    const h = e.header as { type?: string; resource_kind?: string }
    return (
      h.type === 'note' ||
      (h.type === 'resource' && h.resource_kind !== 'account' && h.resource_kind !== 'dataset')
    )
  }
  if (!allowed(next) || (prev !== null && !allowed(prev))) return only('kind_not_allowed')
  if (prev === null && next.header.type === 'resource') return only('new_resource')

  const head = next.header as Record<string, unknown>
  const oldHead = (prev?.header ?? {}) as Record<string, unknown>
  const aliases = aliasesOf(next)
  const oldAliases = prev === null ? [] : aliasesOf(prev)
  const sources = sourcesOf(next)
  const oldSources = sourcesOf(prev)
  let addedBody = next.body
  if (prev !== null) {
    const appended = next.body.startsWith(prev.body)
    if (appended) {
      addedBody = next.body.slice(prev.body.length)
      // 原文末尾到新内容之间要有一个什么都没有的空行（只有制表符的，表格不当它是空行），新内容顶格写：
      // 否则会接进原来的段落、列表、表格或代码。
      const gap = `${/[ \t\r\n]*$/.exec(prev.body)?.[0]}${/^[ \t\r\n]*/.exec(addedBody)?.[0]}`
      // 原文停在一行的半中间：最后一行只有空白，或者新内容没有先换行。
      const midLine =
        /(?:^|\n)[ \t]+$/.test(prev.body) || (/[^\n]$/.test(prev.body) && !/^\r?\n/.test(addedBody))
      const own = BLANK_RE.test(prev.body) || /\n\r?\n(?:[ \t]*\r?\n)*$/.test(gap)
      const joins = endsInContainer(prev.body) && !startsPlain(trimBlank(addedBody))
      if (BLANK_RE.test(addedBody) || !own || midLine || joins) found.add('not_appended')
      // 原文里没收尾的注释或代码块会把新内容吞进去；链接定义会吞掉下一行，也会把新内容里的方括号变成链接。
      const outside = outsideFences(prev.body)
      if (
        prev.body.lastIndexOf('<!--') > prev.body.lastIndexOf('-->') ||
        outside === null ||
        outside.includes(']:')
      )
        found.add('not_plain_text')
    } else found.add('body_changed')
    const [was, now] = [prev, next].map((e) => headerSource(e.text, e.body)) as [string, string]
    const others = (h: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(h).filter(([k]) => !GROWING_FIELDS.includes(k)))
    if (
      fixedHeader(was) !== fixedHeader(now) ||
      !isDeepStrictEqual(others(oldHead), others(head)) ||
      !isDeepStrictEqual(headerComments(was), headerComments(now)) ||
      !keepsItems(oldSources, sources) ||
      !keepsItems(oldAliases, aliases)
    )
      found.add('header_changed')
  } else if (headerComments(headerSource(next.text, next.body)).length > 0)
    found.add('header_changed')

  // 2. 核实日期。
  const date = (h: Record<string, unknown>) => (h.verified_on as string | null | undefined) ?? null
  const [was, now] = [date(oldHead), date(head)]
  if ((now !== null && now > input.today) || (was !== null && (now === null || now < was)))
    found.add('verified_on')

  // 3. 外部内容。5. 引用的对象都在目标的范围里。
  if (input.external) found.add('external_mark')
  if (input.reads_external) found.add('reads_external')
  const inRange = (ws: string) => ws === GLOBAL_WORKSPACE_REF || ws === input.workspace
  if (input.from_task === null) found.add('from_task_unavailable')
  else if (input.from_task !== undefined) {
    if (input.from_task.external) found.add('external_task')
    if (!inRange(input.from_task.workspace)) found.add('from_task_other_workspace')
  }

  // 4. 至少一条可靠的原始出处；补充时要是新增的那条。
  const known = new Set(oldSources.map(refKey))
  let reliable = false
  for (const source of sources) {
    const ref = laneSourceRef(source)
    const fresh = !known.has(refKey(source))
    if (ref.kind === 'research') found.add('research_source')
    else if (ref.kind === 'unscoped') found.add('source_unscoped')
    else if (ref.kind === 'task') {
      const task = input.tasks.get(ref.id) ?? null
      if (task === null) found.add('source_unavailable')
      else {
        if (task.external) found.add('external_task')
        if (!inRange(task.workspace)) found.add('source_other_workspace')
        else if (fresh && task.accepted_by_owner && !task.external) reliable = true
      }
    } else if (ref.kind === 'entry' && ref.id !== input.id) {
      const entry = input.entries.get(ref.id) ?? null
      if (entry === null) found.add('source_unavailable')
      else if (!inRange(entry.workspace)) found.add('source_other_workspace')
      else if (fresh && entry.written_by_owner) reliable = true
    }
  }
  if (!reliable) found.add('no_reliable_source')

  // 6. 新增的文字不碰敏感的事。改了原文的整篇都算新增。
  const { title, summary } = next.header as { title: string; summary: string }
  const added = [
    ...(prev === null ? [input.id, title, summary] : []),
    ...aliases.filter((a) => !oldAliases.includes(a)),
    // 任务编号是随机生成的，凑巧含有 `fee`、`rm` 不算；编号不存在的上面已经拦了。
    ...sources.filter((s) => !oldSources.includes(s) && laneSourceRef(s).kind !== 'task'),
    addedBody,
  ]
  if (added.some(hasSensitiveWord)) found.add('sensitive_words')

  // 7. 不和现行条目重名。
  const names = new Set([title, ...aliases].map(laneName))
  if (input.peers.some((p) => p.id !== input.id && p.names.some((n) => names.has(laneName(n)))))
    found.add('duplicate_name')

  // 8. 不改取代关系；都是看得见的平常文字。
  if (head.superseded_by !== undefined) found.add('superseded_by')
  if (![title, summary, ...aliases, ...sources].every(singleLine) || !plainBody(addedBody))
    found.add('not_plain_text')

  return found.size === 0
    ? { auto: true }
    : { auto: false, reasons: LANE_REASONS.filter((r) => found.has(r)) }
}
