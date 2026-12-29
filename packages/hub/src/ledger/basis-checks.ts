import {
  canonicalJson,
  type EventPayload,
  fail,
  type LedgerEventDraft,
  parseRoleActor,
  type Result,
  roleActor,
  type SqlValue,
  type TaskBasis,
  USER_ACTOR,
} from '@raindown/core'
import { type NormReviews, reviewedNorms } from './norm-reviews.ts'

/**
 * 任务来源与工作流重做、换人的账本核对（add-task-sharing-rules D1、D6）。写入与重放共用：只看投影和
 * `bound` 之前的事件，不读角色文件、配置和时钟。同一批里排在前面的事件已经进了投影，所以也算数。
 */
export interface BasisChecks {
  /** `task.created` 的来源：由头只有一个、写入者对得上、工作流的轮次和位置接得上。 */
  created(draft: Extract<LedgerEventDraft, { type: 'task.created' }>, bound: number): Failure
  /** 工作流的任务（按投影里的运行标识认）。 */
  isFlowTask(taskId: string): boolean
  /** 工作流任务的重新排队：只有重做和换人两种原因，别的任务用不了这两种。状态机已经核过出发状态。 */
  requeued(taskId: string, p: EventPayload<'task.requeued'>, actor: string, bound: number): Failure
  /** 工作流任务的领取人必须是角色，规范复核的必须是指定的那个（领取、接管共用）。 */
  claimant(taskId: string, claimant: string): Failure
  /** 规范复核换不了人；别的任务为 null。 */
  handedOff(taskId: string): Failure
}
type Failure = Result<never> | null
type FlowBasis = Extract<TaskBasis, { kind: 'flow' }>
type Place = Pick<FlowBasis, 'run_id' | 'step' | 'seat'>

const invalid = (message: string) => fail('failure', 'invalid_event', message)
const wrongWriter = (what: string, want: string, actor: string) =>
  fail('failure', 'actor_mismatch', `${what} 只接受 ${want} 写入（实际为 ${actor}）`, { actor })

/** 两种由中枢写的重新排队（D6）。 */
const isFlowRequeue = (reason: EventPayload<'task.requeued'>['reason']) =>
  reason === 'flow_rework' || reason === 'flow_backup'

/** 来源写的是谁起的，写入者就必须是谁（D7 的表）。 */
function writerProblem(basis: TaskBasis, assignee: string | undefined, actor: string): Failure {
  const role = parseRoleActor(actor)
  switch (basis.kind) {
    case 'relayed':
      return role === basis.entry
        ? null
        : wrongWriter('别处交代的任务', roleActor(basis.entry), actor)
    case 'flow':
      return actor === 'hub' ? null : wrongWriter('工作流的任务', 'hub', actor)
    case 'norm_review':
      return actor === 'hub' ? null : wrongWriter('规范复核', 'hub', actor)
    case 'chat':
      if (basis.via === 'owner')
        return actor === USER_ACTOR ? null : wrongWriter('本人转成的任务', USER_ACTOR, actor)
      if (basis.via === 'self')
        return role !== null && role === assignee
          ? null
          : wrongWriter('bot 给自己起的任务', '指派的那个角色', actor)
      // 可以指给它自己：接下以后到自己平台上转交（add-conversation D8）。
      return role !== null ? null : wrongWriter('总入口派的任务', '某个角色', actor)
  }
}

