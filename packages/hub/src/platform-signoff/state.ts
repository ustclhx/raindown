import {
  judgeSignOff,
  PLATFORM_SIGN_OFF_STATES,
  type PlatformRecord,
  PROGRESS_FAILURES,
  type SignOffQuestion,
} from '@raindown/core'
import { z } from 'zod'
import { asksQuestion } from './records.ts'

/**
 * 读平台上的签收读到了哪里（add-platform-signoff D5）：以待签收的结果单为单位，存成
 * `state/platform-signoff.json`。整份可丢：丢了从头读，账本只认待签收的那一版，不会重复签。
 */

const time = z.iso.datetime({ offset: true })

/** 一张结果单在一个事项里读到了哪里。 */
const track = z.strictObject({
  item: z.string(),
  /** 读过的最后一条记录；还没读过为 null。 */
  after: z.string().nullable(),
  /** 读到末尾时这个事项的更新时间：没再变就不用再读。 */
  seen: time.nullable(),
  tried_at: time.nullable(),
  problem: z.enum(PROGRESS_FAILURES).nullable(),
})
const decision = z.union([
  z.strictObject({ kind: z.literal('accept') }),
  z.strictObject({ kind: z.literal('return'), reason: z.string() }),
])
const reading = z.strictObject({
  state: z.enum(PLATFORM_SIGN_OFF_STATES),
  last_read_at: time.nullable(),
  problem: z.enum(PROGRESS_FAILURES).nullable(),
  /** 每个事项一条；找到题之后只留那一条。 */
  tracks: z.array(track),
  /** 找到的那道题，和到目前为止本人最后一次答的；只认第一遍问的。 */
  asked: z
    .strictObject({
      item: z.string(),
      id: z.string(),
      at: time,
      answer: z.strictObject({ id: z.string(), at: time, decision }).nullable(),
    })
    .nullable(),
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
export type Reading = z.infer<typeof reading>
export type BotReadings = z.infer<typeof botReadings>

export const newTrack = (item: string): Track => ({
  item,
  after: null,
  seen: null,
  tried_at: null,
  problem: null,
})
export const newReading = (): Reading => ({
  state: 'looking',
  last_read_at: null,
  problem: null,
  tracks: [],
  asked: null,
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
      r.state = 'asked'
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
  r.state = 'asked'
}
