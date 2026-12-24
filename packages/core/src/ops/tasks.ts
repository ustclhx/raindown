import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import { renderTable } from '../format/table.ts'
import { taskId } from '../ledger/common.ts'
import { type PrSubscriptionView, unsubscribeTaskRequest } from '../ledger/pr-subscription.ts'
import {
  type CreateTaskRequest,
  cancelTaskRequest,
  createTaskRequest,
  type ListTasksData,
  listTasksQuery,
  type ReplyTaskRequest,
  ROLE_TASK_SECTIONS,
  retryTaskRequest,
  roleListTasksQuery,
  type ShowTaskData,
  showTaskQuery,
  type TaskShowResponse,
} from '../ledger/protocol.ts'
import { checkContractSecrets } from '../ledger/redact.ts'
import { TASK_STAGE_LABELS, type TaskStage, taskStageNote } from '../ledger/stage.ts'
import { RETRYABLE_BLOCKED_REASONS, type TaskKind, type TaskView } from '../ledger/task.ts'
import type { RoleTaskListData, RoleTaskShowData } from '../principals/visibility.ts'
import { fail, ok, type Result } from '../result.ts'
import { loadRoles, unusableRoleText } from '../roles.ts'
import { checkBoundWorkspace, roleSessionOf } from './binding.ts'
import { describeDelivery, taskStatusText } from './delivery.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

const client = (ctx: OpContext) => new HubClient(ctx)
const TASK_KIND_LABEL: Record<TaskKind, string> = { managed: '托管', delivery: '交付' }
const taskSummary = (task: TaskView) =>
  `${task.id} — ${taskStatusText(task)}\n目标：${task.contract.goal}\n项目：${task.workspace}`

export const taskCreateOp = defineOperation({
  name: 'task_create_managed',
  cli: 'task create',
  summary: '向中枢提交任务合同',
  input: createTaskRequest,
  fileInput: true,
  // 会话绑定（tasks 4.1）：只能建绑定 workspace 的任务；未写 parent 时以绑定的任务为 parent。
  bind: (input: CreateTaskRequest, binding) => {
    const ws = checkBoundWorkspace(input.workspace, binding)
    if (!ws.ok) return ws
    return ok(
      binding.task !== undefined && input.parent === undefined
        ? { ...input, parent: binding.task }
        : input,
    )
  },
  run: async (input: CreateTaskRequest, ctx) => {
    const loaded = await loadRoles(ctx.home)
    if (!loaded.ok) return loaded
    if (!loaded.data.roles.some((role) => role.name === input.role)) {
      if (!requireUser(ctx).ok) {
        return fail('failure', 'unknown_role', `没有执行配置 ${input.role}`, {
          field: 'role',
          role: input.role,
        })
      }
      return fail('failure', 'unknown_role', unusableRoleText(input.role, loaded.data.errors), {
        field: 'role',
        role: input.role,
        errors: loaded.data.errors,
      })
    }
    // 先在本地拒绝疑似密钥（中枢也会再检查一次），合同不会离开本机。
    const suspected = checkContractSecrets(input)
    if (!suspected.ok) return suspected
    // 合同中的 executor 优先于执行配置，允许不一致；覆盖记录留待启动执行器时写入 task.started。
    return client(ctx).createTask(input)
  },
  human: ({ task, created }) => `${created ? '已创建' : '已有任务'}：${taskSummary(task)}`,
})

/** 阶段的补充说明（例如"通知后没人来领"），没有时为空。 */
const stageNoteSuffix = (task: {
  status: TaskView['status']
  stage?: TaskStage | null | undefined
}) => {
  const note = taskStageNote(task, task.stage)
  return note === null ? '' : `（${note}）`
}

const taskListInput = listTasksQuery.extend({
  // 开关只写 --trial、--mine（工具传布尔值）；没传的分页参数不补默认值，缺省由中枢按身份定。
  limit: listTasksQuery.shape.limit.unwrap().optional(),
  trial: z.boolean().optional().meta({
    description: '只列试单：只有使用者本人能用；你本人不加它时不列试单',
  }),
  mine: z.boolean().optional().meta({
    description: '只列我能领的和我持有的（角色用；使用者本人带它会被拒绝）',
  }),
})

