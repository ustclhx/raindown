import {
  entryIdToPath,
  hideSecrets,
  knowledgeSnapshots,
  type PinnedPage,
  pageVersionsAt,
  type RegisteredSecrets,
  raindownPaths,
  sanitizeExternal,
  trustedEntryOf,
} from '@raindown/core'
import type { CanvasStatus } from '@raindown/ui'
import { flowBasisOf } from '../flows/basis.ts'
import type { LedgerStore, SuggestionRecord } from '../ledger/store.ts'
import { entryTitle } from './knowledge-pages.ts'
import { readKbSnapshot } from './knowledge-read.ts'
import type { ProjectNames } from './project-names.ts'
import { knowledgeChange } from './suggestion-names.ts'
import { suggestionHref } from './suggestion-views.tsx'
import { type PinNow, pinNow } from './task-knowledge.ts'
import { readRoles, roleNames } from './task-reads.ts'

/**
 * 运行页除 `RunView` 外要的（add-playbook-flows F11）：几页现在叫什么、有没有新版，和这次运行的任务提议改了哪几页。
 */

export interface RunPages {
  titleOf: (id: string) => string | null
  /** 固定的那一版和现在比。 */
  now: (page: PinnedPage) => PinNow
}
/** 一步的任务提出的一条知识修改。 */
export interface RunEdit {
  step: string
  suggestion: SuggestionRecord & {
    payload: Extract<SuggestionRecord['payload'], { kind: 'kb_diff' }>
  }
}
export interface RunEditView {
  step: string
  /** 谁提的。 */
  who: string
  page: string
  title: string
  href: string
  status: CanvasStatus
}
export interface RunFacts {
  pages(): Promise<RunPages>
  /** 和 `run` 连着读，中间不等别的，才是同一刻的。 */
  edits(run_id: string): RunEdit[]
  show(edits: readonly RunEdit[], projects: ProjectNames): Promise<RunEditView[]>
}

/** 改的是技能里的哪个文件都算那个技能的一页。 */
const pageId = (path: string): string =>
  path.startsWith('skills/') ? path.split('/').slice(0, 2).join('/') : path

export function runFacts(o: {
  home: string
  ledger: Pick<LedgerStore, 'listSuggestions' | 'getTask' | 'flowTasks'>
  registeredSecrets: RegisteredSecrets
}): RunFacts {
  const brain = raindownPaths(o.home).brain
  const knowledge = knowledgeSnapshots(brain)
  /** 那次提交写成的是第几版；规范看它自己写的版本。 */
  const versionOf = async ({ payload, effect }: RunEdit['suggestion']): Promise<string> => {
    const { path, tier, after } = payload.kb_diff
    let version: number | null | undefined = null
    if (tier === 'norm') {
      const read = trustedEntryOf(entryIdToPath(path) ?? path, Buffer.from(after))
      if (read.ok && read.entry.tier === 'norm') version = read.entry.header.version
    } else if (effect?.kind === 'kb_diff') {
      const id = pageId(path)
      const key = id.startsWith('skills/') ? id : (entryIdToPath(id) ?? id)
      version = (await pageVersionsAt(brain, effect.commit))?.get(key)
    }
    return version == null ? '版本未知' : `成了第 ${version} 版`
  }
  const statusOf = async (s: RunEdit['suggestion']): Promise<CanvasStatus> => {
    if (s.state === 'pending') return { status: 'waiting', detail: '还没批准' }
    if (s.state !== 'approved') return { status: s.state }
    if (s.reverted !== null) return { status: 'reverted' }
    return {
      status: s.decided_by === 'hub' ? 'auto_applied' : 'approved',
      detail: await versionOf(s),
    }
  }
  return {
    async pages() {
      const [know, kb] = [await knowledge.take(), await readKbSnapshot(o.home, '')]
      const entries = new Map(kb.ok ? kb.entries.map((e) => [e.id, e]) : [])
      return {
        titleOf: (id) => {
          const e = entries.get(id)
          return e === undefined ? null : hideSecrets(entryTitle(e, know), o.registeredSecrets)
        },
        now: (page) => pinNow(know, page.id, page.content),
      }
    },
    edits(run_id) {
      const mine = new Set(o.ledger.flowTasks(run_id))
      return o.ledger.listSuggestions().flatMap((s) => {
        const { payload } = s
        if (payload.kind !== 'kb_diff' || !mine.has(payload.from_task ?? '')) return []
        const at = flowBasisOf(o.ledger.getTask(payload.from_task ?? ''))
        return at === null ? [] : [{ step: at.step, suggestion: { ...s, payload } }]
      })
    },
    async show(edits, projects) {
      if (edits.length === 0) return []
      const hide = (text: string) => hideSecrets(text, o.registeredSecrets)
      const names = roleNames(await readRoles(o.home), hide)
      return Promise.all(
        edits.map(async ({ step, suggestion: s }) => {
          const page = pageId(s.payload.kb_diff.path)
          const { title } = await knowledgeChange(o.home, s, projects)
          return {
            step,
            who: names.get(s.by) ?? s.by,
            page,
            title: hide(sanitizeExternal(title)),
            href: suggestionHref(s.id),
            status: await statusOf(s),
          }
        }),
      )
    },
  }
}
