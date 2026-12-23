import { readSource } from '../sources/load.ts'
import type { DataSource } from '../sources/schema.ts'

/**
 * 度量的数据源检查（add-decision-outcomes design D1、D3）：写入时（第 3 节 `validateEntries`）与定下时
 * （`fixability`）共用这一个函数和同一句说法。
 *
 * 数据源不存在（`null`）时返回 `null`：写入时放行（可以先写决策、后建数据源），定下时由调用方报 `source_missing`。
 */

/** 写入时与定下时共用的说法（D1）。 */
export const MEASURE_SOURCE_MESSAGE = '成效目标只能用这个项目的内部数据源'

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

/**
 * 写入时给本人看的说明：哪个数据源、为什么不行、怎么改。只给本人写入与批准的路径用，不进角色看得到的返回。
 * 开头固定是 `MEASURE_SOURCE_MESSAGE`。
 */
export function measureSourceWords(id: string, problem: MeasureSourceProblem): string {
  const why =
    problem === 'source_external' ? `数据源 ${id} 是外部数据源` : `数据源 ${id} 属于别的项目`
  return `${MEASURE_SOURCE_MESSAGE}：${why}。把 measure.source 改成这个项目自己的内部数据源，或者先同时去掉成效目标（measure）和判定日（judge_on）`
}

/** 按数据目录里的数据源文件读：不存在、读不出（坏文件）都当没有，写入时放行，定下时再查（D1）。 */
export const measureSourceReader =
  (home: string, workspaces: ReadonlyMap<string, unknown>) =>
  async (id: string): Promise<DataSource | null> => {
    const read = await readSource(home, id, [...workspaces.keys()])
    return read.state === 'ok' ? read.source : null
  }
