import type { FlowDefinition } from './schema.ts'
import type { RunFacts, RunState } from './types.ts'

/** 最后结果和是否符合预期（add-playbook-flows F2、F6）。运行页、总管、收件箱、画布都从这里取。 */

export interface FinalResult {
  step: string
  task_id: string
  submission_id: string
  /** 可选值字段各选了哪个。 */
  choices: Record<string, string>
}

/** `result` 那一步此刻有效的提交：退回前的旧稿、作废的不算，使用者说就用这一版的算。没有为 null。 */
export function finalResult(
  run: Pick<RunFacts, 'definition' | 'facts'>,
  state: Pick<RunState, 'steps'>,
): FinalResult | null {
  const { result } = run.definition
  const seat = state.steps.find((s) => s.id === result)?.seats[0]
  if (seat?.state !== 'submitted') return null
  const submission_id = seat.submission_id as string
  const fact = run.facts.find((f) => f.kind === 'submitted' && f.submission_id === submission_id)
  return {
    step: result,
    task_id: seat.task_id as string,
    submission_id,
    choices: fact?.kind === 'submitted' ? fact.choices : {},
  }
}

export const RUN_VERDICTS = ['as_expected', 'differs', 'no_expectation', 'no_result'] as const
/** 符合预期、和预期不同、没写预期、没有结果。 */
export type RunVerdict = (typeof RUN_VERDICTS)[number]

/** 只比交来的选项，不判断内容对不对。 */
export function runVerdict(
  definition: Pick<FlowDefinition, 'expect'>,
  result: Pick<FinalResult, 'choices'> | null,
): RunVerdict {
  if (result === null) return 'no_result'
  const [expected] = Object.entries(definition.expect ?? {})
  if (expected === undefined) return 'no_expectation'
  const [field, value] = expected
  return Object.hasOwn(result.choices, field) && result.choices[field] === value
    ? 'as_expected'
    : 'differs'
}
