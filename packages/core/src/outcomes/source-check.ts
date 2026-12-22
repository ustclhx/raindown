import type { DataSource } from '../sources/schema.ts'

/**
 * 度量的数据源检查（add-decision-outcomes design D1、D3）：写入时（第 3 节 `validateEntries`）与定下时
 * （`fixability`）共用这一个函数和同一句说法。
 *
 * 数据源不存在（`null`）时返回 `null`：写入时放行（可以先写决策、后建数据源），定下时由调用方报 `source_missing`。
 */

/** 写入时与定下时共用的说法（D1）。 */
export const MEASURE_SOURCE_MESSAGE = '度量只能用这个项目的内部数据源'

export type MeasureSourceProblem = 'source_other_workspace' | 'source_external'

export function measureSourceProblem(
  decisionWorkspace: string,
  source: DataSource | null,
): MeasureSourceProblem | null {
  if (source === null) return null
  if (source.workspace !== decisionWorkspace) return 'source_other_workspace'
  if (source.origin !== 'internal') return 'source_external'
  return null
}
