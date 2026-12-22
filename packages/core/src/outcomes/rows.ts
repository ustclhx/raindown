import type { ProbeOutcome, SampleWriterKind } from '../sources/samples.ts'
import type { SourceSnapshot } from '../sources/schema.ts'

/**
 * 采样库交给成效统计的原始行（add-decision-outcomes design D4）。采样库只负责取行，
 * 哪些算数、归哪一天、有没有空档都由 `outcomes/` 的纯函数判；这里的内容只在中枢内存里用。
 */

export type SourceIdentity = SourceSnapshot

/** 度量比较的那个数：采样的 `value`，或推送采样 `fields` 里的一项。 */
export type MeasureField = 'value' | `fields.${string}`

export interface MeasureRow {
  row: number
  received_at: number
  /** 推送方明确给了观测时间才有（恰好等于收到时间也算给了），没给为 null。去重靠它。 */
  observed_at: number | null
  writer: SampleWriterKind
  manual: boolean
  subject: string | null
  status: ProbeOutcome | null
  value: number | null
  /** 度量指定的那个数；取不到有限数为 null。 */
  number: number | null
  /** 探测采样记的间隔。 */
  every_minutes: number | null
  /** 探测采样记的判据摘要。 */
  criteria: string | null
}

export interface MeasureRead {
  rows: MeasureRow[]
  /** 这个时刻之后收到的采样一条都没被删。 */
  covered_after: number
}
