import {
  type AwaitPickup,
  checkAssignee,
  clipText,
  DECISION_TEXT_MAX,
  type DeliverableSpec,
  deliverableVersion,
  deriveProvenance,
  type EventPayload,
  fail,
  hideSecrets,
  type NormalizedField,
  type NormVerdict,
  type PinnedDeliverable,
  type Principal,
  parseRoleActor,
  type RegisteredSecrets,
  type Result,
  type TaskView,
  USER_ACTOR,
  withDeliverableDefaults,
} from '@raindown/core'
import {
  type CheckedNorm,
  type NormPin,
  REVIEW_CHOICES,
  type ReviewEnd,
  reviewedNorms,
  reviewFields,
} from '../ledger/norm-reviews.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { awaitPickupFallback, awaitPickupOf } from './await-pickup.ts'
import { basisTaskCreated } from './hub-task.ts'
import { permitRoleOf } from './service.ts'

/**
 * 规范复核（add-playbook-pages P7）：结果单入账的同一批里给每个复核角色开一张任务；它结束的同一批里，
 * 全部都结束了就判一次，写下原任务的完成或退回；原任务不等验收了，没结束的同批收掉。
 *
 * 这里只生成事件，读和写之间不等待，由调用方写在同一批里。角色文件用 `roleNow` 同步现读。
 */
export type RoleNow = (id: string) => Result<Principal>
/** 没给读角色文件的办法时：等它来取的时长用缺省值。 */
export const NO_ROLE_FILES: RoleNow = (id) => fail('failure', 'not_found', `读不到角色 ${id}`)

export const NORM_REVIEW_DELIVERABLE = 'norm-review'
const REASON_MAX = 200
const LABEL_MAX = 60

/** 一条规范两项：选哪一个，和一句理由，都必填。 */
export function reviewDeliverable(pins: readonly NormPin[]): PinnedDeliverable {
  const fields = pins.flatMap((pin, i) => {
    const names = reviewFields(i + 1)
    const which = `第 ${i + 1} 条 ${pin.id.slice('norms/'.length)}`
    return [
      {
        name: names.result,
        label: clipText(which, LABEL_MAX),
        help: `核 ${pin.id}`,
        type: 'choice' as const,
        options: [...REVIEW_CHOICES],
      },
      {
        name: names.reason,
        label: `第 ${i + 1} 条的理由`,
        help: '一句话',
        type: 'text' as const,
        max_length: REASON_MAX,
      },
    ]
  })
  const spec = withDeliverableDefaults({
    title: '核规范',
    description: '',
    fields,
    checks: [{ checker: 'required_fields', params: { fields: fields.map((f) => f.name) } }],
    observation: null,
  } as DeliverableSpec)
  return { name: NORM_REVIEW_DELIVERABLE, version: deliverableVersion(spec), spec }
}

// ---------- 开复核 ----------

const CONTEXT_ITEM = 500
/** 上下文最多 20 项，留出开头两项和最后一句。 */
const CONTEXT_PARTS = 17

const shownValue = (f: NormalizedField): string => {
  switch (f.type) {
    case 'text':
      return f.text
    case 'choice':
      return f.choice
    case 'number':
      return String(f.number)
    case 'evidence':
      return f.refs.map((r) => r.ref).join('\n')
    case 'doc':
      return f.doc
  }
}

