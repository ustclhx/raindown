import type { BotProgressConfig } from '../bot-progress/types.ts'
import type { Result } from '../result.ts'

/**
 * bot 存档的公共类型（add-bot-archive）：登记、收集、版本与提醒。core 实现 `BotArchive`，
 * 中枢包一层定时与互斥得到 `BotArchiveService`，网页、接口与日报只用这里的形状。
 */

/** 一份登记（`config/bots/<标识>.yaml`，D2）；`root` 与 `progress` 至少有一个。 */
export interface BotRegistration {
  id: string
  name: string
  /** bot 文件夹的绝对路径；没有就是只看进度，不存档。 */
  root?: string
  /** 不存的路径，相对 `root`；目录以 `/` 结尾。没有 `root` 时为空。 */
  exclude: string[]
  /** 只能补行的 `.md` 文件，相对 `root`：平台会把直接删掉的行补回去，整份换成旧版没有用。没有 `root` 时为空。 */
  append_only: string[]
  /** 平台上的清单从哪读（add-bot-restore D7）。没有 `root` 时为空。 */
  lists: BotList[]
  /** 对应的角色标识（不带 `role:`）；只用来连到角色页。 */
  roles: string[]
  /** 平台上的进度从哪读（add-platform-progress D1）。 */
  progress?: BotProgressConfig
}

/** 平台上的一份清单怎么读：一条只读命令，和要留哪些字段；路径只有点路径。 */
export interface BotList {
  /** 几份清单不重名。 */
  title: string
  command: string[]
  /** 列表在输出的哪里；空串表示输出本身就是列表。 */
  items: string
  /** 只要这个位置等于这个值的。 */
  where?: Record<string, string | number | boolean>
  /** 显示名 → 在一项的哪里；每一项都必须有。 */
  fields: Record<string, string>
  /** 有的项没有的字段，缺了就不记。 */
  optional?: Record<string, string>
}
export type BotListItem = Record<string, string | number | boolean>

/** 存着的一份清单；`source` 是登记里这一份的摘要。 */
export interface BotStoredList {
  title: string
  source: string
  items: BotListItem[]
}

/** 试读一份清单读到的，就是会存下的全部内容。 */
export interface BotListTrial {
  title: string
  items: BotListItem[]
}

/** 没写的不变；`progress` 为 null 是去掉这一节。 */
export type BotEdit = Partial<
  Pick<BotRegistration, 'name' | 'exclude' | 'append_only' | 'lists' | 'roles'>
> & {
  progress?: BotProgressConfig | null
}

/** 登记成功的结果。 */
export interface BotAdded {
  bot: BotRegistration
  /** 这个标识以前存过：之后会接着这份历史往下存（换了文件夹也一样）。第一次用的标识为 null。 */
  earlier: { versions: number; last_at: string } | null
  /** 登记时试读到的件数；没有 `progress` 时为 null。 */
  progress: BotProgressTrial | null
}

/** 试读一次进度的结果：没关的和最近关了的各几件，给本人核对有没有读全。 */
export interface BotProgressTrial {
  open: number
  closed: number
}

/** 没存的原因（D3）。 */
export const BOT_SKIP_REASONS = [
  'excluded',
  'hidden',
  'link',
  'not_text',
  'too_large',
  'secret',
  'bad_name',
] as const
export type BotSkipReason = (typeof BOT_SKIP_REASONS)[number]

/**
 * 没存的一项。`hidden`、`not_text` 按目录合计（`path` 是目录，根为空串）；其余逐个文件，`count` 为 1。
 * 这两种的 `count` 是上次存版时的个数：只有个数变了不另存一版，所以可能比现在少或多。
 * `secret` 另带规则名，不带内容和行文；路径本身像密钥时 `path` 为空串，只记个数。
 */
export interface BotSkip {
  path: string
  reason: BotSkipReason
  count: number
  rules?: string[]
}

export interface BotArchivedFile {
  path: string
  sha256: string
  bytes: number
}

/** `brain/bots/<标识>/archive.json`：不含时间，没有变化时逐字节相同（D4）。 */
export interface BotManifest {
  version: 1
  files: BotArchivedFile[]
  skipped: BotSkip[]
  /** 平台上的清单；一份都没有时没有这一项。 */
  lists?: BotStoredList[]
}

/** 这一轮没成的原因（D4）；上一版都不动。 */
export const BOT_SYNC_FAILURES = [
  'root_unavailable',
  /** 文件夹里有一部分读不了：不能把读不到的当成删掉的。 */
  'unreadable',
  'emptied',
  'unstable',
  'archive_too_large',
  'secret_scan_unavailable',
  /** 存档目录里有不是 Raindown 写的改动：不覆盖，也不带走。 */
  'archive_modified',
  'write_failed',
  /** 没存成，而且没能把存档目录完整恢复成上一版的样子；历史里的各版都在。 */
  'restore_failed',
] as const
export type BotSyncFailure = (typeof BOT_SYNC_FAILURES)[number]

