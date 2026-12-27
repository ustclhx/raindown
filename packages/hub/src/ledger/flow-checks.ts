import {
  DOC_FIELD_MAX_BYTES,
  type EventPayload,
  FLOW_EVENT_WRITERS,
  type FlowDefinition,
  type FlowInput,
  type FlowMissing,
  fail,
  isFlowEventType,
  isOwnerStep,
  type LedgerEventDraft,
  placeOfStep,
  type Result,
  type SqlValue,
  samePause,
  TERMINAL_STATUSES,
} from '@raindown/core'
import type { FlowRunRow } from '../flows/types.ts'
import { definitionOf, findRun, runSeq } from './flow.ts'

/**
 * 工作流运行的账本核对（add-flows 3.1、3.3），`store.ts` 已经接好。写入与重放共用：只看此前的事实和事件自己的时间，
 * 不读文件、当前配置和时钟；`bound` 是序号上界，按事件表核对时只看它之前的。
 */
export interface FlowChecks {
  structure(draft: LedgerEventDraft, ts: string, bound: number): Result<never> | null
}
type Failure = Result<never> | null
/** 五种工作流事件里的位置：哪一步、第几个；没有的不核。 */
interface At {
  step: string
  seat?: number
}

const invalid = (message: string) => fail('failure', 'invalid_event', message)
const noStep = () => invalid('这次运行的定义里没有这一步或这个位置')

/** 有这一步、是交给 bot 做的；写了位置的，那一步有这么多位置。 */
function workProblem(def: FlowDefinition, at: At): Failure {
  const step = def.steps.find((s) => s.id === at.step)
  if (step === undefined || isOwnerStep(step)) return noStep()
  return at.seat !== undefined && at.seat > (placeOfStep(def, step)?.who.length ?? 0)
    ? noStep()
    : null
}

/** 决定指的那一步对得上这种决定。 */
function decisionAt(def: FlowDefinition, p: EventPayload<'flow.decided'>): Failure {
  switch (p.op) {
    case 'seen': {
      const step = def.steps.find((s) => s.id === p.step)
      return step !== undefined && isOwnerStep(step) ? null : noStep()
    }
    case 'more_time':
    case 'stop':
      return null
    default:
      return workProblem(def, p)
  }
}

function pauseAt(def: FlowDefinition, p: EventPayload<'flow.paused'>): Failure {
  switch (p.reason) {
    case 'deadline':
      return null
    // 份数不够写的是要汇合的那一步，可以是使用者来看的一步。
    case 'not_enough':
      return def.steps.some((s) => s.id === p.step) ? null : noStep()
    default:
      return workProblem(def, p)
  }
}

