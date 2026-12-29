import {
  type FlowProblem,
  type KnowledgeSnapshot,
  type PlaybookEvery,
  playbookOf,
  raindownPaths,
  readAddedAt,
  readWorkspaceEntrySync,
  readWorkspaceItemsSync,
  switchedOn,
  type WorkspaceItemsRead,
} from '@raindown/core'
import type { FlowService, StartPreview } from '../flows/types.ts'
import { stepOrder } from './playbook-steps.ts'

/** 一页做法在一个项目里能不能用、打开了什么（add-playbook-flows F3、F5）：做法页和项目页写的是同一份。 */

/** 自己开始的一页此刻怎样；项目没打开、这页没写什么时候开始的为 null。由定时那边现算。 */
export interface EveryState {
  /** 下次的计划时刻；没登记上为 null。 */
  next: string | null
  /** 没登记上的原因，给人看的一句。 */
  unregistered: string | null
  /** 最近一次计划时刻怎样了：停机错过几次，这里也只有最近一次。 */
  last:
    | { planned: string; state: 'started'; run_id: string }
    | { planned: string; state: 'missed'; why: string; id?: string }
    | { planned: string; state: 'unknown' }
    | null
}
export type EveryStateOf = (workspace: string, page: string) => EveryState | null

/** `again`：打开以后这一页删了又重建，要本人重新打开。 */
export type SwitchState = 'on' | 'off' | 'again'

/** 开始前缺的一样。 */
export interface Lack {
  text: string
  /** 去哪个岗位补；和岗位无关的为 null。 */
  post: string | null
  /** 是还没选人，还是选的人不合适。 */
  empty: boolean
}

export interface PlaybookUse {
  /** 做法的名字，不带 `skills/`。 */
  page: string
  workspace: string
  opens: 'task' | 'run'
  /** 写坏了，要先改那一页：现在开不了，也选不到它。 */
  broken: boolean
  /** 还不能开始的原因；能开始是空的。写坏了的也在这里。 */
  missing: Lack[]
  /** 候补不合适：不挡开始。 */
  notes: string[]
  /** 用到的岗位和现在是谁，前面的先做；没人是空的。 */
  posts: { post: string; needs: number; who: string[] }[]
  every: PlaybookEvery | null
  /** 每次开出几份活。 */
  copies: number
  /** 不能自己开始的页为 null。 */
  auto: SwitchState | null
  /** 项目没设总入口，或总入口用不了这页（单步的没写由哪个岗位做）为 null。 */
  entry: SwitchState | null
  state: EveryState | null
  /** 打开开关时带回去：看的是哪一份内容、哪一次建的。写坏了、历史读不到为 null，不能打开。 */
  plan: string | null
}

export interface PlaybookUseDeps {
  home: string
  flows?: Pick<FlowService, 'preview'> | undefined
  everyState?: EveryStateOf | undefined
}

/** 这页属于哪几个项目能用；不是做法的为空。 */
export const usableIn = (
  know: KnowledgeSnapshot,
  page: string,
  refs: readonly string[],
): string[] => {
  const skill = know.state === 'ok' ? know.skills.get(page) : undefined
  if (skill === undefined || skill.run === null) return []
  return refs.filter((ref) => skill.workspace === null || skill.workspace === ref)
}

