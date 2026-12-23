import type { ProgressFailure, ProgressItem } from './types.ts'

/**
 * 给使用者本人看的平台进度（add-platform-progress D3、D5、D7）：看板、任务页与接口共用这一份结果。
 * 角色、助手和任务凭据都读不到。文字已遮蔽疑似密钥；显示时照常转义，`links` 不保证是网址。
 */

/** 一次最多给多少条；等本人的在前，其次是其余没关的，最后是关了的。 */
export const PROGRESS_VIEW_MAX = 300

/** 平台上的一件事；同一平台、同一编号只有一条。 */
export interface ProgressEntry extends Omit<ProgressItem, 'task_ids'> {
  platform: string
  /** 哪些 bot 读到了它，至少一个；第一个是显示的这一份的来源。 */
  bots: { id: string; name: string }[]
  /** 中枢看到它关了的时间；没关为 null。关了的从这时起显示 7 天。 */
  closed_at: string | null
  /**
   * 关联的 Raindown 任务：写着的编号恰好对应一张存在的非试单任务时才有。
   * 只有这张任务真的显示出来时才能收起这一条（D6）。
   */
  task_id: string | null
}

/** 没读成的原因；登记文件自己坏了时没有读，也算没读成。 */
export type ProgressProblem = ProgressFailure | { reason: 'registration_invalid' }

/** 一个登记了平台进度的 bot 读得怎么样。 */
export interface ProgressSourceStatus {
  id: string
  /** 登记写坏、又从来没读成过时，看不出名称，用标识代替。 */
  name: string
  /** 登记写坏、又从来没读成过时为 null。 */
  platform: string | null
  /** 最后一次完整读成的时间；为 null 是"还没有读到过"，不能显示成没有活。 */
  last_success_at: string | null
  /** 最近一轮没读成的原因；读成了，或刚登记还没读过一轮，为 null。 */
  problem: ProgressProblem | null
  /** 从什么时候起一直没读成；`problem` 为 null 时也为 null。登记刚写坏、下一轮还没到时可能是 null。 */
  failing_since: string | null
}

export interface ProgressView {
  /** 登记了平台进度的 bot，按标识排；为空就是没有配置，看板与原来相同。 */
  bots: ProgressSourceStatus[]
  /** 放登记的文件夹整个读不了：不知道登记了哪些 bot，`bots` 为空也不能显示成没有配置。 */
  registrations_unreadable: boolean
  /** 按等本人的、其余没关的、关了的排；同一类里最近更新的在前。最多 `PROGRESS_VIEW_MAX` 条。 */
  items: ProgressEntry[]
  /** 超过上限、没有给出的条数。 */
  not_shown: { needs_owner: number; open: number; closed: number }
}

/** 有没有平台进度这回事：登记了 bot，或登记目录读不了、不知道登记了没有。看板与日报共用。 */
export const hasProgressSources = (
  v: Pick<ProgressView, 'bots' | 'registrations_unreadable'>,
): boolean => v.bots.length > 0 || v.registrations_unreadable

/**
 * 日报用的一条：连续 30 分钟以上没读成。`key` 在同一次故障里不变，用来认出上一份日报提过没有；
 * 文案由显示的一方写。
 */
export interface ProgressAlert {
  key: string
  bot: string
  name: string
  platform: string | null
  since: string
  /** 恢复的时间；还没恢复为 null。 */
  until: string | null
  last_success_at: string | null
}
