import {
  type PinnedDeliverable,
  type TaskBasis,
  type TaskView,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import { basisTaskCreated } from '../src/delivery/hub-task.ts'
import type { EventInput, LedgerStore } from '../src/index.ts'
import { taskKeyPrefix } from '../src/ledger/task-rules.ts'
import { ensureRunsOf } from './flow-ledger-fixtures.ts'
import { must } from './ledger-helpers.ts'

/** 按来源定的规矩的测试夹具（add-task-sharing-rules 第 3 块）。 */

export const RUN = `r-${'0123456789abcdef'}`
export const flowBasis = (
  over: Partial<Extract<TaskBasis, { kind: 'flow' }>> = {},
): Extract<TaskBasis, { kind: 'flow' }> => ({
  kind: 'flow',
  run_id: RUN,
  step: 'draft',
  seat: 1,
  round: 1,
  inputs: [],
  missing: [],
  ...over,
})
/** 工作流里一步的建单草稿；`deliverable` 用环境里那份 `general`。 */
export const flowDraft = (
  id: string,
  o: {
    workspace: string
    deliverable: PinnedDeliverable
    role: string
    goal?: string
    basis?: Parameters<typeof flowBasis>[0]
  },
) =>
  basisTaskCreated(id, {
    workspace: o.workspace,
    goal: o.goal ?? '起草一版',
    deliverable: o.deliverable,
    role: o.role,
    basis: flowBasis(o.basis),
    policyVersion: 'abcdef012345',
    knowledge: UNAVAILABLE_KNOWLEDGE,
  })
/** 以中枢的身份写进账本，返回任务编号。 */
export function flowTask(store: LedgerStore, id: string, o: Parameters<typeof flowDraft>[1]) {
  const draft = flowDraft(id, o)
  ensureRunsOf(store, draft)
  must(store.append(draft, { actor: 'hub' }))
  return id
}

export const chatBasis: TaskBasis = {
  kind: 'chat',
  chat_id: `h-${'0123456789abcdef'}`,
  msgs: [1],
  via: 'entry',
}
export const relayedBasis: TaskBasis = { kind: 'relayed', entry: 'bot' }

/**
 * 写一张带来源（或不带）的任务，指给 `assignee`，交齐就自动完成；写入者照来源该是谁来定：
 * 工作流是中枢，别处交代的是来源里那个总入口，对话里的是 `by`，不带来源的也是 `by`。
 */
export function taskFrom(
  store: LedgerStore,
  id: string,
  basis: TaskBasis | undefined,
  o: {
    workspace: string
    deliverable: PinnedDeliverable
    assignee: string
    by?: string
    owner_sign_off?: boolean
    /** 请求里的原键；落账时按写入者和入口加前缀。 */
    key?: string
  },
): string {
  if (basis?.kind === 'flow') return flowTask(store, id, { ...o, role: o.assignee, basis })
  const actor = o.by ?? (basis?.kind === 'relayed' ? `role:${basis.entry}` : 'role:bot')
  const draft = {
    type: 'task.created',
    task_id: id,
    workspace: o.workspace,
    payload: {
      contract: {
        kind: 'delivery',
        goal: '整理一下',
        workspace: o.workspace,
        owner: 'user',
        deliverable: o.deliverable.name,
        assignee: o.assignee,
        owner_sign_off: o.owner_sign_off ?? false,
        ...(o.key === undefined
          ? {}
          : { idempotency_key: `${taskKeyPrefix(actor, basis?.kind ?? null)}${o.key}` }),
      },
      deliverable: o.deliverable,
      knowledge: UNAVAILABLE_KNOWLEDGE,
      ...(basis === undefined ? {} : { basis }),
    },
  } as EventInput
  must(store.append(draft, { actor }))
  return id
}

/**
 * 读任务时按 `of` 补上来源的账本：同一张任务，有来源和没来源各走一遍，只看使用者的入口有没有跟着来源走。
 * 角色看不看得到、能不能领按账本里真的来源算，要验这些的用 `taskFrom` 写一张真的。
 */
export function sourcedLedger(store: LedgerStore, of: ReadonlyMap<string, TaskBasis>): LedgerStore {
  const add = <T extends TaskView | null>(task: T): T => {
    const basis = task === null ? undefined : of.get(task.id)
    return basis === undefined ? task : { ...task, basis }
  }
  const over: Partial<LedgerStore> = {
    getTask: (id) => add(store.getTask(id)),
    listTasks: (filter) => store.listTasks(filter).map(add),
    withTaskSnapshot: (id, fn) =>
      store.withTaskSnapshot(id, (snap, tx) => fn({ ...snap, task: add(snap.task) }, tx)),
  }
  return new Proxy(store, {
    get: (target, key) => Reflect.get(key in over ? over : target, key),
  })
}
