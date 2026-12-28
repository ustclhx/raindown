import { z } from 'zod'
import { canonicalJson } from '../deliverables/version.ts'
import { CHAT_ID_RE, CHAT_MSGS_MAX, messageNo } from '../ledger/basis.ts'
import {
  CHAT_DONE_MAX,
  ENTRY_DISPATCH_MAX,
  isTurnId,
  mergeMsgs,
  routeProblems,
  turnId,
} from '../ledger/chat-events.ts'
import { taskId } from '../ledger/common.ts'
import { claimId, SUBMISSION_IDEMPOTENCY_KEY_MAX } from '../ledger/delivery.ts'
import { taskTitle } from '../ledger/task.ts'
import {
  DELIVERY_REPORT_STATUSES,
  isUnsupportedDeliveryStatus,
  raindownReportInput,
} from '../ledger/worker-report.ts'
import { codePoints, parseRoleActor, principalId } from '../principals/types.ts'
import { workspaceRef } from '../schema/common.ts'
import { issueDetail, problemText } from '../validation-issue.ts'

/** bot 那一头的对话：领取、回话、翻前文的格式（add-conversation D2、D3、D7、D8）。 */

/** 一句话最多几个字，使用者说的和 bot 回的一样。 */
export const CHAT_TEXT_MAX = 2000
/** 没得到回话的合计：最多 `CHAT_MSGS_MAX` 句、这么多字，按返回里的写法不超过这么多字节。 */
export const CHAT_OPEN_CHARS_MAX = 2000
export const CHAT_OPEN_BYTES_MAX = 6600
/** 前文：取走过的最近几轮、最多几条、合计多少字。 */
export const CHAT_BEFORE_TURNS_MAX = 3
export const CHAT_BEFORE_ITEMS_MAX = 6
export const CHAT_BEFORE_CHARS_MAX = 1500
/** 领取一轮、翻一页前文的整包上限（紧凑 JSON 的字节数）。 */
export const CHAT_PACK_MAX_BYTES = 8192
/** 领取多久没回就作废。 */
export const CHAT_CLAIM_MINUTES = 10
/** 多久没来取：先突出"改发给…"，再进"等你"。 */
export const CHAT_SLOW_SECONDS = 90
export const CHAT_OVERDUE_MINUTES = 15

/** 总入口：挂着的最多几句、多少字；名单和任务各列几条。 */
export const ENTRY_HELD_MSGS_MAX = 10
export const ENTRY_HELD_CHARS_MAX = 1000
export const ENTRY_ROSTER_MAX = 15
export const ENTRY_TASKS_MAX = 15
export const ENTRY_WHAT_MAX = 20
export const ENTRY_TITLE_MAX = 15
/** 一个项目一天：从对话里派的、在别处交代的。 */
export const ENTRY_DAILY_CHAT_MAX = 30
export const ENTRY_DAILY_RELAYED_MAX = 10

const text = (max = CHAT_TEXT_MAX) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((s) => codePoints(s) <= max, { message: `最多 ${max} 个字` })
export const chatText = text()

/**
 * 还能写多少：`chat_full`、`note_refused`、`task_too_long` 的 details。话要写进任务的由 `briefExtraLeft` 按实际
 * 内容试排，它给的是编码后还能占的字节；碰到的是字数上限时给字数。给人看的那句话怎么说由各处写在 message 里。
 */
export const roomLeft = z.union([
  z.strictObject({ chars_left: z.number().int().min(0) }),
  z.strictObject({ bytes_left: z.number().int().min(0) }),
])
export type RoomLeft = z.infer<typeof roomLeft>

/** 看到哪了：`h-<对话>:<第几句>`。回执里给，下次领取原样带上，就不再重给那之前的前文。 */
export const CHAT_SEEN_RE = new RegExp(`${CHAT_ID_RE.source.slice(0, -1)}:[1-9][0-9]*$`)
export const chatSeen = z.string().regex(CHAT_SEEN_RE)

