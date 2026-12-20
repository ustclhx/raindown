import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import { CHECKERS, findChecker } from '../deliverables/checkers.ts'
import { taskId } from '../ledger/common.ts'
import {
  type CheckResult,
  type ClaimView,
  DECISION_TEXT_MAX,
  formatEvidenceRef,
  type NormalizedField,
  type SubmissionView,
  submissionId,
} from '../ledger/delivery.ts'
import type { EventOf } from '../ledger/events.ts'
import {
  type AcceptTaskRequest,
  acceptTaskRequest,
  type CreateDeliveryTaskRequest,
  createDeliveryTaskRequest,
  type ShowTaskData,
  type TaskDeliveryDetail,
} from '../ledger/protocol.ts'
import type { TaskView } from '../ledger/task.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/**
 * 交付任务的操作（add-delivery-tasks D13）：建任务、领取、签收、退回。
 * 权限与格式都以中枢为准：建任务和领取本期只接受使用者本人（中枢返回 `user_only`），
 * 签收与退回只给本人（`userOnly`），MCP 不提供。交结果单走 `raindown_report`。
 */

const client = (ctx: OpContext) => new HubClient(ctx)
const head = (task: TaskView) =>
  `${task.id} — ${task.status}\n目标：${task.contract.goal}\n项目：${task.workspace}`

/** 某个必填项没写或只有空白（只看是否存在，提示文字固定，不引用输入内容）。 */
const missing = (raw: unknown, key: string): boolean => {
  const value =
    raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>)[key] : undefined
  return value === undefined || (typeof value === 'string' && value.trim() === '')
}

/** 托管合同才有的字段：旧的托管载荷发给 `task_create` 时据此提示改用新名字。 */
const MANAGED_ONLY_KEYS = ['role', 'executor'] as const

