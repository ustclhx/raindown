import { z } from 'zod'
import { chatPage } from '../chat/schema.ts'
import { rolePinnedDeliverable } from '../deliverables/schema.ts'
import {
  publicTaskKnowledge,
  publicTaskKnowledgeSchema,
  type TaskKnowledge,
} from '../kb/knowledge.ts'
import { taskAssignee } from '../ledger/auto-accept.ts'
import { basisRules, type TaskBasisKind } from '../ledger/basis.ts'
import { taskId } from '../ledger/common.ts'
import type { ClaimView, TrialStep } from '../ledger/delivery.ts'
import { ROLE_LIST_LIMIT_MAX } from '../ledger/protocol.ts'
import { isTerminalStatus, type TaskStatus, type TaskView } from '../ledger/task.ts'
import { fail, type Result } from '../result.ts'
import { workspaceRef } from '../schema/common.ts'
import {
  briefHistoryPageSchema,
  briefListItemSchema,
  flowDocPage,
  handedContract,
  taskBriefSchema,
  titleNote,
} from './brief.ts'
import { type Principal, roleActor } from './types.ts'

/**
 * 角色的可见范围（add-role-claims D6、D9）：纯函数，中枢的读接口、领取、上报和建任务共用。
 *
 * 看得到 = 交付任务，项目在角色范围内，且不是试单；或者是指给这个角色、还没结束的试单主任务。
 * 来源是对话或工作流的，另外只给现在经手的角色看；没有绑定角色的会话看不到（`canUnboundSeeTask`）。
 * 诱饵对任何角色都不可见。看不到的与不存在的走同一个出口
 * （`not_found`、HTTP 404、同一句"没有任务 <编号>"、没有附加详情）。
 */

/**
 * 判定要用到的任务字段（D6）：只有编号、项目、状态、指派、试单标记和最近是谁领的，不含合同正文、约定与结果。
 * 中枢按编号读判定信息时只取这几列（`roleTaskLookup`），完整任务等判为看得到之后再读。
 */
export interface VisibilityTask {
  id: string
  workspace: string
  status: TaskStatus
  assignee: string | null
  trial_run: string | null
  trial_part: string | null
  /** 只给现在经手的角色看（add-task-sharing-rules D4）；同项目都看得到的没有这一项。 */
  audience?: 'holder'
  /** 最近一次领取的人；只和 `audience` 一起有。 */
  last_claimant?: string | null
}

/** 判定字段从哪来：来源种类和最近领取人必须给，漏了过不了类型检查。 */
export interface VisibilitySource
  extends Pick<
    VisibilityTask,
    'id' | 'workspace' | 'status' | 'assignee' | 'trial_run' | 'trial_part'
  > {
  basis_kind: TaskBasisKind | null
  last_claimant: string | null
}

/** 同一个投影：账本行（列）与完整任务视图都经这里得到判定字段。 */
export function visibilityTask(src: VisibilitySource): VisibilityTask {
  return {
    id: src.id,
    workspace: src.workspace,
    status: src.status,
    assignee: src.assignee,
    trial_run: src.trial_run,
    trial_part: src.trial_part,
    ...(basisRules(src.basis_kind).audience === 'holder'
      ? { audience: 'holder', last_claimant: src.last_claimant }
      : {}),
  }
}

/** 完整任务视图 → 判定字段（与账本行的列含义相同：指派取现在指给的角色，试单标记取自交付合同）。 */
export function visibilityOfTask(task: TaskView): VisibilityTask {
  const c = task.contract
  return visibilityTask({
    id: task.id,
    workspace: task.workspace,
    status: task.status,
    assignee: taskAssignee(task),
    trial_run: c.trial?.run_id ?? null,
    trial_part: c.trial?.part ?? null,
    basis_kind: task.basis?.kind ?? null,
    last_claimant: task.last_claimant ?? null,
  })
}

export function canSeeTask(p: Pick<Principal, 'id' | 'workspaces'>, task: VisibilityTask): boolean {
  if (!p.workspaces.includes(task.workspace)) return false
  // 只给现在经手的角色看（add-task-sharing-rules D4）：待领时看指给谁，其他时候看最近是谁领的。
  if (task.audience === 'holder') {
    const mine =
      task.status === 'queued' ? task.assignee === p.id : task.last_claimant === roleActor(p.id)
    if (!mine) return false
  }
  if (task.trial_run === null && task.trial_part === null) return true
  // 试单标记不齐（只有编号或只有部位）不当普通任务：一律看不到。
  if (task.trial_run === null || task.trial_part === null) return false
  return task.trial_part === 'main' && task.assignee === p.id && !isTerminalStatus(task.status)
}