/**
 * 角色能带的筛选：键与每页上限都取自中枢解析角色请求用的 `roleListTasksQuery`。
 * 不列 `kind`：角色只看得到交付任务，填了没有用（slim-agent-text D2）。
 */
const roleTaskListInput = taskListInput
  .pick(
    Object.fromEntries(Object.keys(roleListTasksQuery.shape).map((k) => [k, true])) as Record<
      keyof typeof roleListTasksQuery.shape,
      true
    >,
  )
  .omit({ kind: true })
  .extend({ limit: roleListTasksQuery.shape.limit.unwrap().optional() })

export const taskListOp = defineOperation({
  name: 'task_list',
  access: 'read',
  cli: 'task list',
  summary:
    '按 workspace、种类、状态和阶段列出任务（--kind delivery 只看交付任务，--kind managed 只看托管任务）；只有你本人能用 --trial 单列试单，你本人不加它时不列试单；角色能在普通列表中看到指给自己、仍在进行且项目仍获授权的试单主任务；--mine 只列我能领的和我持有的（角色用）。开关只写 --trial、--mine，不加值；不用就不写',
  input: taskListInput,
  roleInput: roleTaskListInput,
  roleParams: { workspace: '形如 ws/<id>', status: '', mine: '' },
  // 角色会话按角色的响应模式解码（精简列表项与分页，add-role-claims D8）；中枢不收的参数由中枢报错。
  run: (
    input: z.input<typeof listTasksQuery>,
    ctx,
  ): Promise<Result<ListTasksData | RoleTaskListData>> =>
    roleSessionOf(ctx.binding)
      ? client(ctx).listRoleTasks(input as z.input<typeof roleListTasksQuery>)
      : client(ctx).listTasks(input),
  human: (data) =>
    'total' in data
      ? JSON.stringify(data, null, 2)
      : renderTable(data.tasks, [
          { header: 'ID', value: (t) => t.id },
          { header: '项目', value: (t) => t.workspace },
          { header: '种类', value: (t) => TASK_KIND_LABEL[t.contract.kind] },
          { header: '状态', value: (t) => taskStatusText(t) },
          {
            header: '阶段',
            value: (t) => (t.stage ? `${TASK_STAGE_LABELS[t.stage]}${stageNoteSuffix(t)}` : '—'),
          },
          { header: '目标', value: (t) => t.contract.goal, max: 60 },
        ]),
})

// 没传的分页参数不补默认值：角色读详情时中枢不收 offset、limit。
const taskShowInput = showTaskQuery.extend({
  id: taskId,
  offset: showTaskQuery.shape.offset.unwrap().optional(),
  limit: showTaskQuery.shape.limit.unwrap().optional(),
})

export const taskShowOp = defineOperation({
  name: 'task_show',
  access: 'read',
  cli: 'task show',
  summary:
    '查看任务合同、结果、派工与事件。角色不加 section 时读任务说明；用 section=contract 读目标与约定，用 section=history 读历史。首次不带游标，续页把上页的 until_seq、next.seq、next.part 分别填到 until_seq、seq、part',
  input: taskShowInput,
  roleInput: taskShowInput
    .omit({ offset: true, limit: true })
    .extend({ section: z.enum(ROLE_TASK_SECTIONS).optional() }),
  roleParams: { id: '任务编号', until_seq: '', seq: '', part: '' },
  positional: ['id'],
  run: (
    input: z.input<typeof showTaskQuery> & { id: string },
    ctx,
  ): Promise<Result<TaskShowResponse | RoleTaskShowData>> => {
    const { id, ...query } = input
    // 角色会话：不带 section 是任务说明，history、contract 各按自己的模式解码；
    // 其他读法照样发给中枢，由中枢报错（add-role-claims D8）。
    if (roleSessionOf(ctx.binding)) {
      return client(ctx).showRoleTask(id, query as Parameters<HubClient['showRoleTask']>[1] & {})
    }
    return client(ctx).showTask(id, query)
  },
  human: (data) => {
    if ('section' in data || !('events' in data)) return JSON.stringify(data, null, 2)
    const { task, events, attempts, subscriptions, replies, delivery } = data
    return [
      taskSummary(task),
      `种类：${TASK_KIND_LABEL[task.contract.kind]}`,
      `阶段：${task.stage ? TASK_STAGE_LABELS[task.stage] : '—'}${stageNoteSuffix(task)}`,
      `合同：${JSON.stringify(task.contract, null, 2)}`,
      `授权依据：${task.mandate ? JSON.stringify(task.mandate, null, 2) : task.contract.kind === 'delivery' && task.contract.trial ? '不适用（试单任务由 Raindown 自动建立）' : '未记录（旧任务）'}`,
      ...(task.blocked ? [`卡住原因：${task.blocked.message}`, ...replyHint(task, events)] : []),
      ...(task.result
        ? [
            `结果：${task.result.summary}`,
            `产物：${task.result.artifacts.map((a) => a.ref).join('、') || '（无）'}`,
            ...task.result.verify.map((v) => `验收：${v.cmd.join(' ')} → 退出码 ${v.exit_code}`),
          ]
        : []),
      ...(delivery ? describeDelivery(delivery, events, replies, task) : []),
      // 交付任务由人或角色领取，没有派工；派工表只给托管任务，或确有派工记录时显示。
      ...(delivery && attempts.length === 0 ? [] : ['派工：', renderAttempts(attempts)]),
      `PR 订阅：${subscriptions.length ? '' : '（无）'}`,
      ...subscriptions.map(describeSubscription),
      `事件：${JSON.stringify(events, null, 2)}`,
    ].join('\n')
  },
})