export const taskCreateDeliveryOp = defineOperation({
  name: 'task_create',
  opaqueInput: true,
  cli: 'task new',
  summary:
    '建一张交付任务：写清要做成什么，由人领取、交结果单、再由你签收；交给角色自动执行的任务另用 task_create_managed（命令行 task create）',
  input: createDeliveryTaskRequest,
  positional: ['goal'],
  inputHint: (raw) =>
    raw !== null &&
    typeof raw === 'object' &&
    MANAGED_ONLY_KEYS.some((key) => Object.hasOwn(raw, key))
      ? '带 role、executor 的是交给角色自动执行的任务，请改用 task_create_managed（命令行 raindown task create --file）'
      : undefined,
  run: (input: CreateDeliveryTaskRequest, ctx) =>
    client(ctx).request('delivery-tasks-create', input),
  human: ({ task, created }) =>
    [
      `${created ? '已建好交付任务' : '这张任务之前已经建过'}：${head(task)}`,
      `交付约定：${task.deliverable ? `${task.deliverable.spec.title}（${task.deliverable.name}）` : '—'}`,
      task.status === 'queued' ? `领取：raindown task claim ${task.id}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
})

export const taskClaimOp = defineOperation({
  name: 'task_claim',
  opaqueInput: true,
  cli: 'task claim',
  summary: '领取一张待领的交付任务；领取后交结果单时要写上领取编号',
  input: z.strictObject({ id: taskId }),
  positional: ['id'],
  run: (input: { id: string }, ctx) => client(ctx).request('tasks-claim', {}, input.id),
  human: ({ task, claim, claimed }) =>
    [
      `${claimed ? '已领取' : '你已经领过这张任务'}：${head(task)}`,
      `领取编号：${claim.claim_id}`,
      `做完后把结果单写成 JSON 文件（含 id、claim_id、status: "ready"、summary、fields），用 raindown report --file 交上来。`,
    ].join('\n'),
})

export const taskAcceptOp = defineOperation({
  name: 'task_accept',
  opaqueInput: true,
  cli: 'task accept',
  summary: '签收交付任务的结果单（只限使用者本人，命令行和网页都可以）；提交编号从 task show 里取',
  input: acceptTaskRequest.extend({ id: taskId }),
  positional: ['id'],
  userOnly: true,
  inputHint: (raw) =>
    missing(raw, 'submission_id')
      ? '签收要写提交编号：先运行 raindown task show <任务编号> 查看结果单的提交编号，再加 --submission-id <提交编号>'
      : undefined,
  run: async (input: AcceptTaskRequest & { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, ...body } = input
    return client(ctx).request('tasks-accept', body, id)
  },
  human: ({ task, submission }) =>
    [
      `已签收：${head(task)}`,
      `结果单 ${submission.submission_id}：${SUBMISSION_STATE_LABEL[submission.state]}${
        submission.decision?.self_confirmed ? '（本人确认：交的人和签收的人是同一个人）' : ''
      }`,
    ].join('\n'),
})

export const taskReturnOp = defineOperation({
  name: 'task_return',
  opaqueInput: true,
  cli: 'task return',
  summary:
    '退回交付任务的结果单并写明原因（只限使用者本人，命令行和网页都可以）；任务回到进行中，等补交',
  input: z.strictObject({
    id: taskId,
    reason: z.string().trim().min(1).max(DECISION_TEXT_MAX).meta({ description: '退回原因' }),
    submission_id: submissionId,
  }),
  positional: ['id', 'reason'],
  userOnly: true,
  inputHint: (raw) =>
    [
      missing(raw, 'reason')
        ? '退回要写原因：原因写在任务编号后面，例如 raindown task return <任务编号> 缺少截图 --submission-id <提交编号>'
        : '',
      missing(raw, 'submission_id')
        ? '退回要写提交编号：先运行 raindown task show <任务编号> 查看结果单的提交编号，再加 --submission-id <提交编号>'
        : '',
    ]
      .filter(Boolean)
      .join('\n') || undefined,
  run: async (input: { id: string; reason: string; submission_id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, ...body } = input
    return client(ctx).request('tasks-return', body, id)
  },
  human: ({ task, submission }) =>
    [
      `已退回结果单 ${submission.submission_id}：${head(task)}`,
      '任务回到进行中，领取人改好后重新交结果单即可。',
    ].join('\n'),
})

// ---------------------------------------------------------------------------
// task show 的交付段
// ---------------------------------------------------------------------------

const SUBMISSION_STATE_LABEL: Record<SubmissionView['state'], string> = {
  pending: '待验收',
  accepted: '已签收',
  returned: '已退回',
  void: '已作废（任务已取消或换人接手）',
  trial_closed: '试单自动结束，不需要验收',
}
const CLAIM_END_LABEL: Record<NonNullable<ClaimView['end_reason']>, string> = {
  done: '已签收完成',
  failed: '任务失败',
  cancelled: '任务取消',
  expired: '领取到期，交还给你安排',
  handed_off: '已换人接手',
  trial_finished: '试单结束',
}
const CHECK_OUTCOME_LABEL: Record<CheckResult['outcome'], string> = {
  pass: '通过',
  fail: '不通过',
  needs_human: '需要人看',
}

const indent = (text: string, prefix: string) =>
  text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n')

function fieldValue(field: NormalizedField): string {
  switch (field.type) {
    case 'text':
      return field.text
    case 'choice':
      return field.choice
    case 'number':
      return String(field.number)
    case 'evidence':
      return field.refs.map(formatEvidenceRef).join('、') || '（无）'
  }
}

function describeCheck(check: CheckResult): string {
  const label = findChecker(CHECKERS, check.checker)?.label ?? check.checker
  const head = `${label}：${CHECK_OUTCOME_LABEL[check.outcome]}`
  if (check.outcome === 'fail')
    return `${head}（${check.problems.map((p) => p.message).join('；')}）`
  if (check.outcome === 'needs_human') return `${head} — ${check.prompt}`
  return head
}

function describeSubmission(
  sub: SubmissionView,
  n: number,
  labels: ReadonlyMap<string, string>,
): string[] {
  const lines = [
    `- 第 ${n} 份 ${sub.submission_id}：${SUBMISSION_STATE_LABEL[sub.state]}（${sub.submitted_by} 交于 ${sub.submitted_at}，约定版本 ${sub.deliverable_version}）`,
    indent(`结论：${sub.summary}`, '    '),
    ...sub.fields.map((f) => indent(`${labels.get(f.name) ?? f.name}：${fieldValue(f)}`, '    ')),
    `    检查：${sub.checks === null ? '还没出结果' : sub.checks.length ? '' : '（无）'}`,
    ...(sub.checks ?? []).map((c) => indent(describeCheck(c), '      ')),
  ]
  const d = sub.decision
  if (d) {
    const what = sub.state === 'returned' ? '退回' : '签收'
    lines.push(
      `    ${what}：${d.by} 于 ${d.at}${d.self_confirmed ? '（本人确认：交的人和签收的人是同一个人）' : ''}`,
    )
    if (d.text)
      lines.push(indent(`${sub.state === 'returned' ? '原因' : '备注'}：${d.text}`, '    '))
  }
  return lines
}

/** 提问、卡住与回答，按发生先后排列（回答取自回复记录，与提问一一对应地按时间穿插）。 */
function describeConversation(
  events: ShowTaskData['events'],
  replies: ShowTaskData['replies'],
): string[] {
  const lines: string[] = []
  const byId = new Map(replies.map((r) => [r.id, r]))
  for (const e of events) {
    // 读接口的事件数组是按 type 区分的联合，这里按 type 取对应载荷。
    if (e.type === 'task.blocked') {
      const p = (e as EventOf<'task.blocked'>).payload
      if (p.reason === 'question' && p.question) {
        lines.push(`- 提问（${e.ts}）：${p.question.text}`)
        for (const o of p.question.options)
          lines.push(
            `    · ${o.label}${o.label === p.question.recommended ? '（推荐）' : ''}：${o.description}`,
          )
      } else {
        lines.push(`- 卡住（${e.ts}）：${p.message}`)
        if (p.missing) lines.push(indent(`缺什么：${p.missing}`, '    '))
        if (p.tried) lines.push(indent(`试过什么：${p.tried}`, '    '))
      }
    } else if (e.type === 'task.replied') {
      const p = (e as EventOf<'task.replied'>).payload
      const r = byId.get(p.reply_id)
      lines.push(`- 回答（${r?.by ?? e.actor}，${e.ts}）：${r?.text ?? p.text ?? p.kind}`)
    }
  }
  return lines
}

/** `task show` 给人看的交付段：约定、观察期、领取、结果单与检查、决定、问题与回答。 */
export function describeDelivery(
  delivery: TaskDeliveryDetail,
  events: ShowTaskData['events'],
  replies: ShowTaskData['replies'],
): string[] {
  const { deliverable, claims, submissions } = delivery
  const labels = new Map(deliverable.spec.fields.map((f) => [f.name, f.label]))
  const conversation = describeConversation(events, replies)
  return [
    `交付约定：${deliverable.spec.title}（${deliverable.name}，版本 ${deliverable.version}）`,
    ...(deliverable.spec.observation
      ? [`观察期：${deliverable.spec.observation.days} 天（本版本不生效，只做记录）`]
      : []),
    `领取：${claims.length ? '' : '还没有人领取'}`,
    ...claims.map(
      (c) =>
        `- ${c.claim_id}：${c.claimant} 领于 ${c.claimed_at}；${
          c.state === 'active'
            ? '有效'
            : `已结束于 ${c.ended_at ?? '—'}（${c.end_reason ? CLAIM_END_LABEL[c.end_reason] : '—'}）`
        }`,
    ),
    `结果单：${submissions.length ? '' : '还没有交'}`,
    ...submissions.flatMap((s, i) => describeSubmission(s, i + 1, labels)),
    ...(conversation.length ? ['问题与回答：', ...conversation] : []),
  ]
}
