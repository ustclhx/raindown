import { layersOf, type StepGraph, scheduleText } from '@raindown/core'
import type { CanvasModel } from '@raindown/ui'
import type { PlaybookNorm } from './knowledge-pages.ts'

/** 做法页里每一步写什么（add-playbook-flows F2、F9）：由编好的步骤图算，只算，不出页面。 */

export interface StepNorm extends PlaybookNorm {
  /** 要由哪个角色核：几步的做法里核不了，开不了；别的为 null。 */
  reviewer: string | null
}
export interface PlaybookStep {
  id: string
  title: string
  /** 谁来做、几份、怎么轮到它、退不退回，一句一条。 */
  who: string
  rules: string[]
  gives: { label: string; how: string; required: boolean }[]
  reads: { id: string; title: string | null }[]
  norms: StepNorm[]
}
export interface PlaybookFlow {
  canvas: CanvasModel
  /** 怎么开始、怎么算走完，一句一条。 */
  lines: string[]
  /** 走完前要本人看一次的，看哪一项；没有为 null。 */
  confirm: string | null
  steps: PlaybookStep[]
}

type Step = StepGraph['steps'][number]
const labelOf = (step: Step, field: string) =>
  step.gives.find((g) => g.name === field)?.label ?? field

/** 和图上一样的次序和编号。 */
export const stepOrder = (graph: Pick<StepGraph, 'steps'>): Step[] => layersOf(graph.steps).flat()

export function stepRules(graph: StepGraph, step: Step): string[] {
  const order = stepOrder(graph)
  const nth = (ids: readonly string[]) =>
    ids.map((id) => `第 ${order.findIndex((s) => s.id === id) + 1} 步`).join('、')
  const { back } = step
  const [field, value] = Object.entries(back?.when ?? {})[0] ?? []
  return [
    step.at_least === undefined ? null : `${nth(step.after)}到 ${step.at_least} 份就能做。`,
    step.not_by === undefined ? null : `不能和${nth(step.not_by)}是同一个 bot。`,
    step.other_model === undefined ? null : `不能和${nth(step.other_model)}用同一个模型。`,
    back === undefined || field === undefined
      ? null
      : `“${labelOf(step, field)}”选了“${value}”就退回${nth(step.after)}重做，最多 ${back.max} 次；还不行就停下等你定。`,
  ].filter((x) => x !== null)
}

export const stepWho = (step: Step): string =>
  step.copies > 1
    ? `${step.post} 岗位的 ${step.copies} 个 bot 各做一份，互相看不到${step.different_models ? '，模型各不相同' : ''}`
    : `${step.post} 岗位`

export const confirmField = (graph: StepGraph): string | null => {
  const step = graph.steps.find((s) => s.id === graph.result)
  return graph.confirm === null || step === undefined ? null : labelOf(step, graph.confirm.field)
}

/** 怎么开始、怎么算走完、怎么算符合预期。 */
export function flowLines(graph: StepGraph): string[] {
  const { every, expect } = graph
  const result = graph.steps.find((s) => s.id === graph.result) as Step
  const nth = stepOrder(graph).indexOf(result) + 1
  return [
    every === null
      ? '由你开始；你也可以在项目里让总入口用它开工。'
      : `在项目里打开以后，${scheduleText(every)} 自己开始。你也可以随时开一次。`,
    graph.confirm === null
      ? '最后一步交齐就走完，不用你签收。'
      : `最后一步做完，先给你看“${confirmField(graph)}”，你说可以才算走完。`,
    ...(expect === null
      ? []
      : [
          `第 ${nth} 步的“${labelOf(result, expect.field)}”选了“${expect.value}”，才算符合预期。这是按它交来的选项比，Raindown 没有去查证过。`,
        ]),
  ]
}
