import {
  BRIEF_OBSERVATIONS_MAX,
  type BriefObservationInput,
  type BriefSampleInput,
  type DataSource,
  type Principal,
  snapshotOf,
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

/** 某个数据源此刻对某个读者的情况：能不能查、是不是外部的，以及按库与行号取采样。 */
export interface SampleSourceView {
  canQuery: boolean
  external: boolean
  /** 库已换（数据源重建）或行已清掉都返回 null。 */
  lookup(lib: string, rows: readonly number[]): Map<number, SampleRecord | null>
}

/**
 * 读采样与判查询权的入口（数据区由第 2 节提供）：生成一份说明时每个数据源只现读一次。
 * 数据源没登记或已删时为 null（它的采样一律按已清除处理）。
 */
export interface SampleAccess {
  open(source: string, principal: Principal): Promise<SampleSourceView | null>
}

/** 观察一节的输入；这张任务没有观察记录时为 undefined（说明里不出现这一节）。 */
export async function observationBriefInput(
  ledger: Pick<LedgerStore, 'taskObservations' | 'taskObservationCount'>,
  taskId: string,
  principal: Principal,
  samples?: SampleAccess,
): Promise<BriefObservationInput | undefined> {
  const items = ledger.taskObservations(taskId, BRIEF_OBSERVATIONS_MAX)
  if (items.length === 0) return undefined
  // 取满十条时才另查总数，算全部历史的省略数；不把全部观察取回来。
  const total =
    items.length < BRIEF_OBSERVATIONS_MAX ? items.length : ledger.taskObservationCount(taskId)
  const out: BriefSampleInput[] = []
  if (samples !== undefined) {
    const seen = new Set<string>()
    const views = new Map<string, SampleSourceView | null>()
    for (const item of items) {
      if (!views.has(item.source))
        views.set(item.source, await samples.open(item.source, principal))
      const view = views.get(item.source) ?? null
      const readable = view?.canQuery === true && (!view.external || principal.reads_external)
      const found = view?.lookup(item.samples.lib, item.samples.rows) ?? new Map()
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
    total,
  }
}

/**
 * 用采样数据文件做 `SampleAccess`：`load` 现读数据源文件（没登记、已删或不合法为 null），`canQuery`
 * 是此刻的查询权（由数据查询那一节的规则判）。库标识不同、行已清、身份变了都按已清除处理。
 */
export function sampleAccessFrom(o: {
  store: () => Pick<ObservationsStore, 'get'>
  load(id: string): Promise<DataSource | null>
  canQuery(principal: Principal, source: DataSource): boolean
}): SampleAccess {
  return {
    async open(id, principal) {
      const source = await o.load(id)
      if (source === null) return null
      const snapshot = snapshotOf(source)
      const store = o.store()
      return {
        canQuery: o.canQuery(principal, source),
        external: source.origin === 'external',
        lookup(lib, rows) {
          const out = new Map<number, SampleRecord | null>()
          for (const row of rows) {
            const s = store.get({ lib, row }, snapshot)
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
      }
    },
  }
}
