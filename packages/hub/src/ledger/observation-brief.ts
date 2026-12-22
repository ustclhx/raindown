import {
  BRIEF_OBSERVATIONS_MAX,
  type BriefObservationInput,
  type BriefSampleInput,
  type Principal,
  type SourceSnapshot,
} from '@raindown/core'
import type { ObservationsStore } from '../data/observations.ts'
import type { LedgerStore } from './store.ts'

/**
 * 任务说明"观察"一节的输入（add-observations-and-triage D14）：记到这张任务上的最近 10 条越线与恢复，
 * 以及它们引用的采样。采样按读者此刻能不能查那个数据源决定给不给原文（D12）：
 * 没有查询权、或是外部数据源而读者不能读外部内容，只给编号与状态；过了保留期写"原始数据已按保留期清除"。
 */

/** 数据区里的一条采样；过了保留期（已清掉）为 null。 */
export interface SampleRecord {
  at: string
  status?: 'ok' | 'fail' | 'unknown'
  value?: number
  code?: string
  subject?: string
  fields?: Record<string, unknown>
  text?: string
}

/**
 * 读采样与判查询权的入口（数据区由第 2 节提供）。`lookup` 按库与行号取；库已换（数据源重建）或
 * 行已清掉都返回 null。`canQuery` 是此刻的查询权；`external` 是数据源是不是外部的。
 */
export interface SampleAccess {
  lookup(source: string, lib: string, rows: readonly number[]): Map<number, SampleRecord | null>
  canQuery(principal: Principal, source: string): boolean
  external(source: string): boolean
}

/** 观察一节的输入；这张任务没有观察记录时为 undefined（说明里不出现这一节）。 */
export function observationBriefInput(
  ledger: Pick<LedgerStore, 'taskObservations'>,
  taskId: string,
  principal: Principal,
  samples?: SampleAccess,
): BriefObservationInput | undefined {
  const items = ledger.taskObservations(taskId, BRIEF_OBSERVATIONS_MAX)
  if (items.length === 0) return undefined
  const out: BriefSampleInput[] = []
  if (samples !== undefined) {
    const seen = new Set<string>()
    for (const item of items) {
      const readable =
        samples.canQuery(principal, item.source) &&
        (!samples.external(item.source) || principal.reads_external)
      const found = samples.lookup(item.source, item.samples.lib, item.samples.rows)
      for (const row of [...item.samples.rows].reverse()) {
        const key = `${item.source}#${item.samples.lib}#${row}`
        if (seen.has(key)) continue
        seen.add(key)
        const record = found.get(row) ?? null
        out.push(
          record === null
            ? { source: item.source, row, purged: true }
            : { source: item.source, row, purged: false, readable, ...record },
        )
      }
    }
  }
  return {
    items: items.map(({ samples: _samples, ...rest }) => rest),
    samples: out,
  }
}

/**
 * 用采样数据文件做 `SampleAccess`：`source` 给出数据源此刻的身份快照（没登记或已删为 null），
 * `canQuery` 是此刻的查询权（由数据查询那一节提供）。库标识不同、行已清、身份变了都按已清除处理。
 */
export function sampleAccessFrom(o: {
  store: Pick<ObservationsStore, 'get'>
  source(id: string): SourceSnapshot | null
  canQuery(principal: Principal, source: string): boolean
}): SampleAccess {
  return {
    lookup(source, lib, rows) {
      const snapshot = o.source(source)
      const out = new Map<number, SampleRecord | null>()
      for (const row of rows) {
        const s = snapshot === null ? null : o.store.get({ lib, row }, snapshot)
        out.set(
          row,
          s === null
            ? null
            : {
                at: new Date(s.observed_at).toISOString(),
                ...(s.status === null ? {} : { status: s.status }),
                ...(s.value === null ? {} : { value: s.value }),
                ...(typeof s.probe?.code === 'string' ? { code: s.probe.code } : {}),
                ...(s.subject === null ? {} : { subject: s.subject }),
                ...(s.fields === null ? {} : { fields: s.fields }),
                ...(s.text === null ? {} : { text: s.text }),
              },
        )
      }
      return out
    },
    canQuery: o.canQuery,
    external: (source) => o.source(source)?.origin === 'external',
  }
}