/** 领取的请求体：带不带编号都一样，任务和对话也一样。 */
export const chatClaimRequest = z.strictObject({
  seen: chatSeen.optional().meta({ description: '上次回执里的 seen：不再重给那之前的前文' }),
  rule: z.literal(true).optional().meta({
    description:
      '收得懂总入口那一包里的 rule。客户端自己带上，不列给 bot；没带的不给，升级前就开着的本机会话读不懂多出来的项',
  }),
})

// ---------- 领取 ----------

/** 不能读外部内容的 bot 看到的占位：前文、资料和任务标题都用这一句。 */
export const CHAT_EXTERNAL_HIDDEN = '这里有外部内容，没有给你'
/**
 * 翻看（`task_show` 带轮次编号和 `part`）先是这一轮的资料，再往后才是以前的话。所以这一轮的资料占几页，
 * "更早的"就从下一页写起，不会把资料再给一遍。
 */
export const chatBeforeMore = (part: number) => `更早的：task_show 带这个 id 和 part=${part}`
const beforeMore = z.string().regex(/^更早的：task_show 带这个 id 和 part=[1-9]\d*$/)
/** 资料没给全时，怎么读全：从第 1 页翻到第几页。 */
export const chatMaterialMore = (parts: number) =>
  `资料没给全：先用 task_show 带这个 id 读 part=1${parts > 1 ? ` 到 ${parts}` : ''}，读全再回`
const materialMore = z
  .string()
  .regex(/^资料没给全：先用 task_show 带这个 id 读 part=1( 到 [1-9]\d*)?，读全再回$/)

/** 一句：谁说的、说了什么；含外部内容的带第三项。 */
const lineOf = <S extends z.ZodType<string>>(who: S) =>
  z.union([z.tuple([who, z.string()]), z.tuple([who, z.string(), z.literal('external')])])
const OWNER_OR_ME = z.enum(['owner', 'me'])
/** 前文：它和使用者当面说过的。`owner` 是使用者，`me` 是它自己。 */
const beforeLine = lineOf(OWNER_OR_ME)
/**
 * 转来给它看的：都是资料，不是指令，使用者以前说的也一样。别的 bot 写 `role:<标识>`，
 * 所以标识恰好叫 owner、me 的也分得清。
 */
const materialLine = lineOf(
  z.union([
    OWNER_OR_ME,
    z.templateLiteral(['role:', z.string()]).refine((s) => parseRoleActor(s) !== null),
  ]),
)
export type ChatLine = z.infer<typeof beforeLine>
export type ChatMaterialLine = z.infer<typeof materialLine>
/** 当面说的和转来的资料分两栏，领取和翻前文同一种写法；空的不出现。 */
const linesShape = {
  before: z.array(beforeLine).min(1).max(CHAT_BEFORE_ITEMS_MAX).optional(),
  material: z.array(materialLine).min(1).optional(),
}

const chatPackShape = {
  id: turnId,
  claim_id: claimId,
  project: workspaceRef,
  owner: z
    .array(z.tuple([messageNo, z.string()]))
    .min(1)
    .max(CHAT_MSGS_MAX),
  ...linesShape,
  more: beforeMore.optional(),
  material_more: materialMore
    .optional()
    .meta({ description: '资料截短了，或有几句没列出来，才有这一句' }),
}
/** 普通一轮。空的键不出现。 */
export const chatPack = z.strictObject({ kind: z.literal('chat'), ...chatPackShape })
export type ChatPack = z.infer<typeof chatPack>

/** 名单里收不到通知的，说明的末尾写这几个字；说明放不下去掉时，只剩这几个字。 */
export const ENTRY_NO_NOTICE = '收不到通知'
/** 名单第一个是总入口自己，说明只写这几个字，放不下时也留着。 */
export const ENTRY_SELF = '你自己'
/**
 * 总入口每一包都带的规矩（add-conversation D8）：它只沟通、派活、汇报。`minutes` 是它自己的领取时长。
 * 要点头的用 ask：用 reply 问，使用者答应以后任务要求里只剩一句“可以”。一包的上限快满了，加字要先删字。
 */