export function createBasisChecks(q: {
  get: <T>(sql: string, ...params: SqlValue[]) => T | undefined
  all: <T>(sql: string, ...params: SqlValue[]) => T[]
  reviews: NormReviews
}): BasisChecks {
  /** 这个位置建过的任务，新的在前；以及用过的最大轮次（没有为 0），查历史事件，不看投影里此刻的。 */
  const placeOf = (at: Place, bound: number) => {
    const tasks = q.all<{ id: string; status: string; round: number }>(
      `SELECT t.id, t.status, json_extract(e.payload_json, '$.basis.round') AS round
         FROM tasks t JOIN events e ON e.seq = t.created_seq
        WHERE t.flow_run = ? AND json_extract(e.payload_json, '$.basis.step') = ?
          AND json_extract(e.payload_json, '$.basis.seat') = ?
        ORDER BY t.created_seq DESC`,
      at.run_id,
      at.step,
      at.seat,
    )
    const reworked =
      q.get<{ round: number | null }>(
        `SELECT MAX(json_extract(payload_json, '$.round')) AS round FROM events
          WHERE task_id IN (SELECT value FROM json_each(?)) AND seq < ? AND type = 'task.requeued'
            AND json_extract(payload_json, '$.reason') = 'flow_rework'`,
        JSON.stringify(tasks.map((t) => t.id)),
        bound,
      )?.round ?? 0
    return { latest: tasks[0], round: Math.max(0, reworked, ...tasks.map((t) => t.round)) }
  }
  const flowOf = (taskId: string): FlowBasis | null => {
    const row = q.get<{ basis: string }>(
      `SELECT json_extract(e.payload_json, '$.basis') AS basis
         FROM tasks t JOIN events e ON e.seq = t.created_seq
        WHERE t.id = ? AND t.flow_run IS NOT NULL`,
      taskId,
    )
    return row === undefined ? null : (JSON.parse(row.basis) as FlowBasis)
  }
  const isFlowTask = (taskId: string) =>
    q.get('SELECT 1 FROM tasks WHERE id = ? AND flow_run IS NOT NULL', taskId) !== undefined
  const nextRound = (used: number, round: number | undefined): Failure =>
    round === used + 1
      ? null
      : invalid(`这个位置用过的最大轮次是 ${used}，新的一轮必须是 ${used + 1}`)

  /** 规范复核（add-playbook-pages P7）：核的是当前待验收的那份结果，指给规范里写的角色，带的正是要它核的几条。 */
  function reviewProblem(
    p: EventPayload<'task.created'>,
    basis: Extract<TaskBasis, { kind: 'norm_review' }>,
  ): Failure {
    const row = q.get<{
      workspace: string
      external: string | null
      payload_json: string
      submitted_by: string
    }>(
      `SELECT t.workspace, t.external, e.payload_json, s.submitted_by
         FROM tasks t JOIN events e ON e.seq = t.created_seq
         JOIN task_submissions s ON s.task_id = t.id AND s.state = 'pending'
        WHERE t.id = ? AND t.status = 'verifying' AND s.submission_id = ?`,
      basis.task,
      basis.submission_id,
    )
    if (row === undefined) return invalid('规范复核要针对当前待验收的那份结果单')
    if (row.workspace !== p.contract.workspace) return invalid('规范复核要与原任务在同一个项目')
    if (p.readonly !== true) return invalid('规范复核必须是只读的')
    if (row.external !== null && p.provenance === undefined)
      return invalid('原任务带外部标记，规范复核也要带')
    const { assignee } = p.contract
    const wanted = reviewedNorms(JSON.parse(row.payload_json) as EventPayload<'task.created'>)
      .filter((n) => n.role === assignee)
      .map((n) => n.pin)
    if (assignee === undefined || wanted.length === 0)
      return invalid('规范复核要指给原任务的规范里写的角色')
    if (parseRoleActor(row.submitted_by) === assignee)
      return invalid('规范复核不能指给交这份结果的角色自己')
    if (canonicalJson(p.knowledge?.norms) !== canonicalJson(wanted))
      return invalid('规范复核要带、也只带要这个角色核的那几条规范')
    return q.reviews.opened(basis.task, basis.submission_id, assignee)
      ? invalid('同一份结果单、同一个角色只开一张规范复核')
      : null
  }
  /** 规范复核指给谁；别的任务为 null。 */
  const reviewerOf = (taskId: string): string | null =>
    q.reviews.targetOf(taskId) === null
      ? null
      : (q.get<{ assignee: string }>('SELECT assignee FROM tasks WHERE id = ?', taskId)?.assignee ??
        null)

  return {
    created(draft, bound) {
      const p = draft.payload
      const basis = p.basis
      if (basis === undefined) return null
      const c = p.contract
      if (p.automation !== undefined || p.review_of !== undefined || c.trial !== undefined) {
        return invalid('一张任务只有一个由头：来源不能和自动化、审查、试单标记同时出现')
      }
      const writer = writerProblem(basis, c.assignee, draft.actor)
      if (writer !== null) return writer
      if (basis.kind === 'norm_review') return reviewProblem(p, basis)
      if (!('run_id' in basis)) return null
      const place = placeOf(basis, bound)
      const status = place.latest?.status
      if (status !== undefined && status !== 'cancelled' && status !== 'failed') {
        return invalid('这个位置上一张任务还没取消或失败，不能新建')
      }
      return nextRound(place.round, basis.round)
    },
    isFlowTask,
    requeued(taskId, p, actor, bound) {
      if (reviewerOf(taskId) !== null) return invalid('规范复核结束了就是结束了，不能重新排队')
      const flow = flowOf(taskId)
      if (isFlowRequeue(p.reason)) {
        if (actor !== 'hub') return wrongWriter(`原因为 ${p.reason} 的重新排队`, 'hub', actor)
        if (flow === null) return invalid(`${p.reason} 只能用在工作流的任务上`)
        if (
          p.submission_id !== undefined ||
          p.return_reason !== undefined ||
          p.retry_reason !== undefined
        ) {
          return invalid('工作流的重做和换人不带结果单、退回原因和重试原因')
        }
        if (p.assignee == null) return invalid('工作流的重做和换人必须写明指给谁')
      }
      if (p.reason === 'flow_rework') {
        if (p.round === undefined || p.inputs === undefined || p.missing === undefined) {
          return invalid('工作流的重做必须带轮次、看上游哪几份和缺哪几份')
        }
      } else if (p.round !== undefined || p.inputs !== undefined || p.missing !== undefined) {
        return invalid('只有工作流的重做能带轮次和上游')
      }
      if (flow === null) return null
      const place = placeOf(flow, bound)
      if (place.latest?.id !== taskId) return invalid('只能重做或换掉这个位置最新的一张任务')
      if (p.reason === 'flow_rework') return nextRound(place.round, p.round)
      if (p.reason !== 'flow_backup') return invalid('工作流的任务只能因重做或换人重新排队')
      // 换手不改指派，所以"原来的"是最近领取它的那个，不看指派。
      const last = q.get<{ claimant: string }>(
        'SELECT claimant FROM task_claims WHERE task_id = ? ORDER BY claimed_seq DESC LIMIT 1',
        taskId,
      )
      return last?.claimant === roleActor(p.assignee as string)
        ? invalid('换人必须换成另一个角色')
        : null
    },
    claimant(taskId, claimant) {
      const role = parseRoleActor(claimant)
      if (role === null && isFlowTask(taskId)) return invalid('工作流的任务只能由角色领取')
      const reviewer = reviewerOf(taskId)
      return reviewer === null || reviewer === role
        ? null
        : invalid(`规范复核只能由指定的角色 ${reviewer} 领取`)
    },
    handedOff: (taskId) =>
      reviewerOf(taskId) === null ? null : invalid('规范复核只能由指定的角色做，不能换手'),
  }
}
