import { z } from 'zod'
import { CHOICE_OPTION_MAX } from '../deliverables/schema.ts'
import { flowKey } from '../ledger/basis.ts'
import { principalId } from '../principals/types.ts'

/**
 * 升级前写进 `flow.started` 的定义（add-playbook-flows F10）：只为重放和看以前的运行读它，引擎不认。只核投影和页面要用的
 * 形状，当时的写法限制早已核过。
 */
const pair = z.record(z.string(), z.string())
const steps = z.array(flowKey)
export const legacyFlowDefinition = z
  .strictObject({
    id: flowKey,
    name: z.string(),
    use_when: z.string(),
    places: z.record(
      flowKey,
      z.strictObject({
        who: z.array(principalId),
        backup: z.array(principalId).optional(),
        different_models: z.literal(true).optional(),
      }),
    ),
    limits: z.strictObject({ hours: z.number().int(), parallel: z.number().int() }),
    steps: z.array(
      z.strictObject({
        id: flowKey,
        by: flowKey,
        goal: z.string().optional(),
        gives: z
          .record(
            z.string(),
            z.union([
              z.enum(['doc', 'line', 'list']),
              z.array(z.string().min(1).max(CHOICE_OPTION_MAX)),
            ]),
          )
          .optional(),
        after: steps.optional(),
        at_least: z.number().int().optional(),
        separate: z.literal(true).optional(),
        not_by: steps.optional(),
        other_model: steps.optional(),
        when: pair.optional(),
        back: z.strictObject({ when: pair, max: z.number().int() }).optional(),
        shows: z.string().optional(),
      }),
    ),
  })
  .meta({ description: '升级前开始的运行固定的定义；只读' })
export type LegacyFlowDefinition = z.infer<typeof legacyFlowDefinition>
