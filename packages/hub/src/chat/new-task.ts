import {
  ASSIGNEE_FIX,
  builtinDeliverable,
  CHAT_MSGS_MAX,
  CHECKERS,
  type CheckerRegistry,
  checkAssignee,
  DEFAULT_DELIVERABLE_NAME,
  DELIVERY_GOAL_MAX,
  fail,
  type KnowledgeSnapshots,
  knowledgeSnapshots,
  localDate,
  matchPolicyRules,
  ok,
  type Principal,
  type Provenance,
  pageNeeds,
  parseRoleActor,
  pinnedRefs,
  planWake,
  policiesAtCreate,
  type RegisteredSecrets,
  type Result,
  type RoomLeft,
  raindownPaths,
  roleActor,
  type TaskBasis,
  taskKnowledgeOf,
  titleNote,
} from '@raindown/core'
import { goalRoom } from '../delivery/goal-room.ts'
import type { DeliveryHooks, RoleCaller } from '../delivery/hooks.ts'
import { hubProbeSnapshot } from '../delivery/hub-probe.ts'
import { createDeliveryQueue } from '../delivery/queue.ts'
import { generateClaimId, permitRoleOf, pinnedSpec } from '../delivery/service.ts'
import { playbookRoom } from '../ledger/brief-room.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { taskKeyPrefix } from '../ledger/task-rules.ts'
import { generateTaskId } from '../ledger/tasks.ts'
import { credentialSnapshot } from '../principals/caller.ts'
import { refuse } from './context.ts'
import { pageForEntry } from './entry-page.ts'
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
  /** 按哪一页做法从总入口的设置来；没有总入口时用自带的通用约定。 */
  entry: Pick<EntryService, 'usable'> | null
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

  const pageNow = (workspace: string) => d.entry?.usable(workspace)?.page ?? ok(null)

  return async (workspace: string): Promise<Result<MakeTask>> => {
    const written = pageNow(workspace)
    if (!written.ok) return written
    const snapshot = await knowledge.take()
    const book =
      written.data === null ? ok(undefined) : pageForEntry(snapshot, written.data, workspace)
    if (!book.ok) return book
    const pinned =
      book.data === undefined
        ? ok(builtinDeliverable(DEFAULT_DELIVERABLE_NAME))
        : pinnedSpec(book.data.deliverable, load)
    if (!pinned.ok) return pinned
    const probe = await hubProbeSnapshot(d.home, pinned.data, workspace)
    if (!probe.ok) return probe
    return ok((i) => {
      // 备料以后换了做法（总入口暂停、换人、改了设置）：重新来一次，使用者先看到变化再建。
      const current = pageNow(workspace)
      if (!current.ok || current.data !== written.data)
        return fail('retryable', 'hub_busy', '总入口的设置刚被改过，请重试一次')
      const who = i.assignee
      const readonly = i.readonly === true
      const creator = parseRoleActor(i.actor)
      const fixed = taskKnowledgeOf(snapshot, {
        workspace,
        deliverable: pinned.data,
        today: localDate(new Date(d.now())),
        creator: creator === null ? { kind: 'user' } : { kind: 'role', workspaces: who.workspaces },
        ...(book.data === undefined ? {} : { book: book.data }),
      })
      if (!fixed.ok) return fixed
      const code = checkAssignee(permitRoleOf(who), {
        workspace,
        readonly,
        external: i.provenance !== undefined,
        trial: null,
        review_submitter: null,
        pages: pageNeeds(d.home, pinnedRefs(fixed.data)),
      })
      if (code !== null)
        return fail('failure', code, ASSIGNEE_FIX[code], { field: 'assignee', role: who.id })
      const goal = goalOf(i.texts)
      if (!goal.ok) return goal

      let task_id = generateTaskId(d.now())
      for (let n = 0; d.ledger.getTask(task_id) !== null; n++) {
        if (n >= 5) return fail('failure', 'internal_error', '无法生成不重复的任务 id')
        task_id = generateTaskId(d.now())
      }
      const title_note = titleNote(
        { basis: i.basis, contract: { title: i.title } },
        { external: i.provenance !== undefined },
      )
      const room = goalRoom({
        id: task_id,
        workspace,
        contract: { goal: goal.data },
        readonly,
        title_note,
        playbook: playbookRoom(fixed.data),
      })
      if (!room.ok) return room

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
            deliverable: pinned.data.name,
            ...(written.data === null ? {} : { playbook: written.data }),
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
          ...(readonly ? { readonly: true } : {}),
          ...(i.provenance === undefined ? {} : { provenance: i.provenance }),
          ...(probe.data ? { probe_snapshot: probe.data } : {}),
          ...(wake_plan ? { wake_plan } : {}),
        },
      }
      return ok({ task_id, event })
    })
  }
}
export type TaskMaker = ReturnType<typeof createTaskMaker>

// ---------- 给自己接的：bot 自己起的，和总入口派给自己的 ----------

/** 手上还有几个空位，和领任务同一个算法；`holds` 是占着名额的那几张。 */
export function ownRoom(
  d: { ledger: LedgerStore; home: string; refuse: DeliveryHooks['refuse'] | null },
  me: Principal,
): { free: number; holds: Set<string> } {
  const queue = createDeliveryQueue({
    ledger: d.ledger,
    home: d.home,
    principal: (id) => (id === me.id ? me : null),
    ...(d.refuse === null ? {} : { refuse: d.refuse }),
  })
  const { used, max } = queue.slots(me.id)
  return {
    free: max === null ? Number.POSITIVE_INFINITY : max - used,
    holds: new Set(queue.held(me.id).flatMap((h) => (h.trial ? [] : [h.task_id]))),
  }
}

/** 和建任务同一批写下的领取。任务自己的时限从写入那一刻算。 */
export const takeOwn = (
  d: { now: () => number },
  me: RoleCaller,
  task: { task_id: string; workspace: string },
): EventInput => ({
  type: 'task.claimed',
  ...task,
  payload: {
    claim_id: generateClaimId(),
    claimant: roleActor(me.principal.id),
    credential: credentialSnapshot(me),
    due_at: new Date(d.now() + me.principal.claim_minutes * 60_000).toISOString(),
  },
})

type Failed = Extract<Result<never>, { ok: false }>
/** 接不了是因为来历里有外部内容的，都这样说。 */
export const ownRefused = (made: Failed): Failed =>
  ['readonly_task', 'external_task', 'external_reader_limit'].includes(made.error.code)
    ? (refuse('readonly_task', '这几句里有外部内容，你接不了。请使用者自己派') as Failed)
    : made