/** 被核的内容切成几段放进上下文：只给经手人看的任务，复核的角色读不到原任务。 */
function sheetContext(task: TaskView, sheet: Sheet, hide: (text: string) => string): string[] {
  const labels = new Map(task.deliverable?.spec.fields.map((f) => [f.name, f.label]))
  const text = hide(
    [
      `任务要求：${task.contract.goal}`,
      `交上来的摘要：${sheet.summary}`,
      ...sheet.fields.map((f) => `${labels.get(f.name) ?? f.name}：${shownValue(f)}`),
    ].join('\n'),
  )
  const chars = [...text]
  const parts: string[] = []
  // 按 UTF-16 的长度切：上下文每一项的上限是这样数的。
  for (let part = ''; chars.length > 0; ) {
    while (chars.length > 0 && part.length + (chars[0] as string).length <= CONTEXT_ITEM)
      part += chars.shift()
    parts.push(part)
    part = ''
  }
  return [
    `task:${task.id}`,
    `要核的是任务 ${task.id} 的结果单 ${sheet.submission_id}，内容在下面`,
    ...parts.slice(0, CONTEXT_PARTS),
    ...(parts.length > CONTEXT_PARTS
      ? ['后面还有，放不下了。看得到原任务就用 task_show 接着看，看不到又核不出来的选“核不了”']
      : []),
  ]
}

interface Sheet {
  submission_id: string
  submitted_by: string
  summary: string
  fields: readonly NormalizedField[]
  /** 交的人能读外部内容，或任务已带外部标记。 */
  external: boolean
}

const GOAL_SHOWN = 60
const reviewGoal = (task: TaskView) => {
  const [line = ''] = (task.contract.title ?? task.contract.goal).trim().split('\n')
  const first = [...line]
  const about =
    first.length > GOAL_SHOWN ? `${first.slice(0, GOAL_SHOWN).join('')}…` : first.join('')
  return `核一份结果有没有做到规范：${about}\n只核这张任务带的几条规范，每条选“做到了”“没做到”或“核不了”，写一句理由。不用改结果，选“没做到”的会连理由一起退给做的人。`
}

/**
 * 结果单入账时要开的复核，和每条规范此刻的样子。角色不在、接不了、就是做的人的不开，那几条算没核成。
 */
export function openReviews(o: {
  task: TaskView
  created: EventPayload<'task.created'>
  sheet: Sheet
  roleNow: RoleNow
  newTaskId: () => string
  policyVersion: () => string
  registeredSecrets: RegisteredSecrets
}): { drafts: EventInput[]; verdicts: NormVerdict[] } {
  const { task, sheet } = o
  const norms = reviewedNorms(o.created)
  const { knowledge } = o.created
  if (norms.length === 0 || knowledge?.state !== 'ok') return { drafts: [], verdicts: [] }
  const drafts: EventInput[] = []
  const opened = new Set<string>()
  const basis = {
    kind: 'norm_review' as const,
    task: task.id,
    submission_id: sheet.submission_id,
  }
  for (const id of new Set(norms.map((n) => n.role))) {
    const role = o.roleNow(id)
    if (!role.ok) continue
    const refused = checkAssignee(permitRoleOf(role.data), {
      workspace: task.workspace,
      readonly: true,
      external: sheet.external,
      trial: null,
      review_submitter: sheet.submitted_by,
      pages: [],
    })
    if (refused !== null) continue
    const pins = norms.filter((n) => n.role === id).map((n) => n.pin)
    const wait = awaitPickupOf(role.data, { basis })
    const provenance = deriveProvenance({
      target: 'review_task',
      reviewed: { task: task.id, task_external: sheet.external, submission_external: false },
    })
    drafts.push(
      basisTaskCreated(o.newTaskId(), {
        workspace: task.workspace,
        goal: reviewGoal(task),
        context: sheetContext(task, sheet, (text) => hideSecrets(text, o.registeredSecrets)),
        deliverable: reviewDeliverable(pins),
        role: id,
        policyVersion: o.policyVersion(),
        knowledge: {
          state: 'ok',
          commit: knowledge.commit,
          norms: pins,
          norms_omitted: 0,
          skills: [],
        },
        wakePlan: { role: wait.role, pickup_minutes: wait.minutes },
        basis,
        ...(provenance === undefined ? {} : { provenance }),
      }),
    )
    opened.add(id)
  }
  return { drafts, verdicts: norms.map((n) => (opened.has(n.role) ? 'pending' : 'unknown')) }
}