/** 核对状态（`state/bot-archive.json` 里的一项，D6）；时间是 ISO 8601。 */
export interface BotSyncStatus {
  /** 第一次核对的时间：从来没成功过时，从它起算超过一天存档没成功。 */
  first_attempt_at: string | null
  last_attempt_at: string | null
  last_success_at: string | null
  /** 最近一次没成的原因；最近一次成功后为 null。 */
  failure: BotSyncFailure | null
  consecutive_failures: number
  /** 登记的每份清单读得怎样；还没读过的没有。 */
  lists: BotListStatus[]
}

/** 一份清单的读取状态；时间是 ISO 8601。 */
export interface BotListStatus {
  /** 登记里这一份的摘要，和存档里的 `source` 相同。 */
  source: string
  title: string
  last_success_at: string | null
  /** 从什么时候起一直没读到；最近一次读到了为 null。 */
  failed_since: string | null
  /** 没读到的原因：给人看的一句话，不带命令的输出。 */
  reason: string | null
}

export interface BotOverview {
  bot: BotRegistration
  status: BotSyncStatus
  /** 最近存下的一版；一版都没有时为 null。 */
  head: { commit: string; at: string; files: number; bytes: number } | null
  skipped: BotSkip[]
}

/** 一个 bot 的详情：多一份现在存着的文件清单，和存着的平台清单。 */
export interface BotDetail extends BotOverview {
  files: BotArchivedFile[]
  lists: BotStoredList[]
}

/** 登记文件坏了的 bot：照样列出，不影响别的。 */
export interface InvalidBot {
  id: string
  message: string
  /**
   * 看得出写了 `progress` 一节：`only` 是没有登记文件夹，只看平台进度，和存档无关；
   * `also` 是还登记着文件夹，或看不出有没有。没有这一项就是看不出写了。
   */
  progress?: 'only' | 'also'
}

export interface BotVersionFile {
  path: string
  change: 'added' | 'changed' | 'deleted'
  added_lines: number
  deleted_lines: number
}

/** 一版里平台上的一份清单变了什么：各有几项，和最多 3 项的名字（登记的第一个字段）。 */
export interface BotListChange {
  title: string
  /** `added` 是上一版没有这份，`deleted` 是这一版不再有。 */
  change: 'added' | 'changed' | 'deleted'
  /** 登记里的读法改过：内容不同不等于平台上变了。 */
  source_changed: boolean
  added: number
  changed: number
  deleted: number
  names: string[]
}
/** 一项的前后；新增的没有前，去掉的没有后。 */
export interface BotListItemChange {
  before: BotListItem | null
  after: BotListItem | null
}
export interface BotListDiff extends BotListChange {
  items: BotListItemChange[]
}

/** 一版；`files` 不含 `archive.json`，`lists` 只有变了的清单。 */
export interface BotVersion {
  commit: string
  at: string
  files: BotVersionFile[]
  lists: BotListChange[]
  /** 这一版是恢复出来的；不是、或说不清时为 null。 */
  restored_from: BotRestoredFrom | null
}

export interface BotDiffLine {
  kind: 'same' | 'added' | 'deleted'
  text: string
}

export interface BotFileDiff extends BotVersionFile {
  /** 带上下文的几段；段与段之间省略了没变的行。 */
  hunks: BotDiffLine[][]
  /** 太长，只给了前面一部分。 */
  truncated: boolean
}

/** 一轮的结果：`commit` 为 null 表示没有变化、没有提交。 */
export interface BotSyncOutcome {
  id: string
  commit: string | null
  changed: number
  added: number
  deleted: number
}

/**
 * 日报用的异常（D7）；`key` 用来和上一份日报比出新出现的：删除与脚本带版本号（连着两天各删一次是两件事），
 * 疑似密钥、存档没成功与没读到清单只要还是同一件事就不变。`key` 里不放路径原文，用摘要。
 */
export interface BotAlert {
  key: string
  bot: string
  name: string
  kind: 'large_deletion' | 'new_script' | 'secret' | 'stale' | 'list_stale'
  /** 文件或"多个文件"的说明所需的事实；文案由显示的一方写。 */
  path?: string
  deleted_lines?: number
  deleted_files?: number
  /** 没读到的是哪份清单。 */
  list?: string
  last_success_at?: string | null
}

