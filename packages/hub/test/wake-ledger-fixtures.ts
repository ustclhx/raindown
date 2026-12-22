import { UNAVAILABLE_KNOWLEDGE } from '@raindown/core'
import type { EventInput } from '../src/ledger/store.ts'
import { claimIdOf, deliveryContractOf, pinnedGeneral, WS } from './ledger-helpers.ts'

/**
 * 叫醒计划与没人来领的账本夹具（add-bot-access 第 1C 节）。生产路径在 3B-2 之前不写计划、不写超时，
 * 这些测试只能直接用草稿写账本。时间一律由调用方给出（`at`），测试结果不随运行的钟点变。
 */

/** 固定起点：测试里所有时间都从这里按分钟推。 */
export const T0 = Date.parse('2026-12-21T02:00:00.000Z')
export const minutes = (n: number) => n * 60_000

/** 角色凭据快照（编号运行时拼出，不写整段字面量）。 */
export const roleCred = (role: string, n: number) =>
  ({
    id: `tok_${n.toString(16).padStart(12, '0')}`,
    role_id: role,
    kind: 'automated',
    delegate: false,
  }) as const

/** 指给 `assignee`（可为空）的交付任务；`plan` 给出时带叫醒计划。 */
export function createdDraft(
  id: string,
  o: {
    assignee?: string
    plan?: { role: string; pickup_minutes: number }
    ws?: string
  } = {},
): EventInput {
  const ws = o.ws ?? WS
  return {
    type: 'task.created',
    task_id: id,
    workspace: ws,
    payload: {
      contract: deliveryContractOf({
        workspace: ws,
        ...(o.assignee === undefined ? {} : { assignee: o.assignee }),
      }),
      deliverable: pinnedGeneral,
      knowledge: UNAVAILABLE_KNOWLEDGE,
      ...(o.plan === undefined ? {} : { wake_plan: o.plan }),
    },
  }
}

/** 角色用自己的凭据领取（带截止时间）。 */
export function roleClaimDraft(
  id: string,
  role: string,
  n: number,
  dueAt: number,
  ws = WS,
): EventInput {
  return {
    type: 'task.claimed',
    task_id: id,
    workspace: ws,
    payload: {
      claim_id: claimIdOf(n),
      claimant: `role:${role}`,
      credential: roleCred(role, n),
      due_at: new Date(dueAt).toISOString(),
    },
  }
}

/** 本人把角色 `role` 正在做的领取 `n` 放回待领（需要停手确认）；`plan` 给出时带叫醒计划。 */
export function releaseDraft(
  id: string,
  role: string,
  n: number,
  plan?: { role: string; pickup_minutes: number },
  ws = WS,
): EventInput {
  return {
    type: 'task.handed_off',
    task_id: id,
    workspace: ws,
    payload: {
      mode: 'release',
      from_claim_id: claimIdOf(n),
      previous_claim_id: claimIdOf(n),
      previous_claimant: `role:${role}`,
      stop_confirmed_claim_id: claimIdOf(n),
      to_claim: null,
      ...(plan === undefined ? {} : { wake_plan: plan }),
    },
  }
}

/** 没人来领（中枢写）。 */
export function overdueDraft(id: string, queuedSeq: number, role: string, ws = WS): EventInput {
  return {
    type: 'task.pickup_overdue',
    task_id: id,
    workspace: ws,
    payload: { queued_seq: queuedSeq, role },
  }
}
