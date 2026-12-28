import { isFlowEventType, type LedgerEvent } from '@raindown/core'
import { flowBasisOf } from '../flows/basis.ts'
import type { FlowRuntime, FlowWaiting } from '../flows/service.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { WakeState } from './state.ts'

/**
 * 工作流的任务轮到谁（add-flows D3）：同时在做的空几个位置，就轮到几个，按步骤的先后、同一步里按位置。叫了 5 分钟
 * 还没来领，再轮到下一个；先来的先领，不替谁留着。满了、停下了，轮到过的都不算，等放开再从头轮。
 *
 * 一个人还能领几份，就最多有几份同时轮到他：空着的名额，扣掉已经轮到他、还没领走的，他的全部运行一起算；分完了轮到
 * 下一个人。他此刻全占满的先留着，计时停着；空得比轮到他的少了，多出来的收回，以后再轮。
 *
 * 轮到的时刻和去重记录存在一起。叫谁、催谁都只看这一份：没轮到的不叫也不催，轮到了的从那一刻起算，没登记通知的也
 * 一样。设置读不出来的那次运行这一刻不动它。不另起定时器：到了 5 分钟由每 30 秒那一次清扫看出来。
 */
export const FLOW_HAND_ON_MS = 5 * 60_000

export type FlowTurnSource = Pick<FlowRuntime, 'running' | 'waiting'>

export interface FlowTurns {
  onEvent(event: LedgerEvent): void
  /** 正在跑的每一次都看一遍。 */
  review(): void
}

interface Round {
  seq: number
  who: string
  may: FlowWaiting['seats'][number]['may']
  /** 什么时候轮到的。 */
  turn: number | undefined
}

export function createFlowTurns(o: {
  ledger: Pick<LedgerStore, 'getTask' | 'taskRound' | 'seq'>
  flows: FlowTurnSource
  state: Pick<WakeState, 'turnAt' | 'giveTurn' | 'takeTurn'>
  now: () => number
  /** 他自己还空几个名额；读不出时是 0。 */
  free(role: string): number
  /** 轮到了，去叫。 */
  call(role: string): void
}): FlowTurns {
  const { ledger, flows, state } = o

  function review(): void {
    const at = o.now()
    const runs = flows.running().map((run_id) => {
      const { seats, ...run } = flows.waiting(run_id)
      const rounds = seats.flatMap(({ task_id, who, may }): Round[] => {
        const seq = ledger.taskRound(task_id)?.seq
        return seq === undefined ? [] : [{ seq, who, may, turn: state.turnAt(seq) }]
      })
      return { ...run, rounds }
    })
    /** 还能分给他几份。 */
    const left = new Map<string, number>()
    const leftOf = (who: string) => left.get(who) ?? o.free(who)
    const use = (who: string) => left.set(who, leftOf(who) - 1)

    const cannot = (free: number, r: Round) => r.may === 'no' || (r.may === 'slot' && free <= 0)
    const take: Round[] = []
    /** 轮到过、还算数的，先轮到的先占。 */
    const held = runs
      .flatMap((run) => run.rounds.map((r) => ({ run, r })))
      .filter(({ r }) => r.turn !== undefined)
      .sort((a, b) => (a.r.turn as number) - (b.r.turn as number) || a.r.seq - b.r.seq)
    const coming = new Set<Round>()
    for (const { run, r } of held) {
      if (run.unreadable) use(r.who)
      else if (cannot(run.free, r)) take.push(r)
      else if (o.free(r.who) <= 0) continue
      else if (leftOf(r.who) <= 0) take.push(r)
      else {
        use(r.who)
        // 叫了、还没到 5 分钟、随时会来的，各算占着一个空位。
        if (r.may === 'slot' && at - (r.turn as number) < FLOW_HAND_ON_MS) coming.add(r)
      }
    }
    const give: Round[] = []
    const next = (run: (typeof runs)[number], may: Round['may'], most: number) => {
      let open = run.unreadable ? 0 : most
      for (const r of run.rounds) {
        if (r.may !== may || r.turn !== undefined || open <= 0 || leftOf(r.who) <= 0) continue
        open--
        use(r.who)
        give.push(r)
      }
    }
    // 手上接着做的不占位置，先分。
    for (const run of runs) next(run, 'go_on', Number.POSITIVE_INFINITY)
    for (const run of runs)
      next(run, 'slot', run.free - run.rounds.filter((r) => coming.has(r)).length)
    if (take.length > 0) state.takeTurn(take.map((r) => r.seq))
    if (give.length > 0)
      state.giveTurn(
        give.map((r) => r.seq),
        at,
      )
    for (const who of new Set(give.map((r) => r.who))) o.call(who)
  }

  /** 账本写到第几条时看过：一批事件逐条通知，只看一遍。 */
  let seen = -1

  return {
    onEvent(event) {
      const mine =
        isFlowEventType(event.type) ||
        (event.task_id !== undefined && flowBasisOf(ledger.getTask(event.task_id)) !== null)
      if (!mine || seen === ledger.seq()) return
      seen = ledger.seq()
      review()
    },
    review,
  }
}
