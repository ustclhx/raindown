import { type ChatReportData, type RoleReportInput, roleReportInput } from '../chat/schema.ts'
import { HubClient } from '../daemon/client.ts'
import { isTurnId } from '../ledger/chat-events.ts'
import {
  type DeliveryReportData,
  type RaindownReportInput,
  raindownReportInput,
} from '../ledger/worker-report.ts'
import { fail, type Result } from '../result.ts'
import { passedCheckLabels } from './delivery.ts'
import { defineOperation } from './operation.ts'

/**
 * 上报只转交中枢（add-delivery-tasks D6）：`id` 放进路径、不进请求体，由领取编号核定领取人。
 * 结果单被拒收时，中枢返回的错误说明逐行列出"字段：问题"。
 */
export const raindownReportOp = defineOperation({
  name: 'raindown_report',
  opaqueInput: true,
  cli: 'report',
  summary: '上报你领取的任务：交结果单、提问、卡住或做不成',
  input: raindownReportInput,
  roleInput: roleReportInput,
  roleParams: {
    id: '',
    claim_id: '',
    summary: '',
    fields: '',
    knowledge:
      'ready 可选：{used:[知识标识],problems:[{kind,id,note}]}，kind 填 wrong、outdated、missing（缺一条，不写 id）',
    idempotency_key: '每次都带，重发用同一个；内容变了换新',
    did: '重要动作先报 approval，一次一件 {action,target,detail}，重新领取看到 agreed 再做。ready 时做过的逐件写 {approval_id}，没问过的写全；约定要求报或问过却没做的写 []，其余不写',
    actions: '总入口用，见 task_create',
  },
  positional: ['status', 'summary'],
  fileInput: true,
  run: async (
    input: RaindownReportInput | RoleReportInput,
    ctx,
  ): Promise<Result<DeliveryReportData | ChatReportData>> => {
    const { id: task, ...report } = input
    if (isTurnId(task)) return new HubClient(ctx).reportChat(task, report)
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
      submission.waiting === 'review' ? '指定的角色正在核规范，核完再看下一步。' : '',
      submission.waiting === 'owner'
        ? `等你签收或退回：raindown task accept ${submission.task_id} --submission-id ${submission.submission_id}`
        : '',
    ]
      .filter(Boolean)
      .join('\n')
  },
})
