import {
  type BotAnswersConfig,
  judgeSignOff,
  type PlatformRecord,
  type ProgressFailureReason,
  type ReadBudget,
  type ReadRecords,
  type SignOffQuestion,
} from '@raindown/core'

/** 读一个事项的记录、认出那道签收题（add-platform-signoff D4、D5）：试读和每轮的读取共用。 */

/**
 * 从 `after` 之后一页接一页往后读，读到空的一页才算读完。每读到一页交给 `take`，它返回 false 就停在这里
 * （`end` 为 false）。又给出这一趟读过的记录就是没有往前走，算没读成，那一页不交出去。
 */
export async function readForward(o: {
  read: ReadRecords
  config: BotAnswersConfig
  item: string
  after: string | null
  budget: ReadBudget
  take: (records: readonly PlatformRecord[]) => boolean
}): Promise<{ ok: true; end: boolean } | { ok: false; reason: ProgressFailureReason }> {
  const seen = new Set<string>()
  let { after } = o
  for (;;) {
    const page = await o.read(o.config, o.item, after, o.budget)
    if (!page.ok) return page
    for (const { id } of page.records) {
      if (seen.has(id)) return { ok: false, reason: 'cursor_invalid' }
      seen.add(id)
      after = id
    }
    if (!o.take(page.records)) return { ok: true, end: false }
    if (page.records.length === 0) return { ok: true, end: true }
  }
}

/** 这条记录问的是不是这道题；同一道题问了第二遍，只认第一遍的（D5）。 */
export const asksQuestion = (q: SignOffQuestion, record: PlatformRecord, now: number): boolean =>
  judgeSignOff(q, record, { ...record, answers: record.id }, { current: true, now }).checks.question
