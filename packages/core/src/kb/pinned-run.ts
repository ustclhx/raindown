import { z } from 'zod'
import { stepDeliverable } from '../flows/deliverable.ts'
import { FLOW_STEPS_MAX } from '../flows/schema.ts'
import type { GraphStep } from '../flows/steps.ts'
import type { StepPages } from '../flows/types.ts'
import { flowKey } from '../ledger/basis.ts'
import { fail, ok, type Result } from '../result.ts'
import {
  type KnowledgeSnapshot,
  type NormPinned,
  normPinSchema,
  objectId,
  type PinnedPage,
  type PinnedRunPage,
  pinnedPageSchema,
  type TaskKnowledge,
  type TaskKnowledgeInput,
  taskKnowledgeOf,
} from './knowledge.ts'
import { pageNeeds } from './pinned.ts'

/**
 * 一次运行开始时固定的知识（add-playbook-flows F4）：做法、各步的必读页和适用规范各存一次，每一步写它用哪几条。
 * 后面各步、退回重做、换人都从这里抄，不再取快照。
 */

const ids = z.array(z.string().min(1))
export const runPinnedSchema = z
  .strictObject({
    commit: objectId.meta({ description: '开始时取快照的提交' }),
    playbook: pinnedPageSchema.meta({ description: '做法页' }),
    pages: z.array(pinnedPageSchema).meta({ description: '各步用到的必读页，每页一次' }),
    norms: z.array(normPinSchema).meta({ description: '各步适用的规范，每条一次' }),
    steps: z
      .record(flowKey, z.strictObject({ reads: ids, norms: ids }))
      .refine((s) => Object.keys(s).length <= FLOW_STEPS_MAX, { message: '步骤太多' })
      .meta({ description: '每一步用上面的哪几页、哪几条规范，写标识' }),
  })
  .superRefine((p, ctx) => {
    const has = (all: readonly { id: string }[], id: string) => all.some((x) => x.id === id)
    for (const [step, { reads, norms }] of Object.entries(p.steps))
      if (reads.some((id) => !has(p.pages, id)) || norms.some((id) => !has(p.norms, id)))
        ctx.addIssue({ code: 'custom', path: ['steps', step], message: '用了没有固定的页或规范' })
  })
  .meta({ title: 'Run pinned', description: '开始时固定的做法、必读页和规范' })
export type RunPinned = z.infer<typeof runPinnedSchema>

/** 由角色核的规范只能等交了以后另开任务核，步骤之间等不了，所以开始前拦下（F9）。 */
const reviewedNorm = (step: GraphStep, norm: NormPinned): string =>
  `「${step.goal}」这一步适用的规范 ${norm.id} 要由 ${norm.check.kind === 'reviewer' ? norm.check.role : ''} 核，几步的做法里核不了：请先调整这条规范的适用范围，或者改它的核验方式`

/** 一份快照里固定全部步骤用的。规范说不清、有要由角色核的，都不开，写明是哪一步。 */
export function pinRun(
  snap: KnowledgeSnapshot,
  page: PinnedRunPage,
  ctx: Pick<TaskKnowledgeInput, 'workspace' | 'today' | 'creator'>,
): Result<RunPinned> {
  const norms = new Map<string, NormPinned>()
  const steps: RunPinned['steps'] = {}
  const said: string[] = []
  let commit = ''
  for (const step of page.graph.steps) {
    const made = taskKnowledgeOf(snap, { ...ctx, deliverable: stepDeliverable(step) })
    if (!made.ok) {
      if (made.error.kind === 'retryable') return made
      const why = `「${step.goal}」这一步：${made.error.message}`
      return fail(made.error.kind, made.error.code, why, made.error.details)
    }
    commit = made.data.commit as string
    for (const norm of made.data.norms) {
      if (norm.check.kind === 'reviewer') said.push(reviewedNorm(step, norm))
      norms.set(norm.id, norm)
    }
    steps[step.id] = { reads: step.reads, norms: made.data.norms.map((n) => n.id) }
  }
  if (said.length > 0) return fail('failure', 'norms_unclear', said.join('；'))
  return ok({
    commit,
    playbook: page.playbook,
    pages: page.reads,
    norms: [...norms.values()],
    steps,
  })
}

const pick = <T extends { id: string }>(all: readonly T[], wanted: readonly string[]): T[] =>
  wanted.map((id) => all.find((x) => x.id === id) as T)

/** 这一步的任务带的知识。 */
export function stepKnowledge(
  pinned: RunPinned,
  step: string,
): Extract<TaskKnowledge, { state: 'ok' }> {
  const { reads, norms } = pinned.steps[step] as RunPinned['steps'][string]
  return {
    state: 'ok',
    commit: pinned.commit,
    norms: pick(pinned.norms, norms),
    norms_omitted: 0,
    skills: [],
    playbook: pinned.playbook,
    ...(reads.length === 0 ? {} : { reads: pick(pinned.pages, reads) }),
  }
}

/** 固定的全部页：做法页在前。 */
export const runPages = (pinned: Pick<RunPinned, 'playbook' | 'pages'>): PinnedPage[] => [
  pinned.playbook,
  ...pinned.pages,
]

/** 每一步要读的页，此刻要进得了哪几个项目才读得到。 */
export function stepPages(
  home: string,
  pinned: Pick<RunPinned, 'playbook' | 'pages'> & {
    steps: Readonly<Record<string, Pick<RunPinned['steps'][string], 'reads'>>>
  },
): StepPages {
  const needs = pageNeeds(home, runPages(pinned))
  return Object.fromEntries(
    Object.entries(pinned.steps).map(([id, { reads }]) => [
      id,
      pick(needs, [pinned.playbook.id, ...reads]),
    ]),
  )
}