export function createFlowChecks(q: {
  get: <T>(sql: string, ...params: SqlValue[]) => T | undefined
  all: <T>(sql: string, ...params: SqlValue[]) => T[]
}): FlowChecks {
  /** 在这个项目里、还没结束的那次运行。 */
  const running = (run_id: string, workspace: string | undefined): Result<FlowRunRow> => {
    const run = findRun(q, run_id)
    if (run === null || run.workspace !== workspace) return invalid('这个项目里没有这次运行')
    return run.state === 'running' ? { ok: true, data: run } : invalid('这次运行已经结束了')
  }

  function flowEvent(draft: LedgerEventDraft, bound: number): Failure {
    if (!isFlowEventType(draft.type)) return null
    const writer = FLOW_EVENT_WRITERS[draft.type]
    if (draft.actor !== writer)
      return fail(
        'failure',
        'actor_mismatch',
        `${draft.type} 只接受 ${writer} 写入（实际为 ${draft.actor}）`,
        { type: draft.type, actor: draft.actor },
      )
    if (draft.type === 'flow.started') {
      const { run_id, key } = draft.payload
      if (findRun(q, run_id) !== null) return invalid('这个运行标识已经用过')
      const again = q.get(
        `SELECT 1 FROM flow_runs r JOIN events e ON e.seq = r.started_seq
          WHERE r.workspace = ? AND json_extract(e.payload_json, '$.key') = ?`,
        draft.workspace ?? null,
        key,
      )
      return again === undefined ? null : invalid('这个项目里同一个重发号已经开跑过一次')
    }
    if (
      draft.type !== 'flow.decided' &&
      draft.type !== 'flow.paused' &&
      draft.type !== 'flow.pause_cleared' &&
      draft.type !== 'flow.ended'
    )
      return null
    const found = running(draft.payload.run_id, draft.workspace)
    if (!found.ok) return found
    const run = found.data
    switch (draft.type) {
      case 'flow.decided':
        if (draft.payload.seen !== runSeq(q, run.run_id, bound))
          return fail('failure', 'flow_run_changed', '这次运行有了新的变化，请看过最新的情况再点')
        return decisionAt(definitionOf(q, run), draft.payload)
      case 'flow.paused':
      case 'flow.pause_cleared': {
        const pause = draft.payload
        const noted = run.pauses.some((p) => samePause(p, pause))
        if (draft.type === 'flow.pause_cleared')
          return noted ? null : invalid('这个停因没有记过，或者已经清掉了')
        if (noted) return invalid('这个停因记过了，还没清掉')
        return pauseAt(definitionOf(q, run), pause)
      }
      case 'flow.ended':
        // 取消和结束同一批写，取消在前（D11）：结束以后不能还有人在做。
        return q.get(
          `SELECT 1 FROM tasks WHERE flow_run = ? AND status NOT IN (${TERMINAL_STATUSES.map((s) => `'${s}'`).join(', ')})`,
          run.run_id,
        ) === undefined
          ? null
          : invalid('这次运行还有没结束的任务，要先取消才能结束')
    }
  }

  /**
   * 看的上游都是这次运行里的：那张任务就是那个位置的，那份结果是它交的，此刻没被退回、没作废；缺的位置在定义里。
   * 因别的步骤重做而不算数的，由推进按先后判，这里不管。
   */
  function upstream(
    run: FlowRunRow,
    def: FlowDefinition,
    inputs: readonly FlowInput[],
    missing: readonly FlowMissing[],
  ): Failure {
    for (const i of inputs) {
      const hit = q.get(
        `SELECT 1 FROM tasks t JOIN events e ON e.seq = t.created_seq
           JOIN task_submissions s ON s.task_id = t.id
          WHERE t.id = ? AND t.flow_run = ? AND s.submission_id = ?
            AND s.state NOT IN ('returned', 'void')
            AND json_extract(e.payload_json, '$.basis.step') = ?
            AND json_extract(e.payload_json, '$.basis.seat') = ?`,
        i.task_id,
        run.run_id,
        i.submission_id,
        i.step,
        i.seat,
      )
      if (hit === undefined) return invalid('写的上游不是这次运行里的那一份，或者已经退回、作废')
    }
    for (const m of missing) {
      const problem = workProblem(def, m)
      if (problem !== null) return problem
    }
    return null
  }

  function taskEvent(draft: LedgerEventDraft): Failure {
    switch (draft.type) {
      case 'task.created': {
        const basis = draft.payload.basis
        if (basis?.kind !== 'flow') return null
        const found = running(basis.run_id, draft.workspace)
        if (!found.ok) return found
        // 待领时只有指派的人看得见；全是只读的活（D2）。
        if (draft.payload.contract.assignee === undefined)
          return invalid('工作流的任务必须写明指给哪个角色')
        if (draft.payload.readonly !== true) return invalid('工作流的任务必须是只读的')
        const def = definitionOf(q, found.data)
        return workProblem(def, basis) ?? upstream(found.data, def, basis.inputs, basis.missing)
      }
      case 'task.requeued': {
        const p = draft.payload
        const run_id = flowRunOf(draft.task_id)
        // 不是工作流的任务用这两种原因，由来源的核对拒绝。
        if (run_id === null) return null
        const found = running(run_id, draft.workspace)
        if (!found.ok) return found
        return upstream(found.data, definitionOf(q, found.data), p.inputs ?? [], p.missing ?? [])
      }
      case 'task.handed_off':
        return draft.payload.mode === 'release' && flowRunOf(draft.task_id) !== null
          ? invalid('工作流的任务只能转给另一个角色，不能放回待领')
          : null
      // 使用者只在运行页退回，走重做；按任务退回的不会让后面的作废。
      case 'task.returned':
        return flowRunOf(draft.task_id) === null ? null : invalid('工作流的任务只能在运行页退回')
      case 'task.submitted': {
        const p = draft.payload
        if (p.model !== undefined && flowRunOf(draft.task_id) === null)
          return invalid('只有工作流的任务能写用的模型')
        for (const f of p.fields) {
          const bytes = f.type === 'doc' ? Buffer.byteLength(f.doc, 'utf8') : 0
          if (bytes > DOC_FIELD_MAX_BYTES)
            return invalid(`长文不能超过 ${DOC_FIELD_MAX_BYTES} 字节（现在 ${bytes} 字节）`)
        }
        return null
      }
      default:
        return null
    }
  }
  const flowRunOf = (taskId: string | undefined): string | null =>
    q.get<{ flow_run: string | null }>('SELECT flow_run FROM tasks WHERE id = ?', taskId ?? null)
      ?.flow_run ?? null

  return { structure: (draft, _ts, bound) => flowEvent(draft, bound) ?? taskEvent(draft) }
}
