import type { Posts, WorkspaceItemProblem } from '../schema/workspace.ts'
import { checkPeople } from './check.ts'
import {
  FLOW_HOURS,
  FLOW_OWNER,
  FLOW_PARALLEL,
  type FlowDefinition,
  type FlowPlace,
  type FlowProblem,
} from './schema.ts'
import { STEP_CONFIRM, type StepGraph } from './steps.ts'
import type { FlowRole, StepPages } from './types.ts'

/** 步骤图加上项目的岗位，编成每步有人的运行定义（add-playbook-flows F2、F3），并核一遍人选。 */

export interface Staffing {
  /** 有岗位没人、人不够时为 null。 */
  definition: FlowDefinition | null
  /** 要先处理的；有一条就不能开始。 */
  problems: FlowProblem[]
  /** 不合适的候补：不挡开始，到时候不会换上。 */
  notes: FlowProblem[]
}

export interface StaffContext {
  workspace: string
  posts: Posts
  /** 手改坏了的几项（`workspaceItems`）。 */
  broken: readonly WorkspaceItemProblem[]
  roles: readonly FlowRole[]
  /** 每一步要读的页，做法页自己也在。 */
  pages: StepPages
}

const peopleOf = (posts: Posts, post: string): readonly string[] =>
  Object.hasOwn(posts, post) ? (posts[post] as readonly string[]) : []

/** 用到的全部人，含候补。 */
export const graphPeople = (graph: Pick<StepGraph, 'steps'>, posts: Posts): string[] => [
  ...new Set(graph.steps.flatMap((s) => peopleOf(posts, s.post))),
]

export function staff(graph: StepGraph, ctx: StaffContext): Staffing {
  const problems: FlowProblem[] = []
  const places: Record<string, FlowPlace> = {}
  for (const s of graph.steps) {
    const { post } = s
    const people = peopleOf(ctx.posts, post)
    if (people.length < s.copies) {
      if (people.length > 0)
        problems.push({
          post,
          code: 'post_short',
          message: `岗位 ${post}：「${s.goal}」要 ${s.copies} 个人各做一份，现在只有 ${people.length} 个，去项目的岗位里再加`,
        })
      else if (!problems.some((p) => p.post === post)) {
        const bad = ctx.broken.find(
          (b) => b.section === 'posts' && (b.item === null || b.item === post),
        )
        problems.push(
          bad === undefined
            ? {
                post,
                code: 'post_missing',
                message: `岗位 ${post} 还没有人，去项目的岗位里填上由谁担任`,
              }
            : { post, code: 'post_broken', message: `岗位 ${post} 写坏了：${bad.message}` },
        )
      }
      continue
    }
    const [who, backup] = [people.slice(0, s.copies), people.slice(s.copies)]
    places[s.id] = {
      who,
      ...(backup.length > 0 ? { backup } : {}),
      ...(s.different_models ? { different_models: true } : {}),
    }
  }
  if (problems.length > 0) return { definition: null, problems, notes: [] }
  const { confirm, expect } = graph
  const definition: FlowDefinition = {
    id: graph.id,
    name: graph.name,
    use_when: graph.use_when,
    places,
    limits: { hours: FLOW_HOURS, parallel: FLOW_PARALLEL },
    steps: [
      ...graph.steps.map(({ reads: _reads, copies, different_models: _models, after, ...s }) => ({
        ...s,
        by: s.id,
        ...(after.length > 0 ? { after } : {}),
        ...(copies > 1 ? { separate: true as const } : {}),
      })),
      ...(confirm === null
        ? []
        : [
            {
              id: STEP_CONFIRM,
              by: FLOW_OWNER as typeof FLOW_OWNER,
              after: [confirm.after],
              shows: `${graph.result}.${confirm.field}`,
            },
          ]),
    ],
    result: graph.result,
    ...(expect === null ? {} : { expect: { [expect.field]: expect.value } }),
  }
  return { definition, ...checkPeople(definition, ctx) }
}
