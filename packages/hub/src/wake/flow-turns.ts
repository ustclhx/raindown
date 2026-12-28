import type { TaskView } from '@raindown/core'
import type { DeliveryQueue, WaitingItem } from '../delivery/queue.ts'
import { flowBasisOf } from '../flows/basis.ts'
import type { FlowRuntime, FlowWaiting } from '../flows/service.ts'
import type { LedgerStore, RoundEvent } from '../ledger/store.ts'
import type { FlowTurn, WakeState } from './state.ts'

/**
 * 工作流的任务轮到谁（add-flows D3）。轮到一次是一份记录（`FlowTurn`）：哪一刻轮到、通知的编号、发了几次、叫过没有，
 * 都在里面；收回时整份作罢，再轮到是新的一份。叫谁、催谁、补发都只认这一份。
 *
 * - 轮到他的，就是他此刻一件一件"领下一件"会拿到的那几件里工作流的：次序和别的任务一起排，够他还能领的份数为止。
 *   他占满了，没领走的就收回；空出来 60 秒后再轮。
 * - 运行里同时在做的空几个位置，就轮到几份，按步骤的先后、同一步里按位置。叫了 5 分钟还没来领，再轮到下一个；
 *   先来的先领，不替谁留着。手上接着做的不占位置。
 * - 有人的设置读不出来的那次运行停着：轮到的留着，不叫也不催，读得出再接着。
 *
 * 不另起定时器：到了 5 分钟由每 30 秒那一次清扫看出来。
 */
export const FLOW_HAND_ON_MS = 5 * 60_000

export type FlowTurnSource = Pick<FlowRuntime, 'running' | 'waiting'>

export interface FlowTurns {
  /** 账本又写了：在跑的都看一遍。 */
  onEvent(): void
  /** 正在跑的每一次都看一遍：不算轮到的收回，空出来的给下一个，轮到了还没叫的去叫。 */
  review(): void
  /** 等人来的这一份此刻轮没轮到，没轮到、停着是 undefined；刚看过一遍才准。 */
  current(task: TaskView | null, seq: number): FlowTurn | undefined
  /** 现在能不能叫他，只问这里：轮到他、没停着、还没叫过、也没为这一次提醒过使用者。 */
  ready(role: string): ReadonlyMap<number, FlowTurn>
}

interface Seat {
  task_id: string
  seq: number
  who: string
  may: FlowWaiting['seats'][number]['may']
}
type Run = Omit<FlowWaiting, 'seats'> & { run_id: string; seats: Seat[] }

export function createFlowTurns(o: {
  ledger: Pick<LedgerStore, 'getTask' | 'taskRound' | 'seq' | 'pickupOverdueRounds'>
  flows: FlowTurnSource
  state: Pick<WakeState, 'turn' | 'giveTurn' | 'takeTurn'>
  now: () => number
  queue: Pick<DeliveryQueue, 'slots' | 'waiting'>
  /** 这张普通的会不会有人叫他来领，或者到时提醒使用者；都不会的不占份数，不然排在后面的一直轮不到。 */
  expected(role: string, item: WaitingItem, task: TaskView, round: RoundEvent): boolean
  /** 名额刚空出来，还没到 60 秒。 */
  resting(role: string): boolean
  /** 登记了通知，此刻发得了。 */
  canCall(role: string): boolean
  /** 去叫。 */
  call(role: string): void
}): FlowTurns {
  const { ledger, flows, state } = o

  const look = (): Run[] =>
    flows.running().map((run_id) => {
      const { seats, ...run } = flows.waiting(run_id)
      return {
        ...run,
        run_id,
        seats: seats.flatMap((seat): Seat[] => {
          const seq = ledger.taskRound(seat.task_id)?.seq
          return seq === undefined ? [] : [{ ...seat, seq }]
        }),
      }
    })

  /** 他此刻一件一件领，会拿到的那几件里工作流的。 */
  const nextUp = (runs: readonly Run[], role: string): ReadonlySet<number> => {
    const up = new Set<number>()
    const { used, max } = o.queue.slots(role)
    let left = max === null ? 0 : max - used
    /** 每次运行还空几个位置：他自己先领的也占。 */
    const room = new Map(runs.map((run) => [run.run_id, run.free]))
    for (const item of left > 0 ? o.queue.waiting(role) : []) {
      if (left <= 0) break
      const task = ledger.getTask(item.task_id)
      const round = ledger.taskRound(item.task_id)
      // 试单不占名额。
      if (task === null || round === null || item.kind === 'trial') continue
      const run_id = flowBasisOf(task)?.run_id
      if (run_id !== undefined) {
        const run = runs.find((x) => x.run_id === run_id)
        const seat = run?.seats.find((x) => x.task_id === task.id)
        // 停着的那次运行此刻不会叫他，不耽误他别的；已经叫过的随时会来领。
        if (run?.unreadable && !state.turn(round.seq)?.called) continue
        const free = room.get(run_id) ?? 0
        if (seat === undefined || (seat.may === 'slot' && free <= 0)) continue
        if (seat.may === 'slot') room.set(run_id, free - 1)
        up.add(round.seq)
      } else if (!o.expected(role, item, task, round)) continue
      left--
    }
    return up
  }

  const ready = (
    runs: readonly Run[],
    role: string,
    up = nextUp(runs, role),
  ): Map<number, FlowTurn> => {
    const told = (task_id: string, turn: FlowTurn) =>
      ledger.pickupOverdueRounds(task_id).some((r) => r.seq > turn.from)
    return new Map(
      runs
        .filter((run) => !run.unreadable)
        .flatMap((run) => run.seats)
        .flatMap(({ who, seq, task_id }) => {
          const turn = who === role && up.has(seq) ? state.turn(seq) : undefined
          return turn === undefined || turn.called || told(task_id, turn)
            ? []
            : [[seq, turn] as const]
        }),
    )
  }
  /** 账本写到第几条时看过：一批事件逐条通知，只看一遍。 */
  let seen = -1

  function review(): void {
    seen = ledger.seq()
    const at = o.now()
    const runs = look()
    const people = [...new Set(runs.flatMap((run) => run.seats.map((x) => x.who)))]
    const ups = new Map(people.map((who) => [who, nextUp(runs, who)]))
    const take: number[] = []
    const give: number[] = []
    for (const run of runs) {
      if (run.unreadable) continue
      let open = run.free
      const rest: Seat[] = []
      for (const seat of run.seats) {
        const turn = state.turn(seat.seq)
        if (!ups.get(seat.who)?.has(seat.seq)) {
          if (turn !== undefined) take.push(seat.seq)
        } else if (turn === undefined) {
          if (!o.resting(seat.who)) rest.push(seat)
        } else if (seat.may === 'slot' && at - Date.parse(turn.at) < FLOW_HAND_ON_MS) {
          // 叫了、还没到 5 分钟、随时会来的，占着一个空位。
          open--
        }
      }
      for (const seat of rest) if (seat.may === 'go_on' || open-- > 0) give.push(seat.seq)
    }
    if (take.length > 0) state.takeTurn(take)
    if (give.length > 0) state.giveTurn(give, at)
    for (const who of people)
      if (ready(runs, who, ups.get(who)).size > 0 && o.canCall(who)) o.call(who)
  }

  return {
    onEvent() {
      if (seen !== ledger.seq()) review()
    },
    review,
    current(task, seq) {
      const run = flowBasisOf(task)?.run_id
      const turn = state.turn(seq)
      return run === undefined || turn === undefined || flows.waiting(run).unreadable
        ? undefined
        : turn
    },
    ready: (role) => ready(look(), role),
  }
}
