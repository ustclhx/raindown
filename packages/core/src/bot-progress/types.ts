import type { JsonCommandLimits, JsonCommandOptions } from '../local-command/json.ts'

/**
 * bot 平台上的进度（add-platform-progress D1–D5）的公共类型。
 *
 * core 的 `readProgress` 只负责运行登记的只读命令、按对照转成统一样子、校验；中枢只负责收（定时、保留上一份、
 * 去重、显示）。这里的形状不含任何平台的名字或特例。
 */

/** 平台事项的统一状态：前三种没关，后两种关了。 */
export const PROGRESS_STATES = ['todo', 'doing', 'needs_owner', 'done', 'cancelled'] as const
export type ProgressState = (typeof PROGRESS_STATES)[number]

/** 登记里要写对照的字段；`PROGRESS_REQUIRED_FIELDS` 里的必须写，每个事项也必须有值。 */
export const PROGRESS_REQUIRED_FIELDS = ['id', 'title', 'status', 'updated_at'] as const
export const PROGRESS_OPTIONAL_FIELDS = [
  'waiting_for',
  'question',
  'note',
  'place',
  'number',
  'links',
] as const
export type ProgressField =
  | (typeof PROGRESS_REQUIRED_FIELDS)[number]
  | (typeof PROGRESS_OPTIONAL_FIELDS)[number]

/** 登记文件里的 `progress` 一节（D1）；路径只有点路径和 `[]`。 */
export interface BotProgressConfig {
  /** 界面上显示"去某平台处理"。 */
  platform: string
  /** 没关的，全部；有下一页时接着用 `open_next`。 */
  open: string[]
  /** 与 `next` 同时有或同时没有；其中恰好一个参数是 `{cursor}`。 */
  open_next?: string[]
  /** 最近变化的一页，含关闭的。 */
  recent: string[]
  /** 列表在输出的哪里；空串表示输出本身就是列表。 */
  items: string
  /** 下一页的游标在输出的哪里。 */
  next?: string
  fields: Record<(typeof PROGRESS_REQUIRED_FIELDS)[number], string> &
    Partial<Record<(typeof PROGRESS_OPTIONAL_FIELDS)[number], string>>
  /** 平台的状态 → 统一状态。 */
  status: Record<string, ProgressState>
  /** 平台上本人的答复从哪读（add-platform-signoff D2）；不写就不读。 */
  answers?: BotAnswersConfig
}

/** 一条记录里要写对照的字段；`prompt`、`options` 在一题里，`label` 在一个选项里。 */
export const ANSWER_FIELDS = [
  'id',
  'at',
  'questions',
  'prompt',
  'options',
  'label',
  'answers',
  'text',
] as const
export type AnswerField = (typeof ANSWER_FIELDS)[number]

/** `progress.answers`（add-platform-signoff D2）：一个事项的记录怎么读，哪些是本人写的。 */
export interface BotAnswersConfig {
  /** 从头读一页；恰好一个参数是 `{item}`。 */
  read: string[]
  /** 从某条记录之后接着读；恰好各有一个参数是 `{item}`、`{after}`。 */
  read_after: string[]
  /** 记录列表在输出的哪里；空串表示输出本身就是列表。 */
  records: string
  fields: Record<AnswerField, string>
  /** `at` 处的内容必须与 `only` 逐项相符才算本人；名单里的 `null` 表示可以没有。 */
  owner: { at: string; only: Record<string, (string | null)[]> }
  /** 只由确认命令写：确认时这份登记的摘要（D7）。 */
  confirmed?: { digest: string; at: string }
}

/** 平台上的一条记录。 */
export interface PlatformRecord {
  id: string
  /** 账本的时间格式（带时区的 ISO 8601，写到秒）；平台给的别的写法由读的一方换好再交出来。 */
  at: string
  by_owner: boolean
  /** 不是提问为空；一次问了几题就有几个。`extra`：选项除了名称还有别的内容。 */
  questions: { prompt: string; options: { label: string; extra: boolean }[] }[]
  /** 答的是哪条提问记录；不是答题为 null。 */
  answers: string | null
  text: string | null
}

/** 一个 bot 一轮合计能用多少（D5），读的时候扣。 */
export interface ReadBudget {
  commands: number
  bytes: number
  /** 到这个时刻为止，毫秒时间戳。 */
  deadline: number
  signal?: AbortSignal
}

