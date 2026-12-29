import { z } from 'zod'
import { deliverableName } from '../deliverables/schema.ts'
import { SKILL_NAME_RE } from '../kb/paths.ts'
import { FLOW_SEATS_MAX, flowKey } from '../ledger/basis.ts'
import { principalId, uniqueItems } from '../principals/types.ts'
import { WORKSPACE_ID_RE } from './common.ts'

/** `config/workspaces/<id>.yaml` 的格式（resource-registry）。 */

export const WORKSPACE_KIND_PROBLEM = '种类只能写 product（产品）或 function（职能）'

const skillName = z.string().regex(SKILL_NAME_RE, '要写做法页的名字，例如 weekly-report')

/**
 * 项目的总入口（add-conversation D6）：谁负责听懂使用者的话、把活派出去。放在项目上，所以最多一个。
 * 角色此刻够不够格（能进项目、开了建任务能力、不能读外部内容）由中枢用的时候核对。
 */
export const workspaceEntry = z
  .strictObject({
    role: principalId.meta({ description: '总入口是哪个角色' }),
    can_send_to: z
      .array(principalId)
      .min(1)
      .refine(uniqueItems, '同一个角色只能写一次')
      .optional()
      .meta({ description: '能派给哪些角色；不写就是这个项目里全部在用的' }),
    deliverable: deliverableName
      .optional()
      .meta({ description: '升级前写的交付约定名；general 等同没写，别的名字要改选 playbook' }),
    playbook: skillName
      .optional()
      .meta({ description: '它派出的活按哪一页做法；不写就用自带的通用约定' }),
    paused: z.boolean().optional().meta({ description: '暂停：不再派活，也不能建任务' }),
  })
  .meta({ description: '项目的总入口' })
export type WorkspaceEntry = z.infer<typeof workspaceEntry>

/**
 * 项目文件一直允许自己加项，`entry` 可能早就被用来写别的（例如入口文件）。不合总入口格式的当作没设，
 * 整个项目照常读出来；保存总入口时会换掉它，换之前由中枢告诉使用者（`EntryService.leftover`）。
 */
const entryOrUnset = z.preprocess(
  (v) => (workspaceEntry.safeParse(v).success ? v : undefined),
  workspaceEntry.optional(),
)

/** 一个岗位由谁担任：有先后，前几个做，后面的是候补。 */
export const postPeople = z
  .array(principalId)
  .min(1, '至少写一个角色')
  .max(FLOW_SEATS_MAX, `最多写 ${FLOW_SEATS_MAX} 个角色`)
  .refine(uniqueItems, '同一个角色只能写一次')
  .meta({ description: '由谁担任，有先后：要几份就用前几个，后面的是候补', uniqueItems: true })
const switchedAt = (description: string) =>
  z.iso
    .datetime({ offset: true, error: '要写本人打开它的时刻，例如 2026-12-30T15:00:00+08:00' })
    .optional()
    .meta({ description })
/** 一页做法在这个项目里打开了什么；值是本人打开它的时刻，没写就是没打开。 */
export const playbookSwitch = z.strictObject({
  auto: switchedAt('什么时候打开的自己开始'),
  entry: switchedAt('什么时候让总入口能用它开工'),
})
export type PlaybookSwitch = z.infer<typeof playbookSwitch>
/** 打开它以后又把那一页删了重建的，不算打开：`added` 是这一页最近一次从没有到有的时刻（毫秒）。 */
export const switchedOn = (at: string | undefined, added: number | null): boolean =>
  at !== undefined && (added === null || added <= Date.parse(at))
export type Posts = Readonly<Record<string, readonly string[]>>

const POSTS = { key: flowKey, value: postPeople } as const
const PLAYBOOKS = { key: skillName, value: playbookSwitch } as const