/**
 * 没有绑定角色、也不是本人的会话看不看得到（add-task-sharing-rules D4）：它不是经手人，只给经手人看的一律看不到，
 * 其余照旧。列表的 SQL 另写了一份，两边由守卫测试对照。
 */
export const canUnboundSeeTask = (task: Pick<VisibilityTask, 'audience'>): boolean =>
  task.audience !== 'holder'

/**
 * 看不到与不存在共用的出口（D6）：`not_found`、HTTP 404、同一句"没有任务 <编号>"（编号取自请求）、没有附加详情。
 * 详情、领取、上报都用它，保证两条路径逐字节相同。
 */
export const taskNotFound = (id: string): Result<never> =>
  fail('failure', 'not_found', `没有任务 ${id}`)

/**
 * 中枢按编号一次取出的判定信息（D6）：任务的判定字段（不含合同、约定、领取），加上诱饵所在一轮主任务的有效领取、那条领取的凭据编号
 * 与已有的观察。只在第 6 节判断"被拒一条看不到的"时用；普通隐藏对象不多查一次。
 */
export interface RoleTaskLookup {
  task: VisibilityTask
  decoy: {
    main_task_id: string | null
    main_claim_id: string | null
    main_credential_id: string | null
    observed: TrialStep[]
  } | null
}

/** 能不能领的判定结果（D9）。`expire` 为真时调用方先写到期，再返回 `claim_inactive`。 */
export type ClaimDecision =
  | { ok: true; existing: ClaimView | null }
  | {
      ok: false
      code:
        | 'not_found'
        | 'assigned_elsewhere'
        | 'not_claimable'
        | 'already_claimed'
        | 'claim_inactive'
      expire?: true
    }

/**
 * 角色能不能领（D9）。顺序：看不到 = 不存在 → 同一持有人重复领取（已到期先判到期）→ 到期卡住未换手
 * （最近持有人 `claim_inactive`，其他人 `not_claimable`）→ 别人持有 → 状态 → 指派。
 * `latest` 是这张任务最近一次领取（含已结束的），`now` 是这次裁决的时间。
 */
export function canClaimTask(
  p: Principal,
  task: VisibilityTask,
  claims: { active: ClaimView | null; latest: ClaimView | null },
  now: string,
): ClaimDecision {
  if (!canSeeTask(p, task)) return { ok: false, code: 'not_found' }
  const me = roleActor(p.id)
  const { active, latest } = claims
  if (active && active.claimant === me) {
    const due = active.due_at
    // 按时间点比较：同一时刻的不同写法（Z、.000Z、+08:00）结论相同。
    if (due !== null && active.paused_at === null && Date.parse(due) <= Date.parse(now)) {
      return { ok: false, code: 'claim_inactive', expire: true }
    }
    return { ok: true, existing: active }
  }
  if (task.status === 'blocked' && active === null && latest?.end_reason === 'expired') {
    return { ok: false, code: latest.claimant === me ? 'claim_inactive' : 'not_claimable' }
  }
  if (active) return { ok: false, code: 'already_claimed' }
  if (task.status !== 'queued') return { ok: false, code: 'not_claimable' }
  if (task.assignee !== null && task.assignee !== p.id) {
    return { ok: false, code: 'assigned_elsewhere' }
  }
  return { ok: true, existing: null }
}

// ---------- 角色读到的响应（D6、D8） ----------

/** 角色的任务列表（`GET /v1/tasks`）：精简列表项，缺省 20、最多 50 项；总数只数角色看得到的。 */
export const roleTaskListData = z
  .strictObject({
    tasks: z.array(briefListItemSchema),
    total: z.number().int().min(0).meta({ description: '符合条件、你看得到的任务总数' }),
    offset: z.number().int().min(0),
    limit: z.number().int().min(1).max(ROLE_LIST_LIMIT_MAX),
    has_more: z.boolean(),
    next_offset: z.number().int().min(0).optional().meta({ description: '下一页的 offset' }),
    chats: z.string().optional().meta({
      description: '有几轮对话在等你、怎么取；没有在等的、请求里没写明收得懂的不出现',
    }),
    runs: z.array(z.string()).optional().meta({
      description:
        '只给总入口：正在跑的和最近 24 小时走完、停掉、没开成的，最多 5 条，每条是编号、哪一页、到哪一步或结果；按编号读详情',
    }),
    playbooks: z.array(z.string()).optional().meta({
      description: '只给总入口：此刻能用来开工的做法，每条是技能名和说明，最多 10 页',
    }),
  })
  .meta({ title: 'GET /v1/tasks（角色）', description: '角色看到的任务列表' })
