import type { KnowledgeSnapshot, PinnedRunPage } from '../kb/knowledge.ts'
import { pinRun } from '../kb/pinned-run.ts'
import { localDate } from '../validate.ts'
import type { allWorkspaceItems } from '../workspace-entry.ts'
import { staff } from './staff.ts'
import type { FlowRole, StepPages } from './types.ts'

/**
 * 此刻从这一页开一次运行，有哪些挡着：岗位有没有人、读不读得到、规范说不说得清。体检和改页前看影响用同一份；
 * `needs` 是做法页和必读页各要进得了哪些项目，做法页在最前。
 */
export function runProblems(
  knowledge: KnowledgeSnapshot,
  { graph, ...page }: PinnedRunPage,
  ws: ReturnType<typeof allWorkspaceItems>[number],
  roles: readonly FlowRole[],
  needs: StepPages[string],
): string[] {
  const { problems } = staff(graph, {
    workspace: ws.ref,
    posts: ws.posts,
    broken: ws.problems,
    roles,
    pages: Object.fromEntries(
      graph.steps.map((s) => [
        s.id,
        needs.filter((n) => n.id === page.playbook.id || s.reads.includes(n.id)),
      ]),
    ),
  })
  const pinned = pinRun(
    knowledge,
    { graph, ...page },
    { workspace: ws.ref, today: localDate(new Date()), creator: { kind: 'user' } },
  )
  return [...problems.map((p) => p.message), ...(pinned.ok ? [] : [pinned.error.message])]
}
