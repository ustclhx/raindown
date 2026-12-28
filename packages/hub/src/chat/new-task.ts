import {
  ASSIGNEE_FIX,
  BRIEF_READ_FIRST_BYTES,
  briefExtraLeft,
  CHAT_MSGS_MAX,
  CHECKERS,
  type CheckerRegistry,
  checkAssignee,
  DEFAULT_DELIVERABLE_NAME,
  DELIVERY_GOAL_MAX,
  fail,
  type KnowledgeSnapshots,
  knowledgeSnapshots,
  leastBriefApproval,
  loadDeliverable,
  localDate,
  matchPolicyRules,
  ok,
  type Principal,
  type Provenance,
  parseRoleActor,
  planWake,
  policiesAtCreate,
  type RegisteredSecrets,
  type Result,
  type RoomLeft,
  raindownPaths,
  type TaskBasis,
  taskKnowledgeOf,
} from '@raindown/core'
import { hubProbeSnapshot, hubProbeSourceOf } from '../delivery/hub-probe.ts'
import { permitRoleOf } from '../delivery/service.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { taskKeyPrefix } from '../ledger/task-rules.ts'
import { generateTaskId } from '../ledger/tasks.ts'
import type { EntryService } from './types.ts'

/**
 * 从对话起一张任务（add-conversation D1、D4、D5）：使用者转成任务、bot 自己起，总入口派活也用它。
 * 分两步：先异步读好知识库和取证的设置，返回的函数在写入那个同步段里核对、拼出 `task.created`；
 * 它不写账本，由调用方和这一轮的结束一起写。
 */

export interface NewTaskInput {
  /** 依据的那几句，按次序；原样拼成任务要求。 */
  texts: readonly string[]
  basis: Extract<TaskBasis, { kind: 'chat' }>
  /** 写入者：`user` 或 `role:<标识>`。 */
  actor: string
  assignee: Principal
  title?: string
  readonly?: boolean
  provenance?: Provenance | undefined
  sign_off?: boolean
  /** 重发号的摘要，只有使用者转成任务的用：没有别的事件记着它。 */
  key?: string
  /** 同一批里就领走：不用再通知。 */
  taken?: boolean
}
export type MakeTask = (i: NewTaskInput) => Result<{ task_id: string; event: EventInput }>

export interface NewTaskDeps {
  ledger: Pick<LedgerStore, 'getTask'>
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  knowledge?: KnowledgeSnapshots | undefined
  registry?: CheckerRegistry | undefined
  /** 约定从总入口的设置来；没有总入口时用默认的。 */
  entry?: Pick<EntryService, 'usable'> | undefined
}

const tooLong = (message: string, left: RoomLeft) => fail('failure', 'task_too_long', message, left)

/** 合起来写不写得进任务要求：最多几句、多少字。 */
function goalOf(texts: readonly string[]): Result<string> {
  if (texts.length > CHAT_MSGS_MAX)
    return tooLong(`一张任务最多选 ${CHAT_MSGS_MAX} 句，请少选几句`, { chars_left: 0 })
  const goal = texts.join('\n')
  if (goal.length <= DELIVERY_GOAL_MAX) return ok(goal)
  const rest = goal.length - (texts.at(-1) as string).length
  return tooLong(`合起来 ${goal.length} 字，一张任务最多 ${DELIVERY_GOAL_MAX} 字`, {
    chars_left: Math.max(0, DELIVERY_GOAL_MAX - rest),
  })
}

