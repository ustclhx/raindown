import type { RunVerdict, TaskView } from '@raindown/core'
import type { Status } from '@raindown/ui'
import type {
  FlowService,
  RunSeatView,
  RunStatus,
  RunStepView,
  RunSummary,
  RunView,
} from '../flows/types.ts'

/** 工作流几页共用的地址和叫法（add-flows D12）。 */

export const runHref = (runId: string) => `/ui/runs/${encodeURIComponent(runId)}`

/** 要交的每一项在页面上叫什么：两个模板里的写成中文，自己写的文件照它写的名字。 */
const FIELD_TEXT: Readonly<Record<string, string>> = {
  plan: '方案',
  result: '结果',
  unsure: '拿不准的',
  choices: '取舍',
  verdict: '结论',
  must: '必须改的',
}
const CHOICE_TEXT: Readonly<Record<string, string>> = { ok: '可以用', fix: '要改' }
const own = (table: Readonly<Record<string, string>>, key: string) =>
  Object.hasOwn(table, key) ? (table[key] as string) : key
export const fieldText = (name: string): string => own(FIELD_TEXT, name)
/** 结论这类从几个里选一个的；别的字段原样。 */
export const fieldValue = (name: string, text: string): string =>
  name === 'verdict' ? own(CHOICE_TEXT, text) : text

/** 一段话的第一行，太长截短；用在标题和列表里。 */
export const headline = (text: string, max = 60): string => {
  const chars = [...(text.trim().split('\n')[0] ?? '').trim()]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

const RUN_BADGE = {
  running: 'doing',
  paused: 'paused',
  your_turn: 'waiting',
  done: 'finished',
  stopped: 'halted',
} as const satisfies Record<RunStatus, Status>
const VERDICT_BADGE = {
  as_expected: 'as_expected',
  differs: 'differs',
  no_expectation: 'finished',
  no_result: 'no_result',
} as const satisfies Record<RunVerdict, Status>
/** 一次运行写成哪个状态：走完的写结果和预期比得怎样，列表、页头、图的终点都用它。 */
export const runBadge = (run: Pick<RunSummary, 'status' | 'verdict'>): Status =>
  run.verdict === null ? RUN_BADGE[run.status] : VERDICT_BADGE[run.verdict]

/** 一格的状态：图上和下面的列表用同一份。 */
const SEAT_BADGE: Record<RunSeatView['state'], { status: Status; detail?: string }> = {
  waiting: { status: 'not_yet' },
  open: { status: 'todo' },
  working: { status: 'doing' },
  asking: { status: 'waiting', detail: '在问你' },
  answered: { status: 'doing', detail: '你答了，等它接着做' },
  expired: { status: 'stuck', detail: '到时间还没交' },
  submitted: { status: 'handed_in' },
  failed: { status: 'failed' },
  absent: { status: 'absent' },
}
/** 停掉以后，没做完的不再写"还没轮到"。 */
export const seatBadge = (run: Pick<RunView, 'status'>, seat: RunSeatView) =>
  run.status === 'stopped' && seat.state === 'waiting'
    ? ({ status: 'cancelled' } as const)
    : SEAT_BADGE[seat.state]

/** 本人看的一步：图上和下面的列表用同一份。 */
export const ownerBadge = (
  run: Pick<RunView, 'status'>,
  step: Pick<RunStepView, 'state'>,
): { status: Status } => ({
  status:
    step.state === 'owner_turn'
      ? 'waiting'
      : step.state === 'done'
        ? 'done'
        : run.status === 'stopped'
          ? 'cancelled'
          : 'not_yet',
})

/** 一张任务属于哪次运行、哪一步。 */
export interface TaskRun {
  href: string
  /** 工作流的名字和这一步做什么；此刻读不到那次运行时是 null，只给链接。 */
  about: { name: string; step: string } | null
}

/** 普通任务、工作流没接上时返回 null。 */
export function runOfTask(
  flows: Pick<FlowService, 'stepOf'> | undefined,
  task: Pick<TaskView, 'basis'>,
): TaskRun | null {
  const from = task.basis
  if (flows === undefined || from === undefined || !('run_id' in from)) return null
  const at = flows.stepOf(from.run_id, from.step)
  return {
    href: runHref(from.run_id),
    about: at === null ? null : { name: at.name, step: at.goal },
  }
}
