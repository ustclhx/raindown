import {
  type BoardColumn,
  hasProgressSources,
  type ProgressEntry,
  type ProgressSourceStatus,
  type ProgressState,
  type ProgressView,
} from '@raindown/core'

/**
 * 把 bot 平台上的事并进看板（add-platform-progress D5、D6）：纯函数，三种排列用同一份结果。
 * 任务状态以 Raindown 为准，这里只决定平台上的事显示在哪。
 */

/** 网页读平台进度的口子：`task` 只要关联这张任务的。 */
export interface ProgressReader {
  view(o?: { task?: string }): Promise<ProgressView>
}

export const PROGRESS_COLUMN: Record<ProgressState, BoardColumn> = {
  needs_owner: 'waiting_you',
  todo: 'todo',
  doing: 'doing',
  done: 'done',
  cancelled: 'done',
}

/** 显示的时间：没关的用平台上最后更新的，关了的用看到它关的。 */
export const progressTime = (e: ProgressEntry): string => e.closed_at ?? e.updated_at

/** 看板上与平台进度有关的部分。 */
export interface BoardProgress {
  /** 单独成行的，按显示的时间从新到旧。 */
  entries: ProgressEntry[]
  /** 最近一轮没读成的，和还没有读到过的。 */
  unread: ProgressSourceStatus[]
  /** 放登记的文件夹读不了：不知道登记了哪些 bot。 */
  registrations_unreadable: boolean
  not_shown: ProgressView['not_shown']
}

/** 有来源没读到：没显示出来的不等于没有，空着的地方只能说已读到的里面没有。 */
export const progressIncomplete = (p: BoardProgress | null | undefined): boolean =>
  p != null && (p.unread.length > 0 || p.registrations_unreadable)

/** 并进来之后卡片上多出的部分。 */
export interface LinkedProgress {
  progress?: ProgressEntry[]
  /** 卡片只因为平台上在问才进"等你"：Raindown 这边没有要处理的。 */
  asked_on_platform?: boolean
}

const newest = (a: ProgressEntry, b: ProgressEntry) =>
  Date.parse(progressTime(b)) - Date.parse(progressTime(a))

/**
 * `cards` 是真的要显示的卡片（筛选和条数上限之后）：关联的卡片在里面，平台上的事才收进卡片，否则照常单独一行。
 * 单独的已关事项和完成的任务一样只取最近 `doneLimit` 条，其余计入没显示的条数。
 */
export function mergeProgress<C extends { id: string; column: BoardColumn }>(
  cards: readonly C[],
  view: ProgressView,
  doneLimit: number,
): { cards: (C & LinkedProgress)[]; progress: BoardProgress | null } {
  if (!hasProgressSources(view)) return { cards: [...cards], progress: null }
  const shown = new Set(cards.map((c) => c.id))
  const linked = new Map<string, ProgressEntry[]>()
  const open: ProgressEntry[] = []
  const closed: ProgressEntry[] = []
  for (const e of view.items) {
    if (e.task_id !== null && shown.has(e.task_id)) {
      linked.set(e.task_id, [...(linked.get(e.task_id) ?? []), e])
    } else (PROGRESS_COLUMN[e.state] === 'done' ? closed : open).push(e)
  }
  closed.sort(newest)
  return {
    cards: cards.map((card) => {
      const progress = linked.get(card.id)
      if (progress === undefined) return card
      if (card.column === 'waiting_you' || !progress.some((e) => e.state === 'needs_owner')) {
        return { ...card, progress }
      }
      return { ...card, progress, column: 'waiting_you' as const, asked_on_platform: true }
    }),
    progress: {
      entries: [...open.sort(newest), ...closed.slice(0, doneLimit)],
      unread: view.bots.filter((b) => b.problem !== null || b.last_success_at === null),
      registrations_unreadable: view.registrations_unreadable,
      not_shown: {
        ...view.not_shown,
        closed: view.not_shown.closed + Math.max(0, closed.length - doneLimit),
      },
    },
  }
}

/** 同一组里任务与平台上的事按时间排在一起；两边各自的先后不变。 */
export function interleave<C extends { updated_at: string }>(
  cards: readonly C[],
  entries: readonly ProgressEntry[],
): ({ card: C } | { entry: ProgressEntry })[] {
  const out: ({ card: C } | { entry: ProgressEntry })[] = []
  const rest = [...entries]
  for (const card of cards) {
    while (rest[0] && Date.parse(progressTime(rest[0])) > Date.parse(card.updated_at)) {
      out.push({ entry: rest.shift() as ProgressEntry })
    }
    out.push({ card })
  }
  return [...out, ...rest.map((entry) => ({ entry }))]
}
