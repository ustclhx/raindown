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
}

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

export interface ReadProgressOptions {
  /** 中止时结束在途命令的整个进程组，回收后返回 `stopped`。 */
  signal?: AbortSignal
  now?: () => Date
  /** 命令的工作目录，缺省是使用者主目录。 */
  home?: string
  /** 只从中取允许传给命令的那几个变量，缺省是本进程的环境。 */
  env?: Readonly<Record<string, string | undefined>>
  /** 缺省是 D3 的上限；测试用小的。 */
  limits?: Partial<ProgressLimits>
}

export interface ProgressLimits {
  /** 单条命令多久没结束就清掉整个进程组。 */
  commandMs: number
  /** 整轮。 */
  totalMs: number
  /** 没关的最多翻几页。 */
  pages: number
  /** 整轮输出合计的字节数。 */
  bytes: number
}

/** 读一轮：不抛异常，不写文件、不记日志。 */
export type ReadProgress = (
  config: BotProgressConfig,
  o?: ReadProgressOptions,
) => Promise<ProgressReading>
