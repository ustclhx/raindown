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
import { kbEntryHref } from './page.tsx'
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
/** 项目里还开着、可是没法当做法列出来的一页。 */
export interface StrayPlaybook {
  page: string
  open: PlaybookUse['leftover']
  why: string
  /** 去哪修；没有这一页可看的为 null。 */
  href: string | null
  last: RunSummary | null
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
/** 一个岗位改了还没保存：选好的留着，中间空着的也照原样。 */
export interface PostDraft {
  post: string
  who: string[]
  /** 这一个哪里不对；没有不对的为 null。 */
  message: string | null
}
export interface ProjectPlaybooksModel {
  /** 照哪一版出的，保存时带回去；变了就不写。 */
  version: string
  /** 读不到知识库为 null。 */
  pages: ProjectPlaybook[] | null
  strays: StrayPlaybook[]
  posts: ProjectPost[]
  /** 能进这个项目的 bot。 */
  people: { id: string; name: string }[]
  runs: RunSummary[]
  /** 数据目录里还留着、已经不用的工作流文件：体检说的那几句。 */
  retired: { message: string; hint: string }[]
  drafts: PostDraft[]
  /** 岗位没有保存的原因。 */
  unsaved: string | null
  /** 没有照做的原因。 */
  problem: string | null
}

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
  more: { drafts?: PostDraft[]; unsaved?: string; problem?: string } = {},
): Promise<ProjectPlaybooksModel | null> {
  const items = readWorkspaceItemsSync(deps.home, ref)
  if (items === null) return null
  const [know, people] = await Promise.all([deps.knowledge.take(), peopleIn(deps.home, ref)])
  const lastOf = (page: string) => deps.flows?.runs(ref, 1, page)[0] ?? null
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
    last: lastOf(use.page),
    reminder: reminders.find((i) => i.source_ref === missedRef(ref, use.page))?.id ?? null,
  }))
  const strays = Object.entries(items.playbooks).flatMap(([page, set]): StrayPlaybook[] => {
    if (uses.some((u) => u.page === page)) return []
    const open = (['auto', 'entry'] as const).filter((what) => set[what] !== undefined)
    return [{ page, open, ...strayWhy(know, page, ref), last: lastOf(page) }]
  })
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
    strays,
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
    runs: deps.flows?.runs(ref, RUNS_SHOWN) ?? [],
    retired: retiredChecks(deps.home, deps.registeredSecrets).flatMap((r) =>
      r.id === 'retired.flows' ? [{ message: r.message, hint: r.hint ?? '' }] : [],
    ),
    drafts: more.drafts ?? [],
    unsaved: more.unsaved ?? null,
    problem: more.problem ?? null,
  }
}

function strayWhy(
  know: KnowledgeSnapshot,
  page: string,
  ref: string,
): Pick<StrayPlaybook, 'why' | 'href'> {
  if (know.state !== 'ok') return { why: '现在读不到知识库', href: null }
  const skill = know.skills.get(page)
  if (skill === undefined) return { why: '知识库里没有这一页了', href: null }
  return {
    why:
      skill.pin === null
        ? '这一页写坏了，点进去看哪里要改'
        : skill.workspace !== null && skill.workspace !== ref
          ? '这一页归了别的项目，这里用不了'
          : '这一页里没有写要交什么，点进去补上',
    href: kbEntryHref(`skills/${page}`),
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

/** 岗位都在一张表单里。`who.<岗位>.<第几个>` 每个位置一项，`was.<岗位>` 是出这一页时的人：两个对得上的就是没改过。 */
export const POSTS_FORM = 'posts'
export const placeField = (post: string, i: number) => `who.${post}.${i + 1}`
export const wasField = (post: string) => `was.${post}`
export const wasText = (who: readonly string[]) => who.join(',')
const POST_FIELD_RE = /^(?:was\.([^.]+)|who\.([^.]+)\.(\d+))$/
export const isPostField = (name: string): boolean => {
  const [, was, , place] = POST_FIELD_RE.exec(name) ?? []
  return was !== undefined || (Number(place) >= 1 && Number(place) <= FLOW_SEATS_MAX)
}
/** 改过的几个岗位；清空的也算。 */
export function changedPosts(fields: ReadonlyMap<string, string>): PostDraft[] {
  const names = [...fields.keys()].filter(isPostField).map((name) => name.split('.')[1] as string)
  return [...new Set(names)].flatMap((post) => {
    const who = trimPlaces(
      Array.from({ length: FLOW_SEATS_MAX }, (_, i) => fields.get(placeField(post, i)) ?? ''),
    )
    return wasText(who) === fields.get(wasField(post)) ? [] : [{ post, who, message: null }]
  })
}
/** 交别的表单时一起带来的、改了没保存的岗位。 */
export const carriedPosts = (drafts: readonly CarriedDraft[]): PostDraft[] =>
  drafts.flatMap(({ form, fields }) =>
    form === POSTS_FORM ? changedPosts(new Map(Object.entries(fields))) : [],
  )
/** 去掉后面空着的几个。 */
export const trimPlaces = (who: readonly string[]): string[] =>
  who.slice(0, who.findLastIndex((id) => id !== '') + 1)
