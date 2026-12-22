import { policyVersion, subjectKey, UNAVAILABLE_KNOWLEDGE } from '@raindown/core'
import { hubTaskCreated } from '../src/delivery/hub-task.ts'
import type { EventInput, LedgerStore } from '../src/ledger/store.ts'
import { generateTaskId } from '../src/ledger/tasks.ts'
import { must, pinnedGeneral } from './ledger-helpers.ts'

/** 夹具里采样数据文件的库标识。 */
export const FIXTURE_LIB = '0123456789abcdef'
const AT = '2026-12-21T08:00:00.000Z'

export interface HubTaskFixture {
  workspace: string
  role: string
  rule?: string
  external?: boolean
  source?: string
  goal?: string
  cond?: string
  subject?: string
  rows?: number[]
  lib?: string
}

/**
 * 用第 5.8 节的建单函数写一张中枢建的分诊任务（测试夹具），与开它的越线同批写入（写入收口要求）：
 * 缺省是外部数据源 `demo-feed` 引出的、带来源标记；`external: false` 是内部数据源引出的。
 * 越线引用 `rows` 这几行采样（缺省 1、2、3）。返回任务编号与越线的序号。
 */
export function hubTriage(store: LedgerStore, o: HubTaskFixture) {
  const id = generateTaskId(Date.now())
  const source = o.source ?? 'demo-feed'
  const rule = o.rule ?? 'r1'
  const cond = o.cond ?? '0123456789abcdef'
  const rows = o.rows ?? [1, 2, 3]
  const created = hubTaskCreated(id, {
    workspace: o.workspace,
    goal: o.goal ?? '数据源越线了：诊断原因并交结果单',
    deliverable: pinnedGeneral,
    knowledge: UNAVAILABLE_KNOWLEDGE,
    role: o.role,
    rule,
    open: 'triage',
    cond,
    mark: {
      target: 'triage_task',
      source: { id: source, origin: o.external === false ? 'internal' : 'external' },
    },
    policyVersion: policyVersion([]),
  })
  const crossed = {
    type: 'observation.crossed',
    workspace: o.workspace,
    payload: {
      key: { role: o.role, rule, cond, subject_key: subjectKey(o.subject ?? 'home') },
      source,
      workspace: o.workspace,
      outcome: 'opened',
      task: id,
      n: rows.length,
      samples: { lib: o.lib ?? FIXTURE_LIB, rows, total: rows.length },
      bound: { received_at: AT, lib: o.lib ?? FIXTURE_LIB, row: rows.at(-1) as number },
      observed_at: AT,
      day: '2026-12-21',
    },
  } as EventInput
  const [, c] = must(store.appendMany([created, crossed], { actor: 'hub' }))
  return { id, crossedSeq: (c as { seq: number }).seq }
}

/** 只要任务编号时用。 */
export const hubTask = (store: LedgerStore, o: HubTaskFixture): string => hubTriage(store, o).id