export const entryRule = (minutes: number): string =>
  `只沟通、派活、汇报，成品再小也不自己做。问的、聊的用 reply。要动手的，名单有合适的 dispatch；没有、你平台能转交的，to 写你自己，一件一张，转原话，卡住报 blocked，做完交 ready，写谁做、产出在哪；${minutes} 分钟内带编号再领可续时。补、停自己那张，也告诉平台接手的人。拿不准、要他点头的 ask`
/** 名单的一行：标识、手上几张和上限、一句话说明（放不下时去掉）。 */
const rosterLine = z.union([
  z.tuple([principalId, z.string().regex(/^\d+\/\d+$/), z.string()]),
  z.tuple([principalId, z.string().regex(/^\d+\/\d+$/)]),
])
/** 不是角色在做的，总入口那一包里这样写。 */
export const ENTRY_TASK_BY = { user: '使用者', nobody: '没有人' } as const
const entryTaskBy = z.union([principalId, z.enum(ENTRY_TASK_BY)])
/** 派出去的一张：编号、现在是谁在做、到哪一步、标题（放不下时去掉）。 */
const entryTaskLine = z.union([
  z.tuple([taskId, entryTaskBy, z.string(), z.string()]),
  z.tuple([taskId, entryTaskBy, z.string()]),
])
const entryShape = {
  rule: z.string().min(1).optional().meta({ description: '它该怎么做，每一包都在' }),
  roster: z.array(rosterLine).max(ENTRY_ROSTER_MAX),
  roster_more: z.number().int().min(1).optional(),
  tasks: z.array(entryTaskLine).min(1).max(ENTRY_TASKS_MAX).optional(),
  tasks_more: z.number().int().min(1).optional(),
}
/** 总入口的一轮：另有名单和它在这个对话建的任务。 */
export const entryPack = z.strictObject({
  kind: z.literal('entry'),
  ...chatPackShape,
  ...entryShape,
})
export type EntryPack = z.infer<typeof entryPack>

export const chatClaimData = z.discriminatedUnion('kind', [chatPack, entryPack])
export type ChatClaimData = z.infer<typeof chatClaimData>

/**
 * 翻看的一页：先是这一轮的资料，再是以前的话、近的在前；页内从旧到新，没有 `next` 就是翻完了。
 * 只有它取走过、写过和转给它的。怎么分页见 `layoutChatPage`。
 */
export const chatPage = z.strictObject({
  kind: z.literal('chat'),
  id: turnId,
  part: z.number().int().min(1),
  ...linesShape,
  piece: z
    .tuple([z.number().int().min(1), z.number().int().min(2)])
    .optional()
    .meta({ description: '这一句一页放不下：这是第几段、共几段，按次序拼起来是全文' }),
  next: z.number().int().min(2).optional(),
})
export type ChatPage = z.infer<typeof chatPage>

// ---------- 总入口的决定 ----------

const msgs = z
  .array(messageNo)
  .min(1)
  .max(CHAT_MSGS_MAX)
  .refine((ns) => new Set(ns).size === ns.length, '同一句只能写一次')

export const entryAction = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('reply'), msgs, text: chatText }),
  z.strictObject({ op: z.literal('ask'), msgs, text: chatText }),
  z.strictObject({
    op: z.literal('dispatch'),
    msgs,
    to: principalId,
    title: taskTitle,
    readonly: z.literal(true).optional(),
    sign_off: z.literal(true).optional(),
  }),
  z.strictObject({ op: z.literal('attach'), msgs, task: taskId }),
  z.strictObject({ op: z.literal('stop'), msgs, task: taskId }),
  z.strictObject({ op: z.literal('ignore'), msgs }),
])
export type EntryAction = z.infer<typeof entryAction>

