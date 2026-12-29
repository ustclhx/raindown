import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  editWorkspaceItem,
  type FlowDefinition,
  type KnowledgeSnapshots,
  knowledgeSnapshots,
  raindownPaths,
  readWorkspaceItemsSync,
  type WorkspaceItemEdit,
} from '@raindown/core'
import { type Gives, pageGives, playbookText } from '../../core/test/flow-def.ts'
import { writeText } from '../../core/test/helpers.ts'
import { commitAll } from './playbook-fixtures.ts'

/** 开始一次运行要的东西（add-playbook-flows）：一页做法，和这个项目里每个岗位由谁担任。 */

/** 页里的一步，键就是 `raindown-run` 里写的；`gives` 是编好的列表。 */
export interface PageStep {
  id: string
  post: string
  do: string
  gives: ReturnType<typeof pageGives>
  after?: string[]
  back?: { when: Record<string, string>; max?: number }
  [key: string]: unknown
}
export interface FlowPage {
  /** 技能名，也是运行里的 `flow_id`。 */
  id: string
  description: string
  steps: PageStep[]
  /** 顶层别的键，例如 `result`、`checks`、`every`。 */
  top: Record<string, unknown>
  /** 有先后：前几个做，后面的是候补。 */
  posts: Record<string, string[]>
  /** 页里不能写时限和同时几份；测试别的情形时直接改开始时固定的那一份。 */
  limits?: FlowDefinition['limits']
}

/** 一步的简写；岗位名缺省和步骤同名。 */
export const pageStep = (
  id: string,
  goal: string,
  short: Gives,
  over: Partial<PageStep> = {},
): PageStep => ({ id, post: id, do: goal, gives: pageGives(short), ...over })

export const flowPage = (
  id: string,
  posts: FlowPage['posts'],
  steps: PageStep[],
  over: Partial<FlowPage> = {},
): FlowPage => ({ id, description: '测试用的做法', steps, posts, top: {}, ...over })

/** 走完给本人看一次。 */
export const LOOK = { checks: ['human_confirm'] }
const JUDGE = { verdict: ['ok', 'fix'], 'must?': 'list' } as const
const FIX = { back: { when: { verdict: 'fix' }, max: 2 } }

/** 三个人各写一份、合一稿、复核、给本人看。 */
export const threeDrafts = (over: Partial<FlowPage> = {}): FlowPage =>
  flowPage(
    'three-drafts',
    { writer: ['aa', 'bb', 'cc'], lead: ['demo-bot'], reviewer: ['bb'] },
    [
      pageStep(
        'draft',
        '独立写一份方案，写明没把握的地方',
        { plan: 'doc', unsure: 'line' },
        { post: 'writer', copies: 3, different_models: true },
      ),
      pageStep(
        'merge',
        '把几份方案合成一稿，写明取了谁的、舍了什么、为什么',
        { plan: 'doc', choices: 'list' },
        { post: 'lead', after: ['draft'], at_least: 2 },
      ),
      pageStep('review', '复核这一稿，有必须改的就退回，逐条写清要改什么', JUDGE, {
        ...{ post: 'reviewer', after: ['merge'], not_by: ['merge'], other_model: ['merge'] },
        ...FIX,
      }),
    ],
    { description: '多方独立出方案', top: { result: 'merge', ...LOOK }, ...over },
  )
/** 一人做、一人核、给本人看。 */
export const makeAndCheck = (
  maker: string,
  checker: string,
  over: Partial<FlowPage> = {},
): FlowPage =>
  flowPage(
    'make-and-check',
    { maker: [maker], checker: [checker] },
    [
      pageStep('make', '把这件事做出来，交完整的结果', { result: 'doc' }, { post: 'maker' }),
      pageStep('check', '核一遍，有必须改的就退回，逐条写清要改什么', JUDGE, {
        ...{ post: 'checker', after: ['make'], not_by: ['make'], other_model: ['make'] },
        ...FIX,
      }),
    ],
    { description: '一人做一人核', top: { result: 'make', ...LOOK }, ...over },
  )
/** 几步同时开始，都交了再合；`who` 是每一步的人，同一个人可以占好几步。 */
export const sideBySide = (
  limits: FlowDefinition['limits'],
  who: Record<string, string>,
  over: Partial<FlowPage> = {},
): FlowPage => {
  const steps = threeDrafts().steps as [PageStep, PageStep]
  const { copies: _c, different_models: _m, ...draft } = steps[0]
  const { at_least: _l, ...merge } = steps[1]
  const ids = Object.keys(who)
  return threeDrafts({
    ...{ id: 'side-by-side', limits, top: {} },
    posts: {
      ...Object.fromEntries(Object.entries(who).map(([id, one]) => [id, [one]])),
      lead: ['demo-bot'],
    },
    steps: [...ids.map((id) => ({ ...draft, id, post: id })), { ...merge, after: ids }],
    ...over,
  })
}

// ---------- 写进数据目录 ----------

const pagePath = (home: string, id: string) =>
  join(raindownPaths(home).brain, 'skills', id, 'SKILL.md')
export const pageText = (p: FlowPage): string =>
  playbookText(p.id, { kind: 'demo', steps: p.steps, ...p.top }, { description: p.description })

/** 存成知识库里的页，一次提交；和现在一样的不动。 */
export async function savePages(home: string, pages: readonly FlowPage[]): Promise<void> {
  const changed = pages.filter((p) => {
    const path = pagePath(home, p.id)
    return !existsSync(path) || readFileSync(path, 'utf8') !== pageText(p)
  })
  for (const p of changed) writeText(pagePath(home, p.id), pageText(p))
  if (changed.length > 0) await commitAll(home)
}

/** 填岗位：照页面和命令行用的那个改法改项目文件。 */
export function setPosts(home: string, workspace: string, posts: FlowPage['posts']): void {
  for (const [item, next] of Object.entries(posts))
    setItem(home, workspace, { section: 'posts', item, next })
}
/** 改项目文件里的一项岗位或开关，照页面用的那个改法。 */
export function setItem(home: string, workspace: string, edit: WorkspaceItemEdit): void {
  const read = readWorkspaceItemsSync(home, workspace)
  const text = read && editWorkspaceItem(read.text, edit)
  if (read === null || text === null) throw new Error(`${workspace} 的 ${edit.item} 没改成`)
  if (text !== read.text) writeText(join(raindownPaths(home).workspaces, read.name), text)
}

const taken = new Map<string, ReturnType<KnowledgeSnapshots['take']>>()
/** 同一个提交只取一次快照：各份复制出来的数据目录共用。 */
export function pageKnowledge(home: string): KnowledgeSnapshots {
  const { brain } = raindownPaths(home)
  const real = knowledgeSnapshots(brain)
  return {
    ...real,
    take() {
      const head = readFileSync(join(brain, '.git', 'HEAD'), 'utf8').trim()
      const ref = head.startsWith('ref: ') ? join(brain, '.git', head.slice(5)) : null
      if (ref === null || !existsSync(ref)) return real.take()
      const commit = readFileSync(ref, 'utf8').trim()
      const snap = taken.get(commit) ?? real.take()
      taken.set(commit, snap)
      return snap
    },
  }
}
