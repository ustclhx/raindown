import { localIsoTime, type PlaybookEvery, WEEKDAYS } from '@raindown/core'
import { Cron } from 'croner'
import { probeCron } from '../probe/service.ts'

/**
 * 做法页写的几点，落到这台电脑的哪些时刻（add-playbook-flows F5）。时钟跳过的钟点 croner 会往后挪（02:30 挪到 03:30），
 * 重复的只给一次；挪过的看得出来，由调用方当没赶上。
 */
export interface Planned {
  /** 真到的那一刻（毫秒）。 */
  at: number
  /** 页里写的钟点，本地时间到分钟；账本的号用它。 */
  planned: string
  /** 这一天的时钟跳过了写的钟点。 */
  skipped: boolean
}

export function everyCron(every: PlaybookEvery): string {
  if ('every_minutes' in every) return probeCron(every.every_minutes)
  const [at, day] =
    'daily_at' in every
      ? [every.daily_at, '*']
      : [every.weekly.at, (WEEKDAYS.indexOf(every.weekly.day) + 1) % 7]
  const [h, m] = at.split(':').map(Number)
  return `${m} ${h} * * ${day}`
}

/** 这一刻本来写的是几点；没被挪过的就是它自己。 */
function written(every: PlaybookEvery, local: string): string {
  const day = local.slice(0, 11)
  if ('daily_at' in every) return `${day}${every.daily_at}`
  if ('weekly' in every) return `${day}${every.weekly.at}`
  const hours = every.every_minutes / 60
  const hour = Math.floor(Number(local.slice(11, 13)) / hours) * hours
  return `${day}${String(hour).padStart(2, '0')}:00`
}

export function plannedAt(every: PlaybookEvery, date: Date): Planned {
  const local = localIsoTime(date).slice(0, 16)
  const planned = written(every, local)
  return { at: date.getTime(), planned, skipped: planned !== local }
}

/** 此刻的页还写不写着这个计划时刻。 */
export const stillPlanned = (every: PlaybookEvery, planned: string): boolean =>
  written(every, planned) === planned &&
  (!('weekly' in every) || WEEKDAYS[(new Date(planned).getDay() + 6) % 7] === every.weekly.day)

const cronOf = (every: PlaybookEvery) => new Cron(everyCron(every), { paused: true })

/** 不晚于 `now` 的最近一个。 */
export function lastPlannedTime(every: PlaybookEvery, now: number): Planned | null {
  // croner 按秒算，不含参照的那一秒。
  const ref = new Date(Math.floor(now / 1000) * 1000 + 1000)
  const [date] = cronOf(every).previousRuns(1, ref)
  return date === undefined ? null : plannedAt(every, date)
}

/** `now` 之后下一个真会开的，跳过的不算。 */
export function nextPlannedTime(every: PlaybookEvery, now: number): Planned | null {
  const cron = cronOf(every)
  for (let date = cron.nextRun(new Date(now)); date !== null; date = cron.nextRun(date)) {
    const next = plannedAt(every, date)
    if (!next.skipped) return next
  }
  return null
}
