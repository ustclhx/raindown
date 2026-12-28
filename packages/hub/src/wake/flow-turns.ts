import { isFlowEventType, type LedgerEvent } from '@raindown/core'
import { flowBasisOf } from '../flows/basis.ts'
import type { FlowRuntime, FlowWaiting } from '../flows/service.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { WakeState } from './state.ts'

/**
 * 工作流的任务轮到谁（add-flows D3）：同时在做的空几个位置，就轮到几个，按步骤的先后、同一步里按位置。叫了 5 分钟
 * 还没来领，再轮到下一个；先来的先领，不替谁留着。满了、停下了，轮到过的都不算，等放开再从头轮。
 *
 * 轮到的时刻和去重记录存在一起，催领从它起算，没登记通知的也一样。手上接着做的不占位置，回答写下就轮到。
 * 不另起定时器：到了 5 分钟由每 30 秒那一次清扫看出来。
 */
export const FLOW_HAND_ON_MS = 5 * 60_000

export type FlowTurnSource = Pick<FlowRuntime, 'running' | 'waiting'>

export interface FlowTurns {
  onEvent(event: LedgerEvent): void
  /** 正在跑的每一次都看一遍。 */
  review(): void
}

export function createFlowTurns(o: {
  ledger: Pick<LedgerStore, 'getTask' | 'taskRound' | 'seq'>
  flows: FlowTurnSource
  state: Pick<WakeState, 'turnAt' | 'giveTurn' | 'takeTurn'>
  now: () => number
  /** 他自己的名额满没满：满着的来不了，先轮到下一个。 */
  full(role: string): boolean
  /** 轮到了，去叫。 */
  call(role: string): void
}): FlowTurns {
  const { ledger, flows, state } = o

  function reviewRun(run_id: string): void {
    const at = o.now()
    const { free, seats } = flows.waiting(run_id)
    const rounds = seats.flatMap((s: FlowWaiting['seats'][number]) => {
      const seq = ledger.taskRound(s.task_id)?.seq
      return seq === undefined ? [] : [{ ...s, seq, turn: state.turnAt(seq) }]
    })
    const [give, take]: [typeof rounds, typeof rounds] = [[], []]
    // 叫了、还没到 5 分钟、随时会来的，各算占着一个空位。
    const coming = rounds.filter(
      (r) =>
        r.may === 'slot' && r.turn !== undefined && at - r.turn < FLOW_HAND_ON_MS && !o.full(r.who),
    ).length
    let open = free - coming
    for (const r of rounds) {
      if (r.may === 'no' || (r.may === 'slot' && free <= 0)) {
        if (r.turn !== undefined) take.push(r)
      } else if (r.turn !== undefined) continue
      else if (r.may === 'go_on') give.push(r)
      else if (open > 0 && !o.full(r.who)) {
        give.push(r)
        open--
      }
    }
    if (take.length > 0) state.takeTurn(take.map((r) => r.seq))
    if (give.length > 0)
      state.giveTurn(
        give.map((r) => r.seq),
        at,
      )
    for (const who of new Set(give.map((r) => r.who))) o.call(who)
  }

  /** 看过的每一次是账本写到第几条时看的：一批事件逐条通知，只看一遍。 */
  let seen = { seq: -1, runs: new Set<string>() }

  return {
    onEvent(event) {
      const run_id = isFlowEventType(event.type)
        ? (event.payload as { run_id: string }).run_id
        : flowBasisOf(event.task_id === undefined ? null : ledger.getTask(event.task_id))?.run_id
      if (run_id === undefined) return
      const seq = ledger.seq()
      if (seen.seq !== seq) seen = { seq, runs: new Set() }
      if (seen.runs.has(run_id)) return
      seen.runs.add(run_id)
      reviewRun(run_id)
    },
    review() {
      for (const run_id of flows.running()) reviewRun(run_id)
    },
  }
}
