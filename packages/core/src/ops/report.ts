import { HubClient } from '../daemon/client.ts'
import {
  type RaindownReportInput,
  raindownReportInput,
  roleReportInput,
} from '../ledger/worker-report.ts'
import { fail } from '../result.ts'
import { passedCheckLabels } from './delivery.ts'
import { defineOperation } from './operation.ts'

/**
 * 上报只转交中枢（add-delivery-tasks D6）：输入是托管、交付两种格式字段的合并，`id` 放进路径、
 * 不进请求体；中枢认证后按任务种类选严格解析器。托管任务由派工令牌核定任务与当前派工，
 * 交付任务由领取编号核定领取人。结果单被拒收时，中枢返回的错误说明逐行列出"字段：问题"。
 */
export const raindownReportOp = defineOperation({
  name: 'raindown_report',
  opaqueInput: true,
  cli: 'report',
  summary: '向中枢上报托管任务的进展，或交付任务的结果单、提问、卡住与失败',
  input: raindownReportInput,
  roleInput: roleReportInput,
  roleParams: {
    id: '任务编号',
    claim_id: '领取编号',
    summary: '',
    fields: '键是约定里的字段名',
    knowledge:
      'ready 可选：{used:[知识标识],problems:[{kind,id,note}]}，kind 填 wrong、outdated 或 missing（缺一条，不写 id）',
    idempotency_key: '同一领取原样重发用原键，不会重复入账；改稿换新键',
  },
  positional: ['status', 'summary'],
  fileInput: true,
  run: async (input: RaindownReportInput, ctx) => {
    const { id, ...report } = input
    const task = id ?? (ctx.binding?.kind === 'task' ? ctx.binding.task : undefined)
    if (!task)
      return fail('failure', 'forbidden', '上报需要写明任务编号（id），或绑定当前派工的任务')
    const sent = await new HubClient(ctx).request('tasks-report', report, task)
    // 领取已失效时，问题出在领取编号上，不在结果单内容。只有任务失败或被取消（可能已重试、回到待领）
    // 才提示重新领取；换手、到期或其他原因只有中枢那句"请停手"，不鼓励再领（add-role-claims D17）。
    if (!sent.ok && sent.error.code === 'claim_inactive') {
      const reason = (sent.error.details as { reason?: unknown } | undefined)?.reason
      if (reason !== 'failed' && reason !== 'cancelled') return sent
      return fail(
        'failure',
        'claim_inactive',
        `${sent.error.message}\n结果单内容不用改：如果任务已经重试、回到待领，先用 raindown task claim ${task} 重新领取，换上新的领取编号再交。`,
        sent.error.details,
      )
    }
    return sent
  },
  human: (data) => {
    if (!('submission' in data)) return `已上报（序号 ${data.seq}）`
    const { submission } = data
    return [
      data.seq === null
        ? `这份结果单之前已经交过，没有重复入账：${submission.submission_id}`
        : `结果单已入账：${submission.submission_id}`,
      `任务状态：${submission.status}`,
      submission.state === 'auto_accepted'
        ? `自动完成：通过了${passedCheckLabels(submission.checks).join('、')}，没有经过使用者确认。`
        : '',
      submission.waiting === 'evidence'
        ? '正在等中枢查，通过就自动完成；没通过会交给使用者处理。'
        : '',
      submission.waiting === 'owner'
        ? `等你签收或退回：raindown task accept ${submission.task_id} --submission-id ${submission.submission_id}`
        : '',
    ]
      .filter(Boolean)
      .join('\n')
  },
})