// ---------- 结束与处置 ----------

export type ReviewLedger = Pick<
  LedgerStore,
  | 'getTask'
  | 'pendingSubmission'
  | 'submissionSettlement'
  | 'taskObservation'
  | 'normReviewTarget'
  | 'openNormReviews'
>

const EXTERNAL_WHY = '核的人能读外部内容，理由没有转过来，要问使用者'
/** 没做到的那几条，写给做的人看。 */
function returnReason(norms: readonly CheckedNorm[], external: boolean): string {
  const lines = norms
    .filter((n) => n.verdict === 'unmet')
    .map((n) => `- ${n.id}（${n.role} 核的）：${n.external && !external ? EXTERNAL_WHY : n.why}`)
  return clipText(`有规范没做到，改好再交一版：\n${lines.join('\n')}`, DECISION_TEXT_MAX)
}

/** 退回以后等谁来取；使用者自己做的不用等。 */
function awaitingOf(task: TaskView, roleNow: RoleNow): { await_pickup?: AwaitPickup } {
  const holder = parseRoleActor(task.claim?.claimant ?? USER_ACTOR)
  if (holder === null) return {}
  const role = roleNow(holder)
  return {
    await_pickup: role.ok ? awaitPickupOf(role.data, task) : awaitPickupFallback(holder, task),
  }
}

/**
 * 这张复核这样结束之后，原任务要同批写什么：还有没结束的、要等使用者或等取证的都不写。不是复核任务时没有。
 */
export function afterReview(
  ledger: ReviewLedger,
  roleNow: RoleNow,
  review: string,
  end: ReviewEnd,
): EventInput[] {
  const target = ledger.normReviewTarget(review)
  if (target === null) return []
  const { task: id, submission_id } = target
  const task = ledger.getTask(id)
  if (task === null || ledger.pendingSubmission(id)?.submission_id !== submission_id) return []
  const settle = ledger.submissionSettlement(id, submission_id, { review, end })
  const base = { task_id: id, workspace: task.workspace }
  if (settle?.outcome === 'auto') {
    const attempt = settle.evidence_attempt
    return [
      {
        ...base,
        type: 'task.auto_accepted',
        payload: {
          submission_id,
          ...(attempt === undefined ? {} : { evidence_attempt: attempt }),
        },
      },
    ]
  }
  if (settle?.outcome !== 'return') return []
  const external = ledger.taskObservation(id)?.external != null
  return [
    {
      ...base,
      type: 'task.returned',
      payload: {
        submission_id,
        reason: returnReason(settle.norms ?? [], external),
        ...awaitingOf(task, roleNow),
      },
    },
  ]
}

/** 到时间没人来领、领取到期的复核：同一批里取消，再看原任务。不是复核任务时没有。 */
export function lapseReview(
  ledger: ReviewLedger,
  roleNow: RoleNow,
  review: Pick<TaskView, 'id' | 'workspace'>,
  how: 'expired' | 'overdue',
): EventInput[] {
  if (ledger.normReviewTarget(review.id) === null) return []
  return [
    {
      task_id: review.id,
      workspace: review.workspace,
      type: 'task.cancelled',
      payload: {
        reason: how === 'expired' ? '领了没按时交，交给使用者看' : '到时间没人来领，交给使用者看',
      },
    },
    ...afterReview(ledger, roleNow, review.id, { how }),
  ]
}

/** 原任务不等验收了：它没结束的复核同批取消。 */
export const dropReviews = (
  ledger: Pick<LedgerStore, 'openNormReviews'>,
  task: Pick<TaskView, 'id' | 'workspace'>,
): EventInput[] =>
  ledger.openNormReviews(task.id).map((review) => ({
    task_id: review.id,
    workspace: task.workspace,
    type: 'task.cancelled',
    payload: { reason: '原任务已经处理了，这份不用再核' },
  }))
