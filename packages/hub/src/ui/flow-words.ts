import type { TaskView } from '@raindown/core'
import type { FlowService, RunStatus } from '../flows/types.ts'
import { projectHref } from './project-names.ts'

/** 工作流几页共用的地址和叫法（add-flows D12）。 */

/** 新建页不放在标识那一段：工作流的标识可以就叫 `new`。 */
export const flowNewHref = (workspace: string) => `${projectHref(workspace)}/new-flow`
export const flowHref = (workspace: string, id: string) =>
  `${projectHref(workspace)}/flows/${encodeURIComponent(id)}`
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

/** 运行的状态 → `StatusBadge` 的名字。 */
export const RUN_BADGE = {
  running: 'doing',
  paused: 'paused',
  your_turn: 'waiting',
  done: 'done',
  stopped: 'halted',
} as const satisfies Record<RunStatus, string>

/** 一张任务属于哪次运行、哪一步。 */
export interface TaskRun {
  href: string
  /** 工作流的名字和这一步做什么；此刻读不到那次运行时是 null，只给链接。 */
  about: { name: string; step: string } | null
}

/** 普通任务、工作流没接上时返回 null。`seen` 给一次要看很多张的（看板），同一次运行只读一遍。 */
export function runOfTask(
  flows: Pick<FlowService, 'run'> | undefined,
  task: Pick<TaskView, 'basis'>,
  seen = new Map<string, ReturnType<FlowService['run']>>(),
): TaskRun | null {
  const from = task.basis
  if (flows === undefined || from === undefined || !('run_id' in from)) return null
  const run = seen.get(from.run_id) ?? flows.run(from.run_id)
  seen.set(from.run_id, run)
  const step = run.ok ? run.data.rows.flat().find((s) => s.id === from.step) : undefined
  return {
    href: runHref(from.run_id),
    about: run.ok && step ? { name: run.data.name, step: step.goal } : null,
  }
}
