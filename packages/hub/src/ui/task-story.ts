import type {
  Artifact,
  EventOf,
  LedgerEvent,
  ManagedTaskView,
  ReplyView,
  TaskResult,
} from '@raindown/core'
import { blockedMessage, GUESSED_TEXT, isGuessed } from '../inbox/blocked.ts'
import { actorName, BLOCKED_LABEL } from '../inbox/words.ts'
import { acceptedReplyKinds } from '../ledger/tasks.ts'

/**
 * 托管任务页的"结果"与"经过"：由账本事件算出给人看的话，页面只管排版。
 * 都是任务自己的事件，和页面上原有内容一样只给本人；脱敏、外部内容的折叠由调用方与页面统一做。
 */

/** 经过里的一条：发生了什么，以及当事的原话（问题、回复、理由）。 */
export interface StoryEntry {
  seq: number
  at: string
  kind: 'started' | 'stopped' | 'replied' | 'resumed' | 'requeued' | 'ended'
  text: string
  /** 原话：执行者的说明、你的回复、写下的理由；没有为 null。 */
  quote: string | null
}

type RoleName = (id: string) => string | null

/** 回复有没有送到：送到的不用说，没送到和正在送的写明。 */
function deliveryNote(reply: ReplyView | null, dropped: string | undefined, over: boolean): string {
  if (dropped !== undefined) {
    return dropped.startsWith('这条回复可能没有送达') ? '（可能没有送到）' : '（没有送到）'
  }
  if (reply?.state === 'dropped') return '（没有送到）'
  if (reply?.state === 'pending') return over ? '（没有送到）' : '（正在送达）'
  return ''
}

/** 经过，最近的在最前。 */
export function taskStory(
  task: ManagedTaskView,
  events: readonly LedgerEvent[],
  replyOf: (id: string) => ReplyView | null,
  roleName: RoleName,
): StoryEntry[] {
  const over = ['done', 'failed', 'cancelled'].includes(task.status)
  const droppedReplies = new Map(
    events.flatMap((e) =>
      e.type === 'task.reply_dropped' ? [[e.payload.reply_id, e.payload.message] as const] : [],
    ),
  )
  const replyKinds = new Map(
    events.flatMap((e) =>
      e.type === 'task.replied' ? [[e.payload.reply_id, e.payload.kind] as const] : [],
    ),
  )
  const out: StoryEntry[] = []
  /** 最近一次停下是不是在等批准：决定文字回复算回答还是"没有批准，并说"。 */
  let approval = false
  const finalFailure =
    task.status === 'failed' ? events.findLast((e) => e.type === 'task.failed')?.seq : undefined
  for (const e of events) {
    const add = (kind: StoryEntry['kind'], text: string, quote?: string | null) =>
      out.push({ seq: e.seq, at: e.ts, kind, text, quote: quote?.trim() ? quote : null })
    const who = actorName(e.actor, roleName)
    switch (e.type) {
      case 'task.started':
        add(
          'started',
          `第 ${e.payload.attempt} 次开始${e.payload.unisolated ? '（没有限制读写范围，或没能确认）' : ''}`,
        )
        break
      case 'task.blocked': {
        const p = e.payload
        approval = acceptedReplyKinds(p.reason, p.prior_reason).includes('approve')
        const question = p.reason === 'question' ? p.question : undefined
        const what =
          p.reason === 'awaiting_approval'
            ? '停下来等你批准'
            : p.reason === 'question'
              ? '停下来问你'
              : p.reason === 'other'
                ? '停下了'
                : `停下了：${BLOCKED_LABEL[p.reason]}`
        add(
          'stopped',
          `${what}${isGuessed(p, task.contract.executor) ? GUESSED_TEXT : ''}`,
          question
            ? [
                question.text,
                ...question.options.map((o) => `- ${o.label}：${o.description}`),
              ].join('\n')
            : blockedMessage(p.message),
        )
        break
      }
      case 'task.replied': {
        const p = e.payload
        const note = deliveryNote(replyOf(p.reply_id), droppedReplies.get(p.reply_id), over)
        const did =
          p.kind === 'approve'
            ? '批准了'
            : p.kind === 'deny'
              ? '驳回了'
              : approval
                ? '没有批准，并回复'
                : '回复了'
        add('replied', `${who}${did}${note}`, p.text)
        break
      }
      case 'task.out_of_band':
        if (e.payload.kind === 'approval_outside_raindown') {
          add('replied', '有人直接在终端里批准了', e.payload.command)
        }
        break
      case 'task.unblocked':
        add(
          'resumed',
          e.payload.reply_id === undefined
            ? '自己接着做了'
            : replyKinds.get(e.payload.reply_id) === 'deny'
              ? '工具收到了驳回'
              : '收到回复，接着做了',
        )
        break
      case 'task.requeued_with_reply':
        add('requeued', '带着回复重新排队')
        break
      case 'task.requeued': {
        const p = e.payload
        if (p.reason === 'manual') {
          const by = p.requested_by === undefined ? who : actorName(p.requested_by, roleName)
          add('requeued', `${by}重试了，重新排队`, p.retry_reason ?? p.note)
        } else if (p.reason === 'lease_expired') {
          add('requeued', '运行它的电脑掉线了，重新排队')
        } else add('requeued', '合并请求上有新评论，重新排队接着做')
        break
      }
      case 'task.cancel_requested':
        add('ended', `${who}要求取消`, e.payload.reason)
        break
      case 'task.cancelled':
        // 电脑或中枢确认的取消：是谁要求的在上一条里，这里只说停下了。
        add('ended', e.actor === 'user' ? '你取消了' : '已取消', e.payload.reason)
        break
      case 'task.done':
        add('ended', '做完了')
        break
      case 'task.failed':
        // 最后一次的原因在"为什么没做成"里，这里不重复；后来又重试过的写在这一条下面。
        add('ended', '没做成', e.seq === finalFailure ? null : failureNotes(e.payload).join('\n'))
        break
      default:
        break
    }
  }
  return out.reverse()
}