export async function playbookUse(
  deps: PlaybookUseDeps,
  know: KnowledgeSnapshot,
  workspace: string,
  page: string,
  items: WorkspaceItemsRead | null = readWorkspaceItemsSync(deps.home, workspace),
): Promise<PlaybookUse | null> {
  const run = know.state === 'ok' ? know.skills.get(page)?.run : undefined
  if (know.state !== 'ok' || run == null) return null
  const own = <T>(all: Readonly<Record<string, T>> | undefined, key: string) =>
    all !== undefined && Object.hasOwn(all, key) ? all[key] : undefined
  const set = own(items?.playbooks, page)
  const every = run.graph?.every ?? null
  const canEntry =
    readWorkspaceEntrySync(deps.home, workspace)?.entry != null &&
    (run.opens === 'run' || run.post !== null)
  let added: number | null = null
  if ((every !== null || canEntry) && know.commit !== null) {
    const read = await readAddedAt(
      raindownPaths(deps.home).brain,
      know.commit,
      `skills/${page}/SKILL.md`,
    )
    // 历史读不到时不说它开着：真去开的时候也核不过。
    added = read.ok ? read.data : Number.POSITIVE_INFINITY
  }
  const stateOf = (at: string | undefined): SwitchState =>
    at === undefined ? 'off' : switchedOn(at, added) ? 'on' : 'again'
  const steps = run.graph === null ? [] : stepOrder(run.graph)
  const needs = new Map<string, number>(run.post === null ? [] : [[run.post, 1]])
  for (const s of steps) needs.set(s.post, Math.max(needs.get(s.post) ?? 0, s.copies))
  const book = playbookOf(know, page, workspace)
  const broken = (items?.problems ?? [])
    .filter((p) => p.section === 'playbooks' && (p.item === null || p.item === page))
    .map((p) => other(`项目文件里这一页的开关写坏了：${p.message}`))
  const preview =
    book.ok && book.data.opens === 'run' ? await deps.flows?.preview(workspace, page) : undefined
  const missing = !book.ok
    ? [other('这一页写坏了，点进去看哪里要改')]
    : preview === undefined
      ? []
      : previewLacks(preview)
  const tree = know.skills.get(page)?.pin?.tree
  return {
    page,
    workspace,
    opens: run.opens,
    broken: !book.ok,
    missing: [...missing, ...broken],
    notes: preview?.ok ? preview.data.notes.map((p) => p.message) : [],
    posts: [...needs].map(([post, n]) => ({ post, needs: n, who: own(items?.posts, post) ?? [] })),
    every,
    copies: steps.reduce((n, s) => n + s.copies, 0) || 1,
    auto: every === null ? null : stateOf(set?.auto),
    entry: canEntry ? stateOf(set?.entry) : null,
    state: every === null ? null : (deps.everyState?.(workspace, page) ?? null),
    plan:
      !book.ok || tree === undefined || added === Number.POSITIVE_INFINITY
        ? null
        : `${tree} ${added}`,
  }
}

const other = (text: string): Lack => ({ text, post: null, empty: false })
/** 此刻开始还缺什么；能开始是空的。 */
export const previewLacks = (preview: Awaited<ReturnType<FlowService['preview']>>): Lack[] =>
  preview.ok
    ? [
        ...preview.data.problems.map((p) => lackOf(p, preview.data)),
        ...(preview.data.blocked === null ? [] : [other(preview.data.blocked)]),
      ]
    : [other(preview.error.message)]
/** 缺人的说成一句，去哪填由旁边的链接说；别的照服务给的写。 */
function lackOf(p: FlowProblem, { graph, posts }: Pick<StartPreview, 'graph' | 'posts'>): Lack {
  const { post } = p
  if (post === null) return other(p.message)
  if (p.code === 'post_missing') return { text: `${post} 岗位还没有人`, post, empty: true }
  if (p.code !== 'post_short') return { text: p.message, post, empty: false }
  const needs = Math.max(...graph.steps.filter((s) => s.post === post).map((s) => s.copies))
  const now = posts.find((x) => x.post === post)?.who.length ?? 0
  return { text: `${post} 岗位要 ${needs} 个 bot，现在只有 ${now} 个`, post, empty: true }
}

/** 让总入口用以前还缺什么：单步的那个岗位没人时，本人还能自己建任务，总入口派不出去。 */
export const lacksForEntry = (use: Pick<PlaybookUse, 'opens' | 'missing' | 'posts'>): Lack[] =>
  use.opens === 'run'
    ? use.missing
    : [
        ...use.missing,
        ...use.posts
          .filter((p) => p.who.length === 0)
          .map((p): Lack => ({ text: `${p.post} 岗位还没有人`, post: p.post, empty: true })),
      ]