/** 读一个事项的一页记录。 */
export type ReadRecords = (
  config: BotAnswersConfig,
  item: string,
  after: string | null,
  budget: ReadBudget,
) => Promise<{ ok: true; records: PlatformRecord[] } | { ok: false; reason: ProgressFailureReason }>

/** 平台签收开没开：没登记（或角色撞了）、登记了没确认、确认过。 */
export type AnswersState = 'off' | 'unconfirmed' | 'on'

/** 一个平台事项。文字都已遮蔽疑似密钥，每项 500 字以内；显示时照常转义，`links` 不保证是网址。 */
export interface ProgressItem {
  /** 平台里的稳定编号；同一平台、同一编号就是同一件事。 */
  id: string
  title: string
  state: ProgressState
  /** 平台上最后更新的时间，ISO 8601（UTC）。 */
  updated_at: string
  /** 在等谁、等什么。 */
  waiting_for: string | null
  question: string | null
  note: string | null
  place: string | null
  number: string | null
  links: string[]
  /**
   * 标题、说明、问题和链接里写着的全部 Raindown 任务编号，去重、按出现顺序；在遮蔽和截短之前找（D5）。
   * 只是长得像，任务在不在、要不要关联由中枢判断。
   */
  task_ids: string[]
}

/**
 * 完整读成的一轮。`open` 与 `closed` 没有相同的编号；两条命令都给出的事项，更新时间新的一份为准：
 * - `open`：没关的全部，含只在最近变化的那一页里看到的；
 * - `closed`：这一轮看到关了的，不是全部历史。上一份里没关、这次两边都没有的，由中枢按 D3 处理。
 */
export interface ProgressSnapshot {
  platform: string
  /** 读完的时间，ISO 8601（UTC）。 */
  read_at: string
  open: ProgressItem[]
  closed: ProgressItem[]
}

/** 这一轮没读成的原因；任何一种都整份不收，保留上一份。 */
export const PROGRESS_FAILURES = [
  /** 程序起不来：不存在或没有执行权限。 */
  'command_not_started',
  /** 程序自己报错退出。 */
  'command_failed',
  /** 单条命令或整轮超时。 */
  'timeout',
  /** 输出合计超过上限。 */
  'output_too_large',
  /** 页数超过上限，没读完。 */
  'too_many_pages',
  /** 输出不是 JSON。 */
  'output_invalid',
  /** 登记的位置上没有列表。 */
  'items_missing',
  /** 下一页的游标不能用，或和前面某一页的相同。 */
  'cursor_invalid',
  /** 某个事项缺必填的字段。 */
  'field_missing',
  /** 某个事项的字段有值，但写法对不上。 */
  'field_invalid',
  /** 对照里没有这个状态。 */
  'status_unknown',
  /** 同一个编号出现两次，内容不同。 */
  'duplicate_conflict',
  /** 调用方要求停下（中枢正在停止、登记改了）。 */
  'stopped',
] as const
export type ProgressFailureReason = (typeof PROGRESS_FAILURES)[number]

/** 没读成。除了原因，只带定位用的事实：不带命令的输出和错误输出；说明用 `progressFailureText`。 */
export interface ProgressFailure {
  reason: ProgressFailureReason
  /** 在运行哪一条命令时。 */
  command: 'open' | 'open_next' | 'recent'
  /** 哪个字段对不上。 */
  field?: ProgressField
  /** 这一页里的第几个事项，从 1 数起。 */
  item?: number
  /** 只有 `status_unknown` 带：平台给的那个状态，已遮蔽、截短。 */
  status?: string
}

export type ProgressReading =
  | { ok: true; snapshot: ProgressSnapshot }
  | { ok: false; failure: ProgressFailure }

export interface ReadProgressOptions extends JsonCommandOptions {
  now?: () => Date
  /** 缺省是 D3 的上限；测试用小的。 */
  limits?: Partial<ProgressLimits>
}

export interface ProgressLimits extends JsonCommandLimits {
  /** 没关的最多翻几页。 */
  pages: number
}

/** 读一轮：不抛异常，不写文件、不记日志。 */
export type ReadProgress = (
  config: BotProgressConfig,
  o?: ReadProgressOptions,
) => Promise<ProgressReading>
