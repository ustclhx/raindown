import { z } from 'zod'
import { WORKSPACE_ID_RE } from './common.ts'
import { defaultGithubConfig, githubConfigSchema } from './github.ts'
import { defaultSupervisorConfig, supervisorConfigSchema } from './supervisor.ts'

/** `config/workspaces/<id>.yaml` 的格式（resource-registry）。 */

export const WORKSPACE_KIND_PROBLEM = '种类只能写 product（产品）或 function（职能）'

const shared = {
  id: z
    .string()
    .regex(WORKSPACE_ID_RE, '项目标识只能用小写字母、数字和连字符，并以字母或数字开头')
    .meta({ description: 'workspace id，与文件名一致；标识写作 ws/<id>' }),
  name: z.string().min(1).meta({ description: '显示名称' }),
  description: z.string().min(1).meta({ description: '一句话说明' }),
  supervisor: supervisorConfigSchema
    .default(defaultSupervisorConfig)
    .meta({ description: 'supervisor 设置（add-m1-supervisor）；缺省全部取默认值' }),
  github: githubConfigSchema
    .default(defaultGithubConfig)
    .meta({ description: 'PR 订阅与直通设置（D11）；缺省不轮询 PR' }),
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
