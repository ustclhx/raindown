import { LOCAL_REASON_CODES, type LocalReasonCode } from './samples.ts'
import type { DataSource, SourceOrigin } from './schema.ts'

/**
 * 监测状态（add-observations-and-triage D7）：网页、命令行、日报共用的纯函数。
 *
 * 只算有效期内、身份快照与当前数据源文件一致的采样。状态四种，按顺序取第一个成立的：
 * 暂无数据 → 监测中断 → 失败中 → 正常。监测中断只陈述事实"自 <时间> 起没收到新数据"，只有最近一条采样
 * 自己带了本机原因（`secret_missing`、`local_network`）才写原因，不推算"中枢停过"。
 */

/** 中断的倍数：最近一条早于预期间隔的 2.5 倍算中断（恰好 2.5 倍不算，多 1 毫秒算）。 */
export const INTERRUPT_FACTOR = 2.5

/** 算状态需要的一条采样的最少字段（时间都是毫秒）。 */
export interface StatusSample {
  row: number
  received_at: number
  expires_at: number
  workspace: string
  origin: SourceOrigin
  subject_key: string
  /** 推送的采样可以没有状态；探测的采样按结果码分类为 ok / fail / unknown。 */
  status: 'ok' | 'fail' | 'unknown' | null
  /** 探测结果码；推送的采样没有。 */
  code: string | null
}

export type SourceState =
  | { state: 'no_data' }
  | {
      state: 'interrupted'
      /** "自 <时间> 起没收到新数据"：最后一条真正测到（ok 或 fail，或推送的）采样的收到时间。 */
      since: number
      /** 只有最近一条采样自己带了本机原因时才有。 */
      reason?: LocalReasonCode
      last_received_at: number
    }
  | { state: 'failing'; failing_subjects: string[]; last_received_at: number }
  | { state: 'ok'; last_received_at: number }

/** 采样此刻算不算数：没到期，且身份快照与当前数据源一致。 */
export const sampleCounts = (
  s: Pick<StatusSample, 'expires_at' | 'workspace' | 'origin'>,
  source: Pick<DataSource, 'workspace' | 'origin'>,
  nowMs: number,
): boolean => s.expires_at > nowMs && s.workspace === source.workspace && s.origin === source.origin

/** 判断中断用的预期间隔（毫秒）：探测类取探测间隔，推送类取 `expect_every_minutes`，都没有为 null。 */
export function expectedIntervalMs(
  source: Pick<DataSource, 'probe' | 'expect_every_minutes'>,
): number | null {
  if (source.probe) return source.probe.every_minutes * 60_000
  if (source.expect_every_minutes !== undefined) return source.expect_every_minutes * 60_000
  return null
}

export function sourceStatus(
  samples: readonly StatusSample[],
  source: Pick<DataSource, 'workspace' | 'origin' | 'probe' | 'expect_every_minutes'>,
  nowMs: number,
): SourceState {
  const valid = samples
    .filter((s) => sampleCounts(s, source, nowMs))
    .sort((a, b) => a.received_at - b.received_at || a.row - b.row)
  const last = valid.at(-1)
  if (!last) return { state: 'no_data' }
  const interval = expectedIntervalMs(source)
  const stale = interval !== null && nowMs - last.received_at > INTERRUPT_FACTOR * interval
  const unknownLast = source.probe !== undefined && last.status === 'unknown'
  if (stale || unknownLast) {
    // 结尾那一串没测成之前的最后一条才是"有数据"的时刻；整段都没测成时取这一串的第一条。
    let i = valid.length - 1
    while (i > 0 && valid[i]?.status === 'unknown') i--
    const since = (valid[i] as StatusSample).received_at
    const reason =
      last.status === 'unknown' &&
      last.code !== null &&
      (LOCAL_REASON_CODES as readonly string[]).includes(last.code)
        ? (last.code as LocalReasonCode)
        : undefined
    return {
      state: 'interrupted',
      since,
      ...(reason ? { reason } : {}),
      last_received_at: last.received_at,
    }
  }
  const latestBySubject = new Map<string, StatusSample>()
  for (const s of valid) latestBySubject.set(s.subject_key, s)
  const failing = [...latestBySubject]
    .filter(([, s]) => s.status === 'fail')
    .map(([k]) => k)
    .sort()
  if (failing.length > 0)
    return { state: 'failing', failing_subjects: failing, last_received_at: last.received_at }
  return { state: 'ok', last_received_at: last.received_at }
}
