import { DELIVERABLE_TITLE_MAX } from '../deliverables/schema.ts'
import type { DeliverableFieldSpec, DeliverableSpec } from '../deliverables/types.ts'
import { deliverableVersion, withDeliverableDefaults } from '../deliverables/version.ts'
import { fitGraphemes } from '../kb/text.ts'
import { FLOW_LINE_MAX, FLOW_LIST_MAX, type FlowGive, giveName, giveOptional } from './schema.ts'
import type { StepDeliverable } from './types.ts'

/** 由 `gives` 生成约定（add-flows D2）。只有"必填都填了"一条检查，所以交的那一刻就判完。 */

function field(key: string, give: FlowGive): DeliverableFieldSpec {
  const name = giveName(key)
  const base = { name, label: name, help: '' }
  if (Array.isArray(give)) return { ...base, type: 'choice', options: give }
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
    fields: Object.entries(step.gives).map(([key, give]) => field(key, give)),
    checks: [{ checker: 'required_fields', params: { fields: required } }],
    observation: null,
  } as DeliverableSpec)
  return { name: `flow-${flowId}-${step.id}`, version: deliverableVersion(spec), spec }
}
