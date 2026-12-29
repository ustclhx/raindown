import {
  type KnowledgeSnapshot,
  type PlaybookEvery,
  playbookOf,
  raindownPaths,
  readAddedAt,
  readWorkspaceItemsSync,
  switchedOn,
  type WorkspaceItemsRead,
} from '@raindown/core'
import type { FlowService } from '../flows/types.ts'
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

export interface PlaybookUse {
  /** 做法的名字，不带 `skills/`。 */
  page: string
  workspace: string
  opens: 'task' | 'run'
  /** 写坏了，要先改那一页：现在开不了，也选不到它。 */
  broken: boolean
  /** 还不能开始的原因；能开始是空的。写坏了的也在这里。 */
  missing: string[]
  /** 候补不合适：不挡开始。 */
  notes: string[]
  /** 用到的岗位和现在是谁，前面的先做；没人是空的。 */
  posts: { post: string; needs: number; who: string[] }[]
  every: PlaybookEvery | null
  /** 每次开出几份活。 */
  copies: number
  /** 不能自己开始的页为 null。 */
  auto: SwitchState | null
  /** 总入口用不了的页为 null，例如单步的没写由哪个岗位做。 */
  entry: SwitchState | null
  state: EveryState | null
  /** 会开成运行的此刻是哪一版，开始时带回去；写坏了、只开普通任务的为 null。 */
  seen: string | null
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
  let added: number | null = null
  if (set !== undefined && know.commit !== null) {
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
    .map((p) => `项目文件里这一页的开关写坏了：${p.message}`)
  const preview =
    book.ok && book.data.opens === 'run' ? await deps.flows?.preview(workspace, page) : undefined
  const missing = !book.ok
    ? ['这一页写坏了，点进去看哪里要改']
    : preview === undefined
      ? []
      : preview.ok
        ? [
            ...preview.data.problems.map((p) => p.message),
            ...(preview.data.blocked === null ? [] : [preview.data.blocked]),
          ]
        : [preview.error.message]
  const every = run.graph?.every ?? null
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
    entry: run.opens === 'task' && run.post === null ? null : stateOf(set?.entry),
    state: every === null ? null : (deps.everyState?.(workspace, page) ?? null),
    seen: preview?.ok ? preview.data.seen : null,
  }
}
