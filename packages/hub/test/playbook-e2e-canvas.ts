import { expect } from 'bun:test'
import type { FlowDefinition, RunPinned } from '@raindown/core'
import type { Event } from './playbook-e2e-rig.ts'

/**
 * 一次运行此刻走到哪，只从账本事件算（add-playbook-flows 6.2、6.3"画布每一步和账本一致"）：不碰运行页、画布用的那份读取。
 * 画布画出来的转成同样的形状，交给 `sameAsLedger` 就能比。
 */

export interface SeatFacts {
  /** 角色标识。 */
  who: string
  /** 第几轮；还没轮到是 0。 */
  round: number
  state: 'not_yet' | 'todo' | 'doing' | 'handed_in'
  /** 这次领取读过固定的哪几页，写成"标识 第几版"。没人领着时是空的。 */
  read: string[]
}
export interface StepFacts {
  id: string
  after: string[]
  /** 要读的几页，写成"标识 第几版"，做法页在最前。 */
  pages: string[]
  seats: SeatFacts[]
}

const versioned = (p: { id: string; version: number | null }) => `${p.id} 第${p.version}版`

export function ledgerSteps(events: readonly Event[], run_id: string): StepFacts[] {
  const started = events.find((e) => e.type === 'flow.started' && e.payload.run_id === run_id)
  if (started === undefined) throw new Error(`账本里没有 ${run_id}`)
  const { definition, pinned } = started.payload as {
    definition: FlowDefinition
    pinned: RunPinned
  }
  const created = events.filter(
    (e) => e.type === 'task.created' && e.payload.basis?.run_id === run_id,
  )
  return definition.steps.map((step) => {
    // 写了几个人就是几份；本人看的一步没有。
    const people = 'gives' in step ? (definition.places[step.by]?.who ?? []) : []
    const own = pinned.steps[step.id]?.reads ?? []
    return {
      id: step.id,
      after: step.after ?? [],
      pages: [pinned.playbook, ...pinned.pages.filter((p) => own.includes(p.id))].map(versioned),
      seats: people.map((who, i) => {
        const task = created.findLast(
          (e) => e.payload.basis.step === step.id && e.payload.basis.seat === i + 1,
        )
        return task === undefined
          ? { who, round: 0, state: 'not_yet' as const, read: [] }
          : seatOf(task, events)
      }),
    }
  })
}

function seatOf(task: Event, events: readonly Event[]): SeatFacts {
  const seat: SeatFacts = {
    who: task.payload.contract.assignee,
    round: task.payload.basis.round,
    state: 'todo',
    read: [],
  }
  for (const e of events) {
    if (e.task_id !== task.task_id) continue
    if (e.type === 'task.claimed') Object.assign(seat, { state: 'doing', read: [] })
    else if (e.type === 'task.page_read') seat.read.push(versioned(e.payload as never))
    else if (e.type === 'task.submitted') seat.state = 'handed_in'
    else if (e.type === 'task.requeued') {
      const { assignee, round = seat.round } = e.payload
      Object.assign(seat, { who: assignee, round, state: 'todo', read: [] })
    }
  }
  return seat
}

/** 写成一行一步，好对着看：`draft：aa 第1轮 handed_in；bb 第1轮 doing`。 */
export const stepLines = (steps: readonly StepFacts[]): string[] =>
  steps.map(
    (s) =>
      `${s.id}：${s.seats
        .map((x) => (x.round === 0 ? `${x.who} ${x.state}` : `${x.who} 第${x.round}轮 ${x.state}`))
        .join('；')}`,
  )

/** 画布画出来的和账本逐项一样。`shown` 是从画布数据转来的。 */
export function sameAsLedger(
  shown: readonly StepFacts[],
  events: readonly Event[],
  run_id: string,
): void {
  expect(shown).toEqual(ledgerSteps(events, run_id))
}
