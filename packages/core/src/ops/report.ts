import { HubClient } from '../daemon/client.ts'
import { type RaindownReportInput, raindownReportInput } from '../ledger/worker-report.ts'
import { fail } from '../result.ts'
import { defineOperation } from './operation.ts'

/**
 * 上报只转交中枢（add-delivery-tasks D6）：输入是托管、交付两种格式字段的合并，`id` 放进路径、
 * 不进请求体；中枢认证后按任务种类选严格解析器。托管任务由派工令牌核定任务与当前派工，
 * 交付任务由领取编号核定领取人。结果单被拒收时，中枢返回的错误说明逐行列出"字段：问题"。
 */
export const raindownReportOp = defineOperation({
  name: 'raindown_report',
  cli: 'report',
  summary: '向中枢上报托管任务的进展，或交付任务的结果单、提问、卡住与失败',
  input: raindownReportInput,
  positional: ['status', 'summary'],
  fileInput: true,
  run: async (input: RaindownReportInput, ctx) => {
    const { id, ...report } = input
    const task = id ?? (ctx.binding?.kind === 'task' ? ctx.binding.task : undefined)
    if (!task)
      return fail('failure', 'forbidden', '上报需要写明任务编号（id），或绑定当前派工的任务')
    return new HubClient(ctx).request('tasks-report', report, task)
  },
  human: (data) => {
    if (!('submission' in data)) return `已上报（序号 ${data.seq}）`
    const { submission } = data
    return [
      data.seq === null
        ? `这份结果单之前已经交过，没有重复入账：${submission.submission_id}`
        : `结果单已入账：${submission.submission_id}`,
      `任务状态：${submission.status}`,
      submission.status === 'verifying'
        ? `等你签收或退回：raindown task accept ${submission.task_id} --submission-id ${submission.submission_id}`
        : '',
    ]
      .filter(Boolean)
      .join('\n')
  },
})