/** 怎么回答现在这一问：序号要照抄；领取到期不接受回答，不写。 */
function replyHint(task: ShowTaskData['task'], events: ShowTaskData['events']): string[] {
  const seq = events.findLast((e) => e.type === 'task.blocked')?.seq
  return seq === undefined || task.blocked?.reason === 'claim_expired'
    ? []
    : [`回答：raindown task reply ${task.id} <回答> --block-seq ${seq}`]
}

const renderAttempts = (attempts: ShowTaskData['attempts']) =>
  renderTable(attempts, [
    { header: '派工', value: (a) => String(a.attempt) },
    { header: '执行器', value: (a) => a.executor },
    { header: '节点', value: (a) => a.node_id },
    { header: '策略版本', value: (a) => a.policy_version ?? '—' },
    { header: '开始', value: (a) => a.started_at },
    { header: '结束', value: (a) => a.ended_at ?? '—' },
    { header: '结束原因', value: (a) => a.reason ?? '—' },
    { header: '最后上报', value: (a) => a.last_report ?? '—', max: 80 },
  ])

const SUBSCRIPTION_ROLE_LABEL = { author: '开出', reviewer: '审查' } as const
const UNSUBSCRIBE_REASON_LABEL = {
  user: '用户取消',
  pr_closed: 'PR 已关闭或合并满 14 天',
  not_task_branch: 'PR 不是由任务分支开出',
  repo_not_registered: 'PR 不在登记仓库',
} as const

/** 订阅的一行说明：`- <PR>（开出，订阅于 …；有效）`。 */
export function describeSubscription(sub: PrSubscriptionView): string {
  const state = sub.active
    ? '有效'
    : `已结束于 ${sub.ended_at ?? '—'}（${sub.reason ? UNSUBSCRIBE_REASON_LABEL[sub.reason] : '—'}）`
  return `- ${sub.pr}（${SUBSCRIPTION_ROLE_LABEL[sub.role]}，订阅于 ${sub.subscribed_at}；${state}）`
}

export const taskCancelOp = defineOperation({
  name: 'task_cancel',
  cli: 'task cancel',
  summary: '取消尚未结束的任务',
  input: cancelTaskRequest.extend({ id: taskId }),
  positional: ['id'],
  run: (input: { id: string; reason?: string }, ctx) => {
    const { id, ...body } = input
    return client(ctx).cancelTask(id, body)
  },
  human: ({ task }) => `${task.cancel_requested ? '已请求取消' : '已取消'}：${taskSummary(task)}`,
})

