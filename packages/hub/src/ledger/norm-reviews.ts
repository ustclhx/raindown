import {
  type EventPayload,
  type LedgerEvent,
  type NormalizedField,
  type NormVerdict,
  parseRoleActor,
  redactSecrets,
  type SqlValue,
  sanitizeExternal,
  type TaskKnowledge,
  type TaskStatus,
  type TaskView,
  TERMINAL_STATUSES,
  type UncheckedNorm,
} from '@raindown/core'
import { redactDeep } from '../secrets/redactor.ts'

/**
 * 规范复核的结论（add-playbook-pages P7）：不另存，都从固定的规范和复核任务的状态、结果推出来。写入核对、
 * 交付服务和网页用同一份读法。
 */

/** 每条规范选哪一个。 */
export const REVIEW_CHOICES = ['做到了', '没做到', '核不了'] as const
/** 复核的角色写的字，给人看之前都过这里：清洗之后再遮密钥（被拆开的清洗完又连上了）；账本留原文。 */
const cleanReview = <T>(said: T): T =>
  redactDeep(said, (text) => redactSecrets(sanitizeExternal(text)))
/** 一张任务里存的东西读出来给人看：是复核任务的先清洗，别的原样。 */
export const shownOf =
  (task: Pick<TaskView, 'basis'>) =>
  <T>(said: T): T =>
    task.basis?.kind === 'norm_review' ? cleanReview(said) : said

/** 复核结果单里第 n 条（从 1 数）的两个字段。 */
export const reviewFields = (n: number) => ({ result: `n${n}_result`, reason: `n${n}_reason` })

/** 由角色核的一条规范此刻的结论。 */
export interface CheckedNorm {
  id: string
  /** 由哪个角色核。 */
  role: string
  verdict: NormVerdict
  /** 它写的理由（已清洗），或为什么没核成；还没核完为 null。 */
  why: string | null
  /** 理由是能读外部内容的角色写的。 */
  external: boolean
  /** 复核任务的编号；没开出来为 null。 */
  review: string | null
}

/** 一张复核任务是怎么结束的。 */
export type ReviewEnd =
  | { how: 'submitted'; fields: readonly NormalizedField[]; external: boolean }
  | { how: 'failed'; message: string; external: boolean }
  | { how: 'expired' | 'overdue' | 'cancelled' }

type Created = EventPayload<'task.created'>
export type NormPin = TaskKnowledge['norms'][number]

/** 这张任务里要由角色核的规范。试单、审查任务、工作流的步骤和复核任务自己都不开复核。 */
export function reviewedNorms(p: Pick<Created, 'contract' | 'knowledge' | 'review_of' | 'basis'>) {
  if (p.contract.trial !== undefined || p.review_of !== undefined) return []
  if (p.basis?.kind === 'flow' || p.basis?.kind === 'norm_review') return []
  return roleNorms(p.knowledge)
}
/** 固定的规范里由角色核的，按固定的先后。 */
export const roleNorms = (knowledge: TaskKnowledge | undefined) =>
  (knowledge?.norms ?? []).flatMap((pin: NormPin) =>
    pin.check.kind === 'reviewer' ? [{ pin, role: pin.check.role }] : [],
  )
/** 开单时说不清、没带上的规范；知识库读不到时说不出是哪几条，`id` 为 null。 */
export const unclearNorms = (
  knowledge: TaskKnowledge | undefined,
): { id: string | null; problem: string }[] =>
  knowledge === undefined
    ? []
    : knowledge.state === 'unavailable'
      ? [{ id: null, problem: '建任务时读不到知识库' }]
      : (knowledge.norms_broken ?? [])
/** 有没有说不清的，所以不能自动完成。工作流的步骤照常完成，由运行停下来等使用者（P8）。 */
export const blockedByUnclear = (p: Pick<Created, 'knowledge' | 'basis'>): boolean =>
  p.basis?.kind !== 'flow' && unclearNorms(p.knowledge).length > 0
/** 工作流的一步里没核过的规范。 */
export const uncheckedInStep = (knowledge: TaskKnowledge | undefined): UncheckedNorm[] => [
  ...roleNorms(knowledge).map(({ pin, role }) => ({ id: pin.id, role })),
  ...unclearNorms(knowledge),
]

const NOT_DONE: Readonly<Record<'expired' | 'overdue' | 'cancelled', string>> = {
  expired: '领了，没按时交',
  overdue: '到时间没来领',
  cancelled: '复核被取消了',
}

/** 它核的第 `n` 条（从 1 数）得出什么。 */
function verdictOf(end: ReviewEnd, n: number): Pick<CheckedNorm, 'verdict' | 'why' | 'external'> {
  if (end.how === 'failed')
    return {
      verdict: 'unknown',
      why: `报了失败：${cleanReview(end.message)}`,
      external: end.external,
    }
  if (end.how !== 'submitted')
    return { verdict: 'unknown', why: NOT_DONE[end.how], external: false }
  const names = reviewFields(n)
  const value = (name: string) => {
    const f = end.fields.find((x) => x.name === name)
    return f?.type === 'choice' ? f.choice : f?.type === 'text' ? f.text : undefined
  }
  const [met, unmet] = REVIEW_CHOICES
  const chosen = value(names.result)
  return {
    verdict: chosen === met ? 'met' : chosen === unmet ? 'unmet' : 'unknown',
    why: cleanReview(value(names.reason) ?? null),
    external: end.external,
  }
}

