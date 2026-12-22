import { addDays } from '../src/outcomes/measure.ts'
import type { MeasureRow } from '../src/outcomes/rows.ts'
import { localDateIn } from '../src/outcomes/words.ts'

/**
 * 成效测试用的时间工具：全部按显式时区名算，不依赖机器时区。
 * `scheduleTimes` 模拟按当地钟点触发的计划探测：夏令时拨快那一小时不存在，拨慢时重复的钟点只触发一次。
 */

const formats = new Map<string, Intl.DateTimeFormat>()
const partsFormat = (timeZone: string) => {
  const hit = formats.get(timeZone)
  if (hit) return hit
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  formats.set(timeZone, f)
  return f
}

function wall(ms: number, timeZone: string) {
  const p = Object.fromEntries(
    partsFormat(timeZone)
      .formatToParts(ms)
      .map((x) => [x.type, x.value]),
  )
  return {
    y: Number(p.year),
    mo: Number(p.month),
    d: Number(p.day),
    h: Number(p.hour),
    mi: Number(p.minute),
    s: Number(p.second),
  }
}

const offsetMs = (ms: number, timeZone: string) => {
  const w = wall(ms, timeZone)
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000
}

/** 当地 `date hh:mm` 对应的时刻（不在夏令时跳过或重复的那一小时里用）。 */
export function at(date: string, hhmm: string, timeZone: string): number {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number]
  const [h, mi] = hhmm.split(':').map(Number) as [number, number]
  const guess = Date.UTC(y, mo - 1, d, h, mi)
  const first = guess - offsetMs(guess, timeZone)
  return guess - offsetMs(first, timeZone)
}

export const dayBounds = (date: string, timeZone: string) => ({
  dayStart: at(date, '00:00', timeZone),
  dayEnd: at(addDays(date, 1), '00:00', timeZone),
})

export const localDateOf = (timeZone: string) => (ms: number) => localDateIn(ms, timeZone)

/** [from, to) 里按当地钟点每 `every` 分钟触发的计划时刻。 */
export function scheduleTimes(every: number, from: number, to: number, timeZone: string): number[] {
  const out: number[] = []
  const seen = new Set<string>()
  for (let t = Math.ceil(from / 60_000) * 60_000; t < to; t += 60_000) {
    const w = wall(t, timeZone)
    if ((w.h * 60 + w.mi) % every !== 0) continue
    const key = `${w.y}-${w.mo}-${w.d} ${w.h}:${w.mi}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

/** 计划触发次数：从更早处开始排，才能认出拨慢那晚重复的钟点。 */
export const runsBetweenIn =
  (timeZone: string) =>
  (every: number, from: number, to: number): number =>
    scheduleTimes(every, from - 3 * 3_600_000, to, timeZone).filter((t) => t >= from).length

let nextRow = 1
export const resetRows = () => {
  nextRow = 1
}

/** 一条采样行；缺省是计划探测、正常、每 5 分钟、判据 `criteria`。 */
export function row(received_at: number, o: Partial<MeasureRow> = {}): MeasureRow {
  return {
    row: nextRow++,
    received_at,
    observed_at: null,
    writer: 'hub',
    manual: false,
    subject: null,
    status: 'ok',
    value: 120,
    number: null,
    every_minutes: 5,
    criteria: 'c'.repeat(64),
    ...o,
  }
}