export type RoleTaskListData = z.infer<typeof roleTaskListData>
/** 对话不在任务清单里：先看清单再领的 bot 靠这一句知道有话在等。 */
export const chatsWaitingText = (n: number): string =>
  `有 ${n} 轮对话在等你回，不在这份清单里：调用 task_claim，不传参数去取`

/**
 * 角色读合同（`section=contract`）：目标、上下文和交付约定副本，不受 8 KB 限制。
 * 不含父任务编号、建任务的幂等键和授权依据（D6）。
 */
export const roleTaskContract = z
  .strictObject({
    id: taskId,
    workspace: workspaceRef,
    section: z.literal('contract'),
    goal: z.string(),
    context: z.array(z.string()),
    deliverable: rolePinnedDeliverable.nullable().meta({ description: '交付约定副本' }),
    knowledge: publicTaskKnowledgeSchema.nullable().meta({
      description: '建任务时固定的规范与技能（不含提交号）；练习任务与规则变更前的任务为空',
    }),
  })
  .meta({
    title: 'GET /v1/tasks/:id?section=contract（角色）',
    description: '完整的目标、上下文和约定',
  })
export type RoleTaskContract = z.infer<typeof roleTaskContract>

/**
 * 角色读的合同：`knowledge` 取自建单事件，按非本人读者去掉提交号、树编号与正文摘要。`seen` 是这张任务带不带
 * 外部内容、读的角色能不能读：总入口写的标题按它给（`titleNote`）。`canRead` 是它读得到固定的哪几页。
 */
export function roleContractOf(
  task: TaskView,
  knowledge: TaskKnowledge | undefined,
  canRead: (id: string) => boolean,
  seen: { external: boolean; reads: boolean } = { external: false, reads: true },
): RoleTaskContract {
  const c = handedContract(task.basis, task.contract)
  const note = titleNote(task, seen)
  return {
    id: task.id,
    workspace: task.workspace,
    section: 'contract',
    goal: c.goal,
    context: [...(note === null ? [] : [note]), ...(c.context ?? [])],
    deliverable: task.deliverable,
    knowledge: knowledge === undefined ? null : publicTaskKnowledge(knowledge, canRead),
  }
}

// ---------- 总入口读运行（add-playbook-flows F7） ----------

/** 没开成的一次按事件的序号读。 */
export const MISSED_ID_RE = /^miss-[1-9]\d{0,14}$/
export const missedId = (seq: number): string => `miss-${seq}`

/** 总入口按编号读到的一次运行，或者一次没开成的。 */
export const entryRunShown = z
  .strictObject({
    id: z.string().meta({ description: '运行的编号 `r-…`，或没开成的 `miss-…`' }),
    workspace: workspaceRef,
    page: z.string().meta({ description: '哪一页做法' }),
    status: z.string().meta({ description: '到哪一步、为什么没开成，或者走完是否符合预期' }),
    planned: z.string().optional().meta({ description: '没开成的：原定什么时候开始' }),
    started_at: z.string().optional(),
    ended_at: z.string().optional(),
    ask: z.string().optional().meta({ description: '开始时写的要求，最多 200 字' }),
    steps: z.array(z.string()).optional().meta({ description: '每步是谁、第几轮、到哪了' }),
    why: z.array(z.string()).optional().meta({ description: '为什么停、谁为什么没做成' }),
    result: z
      .strictObject({
        who: z.string(),
        summary: z.string(),
        fields: z.array(z.strictObject({ name: z.string(), text: z.string() })),
      })
      .optional()
      .meta({ description: '走完以后的最后结果；长文只写多少字' }),
  })
  .meta({ title: 'GET /v1/tasks/:id（总入口读一次运行）' })
export type EntryRunShown = z.infer<typeof entryRunShown>

/**
 * 角色读任务详情的响应：任务说明、历史分页、合同（D8），工作流的任务另有长文的一页（add-flows D8）；
 * 编号是一轮对话（`q-…`）时，是翻看的一页（add-conversation D2）；总入口按运行的编号读的是 `entryRunShown`。
 */
export const roleTaskShowData = z.union([
  taskBriefSchema,
  briefHistoryPageSchema,
  roleTaskContract,
  chatPage,
  flowDocPage,
  entryRunShown,
])
export type RoleTaskShowData = z.infer<typeof roleTaskShowData>