export function createTaskMaker(d: NewTaskDeps) {
  const knowledge = d.knowledge ?? knowledgeSnapshots(raindownPaths(d.home).brain)
  const load = { registry: d.registry ?? CHECKERS, registeredSecrets: d.registeredSecrets }

  const deliverableNow = (workspace: string) =>
    d.entry?.usable(workspace)?.deliverable ?? DEFAULT_DELIVERABLE_NAME
  const changed = () => fail('retryable', 'hub_busy', '交付约定刚被改过，请重试一次')

  return async (workspace: string): Promise<Result<MakeTask>> => {
    const deliverable = deliverableNow(workspace)
    const before = loadDeliverable(d.home, deliverable, load)
    if (!before.ok) return before
    const [snapshot, probe] = await Promise.all([
      knowledge.take(),
      hubProbeSnapshot(d.home, deliverable, workspace, load),
    ])
    if (!probe.ok) return probe
    return ok((i) => {
      // 备料以后换了约定（总入口暂停、换人、改了设置），或同名的改了内容：重新来一次，使用者先看到变化再建。
      if (deliverableNow(workspace) !== deliverable) return changed()
      const who = i.assignee
      const readonly = i.readonly === true
      const code = checkAssignee(permitRoleOf(who), {
        workspace,
        readonly,
        external: i.provenance !== undefined,
        trial: null,
        review_submitter: null,
      })
      if (code !== null)
        return fail('failure', code, ASSIGNEE_FIX[code], { field: 'assignee', role: who.id })
      const goal = goalOf(i.texts)
      if (!goal.ok) return goal
      const pinned = loadDeliverable(d.home, deliverable, load)
      if (!pinned.ok) return pinned
      if (
        pinned.data.version !== before.data.version ||
        hubProbeSourceOf(pinned.data) !== (probe.data?.id ?? null)
      )
        return changed()
      const creator = parseRoleActor(i.actor)
      const fixed = taskKnowledgeOf(snapshot, {
        workspace,
        deliverable: pinned.data,
        today: localDate(new Date(d.now())),
        creator: creator === null ? { kind: 'user' } : { kind: 'role', workspaces: who.workspaces },
      })
      if (!fixed.ok) return fixed

      let task_id = generateTaskId(d.now())
      for (let n = 0; d.ledger.getTask(task_id) !== null; n++) {
        if (n >= 5) return fail('failure', 'internal_error', '无法生成不重复的任务 id')
        task_id = generateTaskId(d.now())
      }
      // 放不放得进它的任务说明：留着一件写到最长的点头。
      const left = (text: string) =>
        briefExtraLeft(
          {
            id: task_id,
            workspace,
            contract: { goal: text },
            readonly,
          },
          readonly ? {} : { approval: leastBriefApproval([]) },
        ) - BRIEF_READ_FIRST_BYTES
      if (left(goal.data) < 0)
        return tooLong('太长了，任务说明里放不下', { bytes_left: Math.max(0, left('')) })

      const policy = policiesAtCreate(d.home)
      const wake_plan = planWake(
        { type: 'task.created' },
        creator === null ? 'user' : 'role',
        { assignee: who.id, trial_part: null, sourced: true, taken: i.taken === true },
        who,
      )
      const event: EventInput = {
        type: 'task.created',
        task_id,
        workspace,
        payload: {
          contract: {
            kind: 'delivery',
            goal: goal.data,
            workspace,
            owner: 'user',
            deliverable,
            assignee: who.id,
            owner_sign_off: i.sign_off === true,
            ...(i.title === undefined ? {} : { title: i.title }),
            ...(i.key === undefined
              ? {}
              : { idempotency_key: `${taskKeyPrefix(i.actor, 'chat')}${i.key}` }),
          },
          mandate: {
            created_by: i.actor,
            origin: i.actor,
            policy_version: policy.version,
            matched_rules: matchPolicyRules(policy.rules, {
              workspace,
              role: i.actor,
              action: 'delivery.create',
            }),
          },
          deliverable: pinned.data,
          knowledge: fixed.data,
          basis: i.basis,
          ...(probe.data ? { probe_snapshot: probe.data } : {}),
          ...(readonly ? { readonly: true } : {}),
          ...(i.provenance === undefined ? {} : { provenance: i.provenance }),
          ...(wake_plan ? { wake_plan } : {}),
        },
      }
      return ok({ task_id, event })
    })
  }
}
export type TaskMaker = ReturnType<typeof createTaskMaker>
