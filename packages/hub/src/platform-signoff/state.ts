import {
  judgeSignOff,
  PLATFORM_SIGN_OFF_PROBLEMS,
  type PlatformRecord,
  PROGRESS_FAILURES,
  type SignOffDecision,
  type SignOffQuestion,
} from '@raindown/core'
import { z } from 'zod'
import { asksQuestion } from './records.ts'

/**
 * 读平台上的签收读到了哪里（add-platform-signoff D5）：以待签收的结果单为单位，存成
 * `state/platform-signoff.json`。整份可丢：丢了从头读，账本只认待签收的那一版，不会重复签。
 * 文件里只有接着读的位置和提问的标识，没有本人答了什么：重启后从那条提问之后重新读一遍再定。
 */

const time = z.iso.datetime({ offset: true })

/** 一张结果单在一个事项里读到了哪里。 */
const track = z.strictObject({
  item: z.string(),
  /** 读过的最后一条记录；还没读过为 null。 */
  after: z.string().nullable(),
  /** 上次读到了末尾时，这个事项的更新时间：没再变就先不读。 */
  seen: time.nullable(),
  /** 这台电脑第一次看到它要读：排队不看平台的时间。 */
  found_at: time,
  tried_at: time.nullable(),
  problem: z.enum(PROGRESS_FAILURES).nullable(),
})
const reading = z.strictObject({
  last_read_at: time.nullable(),
  problem: z.enum(PLATFORM_SIGN_OFF_PROBLEMS).nullable(),
  /** 每个事项一条；找到题之后只留那一条。 */
  tracks: z.array(track),
  /** 找到的那道题；一个事项里只认第一遍问的。 */
  asked: z.strictObject({ item: z.string(), id: z.string(), at: time }).nullable(),
})
const botReadings = z.strictObject({
  /** 读的时候是哪一次启用：登记变了、重新确认了，以前读的都不要。 */
  enabled: z.string(),
  submissions: z.record(z.string(), reading),
})
export const signOffFile = z.strictObject({
  version: z.literal(1),
  bots: z.record(z.string(), botReadings),
})
export type Track = z.infer<typeof track>
type StoredReading = z.infer<typeof reading>
type StoredBot = z.infer<typeof botReadings>
/** 中枢手里的：比文件多了本人答了什么。 */
export interface Reading extends Omit<StoredReading, 'asked'> {
  asked:
    | (NonNullable<StoredReading['asked']> & {
        /** 到目前为止本人最后一次答的。 */
        answer: { id: string; at: string; decision: SignOffDecision } | null
      })
    | null
  /** 读到过末尾，最后一次答的是通过，只差中枢自己查的那一项。 */
  agreed: boolean
}
export interface BotReadings {
  enabled: string
  submissions: Record<string, Reading>
}

const mapValues = <A, B>(from: Record<string, A>, to: (a: A) => B): Record<string, B> =>
  Object.fromEntries(Object.entries(from).map(([k, v]) => [k, to(v)]))
/** 存进文件的样子：读到过答复的，位置退回到那条提问。 */
export const storedBot = (bot: BotReadings): StoredBot => ({
  enabled: bot.enabled,
  submissions: mapValues(bot.submissions, ({ last_read_at, problem, tracks, asked }) => ({
    last_read_at,
    problem,
    tracks: asked?.answer ? tracks.map((t) => ({ ...t, after: asked.id })) : tracks,
    asked: asked && { item: asked.item, id: asked.id, at: asked.at },
  })),
})
export const loadedBot = (bot: StoredBot): BotReadings => ({
  enabled: bot.enabled,
  submissions: mapValues(bot.submissions, (r) => ({
    ...r,
    asked: r.asked && { ...r.asked, answer: null },
    agreed: false,
  })),
})

export const newTrack = (item: string, found_at: string): Track => ({
  item,
  found_at,
  after: null,
  seen: null,
  tried_at: null,
  problem: null,
})
export const newReading = (): Reading => ({
  last_read_at: null,
  problem: null,
  tracks: [],
  asked: null,
  agreed: false,
})

/** 按先后收一条记录：还没找到题就看是不是那道题，找到了就看是不是本人答的它。 */
export function takeRecord(
  r: Reading,
  q: SignOffQuestion,
  item: string,
  record: PlatformRecord,
  now: number,
): void {
  if (r.asked === null) {
    if (asksQuestion(q, record, now)) {
      r.asked = { item, id: record.id, at: record.at, answer: null }
      r.tracks = r.tracks.filter((t) => t.item === item)
    }
    return
  }
  // 找到时核对过那条提问就是这道题，不用把原文存下来。
  const ask: PlatformRecord = {
    id: r.asked.id,
    at: r.asked.at,
    by_owner: false,
    questions: [{ prompt: q.prompt, options: q.options.map((label) => ({ label, extra: false })) }],
    answers: null,
    text: null,
  }
  const { checks, decision } = judgeSignOff(q, ask, record, { current: true, now })
  if (!checks.owner || !checks.question) return
  // 同一题答了几次，用最后一次（D4）；最后一次没有写明意思的，前面的也不用。
  r.asked.answer = decision === null ? null : { id: record.id, at: record.at, decision }
  r.agreed = false
}
