import { isDeepStrictEqual } from 'node:util'
import {
  FLOW_SEATS_MAX,
  type KnowledgeSnapshot,
  type KnowledgeSnapshots,
  listPrincipals,
  type PlaybookSwitch,
  type RegisteredSecrets,
  readWorkspaceItemsSync,
  retiredChecks,
} from '@raindown/core'
import { missedRef } from '../flows/missed.ts'
import type { FlowService, RunSummary } from '../flows/types.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { CarriedDraft } from './forms.ts'
import { type PlaybookUse, type PlaybookUseDeps, playbookUse, usableIn } from './playbook-use.ts'

/** 项目页的“做法”一节要的（add-playbook-flows F3、F5）：现读，不存。 */

export interface ProjectPlaybook {
  use: PlaybookUse
  title: string
  /** 最近一次运行；只开普通任务的、还没开过的为 null。 */
  last: RunSummary | null
  /** 写着这一页没开成的那条提醒；没有，或已经收起的为 null。 */
  reminder: string | null
}
export interface ProjectPost {
  post: string
  /** 最多的那一步要几个 bot 各做一份；没有做法用它时为 0。 */
  needs: number
  /** 用到它的几页叫什么。 */
  pages: string[]
  who: { id: string; name: string }[]
  /** 项目文件里这一项写坏了：哪里不对。 */
  broken: string | null
}
/** 没保存的一张岗位表单：选好的留着，中间空着的也照原样。 */
export interface PostDraft {
  post: string
  who: string[]
  /** 为什么没保存；只是还没点保存的为 null。 */
  message: string | null
}
export interface ProjectPlaybooksModel {
  /** 照哪一版出的，保存时带回去；变了就不写。 */
  version: string
  /** 读不到知识库为 null。 */
  pages: ProjectPlaybook[] | null
  posts: ProjectPost[]
  /** 能进这个项目的 bot。 */
  people: { id: string; name: string }[]
  runs: RunSummary[]
  /** 数据目录里还留着、已经不用的工作流文件：体检说的那几句。 */
  retired: { message: string; hint: string }[]
  drafts: PostDraft[]
  /** 没有照做的原因。 */
  problem: string | null
}

const RUNS_READ = 50
const RUNS_SHOWN = 5

export const peopleIn = async (home: string, ref: string) =>
  (await listPrincipals(home)).entries.flatMap((e) =>
    e.ok && e.principal.workspaces.includes(ref)
      ? [{ id: e.principal.id, name: e.principal.name }]
      : [],
  )

export async function projectPlaybooks(
  deps: PlaybookUseDeps & {
    knowledge: KnowledgeSnapshots
    registeredSecrets: RegisteredSecrets
    ledger: Pick<LedgerStore, 'listInboxItems'>
    flows?: Pick<FlowService, 'preview' | 'runs'> | undefined
  },
  ref: string,
  more: { drafts?: PostDraft[]; problem?: string } = {},
): Promise<ProjectPlaybooksModel | null> {
  const items = readWorkspaceItemsSync(deps.home, ref)
  if (items === null) return null
  const [know, people] = await Promise.all([deps.knowledge.take(), peopleIn(deps.home, ref)])
  const runs = deps.flows?.runs(ref, RUNS_READ) ?? []
  const names = know.state === 'ok' ? [...know.skills.keys()] : []
  const uses = (
    await Promise.all(
      names
        .filter((name) => usableIn(know, name, [ref]).length > 0)
        .map((name) => playbookUse(deps, know, ref, name, items)),
    )
  ).filter((u) => u !== null)
  const titleOf = (page: string) => pageTitle(know, page)
  const reminders = deps.ledger.listInboxItems({
    ...{ source: 'flow', state: 'open', workspace: ref, limit: -1 },
  })
  const pages = uses.map((use) => ({
    use,
    title: titleOf(use.page),
    last: runs.find((r) => r.flow_id === use.page) ?? null,
    reminder: reminders.find((i) => i.source_ref === missedRef(ref, use.page))?.id ?? null,
  }))
  const broken = items.problems.filter((p) => p.section === 'posts')
  const posts = [
    ...new Set([
      ...uses.flatMap((u) => u.posts.map((p) => p.post)),
      ...Object.keys(items.posts),
      ...broken.flatMap((p) => p.item ?? []),
    ]),
  ]
  const nameOf = (id: string) => people.find((p) => p.id === id)?.name ?? id
  return {
    version: items.version,
    pages: know.state === 'ok' ? pages : null,
    posts: posts.map((post) => {
      const using = uses.filter((u) => u.posts.some((p) => p.post === post))
      return {
        post,
        needs: Math.max(
          0,
          ...using.flatMap((u) => u.posts.filter((p) => p.post === post).map((p) => p.needs)),
        ),
        pages: using.map((u) => titleOf(u.page)),
        who: (Object.hasOwn(items.posts, post) ? (items.posts[post] as string[]) : []).map(
          (id) => ({ id, name: nameOf(id) }),
        ),
        broken: broken.find((p) => p.item === null || p.item === post)?.message ?? null,
      }
    }),
    people,
    runs: runs.slice(0, RUNS_SHOWN),
    retired: retiredChecks(deps.home, deps.registeredSecrets).flatMap((r) =>
      r.id === 'retired.flows' ? [{ message: r.message, hint: r.hint ?? '' }] : [],
    ),
    drafts: more.drafts ?? [],
    problem: more.problem ?? null,
  }
}

export const pageTitle = (know: KnowledgeSnapshot, page: string): string =>
  (know.state === 'ok' ? know.skills.get(page)?.pin?.description : undefined) || page

/** 打开或关掉一项以后这一页的开关；两项都关了就去掉整项。 */
export function nextSwitch(
  now: PlaybookSwitch | undefined,
  what: 'auto' | 'entry',
  on: string | null,
): PlaybookSwitch | null {
  const { [what]: _old, ...rest } = now ?? {}
  const next = on === null ? rest : { ...rest, [what]: on }
  return Object.keys(next).length === 0 ? null : (next as PlaybookSwitch)
}

/** 岗位表单里第几个的名字：每个位置一项，中间空着的看得出来。 */
export const placeField = (i: number) => `who_${i + 1}`
export const PLACE_FIELDS = Array.from({ length: FLOW_SEATS_MAX }, (_, i) => placeField(i))
export const postForm = (post: string) => `post-${post}`
/** 别的岗位表单里选了、还没保存的；和现在一样的不算。 */
export const carriedPosts = (
  drafts: readonly CarriedDraft[],
  posts: Readonly<Record<string, readonly string[]>>,
): PostDraft[] =>
  drafts.flatMap(({ form, fields }) => {
    if (!form.startsWith(postForm(''))) return []
    const post = form.slice(postForm('').length)
    const who = trimPlaces(PLACE_FIELDS.map((name) => fields[name] ?? ''))
    const now = Object.hasOwn(posts, post) ? posts[post] : []
    return isDeepStrictEqual(who, now) ? [] : [{ post, who, message: null }]
  })
/** 去掉后面空着的几个。 */
export const trimPlaces = (who: readonly string[]): string[] =>
  who.slice(0, who.findLastIndex((id) => id !== '') + 1)