/** 手写坏的一项：在哪、怎么改。 */
export interface WorkspaceItemProblem {
  section: 'posts' | 'playbooks'
  /** 哪个岗位、哪一页；整段写坏的为 null。 */
  item: string | null
  message: string
}
/** 逐项读：坏一项只有那一项不生效，别的照常。 */
function goodItems<T>(
  section: WorkspaceItemProblem['section'],
  { key, value }: { key: z.ZodType<string>; value: z.ZodType<T> },
  raw: unknown,
): { items: Record<string, T>; problems: WorkspaceItemProblem[] } {
  const problems: WorkspaceItemProblem[] = []
  if (raw === undefined || raw === null) return { items: {}, problems }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    const message =
      section === 'posts'
        ? '要写成“岗位: [角色, …]”，例如 writer: [aa, bb]'
        : '要写成“做法页: { auto: 打开的时刻 }”'
    return { items: {}, problems: [{ section, item: null, message }] }
  }
  const good = Object.entries(raw).flatMap(([item, v]): [string, T][] => {
    const parsed = [key.safeParse(item), value.safeParse(v)] as const
    if (parsed[0].success && parsed[1].success) return [[item, parsed[1].data]]
    const issue = (parsed[0].error ?? parsed[1].error)?.issues[0]
    const message = issue?.code === 'invalid_type' ? '写法不对，要写成一个名单' : issue?.message
    problems.push({
      section,
      item,
      message:
        section === 'playbooks' && issue?.code !== 'custom' && issue?.code !== 'invalid_format'
          ? '只能写 auto、entry，值是打开的时刻'
          : (message ?? '写法不对'),
    })
    return []
  })
  return { items: Object.fromEntries(good), problems }
}
/** 项目文件里的岗位和做法的开关（add-playbook-flows F3）。 */
export function workspaceItems(raw: { posts?: unknown; playbooks?: unknown }): {
  posts: Record<string, string[]>
  playbooks: Record<string, PlaybookSwitch>
  problems: WorkspaceItemProblem[]
} {
  const posts = goodItems('posts', POSTS, raw.posts)
  const playbooks = goodItems('playbooks', PLAYBOOKS, raw.playbooks)
  return {
    posts: posts.items,
    playbooks: playbooks.items,
    problems: [...posts.problems, ...playbooks.problems],
  }
}
const postsOrGood = z.preprocess(
  (v) => workspaceItems({ posts: v }).posts,
  z.record(POSTS.key, POSTS.value).meta({ description: '每个岗位由谁担任' }),
)
const playbooksOrGood = z.preprocess(
  (v) => workspaceItems({ playbooks: v }).playbooks,
  z
    .record(PLAYBOOKS.key, PLAYBOOKS.value)
    .meta({ description: '哪几页做法可以自己开始、总入口能用哪几页' }),
)

const shared = {
  id: z
    .string()
    .regex(WORKSPACE_ID_RE, '项目标识只能用小写字母、数字和短横线（-），并以字母或数字开头')
    .meta({ description: 'workspace id，与文件名一致；标识写作 ws/<id>' }),
  name: z.string().min(1).meta({ description: '显示名称' }),
  description: z.string().min(1).meta({ description: '一句话说明' }),
  entry: entryOrUnset.optional(),
  posts: postsOrGood.optional(),
  playbooks: playbooksOrGood.optional(),
}

export const productWorkspace = z
  .looseObject({
    ...shared,
    kind: z.literal('product').meta({ description: '产品 workspace，可以拥有资源' }),
    repos: z.array(z.string().min(1)).meta({ description: '关联项目仓库的本地路径' }),
  })
  .meta({ title: 'product workspace' })

export const functionWorkspace = z
  .looseObject({
    ...shared,
    kind: z.literal('function').meta({ description: '职能 workspace，不能拥有资源' }),
    repos: z.array(z.string().min(1)).optional().meta({ description: '关联仓库的本地路径' }),
  })
  .meta({ title: 'function workspace' })

export const workspaceSchema = z
  .discriminatedUnion('kind', [productWorkspace, functionWorkspace], {
    error: (issue) => (issue.code === 'invalid_union' ? WORKSPACE_KIND_PROBLEM : undefined),
  })
  .meta({ title: 'Raindown workspace', description: 'config/workspaces/<id>.yaml 的内容' })

export type WorkspaceConfig = z.infer<typeof workspaceSchema>