export interface NormReviews {
  /** 复核任务核的是哪份结果；不是复核任务为 null。 */
  targetOf(taskId: string): { task: string; submission_id: string } | null
  /** 核这张任务、还没结束的复核，和各由谁核。 */
  open(taskId: string): { id: string; role: string }[]
  /** 这份结果单、这个角色的复核开过没有。 */
  opened(taskId: string, submissionId: string, role: string): boolean
  /**
   * 这份结果单上每条由角色核的规范的结论。`ending` 是正要写下的结束：写之前先算出全部结束后怎么办，
   * 才能和它同一批写入。
   */
  checked(
    created: Created,
    taskId: string,
    submissionId: string,
    ending?: { review: string; end: ReviewEnd },
  ): CheckedNorm[]
}

export function createNormReviews(q: {
  get: <T>(sql: string, ...params: SqlValue[]) => T | undefined
  all: <T>(sql: string, ...params: SqlValue[]) => T[]
  taskEvents(taskId: string): LedgerEvent[]
}): NormReviews {
  const OF_TASK = "c.type = 'task.created' AND json_extract(c.payload_json, '$.basis.task') = ?"
  const reviewsOf = (taskId: string, submissionId: string) =>
    q.all<{ id: string; role: string; status: TaskStatus }>(
      `SELECT t.id, t.assignee AS role, t.status FROM events c JOIN tasks t ON t.id = c.task_id
        WHERE ${OF_TASK} AND json_extract(c.payload_json, '$.basis.submission_id') = ?`,
      taskId,
      submissionId,
    )

  /** 已经结束的复核是怎么结束的；没结束为 null。 */
  function endOf(id: string, status: TaskStatus): ReviewEnd | null {
    if (!(TERMINAL_STATUSES as readonly TaskStatus[]).includes(status)) return null
    const events = q.taskEvents(id)
    const last = <T extends LedgerEvent['type']>(type: T) =>
      events.findLast((e) => e.type === type) as Extract<LedgerEvent, { type: T }> | undefined
    const sheet = status === 'done' ? last('task.submitted') : undefined
    if (sheet !== undefined) {
      const { fields, provenance } = sheet.payload
      return { how: 'submitted', fields, external: provenance !== undefined }
    }
    const failed = status === 'failed' ? last('task.failed') : undefined
    if (failed !== undefined) {
      const { message, provenance } = failed.payload
      return { how: 'failed', message: message ?? '', external: provenance !== undefined }
    }
    if (last('task.claim_expired')) return { how: 'expired' }
    return { how: last('task.pickup_overdue') ? 'overdue' : 'cancelled' }
  }

  return {
    targetOf(taskId) {
      const row = q.get<{ task: string | null; submission_id: string }>(
        `SELECT json_extract(e.payload_json, '$.basis.task') AS task,
                json_extract(e.payload_json, '$.basis.submission_id') AS submission_id
           FROM tasks t JOIN events e ON e.seq = t.created_seq WHERE t.id = ?`,
        taskId,
      )
      return row?.task ? { task: row.task, submission_id: row.submission_id } : null
    },
    open: (taskId) =>
      q.all<{ id: string; role: string }>(
        `SELECT t.id, t.assignee AS role FROM events c JOIN tasks t ON t.id = c.task_id
          WHERE ${OF_TASK} AND t.status NOT IN (${TERMINAL_STATUSES.map((s) => `'${s}'`).join(', ')})
          ORDER BY c.seq`,
        taskId,
      ),
    opened: (taskId, submissionId, role) =>
      reviewsOf(taskId, submissionId).some((r) => r.role === role),
    checked(created, taskId, submissionId, ending) {
      const norms = reviewedNorms(created)
      if (norms.length === 0) return []
      const reviews = new Map(
        reviewsOf(taskId, submissionId).map((r) => [
          r.role,
          { id: r.id, end: r.id === ending?.review ? ending.end : endOf(r.id, r.status) },
        ]),
      )
      const by = q.get<{ submitted_by: string }>(
        'SELECT submitted_by FROM task_submissions WHERE task_id = ? AND submission_id = ?',
        taskId,
        submissionId,
      )?.submitted_by
      const nth = new Map<string, number>()
      return norms.map(({ pin, role }): CheckedNorm => {
        const n = (nth.get(role) ?? 0) + 1
        nth.set(role, n)
        const review = reviews.get(role)
        const base = { id: pin.id, role, review: review?.id ?? null }
        if (review === undefined) {
          const why =
            by !== undefined && parseRoleActor(by) === role
              ? '交结果的就是它自己'
              : '交结果的时候它不在，或者接不了'
          return { ...base, verdict: 'unknown', why, external: false }
        }
        return review.end === null
          ? { ...base, verdict: 'pending', why: null, external: false }
          : { ...base, ...verdictOf(review.end, n) }
      })
    },
  }
}
