import { hubProbeSourceOf } from '../deliverables/checkers.ts'
import { type KnowledgeSnapshot, playbookOf } from '../kb/knowledge.ts'
import { canReadPage, type PageNeeds, pageNeeds } from '../kb/pinned.ts'
import { playbookProblemText } from '../kb/playbook.ts'
import type { MisconfiguredCode } from '../principals/permits.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { probeableSource, readSourceSync } from '../sources/load.ts'
import type { AutomationRule } from './schema.ts'

/**
 * 规则选的做法页能不能用（add-playbook-flows F10）：保存规则、触发、体检和改页前看影响都用这一条，都看已提交的那一版。
 */

/** 按哪一刻的知识库和设置核。 */
export interface RuleFacts {
  home: string
  /** 当前提交；改页前看影响时，是当前提交加上要改的那一页。 */
  knowledge: KnowledgeSnapshot
  /** 现有的项目。 */
  workspaces: readonly string[]
  /** 正要改的那一页的标识：它属于哪个项目看 `knowledge`，不看文件夹里的旧文件。 */
  changing?: string
}

export interface RulePageProblem {
  code: Extract<MisconfiguredCode, 'playbook_unusable' | 'deliverable_probe_invalid'>
  message: string
}

/** 做法页和必读页各要进得了哪些项目；`changing` 那一页按改完以后的算。 */
export const needsOf = (
  { home, changing }: Pick<RuleFacts, 'home' | 'changing'>,
  pages: Parameters<typeof pageNeeds>[1],
): PageNeeds[] =>
  pageNeeds(home, pages).map((p, i) =>
    p.id === changing ? { id: p.id, needs: [pages[i]?.workspace as string] } : p,
  )

/** 不能用的原因；能用为 null。`opens_in` 是规则在哪个项目建任务，会在几个项目里建的为 null。 */
export function rulePageProblem(
  facts: RuleFacts,
  id: string,
  open: AutomationRule['then']['open'],
  owner: { workspaces: readonly string[] },
  opens_in: string | null,
): RulePageProblem | null {
  const { home, knowledge, workspaces } = facts
  const no = (message: string): RulePageProblem => ({ code: 'playbook_unusable', message })
  const name = `做法 ${id}`
  if (knowledge.state === 'unavailable') return no(`现在读不到知识库，核不了${name}，请稍后再试`)
  const skill = knowledge.skills.get(id)
  if (!skill?.pin) return no(`${name} 不在了，或者改好了还没提交；换一页`)
  if (skill.run === null) return no(`${name} 没有“怎么跑”，不能用来建任务，换一页`)
  const { problems, opens } = skill.run
  if (problems.length > 0)
    return no(`${name} 现在不能用，先改好那一页：${problems.map(playbookProblemText).join('；')}`)
  if (opens === 'run')
    return no(`${name} 写了 steps 或 every；规则只能用单步的、不自己开始的，换一页`)
  const workspace = skill.workspace ?? GLOBAL_WORKSPACE_REF
  if (workspace !== GLOBAL_WORKSPACE_REF) {
    if (opens_in === null)
      return no(`${name} 只属于项目 ${workspace}，这条规则会在几个项目里建任务，换一页全局的`)
    if (opens_in !== workspace)
      return no(
        `${name} 属于项目 ${workspace}，这条规则在 ${opens_in} 建任务，换一页全局的或那个项目的`,
      )
  }
  const book = playbookOf(knowledge, id, workspace)
  if (!book.ok) return no(book.error.message)
  if (book.data.opens === 'run') return no(`${name} 开出来的是一次运行，换一页`)
  const { playbook, reads, deliverable } = book.data
  const hidden = needsOf(facts, [playbook, ...reads]).find((n) => !canReadPage(n, owner.workspaces))
  if (hidden !== undefined)
    return no(`这个角色读不到 ${hidden.id}，把那一页的项目加给它，或者换一页做法`)
  const source = hubProbeSourceOf(deliverable)
  if (open === 'review') {
    if (source !== null) return no(`${name} 要由中枢取证，审查交了就结束，不能用它，换一页`)
    if (deliverable.spec.checks.some((c) => c.checker === 'human_confirm'))
      return no(`${name} 要给你看过才算完，审查交了就结束，不能用它，换一页`)
  }
  if (source !== null && !probeableSource(readSourceSync(home, source, workspaces), workspace))
    return {
      code: 'deliverable_probe_invalid',
      message: `${name} 要从数据源 ${source} 取证，它现在不能用：要和这页在同一个项目、是内部的、并且设了探测`,
    }
  return null
}
