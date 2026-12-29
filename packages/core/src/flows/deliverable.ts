import {
  BRIEF_HELP_MAX_BYTES,
  DELIVERABLE_HELP_MAX,
  DELIVERABLE_TITLE_MAX,
} from '../deliverables/schema.ts'
import type { DeliverableSpec, PinnedDeliverable } from '../deliverables/types.ts'
import { deliverableVersion, withDeliverableDefaults } from '../deliverables/version.ts'
import { fitGraphemes, jsonBytes } from '../kb/text.ts'
import { oneOf } from './check.ts'
import type { FlowWorkStep } from './schema.ts'
import type { StepGive } from './steps.ts'

/** 由一步的 `gives` 编出交付约定（add-playbook-flows F2）。只有"必填都填了"一条检查，所以交的那一刻就判完。 */

/** "必填都填了"这一条检查。 */
export const requiredCheck = (gives: readonly StepGive[]) => ({
  checker: 'required_fields',
  params: { fields: gives.filter((g) => g.required).map((g) => g.name) },
})

/** 约定的标题：照字数截短；第一个字就叠得放不下时用 `otherwise`。 */
export const specTitle = (text: string, otherwise: string): string =>
  fitGraphemes(text.trim(), (s) => s.length <= DELIVERABLE_TITLE_MAX).text.trim() || otherwise

/**
 * 决定退不退回的那一项怎么选，由程序写在前面，页里不用写。可选值太长、两半在说明里放不下时只写退回的那半，
 * 不会断在半句上；自己写的提示接在后面，放不下就省掉。
 */
function helpOf(give: StepGive, back: FlowWorkStep['back']): string {
  if (!back || give.type !== 'choice') return give.help
  const [key, fix] = oneOf(back.when)
  if (key !== give.name) return give.help
  const redo = `选 ${fix} 会退回上一步重做`
  const pass = give.options.find((o) => o !== fix)
  const both = `${redo}，没有必须改的选 ${pass}`
  const fits = (s: string) =>
    s.length <= DELIVERABLE_HELP_MAX && jsonBytes(s) <= BRIEF_HELP_MAX_BYTES
  const own = give.help === '' ? both : `${both}。${give.help}`
  return fits(own) ? own : fits(both) ? both : redo
}

export function stepDeliverable(
  step: Pick<FlowWorkStep, 'id' | 'goal' | 'kind' | 'gives' | 'back'>,
): PinnedDeliverable {
  const spec: DeliverableSpec = withDeliverableDefaults({
    title: specTitle(step.goal, step.id),
    description: '',
    fields: step.gives.map((give) => {
      const { required: _required, ...field } = give
      return { ...field, help: helpOf(give, step.back) }
    }),
    checks: [requiredCheck(step.gives)],
    observation: null,
  } as DeliverableSpec)
  return { name: step.kind, version: deliverableVersion(spec), spec }
}