export const taskRetryOp = defineOperation({
  name: 'task_retry',
  cli: 'task retry',
  summary: `重试任务。交付任务只允许本人重试失败的任务，重试后回到待领，需要重新领取（领取编号会换新）。托管任务：重试 failed 或 blocked(${RETRYABLE_BLOCKED_REASONS.join('/')}) 的原任务；租约必须已释放，取消请求中的任务不可重试。只有用户可重试，reason 可选`,
  input: retryTaskRequest.extend({ id: taskId }),
  positional: ['id'],
  run: (input: { id: string; reason?: string }, ctx) => {
    const { id, ...body } = input
    return client(ctx).retryTask(id, body)
  },
  human: ({ task }) => `已重新排队：${taskSummary(task)}`,
})

/**
 * `task_reply`（task-interaction "回复卡住的任务"）：文字回复、`--approve` 或 `--deny`（可附理由）。
 * 三者恰好选一种；`--deny` 可以同时给出文字作为理由。回复者即操作者（CLI 为 user，MCP 为其 actor）。
 */
export const taskReplyInput = z
  .strictObject({
    id: taskId,
    text: z
      .string()
      .trim()
      .min(1)
      .max(16_384)
      .optional()
      .meta({ description: '回复文字；与 deny 同时给出时作为拒绝理由' }),
    approve: z.boolean().optional().meta({ description: '批准等待中的授权请求' }),
    deny: z.boolean().optional().meta({ description: '拒绝等待中的授权请求' }),
    block_seq: z.number().int().min(1).meta({
      description: '答的是哪一问的序号，task show 里写着；它又问了新的问题时不会答错',
    }),
  })
  .superRefine((v, ctx) => {
    if (v.approve && v.deny) {
      ctx.addIssue({ code: 'custom', path: ['deny'], message: 'approve 与 deny 只能选一个' })
    } else if (v.approve && v.text !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['text'], message: '批准时不能附带文字' })
    } else if (!v.approve && !v.deny && v.text === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: '需要回复文字，或者 approve / deny',
      })
    }
  })
export type TaskReplyInput = z.infer<typeof taskReplyInput>

/** 操作输入 → 协议请求体。 */
export function replyRequestOf(input: TaskReplyInput): ReplyTaskRequest {
  const { block_seq, text } = input
  if (input.approve) return { kind: 'approve', block_seq }
  if (input.deny) return { kind: 'deny', block_seq, ...(text === undefined ? {} : { text }) }
  return { kind: 'text', block_seq, text: text as string }
}

export const taskUnsubscribeOp = defineOperation({
  name: 'task_unsubscribe',
  cli: 'task unsubscribe',
  summary:
    '取消任务对某个 PR 的订阅（只限用户本人经 CLI）；之后该 PR 的 CI、审查与评论不再送到该任务',
  input: unsubscribeTaskRequest.extend({ id: taskId }),
  positional: ['id', 'pr'],
  userOnly: true,
  run: async (input: { id: string; pr: string }, ctx) => {
    // 订阅决定 PR 上的请求能否到达任务：只允许本人取消。
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).unsubscribeTask(input.id, { pr: input.pr })
  },
  human: ({ subscription, changed }) =>
    `${changed ? '已取消订阅' : '订阅原本就已结束'}：\n${describeSubscription(subscription)}`,
})

export const taskReplyOp = defineOperation({
  name: 'task_reply',
  cli: 'task reply',
  summary:
    '回复卡住的任务：文字、--approve 或 --deny（可附理由）；--block-seq 写答的是哪一问，从 task show 里取',
  input: taskReplyInput,
  positional: ['id', 'text'],
  userOnly: true,
  run: async (input: TaskReplyInput, ctx) => {
    // 防止 AI 自批：回复与审批只给本人；中枢 /v1/tasks/:id/reply 同样校验身份。
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).replyTask(input.id, replyRequestOf(input))
  },
  human: ({ task, reply, requeued }) =>
    [
      `已回复（${reply.kind === 'approve' ? '批准' : reply.kind === 'deny' ? '拒绝' : '文字'}）：${taskSummary(task)}`,
      // 交付任务由人领取：回复当场送达，任务直接回到进行中，不重新排队（D7）。
      task.contract.kind === 'delivery'
        ? '回复已送达，任务继续进行。'
        : requeued
          ? '没有节点持有该任务，已带着回复重新排队。'
          : '回复将在节点下一次续约时送达。',
    ].join('\n'),
})
