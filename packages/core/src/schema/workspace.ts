import { z } from 'zod'
import { deliverableName } from '../deliverables/schema.ts'
import { principalId, uniqueItems } from '../principals/types.ts'
import { WORKSPACE_ID_RE } from './common.ts'

/** `config/workspaces/<id>.yaml` 的格式（resource-registry）。 */

export const WORKSPACE_KIND_PROBLEM = '种类只能写 product（产品）或 function（职能）'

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
      .meta({ description: '从对话起的、它派出的活用哪份交付约定；不写就是 general' }),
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

const shared = {
  id: z
    .string()
    .regex(WORKSPACE_ID_RE, '项目标识只能用小写字母、数字和短横线（-），并以字母或数字开头')
    .meta({ description: 'workspace id，与文件名一致；标识写作 ws/<id>' }),
  name: z.string().min(1).meta({ description: '显示名称' }),
  description: z.string().min(1).meta({ description: '一句话说明' }),
  entry: entryOrUnset.optional(),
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
