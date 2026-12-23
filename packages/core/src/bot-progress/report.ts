import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ProgressAlert } from './view.ts'

/**
 * 日报的"bot 平台上的进度"一节（add-platform-progress D3、D7）：连续半小时以上没读成的，每次故障提一次，
 * 写日报时已经好了的也提。写着 bot 和平台的名字，只在本人打开的日报里；它自己不让日报进收件箱。
 */

const alertKey = z
  .string()
  .regex(/^[0-9a-f]{12}$/, '应为 12 位小写十六进制')
  .meta({ description: '这一次故障的摘要（sha256 前 12 位）' })
const time = z.iso.datetime()

const reportProgressAlert = z.strictObject({
  key: alertKey,
  bot: z.string().min(1),
  name: z.string().min(1),
  platform: z.string().min(1).nullable().meta({ description: '登记写坏、又从没读成过时为 null' }),
  since: time,
  until: time.nullable().meta({ description: '恢复的时间；还没恢复为 null' }),
  last_success_at: time.nullable(),
})

export const reportProgress = z.strictObject({
  keys: z.array(alertKey).meta({ description: '这段时间的全部故障，用来和下一份比' }),
  new: z.array(reportProgressAlert).meta({ description: '以前的日报没提过的故障' }),
  failing: z.number().int().min(0).meta({ description: '写这份日报时还没好的有几个' }),
})
export type ReportProgress = z.infer<typeof reportProgress>

/** 没有故障时没有这一节。`previous` 是此前最近一份有这一节的日报里的 `keys`。 */
export function buildReportProgress(
  alerts: readonly ProgressAlert[],
  previous: readonly string[],
): ReportProgress | undefined {
  if (alerts.length === 0) return undefined
  const known = new Set(previous)
  const all = alerts.map((a) => ({
    ...a,
    key: createHash('sha256').update(a.key).digest('hex').slice(0, 12),
  }))
  return {
    keys: all.map((a) => a.key),
    new: all.filter((a) => !known.has(a.key)),
    failing: all.filter((a) => a.until === null).length,
  }
}

const pad = (n: number) => String(n).padStart(2, '0')
const minute = (iso: string) => {
  const d = new Date(iso)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 每次新故障一句；没有可写的为空。 */
export function reportProgressLines(p: ReportProgress | undefined): string[] {
  return (p?.new ?? []).map((a) => {
    // 登记写坏、又从没读成过时，名称就是标识。
    const label = a.name === a.bot ? a.bot : `${a.name}（${a.bot}）`
    const who = `${label}${a.name === a.bot ? ' ' : ''}在${a.platform === null ? '平台上' : ` ${a.platform} 上`}`
    if (a.until !== null) {
      return `${who}：${minute(a.since)} 到 ${minute(a.until)} 没读到，那次已经恢复。现在读不读得到，到看板看。`
    }
    const last =
      a.last_success_at === null ? '还没有读到过' : `最后一次读到是 ${minute(a.last_success_at)}`
    return `${who}：从 ${minute(a.since)} 起一直没读到，${last}。原因和怎么处理，到看板最上面看。`
  })
}

export const REPORT_PROGRESS_HEADING = '平台上的进度：'

/** 收件箱条目里的一句：只写有几个 bot（同一个 bot 的几次故障算一个），不带名字。 */
export const reportProgressNotice = (p: ReportProgress | undefined): string | null => {
  const bots = new Set(p?.new.map((a) => a.bot)).size
  return bots > 0
    ? `平台上的进度：有 ${bots} 个 bot 连续半小时以上没读到，打开日报看是哪个。`
    : null
}

/** 日报只数 Raindown 里的事：有平台进度时，说到"在等你"的地方都跟着这一句。 */
export const REPORT_PLATFORM_WAITING = 'bot 平台上有没有事在等你，请到看板看。'