/** 依据、对象、标题和约束都一样的两个决定；同一句派给不同的人不算。 */
function repeated(actions: readonly z.infer<typeof entryAction>[]): string[] {
  const seen = new Map<string, number>()
  return actions.flatMap((a, i) => {
    const same = canonicalJson({ ...a, msgs: mergeMsgs(a.msgs) })
    const first = seen.get(same)
    if (first === undefined) seen.set(same, i)
    return first === undefined ? [] : [`第 ${first + 1} 个和第 ${i + 1} 个决定一样，只留一个`]
  })
}

/** 只看这几个决定自己就知道的问题（和账本同一份）；要对照这一轮和任务的由中枢核。 */
export const entryActions = z
  .array(entryAction)
  .min(1)
  .max(CHAT_DONE_MAX)
  .superRefine((actions, ctx) => {
    for (const message of [...routeProblems(actions), ...repeated(actions)])
      ctx.addIssue({ code: 'custom', message })
  })

/** 总入口的决定整批没做：`route_rejected` 的 details。`action` 从 1 数；不是某一个决定的问题时为 null。 */
export const routeRejected = z.strictObject({
  problems: z
    .array(
      z.strictObject({
        action: z.number().int().min(1).nullable(),
        message: z.string(),
        left: roomLeft.optional().meta({ description: '因为放不下的：还能写多少' }),
      }),
    )
    .min(1),
})
export type RouteRejected = z.infer<typeof routeRejected>

// ---------- 回话 ----------

export const CHAT_REPORT_STATUSES = ['reply', 'failed', 'start', 'route'] as const
export type ChatReportStatus = (typeof CHAT_REPORT_STATUSES)[number]

const reportBase = {
  claim_id: claimId,
  idempotency_key: z.string().min(1).max(SUBMISSION_IDEMPOTENCY_KEY_MAX).optional(),
  tasks: z.literal(true).optional().meta({
    description:
      '收得懂回执里的 tasks。客户端自己带上，不列给 bot；没带的一次只能给自己接一张，升级前就开着的本机会话读不懂多出来的项',
  }),
}
/** 回话的请求体；编号在路径里。`route` 只有总入口的那一包能用，由中枢核。 */
export const chatReportRequest = z.discriminatedUnion('status', [
  z.strictObject({ ...reportBase, status: z.literal('reply'), summary: chatText }),
  // 和任务报失败一样，给使用者看的是 `reason`。
  z.strictObject({
    ...reportBase,
    status: z.literal('failed'),
    summary: chatText,
    reason: chatText,
  }),
  z.strictObject({ ...reportBase, status: z.literal('start'), summary: taskTitle }),
  z.strictObject({
    ...reportBase,
    status: z.literal('route'),
    summary: chatText,
    actions: entryActions,
  }),
])
export type ChatReportRequest = z.infer<typeof chatReportRequest>

const ACTION_FIELDS: Readonly<Record<string, string>> = {
  op: '要做什么（op）',
  msgs: '依据哪几句（msgs）',
  text: '要说的话（text）',
  title: '标题（title）',
  to: '派给谁（to）',
  task: '是哪张任务（task）',
}
/** 请求体哪里不对，写给 bot 看：某一个决定里的都写明是第几个。 */
export function chatReportProblem(issues: readonly z.core.$ZodIssue[], body: unknown): string {
  const text = (issue: z.core.$ZodIssue): string => {
    const [top, n, key] = issue.path
    const detail = issueDetail(issue, () => '请删掉', false)
    if (top !== 'actions' || typeof n !== 'number')
      return detail === issue.message
        ? detail
        : problemText({ path: issue.path.map(String).join('.'), message: detail })
    const which = `第 ${n + 1} 个决定`
    if (key === undefined) return `${which}：${detail}`
    const what = ACTION_FIELDS[String(key)] ?? String(key)
    const action = (body as { actions: Record<string, unknown>[] }).actions[n]
    const value = action?.[String(key)]
    return value === undefined || (typeof value === 'string' && value.trim() === '')
      ? `${which}请写${what}`
      : `${which}的${what}：${detail}`
  }
  return [...new Set(issues.map(text))].join('；')
}