export interface ManagedResult {
  status: 'done' | 'failed' | 'cancelled'
  /** 做完的说明，或者没做成、取消的原因；没有记录为空，不硬凑。 */
  notes: string[]
  /** 谁取消的；不是取消、或账本里没有为 null。 */
  cancelled_by: string | null
  /** 交出的东西，去掉重复的。 */
  delivered: { label: string; where: string; href: string | null; note: string | null }[]
  checks: {
    cmd: string
    state: 'pass' | 'fail' | 'timeout'
    exit_code: number | null
    output: string
  }[]
}

const ARTIFACT_LABEL: Readonly<Record<Artifact['kind'], string>> = {
  pr: '合并请求',
  file: '文件',
  commit: '提交',
  url: '网址',
  other: '其他',
}

/** 失败的机器码 → 说法；不认识的不显示，原因看说明。 */
const FAILURE_TEXT: Readonly<Record<string, string>> = {
  timeout: '超过了规定的时间，被停下了。',
  verify_failed: '做完后的检查没有通过。',
}

/** 没做成的原因，去掉空的和重复的。 */
function failureNotes(p: EventOf<'task.failed'>['payload']): string[] {
  const r = p.result
  const all = [
    r?.reason === undefined ? null : FAILURE_TEXT[r.reason],
    r?.reported_reason,
    p.message,
    r?.summary,
  ]
  return [...new Set(all.filter((x): x is string => !!x?.trim()))]
}

const httpHref = (ref: string): string | null => (/^https?:\/\/\S+$/.test(ref) ? ref : null)
const isPr = (ref: string) => /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(ref)

function deliveredOf(result: TaskResult | null, ready: readonly string[]) {
  const seen = new Map<string, ManagedResult['delivered'][number]>()
  const put = (kind: Artifact['kind'], ref: string, note?: string) => {
    if (seen.has(ref)) return
    seen.set(ref, {
      label: ARTIFACT_LABEL[kind],
      where: ref,
      href: httpHref(ref),
      note: note ?? null,
    })
  }
  for (const a of result?.artifacts ?? []) put(a.kind, a.ref, a.note)
  for (const pr of result?.prs ?? []) put('pr', pr)
  for (const url of ready) put(isPr(url) ? 'pr' : 'url', url)
  return [...seen.values()]
}

/** 结束后的结果；没结束，或者一样可写的都没有时为 null。 */
export function managedResult(
  task: ManagedTaskView,
  events: readonly LedgerEvent[],
  roleName: RoleName,
): ManagedResult | null {
  if (task.status !== 'done' && task.status !== 'failed' && task.status !== 'cancelled') return null
  const end = events.findLast(
    (e) => e.type === 'task.done' || e.type === 'task.failed' || e.type === 'task.cancelled',
  )
  if (!end) return null
  const result =
    end.type === 'task.done' || end.type === 'task.failed' || end.type === 'task.cancelled'
      ? (end.payload.result ?? null)
      : null
  // 只认最后一次执行里报的"做好了"：前几次报的不是这个结果的。
  const lastStart = events.findLast((e) => e.type === 'task.started')?.seq ?? 0
  const ready = events.findLast(
    (e) => e.type === 'task.reported' && e.payload.status === 'ready' && e.seq > lastStart,
  )
  const notes: (string | null | undefined)[] = []
  let cancelledBy: string | null = null
  if (end.type === 'task.done') {
    notes.push(result?.summary)
    if (result?.completed_via === 'existing_pr') {
      notes.push('它中途停下了，因为已经交出合并请求，按做完处理。合并前请再看一遍。')
    }
  } else if (end.type === 'task.failed') {
    notes.push(...failureNotes(end.payload))
  } else if (end.type === 'task.cancelled') {
    const asked = events.findLast((e) => e.type === 'task.cancel_requested' && e.seq < end.seq)
    const by = asked?.seq !== undefined && asked.seq > lastStart ? asked.actor : end.actor
    cancelledBy = actorName(by, roleName)
    notes.push(
      asked?.type === 'task.cancel_requested' ? asked.payload.reason : null,
      end.payload.reason,
      result?.summary,
    )
  }
  const model: ManagedResult = {
    status: task.status,
    notes: [...new Set(notes.filter((x): x is string => !!x?.trim()))],
    cancelled_by: cancelledBy,
    delivered: deliveredOf(
      result,
      end.type === 'task.done' && ready?.type === 'task.reported'
        ? (ready.payload.deliverables ?? [])
        : [],
    ),
    checks: (result?.verify ?? []).map((v) => ({
      cmd: v.cmd.join(' '),
      state: v.timed_out ? 'timeout' : v.exit_code === 0 ? 'pass' : 'fail',
      exit_code: v.exit_code,
      output: v.output_tail.join('\n'),
    })),
  }
  const empty =
    model.notes.length === 0 &&
    model.cancelled_by === null &&
    model.delivered.length === 0 &&
    model.checks.length === 0
  return empty ? null : model
}
