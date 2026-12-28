import {
  type FlowWorkStep,
  isOwnerStep,
  type KnowledgeSnapshot,
  localDate,
  type Moves,
  ok,
  type Principal,
  type Result,
  type RunFacts,
  roleActor,
  stepDeliverable,
  taskKnowledgeOf,
  type WakePlan,
} from '@raindown/core'
import { awaitPickupOf } from '../delivery/await-pickup.ts'
import { basisTaskCreated } from '../delivery/hub-task.ts'
import { generateClaimId } from '../delivery/service.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { generateTaskId } from '../ledger/tasks.ts'

/** 等多久只看是不是工作流的任务。 */
const FLOW_TASK = { basis: { kind: 'flow' } } as const

/** 建单要用、得先异步读好的：知识库快照和此刻的策略版本。 */
export interface FlowMaterials {
  knowledge: KnowledgeSnapshot
  policyVersion: string
}

/**
 * 把算法说的接下来做什么换成账本事件（add-flows 4.3），都由 `hub` 写。次序是定死的：先停掉不算数的，再清停因、
 * 记停因，然后重做、换候补、建新的，最后才是运行结束：账本不收"结束了还有没做完的任务"。
 */
export function flowDrafts(
  run: RunFacts,
  moves: Moves,
  materials: FlowMaterials,
  roles: readonly Principal[],
  at: number,
): Result<EventInput[]> {
  const { run_id, workspace, definition } = run
  const flow = (type: string, payload: object) =>
    ({ type, workspace, payload: { run_id, ...payload } }) as EventInput
  const task = (type: string, task_id: string, payload: object) =>
    ({ type, task_id, workspace, payload }) as EventInput
  /** 等多久没来就提醒使用者：没登记通知的也要催（D3）。 */
  const plan = (to: string): WakePlan => {
    const { role, minutes } = awaitPickupOf(roles.find((r) => r.id === to) as Principal, FLOW_TASK)
    return { role, pickup_minutes: minutes }
  }
  const requeued = (task_id: string, to: string, payload: object) =>
    task('task.requeued', task_id, { assignee: to, ...payload, wake_plan: plan(to) })
  const created: EventInput[] = []
  for (const { step: id, seat, round, to, inputs, missing } of moves.create) {
    const step = definition.steps.find(
      (s): s is FlowWorkStep => s.id === id && !isOwnerStep(s),
    ) as FlowWorkStep
    const deliverable = stepDeliverable(definition.id, step)
    const knowledge = taskKnowledgeOf(materials.knowledge, {
      workspace,
      deliverable,
      today: localDate(new Date(at)),
      creator: { kind: 'hub' },
    })
    if (!knowledge.ok) return knowledge
    created.push(
      basisTaskCreated(generateTaskId(at), {
        workspace,
        goal: step.goal,
        deliverable,
        role: to,
        policyVersion: materials.policyVersion,
        knowledge: knowledge.data,
        basis: { kind: 'flow', run_id, step: id, seat, round, inputs, missing },
        wakePlan: plan(to),
      }),
    )
  }
  return ok([
    ...moves.cancel.map((id) => task('task.cancelled', id, {})),
    ...moves.clear.map((pause) => flow('flow.pause_cleared', pause)),
    ...moves.pause.map((pause) => flow('flow.paused', pause)),
    ...moves.rework.map(({ task_id, to, ...rest }) =>
      requeued(task_id, to, { reason: 'flow_rework', ...rest }),
    ),
    ...moves.backup.map(({ task_id, to }) => requeued(task_id, to, { reason: 'flow_backup' })),
    ...created,
    ...(moves.finish === null ? [] : [flow('flow.ended', { how: moves.finish })]),
  ])
}

/**
 * 使用者在运行页把还没做完的一份换给别人：照任务页转给别人的写法，带上确认停手的那条领取。报过失败的不走这里，
 * 由算法给 `flow_backup`。
 */
export function swapDraft(
  ledger: Pick<LedgerStore, 'taskClaims' | 'handoffStopClaim'>,
  workspace: string,
  id: string,
  to: Principal,
  at: number,
): EventInput {
  const claims = ledger.taskClaims(id)
  const latest = claims.at(-1)
  return {
    type: 'task.handed_off',
    task_id: id,
    workspace,
    payload: {
      mode: 'reassign',
      from_claim_id: claims.find((c) => c.state === 'active')?.claim_id ?? null,
      previous_claim_id: latest?.claim_id ?? null,
      previous_claimant: latest?.claimant ?? null,
      stop_confirmed_claim_id: ledger.handoffStopClaim(id),
      to_claim: {
        claim_id: generateClaimId(),
        claimant: roleActor(to.id),
        due_at: new Date(at + to.claim_minutes * 60_000).toISOString(),
      },
      await_pickup: awaitPickupOf(to, FLOW_TASK),
    },
  }
}