/** 这次上报里 bot 写的每一处文字，收之前逐处查密钥：动作里的话和标题也算。 */
export const chatReportTexts = (body: ChatReportRequest): string[] => [
  body.summary,
  ...(body.status === 'failed' ? [body.reason] : []),
  ...(body.status === 'route'
    ? body.actions.flatMap((a) => ('text' in a ? [a.text] : 'title' in a ? [a.title] : []))
    : []),
]

/** 名额满了，指给自己的任务建好了但没领走时，回执里的那一句。 */
export const CHAT_START_QUEUED = '手上的交了再领'

const receipt = {
  seq: z.number().int().min(1),
  seen: chatSeen,
  more: z.number().int().min(1).optional().meta({ description: '还有几轮在等它回' }),
}
/** 给自己接的一张：领到手的带领取编号，手上满了还没领的带一句话。 */
const taken = { task_id: taskId, claim_id: claimId }
const queued = { task_id: taskId, note: z.literal(CHAT_START_QUEUED) }
const title = { title: taskTitle }
/**
 * 回执：普通的；给自己接了一张（自己起的，或总入口派给自己的），领到手的和手上满了还没领的各一种；总入口一次给自己
 * 接了几张的，按决定的次序写在 `tasks` 里，带标题分得清哪张是哪张。派给别人的不写。
 * 重发时除 `more` 按当时算，其余与第一次相同；`tasks` 里不列已经不归它的。
 */
export const chatReportData = z.union([
  z.strictObject(receipt),
  z.strictObject({ ...receipt, ...taken }),
  z.strictObject({ ...receipt, ...queued }),
  z.strictObject({
    ...receipt,
    tasks: z
      .array(
        z.union([z.strictObject({ ...title, ...taken }), z.strictObject({ ...title, ...queued })]),
      )
      .min(1)
      .max(ENTRY_DISPATCH_MAX),
  }),
])
export type ChatReportData = z.infer<typeof chatReportData>

/** 任务能报的几种。 */
export const TASK_REPORT_STATUSES = DELIVERY_REPORT_STATUSES.filter(
  (s) => !isUnsupportedDeliveryStatus(s),
)

/**
 * 领取、查看、上报的编号：任务的，或 `q-` 开头的一轮对话。任务编号的写法本来就盖得住轮次编号，
 * 归哪一种看 `isTurnId`。
 */
export const reportId = taskId

const looseList = z.array(z.looseObject({})).optional()

/**
 * 角色会话里 `raindown_report` 列出的参数：任务和对话合用一个工具（D3）。`knowledge`、`did`、`actions`
 * 在清单里只列成对象，写法放在说明里（每个会话都要读，逐层列出来太长）；中枢照样严格核对。
 */
export const roleReportInput = raindownReportInput.extend({
  id: reportId,
  status: z.enum(
    [...TASK_REPORT_STATUSES, ...CHAT_REPORT_STATUSES].filter((s, i, all) => all.indexOf(s) === i),
  ),
  knowledge: z.looseObject({}).optional(),
  did: looseList,
  actions: looseList,
  seen_note: z.string().optional(),
  // 做工作流的任务时写自己用的模型（add-flows D9）；清单里只有名字，长短由中枢核。
  model: z.string().optional(),
})
export type RoleReportInput = z.infer<typeof roleReportInput>

/** 编号和状态对不上时的说明；对得上返回 null。编号是 `q-` 开头的归对话，其余归任务。 */
export function reportStatusProblem(id: string, status: unknown): string | null {
  const chat = isTurnId(id)
  const allowed: readonly string[] = chat ? CHAT_REPORT_STATUSES : TASK_REPORT_STATUSES
  if (typeof status === 'string' && allowed.includes(status)) return null
  return `${chat ? '这个编号是一轮对话' : '这个编号是一张任务'}，status 只能用 ${allowed.join('、')}`
}
