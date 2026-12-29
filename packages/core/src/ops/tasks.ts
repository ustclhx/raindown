import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import { renderTable } from '../format/table.ts'
import { taskId } from '../ledger/common.ts'
import {
  cancelTaskRequest,
  type ListTasksData,
  listTasksQuery,
  ROLE_TASK_SECTIONS,
  replyTaskRequest,
  retryTaskRequest,
  roleListTasksQuery,
  type ShowTaskData,
  showTaskQuery,
  type TaskShowResponse,
} from '../ledger/protocol.ts'
import { TASK_STAGE_LABELS, type TaskStage, taskStageNote } from '../ledger/stage.ts'
import type { TaskView } from '../ledger/task.ts'
import type { RoleTaskListData, RoleTaskShowData } from '../principals/visibility.ts'
import type { Result } from '../result.ts'
import { roleSessionOf } from './binding.ts'
import { describeDelivery, taskStatusText } from './delivery.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

const client = (ctx: OpContext) => new HubClient(ctx)
const taskSummary = (task: TaskView) =>
  `${task.id} — ${taskStatusText(task)}\n目标：${task.contract.goal}\n项目：${task.workspace}`

/** 阶段的补充说明（例如"通知后没人来领""等它来取"），没有时为空。 */
const stageNoteSuffix = (
  task: Pick<TaskView, 'status' | 'claim'> & {
    stage?: TaskStage | null | undefined
    reviewers?: string[] | undefined
  },
  events: ShowTaskData['events'] = [],
) => {
  const note = taskStageNote(task, task.stage, events, task.reviewers ?? [])
  return note === null ? '' : `（${note}）`
}

const taskListInput = listTasksQuery.extend({
  // 开关只写 --trial、--mine（工具传布尔值）；没传的分页参数不补默认值，缺省由中枢按身份定。
  limit: listTasksQuery.shape.limit.unwrap().optional(),
  trial: z.boolean().optional().meta({
    description: '只列“试一试”的练习任务：只有使用者本人能用；你本人不加它时不列',
  }),
  mine: z.boolean().optional().meta({
    description: '只列我能领的和我持有的（角色用；使用者本人带它会被拒绝）',
  }),
})

/** 角色能带的筛选：键与每页上限都取自中枢解析角色请求用的 `roleListTasksQuery`。 */
const roleTaskListInput = taskListInput
  .pick(
    Object.fromEntries(Object.keys(roleListTasksQuery.shape).map((k) => [k, true])) as Record<
      keyof typeof roleListTasksQuery.shape,
      true
    >,
  )
  .extend({ limit: roleListTasksQuery.shape.limit.unwrap().optional() })

export const taskListOp = defineOperation({
  name: 'task_list',
  access: 'read',
  cli: 'task list',
  summary:
    '按 workspace、状态和阶段列出任务；只有你本人能用 --trial 单列“试一试”的练习任务，你本人不加它时不列；角色能在普通列表中看到指给自己、仍在进行且项目仍获授权的练习任务；--mine 只列我能领的和我持有的（角色用）。开关只写 --trial、--mine，不加值；不用就不写',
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
    '查看任务的目标与约定、领取与结果单、回答和事件。角色不加 section 时读任务说明；用 section=contract 读目标与约定，用 section=history 读历史。首次不带游标，续页把上页的 until_seq、next.seq、next.part 分别填到 until_seq、seq、part',
  input: taskShowInput,
  roleInput: taskShowInput.omit({ offset: true, limit: true }).extend({
    section: z.enum(ROLE_TASK_SECTIONS).optional(),
    // 读长文（add-flows D8）：清单里只有名字，怎么用写在任务说明的 more 里，写法由中枢核。
    claim_id: z.string().optional(),
    doc: z.string().optional(),
  }),
  roleParams: { id: '', until_seq: '', seq: '', part: '' },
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
    const { task, events, replies, delivery } = data
    return [
      taskSummary(task),
      `阶段：${task.stage ? TASK_STAGE_LABELS[task.stage] : '—'}${stageNoteSuffix(task, events)}`,
      `合同：${JSON.stringify(task.contract, null, 2)}`,
      `授权依据：${task.mandate ? JSON.stringify(task.mandate, null, 2) : task.contract.trial ? '不适用（练习任务由 Raindown 自动建立）' : '未记录（旧任务）'}`,
      ...(task.blocked ? [`卡住原因：${task.blocked.message}`, ...replyHint(task, events)] : []),
      ...describeDelivery(delivery, events, replies, task),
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
  human: ({ task }) => `已取消：${taskSummary(task)}`,
})

export const taskRetryOp = defineOperation({
  name: 'task_retry',
  cli: 'task retry',
  summary:
    '重试失败的任务，只有你本人能用：任务回到待领，需要重新领取（领取编号会换新）。reason 可选',
  input: retryTaskRequest.extend({ id: taskId }),
  positional: ['id'],
  run: (input: { id: string; reason?: string }, ctx) => {
    const { id, ...body } = input
    return client(ctx).retryTask(id, body)
  },
  human: ({ task }) => `已回到待领：${taskSummary(task)}`,
})

/** `task_reply`（task-interaction "回复卡住的任务"）：只有你本人能回复。 */
export const taskReplyInput = z.strictObject({
  id: taskId,
  text: replyTaskRequest.shape.text,
  block_seq: replyTaskRequest.shape.block_seq.meta({
    description: '答的是哪一问的序号，task show 里写着；它又问了新的问题时不会答错',
  }),
})
export type TaskReplyInput = z.infer<typeof taskReplyInput>

export const taskReplyOp = defineOperation({
  name: 'task_reply',
  cli: 'task reply',
  summary: '回复提问或卡住的任务；--block-seq 写答的是哪一问，从 task show 里取',
  input: taskReplyInput,
  positional: ['id', 'text'],
  userOnly: true,
  run: async (input: TaskReplyInput, ctx) => {
    // 防止 AI 自己答自己：回复只给本人；中枢 /v1/tasks/:id/reply 同样校验身份。
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, ...body } = input
    return client(ctx).replyTask(id, body)
  },
  human: ({ task }) => `已回复：${taskSummary(task)}\n回复已送达，任务继续进行。`,
})
