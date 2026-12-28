import { DELIVERABLE_TITLE_MAX } from '../deliverables/schema.ts'
import type { DeliverableFieldSpec, DeliverableSpec } from '../deliverables/types.ts'
import { deliverableVersion, withDeliverableDefaults } from '../deliverables/version.ts'
import { fitGraphemes } from '../kb/text.ts'
import { BRIEF_HELP_MAX_BYTES, fitString } from '../principals/brief.ts'
import { oneOf } from './check.ts'
import {
  FLOW_LINE_MAX,
  FLOW_LIST_MAX,
  type FlowGive,
  type FlowWorkStep,
  giveName,
  giveOptional,
} from './schema.ts'
import type { StepDeliverable } from './types.ts'

/** 由 `gives` 生成约定（add-flows D2）。只有"必填都填了"一条检查，所以交的那一刻就判完。 */

/**
 * 决定退不退回的那一项怎么选，步骤名里不用写。可选值多于两个时说不清哪个算通过，只写退回的那个；
 * 可选值太长、两半在说明里放不下时也是，留下的那半不会断在半句上。
 */
function choiceHelp(name: string, options: readonly string[], back: FlowWorkStep['back']): string {
  if (!back) return ''
  const [key, fix] = oneOf(back.when)
  if (key !== name) return ''
  const redo = `选 ${fix} 会退回上一步重做`
  const [pass, ...more] = options.filter((o) => o !== fix)
  if (pass === undefined || more.length > 0) return redo
  const both = `${redo}，没有必须改的选 ${pass}`
  return fitString(both, BRIEF_HELP_MAX_BYTES).truncated ? redo : both
}

function field(key: string, give: FlowGive, back: FlowWorkStep['back']): DeliverableFieldSpec {
  const name = giveName(key)
  const base = { name, label: name, help: '' }
  if (Array.isArray(give))
    return { ...base, help: choiceHelp(name, give, back), type: 'choice', options: give }
  if (give === 'doc') return { ...base, type: 'doc' }
  if (give === 'line') return { ...base, type: 'text', max_length: FLOW_LINE_MAX }
  return { ...base, help: '一行一条', type: 'text', max_length: FLOW_LIST_MAX }
}

export const stepDeliverable: StepDeliverable = (flowId, step) => {
  const required = Object.keys(step.gives)
    .filter((key) => !giveOptional(key))
    .map(giveName)
  const spec: DeliverableSpec = withDeliverableDefaults({
    // 第一个字就叠得放不下时一个字也留不下，用步骤标识。
    title: fitGraphemes(step.goal.trim(), (s) => s.length <= DELIVERABLE_TITLE_MAX).text || step.id,
    description: '',
    fields: Object.entries(step.gives).map(([key, give]) => field(key, give, step.back)),
    checks: [{ checker: 'required_fields', params: { fields: required } }],
    observation: null,
  } as DeliverableSpec)
  return { name: `flow-${flowId}-${step.id}`, version: deliverableVersion(spec), spec }
}