/** core 提供的全部能力；都只处理本机的登记文件与数据目录。 */
export interface BotArchive {
  list(): Promise<Result<{ bots: BotOverview[]; invalid: InvalidBot[] }>>
  show(id: string): Promise<Result<BotDetail>>
  add(input: BotRegistration): Promise<Result<BotAdded>>
  edit(id: string, edit: BotEdit): Promise<Result<BotRegistration>>
  /** 只移除登记，不动存档。 */
  remove(id: string): Promise<Result<{ id: string }>>
  /** 核对一次并记下状态；没有登记文件夹的返回 `bot_not_archived`；`acceptEmpty` 是本人确认"是我清空的"。 */
  sync(id: string, o?: { acceptEmpty?: boolean }): Promise<Result<BotSyncOutcome>>
  /** 新的在前；`before` 是上一页最后一版的提交。 */
  history(
    id: string,
    o?: { limit?: number; before?: string },
  ): Promise<Result<{ versions: BotVersion[]; more: boolean }>>
  /** 某一版相对它的上一版改了什么；缺省是最近一版。 */
  diff(
    id: string,
    commit?: string,
  ): Promise<Result<{ version: BotVersion; files: BotFileDiff[]; lists: BotListDiff[] }>>
  /** 把某一版取到不存在或空的文件夹（D9）。 */
  export(
    id: string,
    to: string,
    commit?: string,
  ): Promise<Result<{ commit: string; files: number; bytes: number }>>
  /** 某一版和现在的文件夹比，列出能恢复什么；不写、不提交。写了 `path` 只给这一个文件，差异给全。 */
  restorePlan(id: string, commit: string, o?: { path?: string }): Promise<Result<BotRestorePlan>>
  /** 把选中的文件放回去；`base` 是看的时候的那一个，对不上返回 `bot_changed`。 */
  restore(
    id: string,
    o: { commit: string; base: string; files: BotRestoreChoice[] },
  ): Promise<Result<BotRestored>>
  /** 照这个写法读一次清单，给本人看会存下什么；不保存任何东西。有一份读不到就返回 `invalid_bot`。 */
  tryLists(lists: BotList[]): Promise<Result<BotListTrial[]>>
  /**
   * [from, to) 里存下的版本引出的异常（含这期间出现又消失的疑似密钥），加上此刻仍在的疑似密钥、超过一天存档没成功与超过一天没读到的清单；
   * 读不出来返回错误，不当成没有异常。
   */
  alerts(o: { from: number; to: number; now: number }): Promise<Result<BotAlert[]>>
}

/** 中枢里的服务：在 `BotArchive` 之上加每 15 分钟一轮和同一个 bot 不重叠。 */
export interface BotArchiveService extends BotArchive {
  /** 逐个核对全部登记的 bot；一个失败不影响别的。 */
  syncAll(): Promise<void>
}

export type BotRestoreBlock = BotSkipReason | 'path_conflict'

export interface BotRestoreFile {
  /** 名字像是有密钥的合成一条，这里是空的，不能选。 */
  path: string
  state: 'missing' | 'differs'
  blocked: BotRestoreBlock | null
  whole: boolean
  /** 旧版行号与插入位置（现有行号，null 表示末尾）。 */
  lines: { line: number; text: string; after: number | null }[]
  hunks: BotDiffLine[][]
  truncated: boolean
}

/** 某一版和现在的文件夹比出来的：现在没有的和不同的文件。只看，不写（add-bot-restore D2）。 */
export interface BotRestorePlan {
  id: string
  commit: string
  /** 看到的这些内容的摘要；写的时候对不上就要重看。 */
  base: string
  files: BotRestoreFile[]
  /** 那一版有、最近存下的一版没有的清单内容：恢复不动平台，只列出来给本人照着改；不算进 `base`。 */
  lists: BotRestoreList[]
  /** 以前的恢复留下的文件夹（完整路径）：没做完，或做完了但原件要本人看；没有为 null。 */
  leftover: string | null
}

export interface BotRestoreList {
  title: string
  items: BotListItem[]
  /** 最近存下的那份是什么时候读到的（没有记录为 null）；最近一版里没有这份清单时整个为 null。 */
  latest: { read_at: string | null } | null
}

/** 选中的一个文件；没写 `lines` 是整份换，写了是只补旧版里的这几行。 */
export interface BotRestoreChoice {
  path: string
  lines?: number[]
}

/** 恢复做完了：文件都已放回并读回核对过。 */
export interface BotRestored {
  files: string[]
  /** 找回来的脚本，可能要自己加执行权限。 */
  not_executable: string[]
  /** 之后存版的结果：存了新的一版、和最近一版相同，或没存成（稍后自动存）。 */
  saved: 'new' | 'same' | 'failed'
  commit: string | null
  /**
   * 还留着的原件在哪：没存成一版，或存成了、但换的时候 bot 又往旧文件里写了内容；都清掉了为 null。
   * 平时是完整路径；bot 的文件夹途中被挪动过、原处找不到时，只有原件文件夹的名字。
   */
  originals: string | null
}

/** 这一版是恢复出来的：恢复到哪一版、那一版是什么时候存的。 */
export interface BotRestoredFrom {
  commit: string
  at: string
}
