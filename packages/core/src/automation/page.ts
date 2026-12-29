import { join } from 'node:path'
import { HUB_PROBE_CHECKER_ID } from '../deliverables/checkers.ts'
import { readRegularFile } from '../deliverables/load.ts'
import { trustedEntryOf } from '../entries.ts'
import { raindownPaths } from '../home.ts'
import { kbFilePath } from '../kb/diff.ts'
import { canReadPage, type PageNeeds, pageNeeds } from '../kb/pinned.ts'
import { type Playbook, parsePlaybook } from '../kb/playbook.ts'
import { TRUSTED_FILE_MAX_BYTES } from '../kb/schema.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import type { AutomationRule } from './schema.ts'

/**
 * 规则选的做法页能不能用（add-playbook-flows F10）：保存规则、触发、体检和改页前看影响都用这一条，说法一样。
 */

export interface RulePage {
  /** 没有"怎么跑"这一段为 null。 */
  book: Playbook | null
  workspace: string
  /** 做法页自己和它的必读页，各要进得了哪些项目。 */
  needs: readonly PageNeeds[]
}

/** 一页技能的全文 → 规则要看的几样；不是合法的技能为 null。 */
export function rulePageOf(home: string, id: string, text: string): RulePage | null {
  const read = trustedEntryOf(kbFilePath(id), Buffer.from(text, 'utf8'))
  if (!read.ok || read.entry.tier !== 'skill') return null
  const { entry } = read
  const book = parsePlaybook({ text, body: entry.body, header: entry.header })
  const workspace = entry.workspaces[0] ?? GLOBAL_WORKSPACE_REF
  const reads = [...new Set(book?.reads.map((r) => r.id))]
  return {
    book,
    workspace,
    needs: [
      { id, needs: [workspace] },
      ...pageNeeds(
        home,
        reads.map((read) => ({ id: read, content: '', version: null })),
      ),
    ],
  }
}

/** 同步读知识库文件夹里此刻的那一页；技能名不带 `skills/`。 */
export function readRulePageSync(home: string, name: string): RulePage | null {
  const id = `skills/${name}`
  const file = readRegularFile(
    join(raindownPaths(home).brain, kbFilePath(id)),
    TRUSTED_FILE_MAX_BYTES,
  )
  return file.kind === 'text' ? rulePageOf(home, id, file.text) : null
}

/** 不能用的原因；能用为 null。`page` 为 null 是没有这一页，`opens_in` 是规则在哪个项目建任务，说不定的为 null。 */
export function rulePageProblem(
  id: string,
  open: AutomationRule['then']['open'],
  page: RulePage | null,
  owner: { workspaces: readonly string[] },
  opens_in: string | null,
): string | null {
  const name = `做法 ${id}`
  if (page === null) return `${name} 不在了，换一页`
  const { book } = page
  if (book === null) return `${name} 没有“怎么跑”，不能用来建任务，换一页`
  if (book.problems.length > 0) return `${name} 的“怎么跑”写坏了，先改好那一页`
  if (book.deliverable === null)
    return `${name} 写了 steps 或 every；规则只能用单步的、不自己开始的，换一页`
  if (page.workspace !== GLOBAL_WORKSPACE_REF) {
    if (opens_in === null)
      return `${name} 只属于项目 ${page.workspace}，这条规则会在几个项目里建任务，换一页全局的`
    if (opens_in !== page.workspace)
      return `${name} 属于项目 ${page.workspace}，这条规则在 ${opens_in} 建任务，换一页全局的或那个项目的`
  }
  const hidden = page.needs.find((n) => !canReadPage(n, owner.workspaces))
  if (hidden !== undefined)
    return `这个角色读不到 ${hidden.id}，把那一页的项目加给它，或者换一页做法`
  if (open !== 'review') return null
  const has = (checker: string) =>
    book.deliverable?.spec.checks.some((c) => c.checker === checker) ?? false
  if (has(HUB_PROBE_CHECKER_ID)) return `${name} 要由中枢取证，审查交了就结束，不能用它，换一页`
  return has('human_confirm') ? `${name} 要给你看过才算完，审查交了就结束，不能用它，换一页` : null
}
