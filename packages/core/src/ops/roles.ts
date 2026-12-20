import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import type {
  AffectedGroup,
  AffectedTasksView,
  PrincipalView,
  RoleCredentialView,
  RoleSummaryView,
} from '../ledger/protocol.ts'
import { hubTokenId } from '../ledger/protocol.ts'
import { fail } from '../result.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/**
 * 角色管理（add-role-claims D16）：列出、查看、新建、修改、删除角色，撤销角色凭据。
 * "角色"是能领任务的身份（`config/principals/`）；托管任务用的执行配置不在这里。
 * 都只给使用者本人：MCP 不列出，命令行在 `run` 开头 `requireUser`，接口在定义上 `userOnly: true`。
 * 标识与各字段的取值由中枢逐字段核对（`invalid_role`），这里只核对类型。
 */

const client = (ctx: OpContext) => new HubClient(ctx)

const KIND_LABEL: Record<string, string> = {
  human: '人带着的 agent（代你交）',
  automated: '自动化',
}
const kindLabel = (kind: string) => KIND_LABEL[kind] ?? kind

const GROUP_LABEL: Record<AffectedGroup, string> = {
  running: '进行中',
  blocked: '等回答或其他卡住',
  verifying: '等验收',
  expired: '已到期，等你安排',
  assigned: '指给它的待领',
}

/** 受影响的任务：按组列出（空组不出现），写明能怎么处理。 */
/** 删除角色时没删掉的凭据文件。 */
export function describeFilesLeft(paths: readonly string[]): string {
  if (paths.length === 0) return ''
  return [
    '凭据已全部撤销。以下凭据文件没能删除，请手动删除它们。',
    ...paths.map((p) => `  ${p}`),
  ].join('\n')
}

export function describeAffected(affected: AffectedTasksView): string {
  if (affected.length === 0) return ''
  return [
    '它手里还有这些任务，中枢没有自动放回或改派，需要你处理：',
    ...affected.flatMap((g) => [
      `${GROUP_LABEL[g.group]}（${g.actions.includes('change_assignee') ? '可以改派' : '可以接管或转给别的角色'}）：`,
      ...g.tasks.map((t) => `  ${t.id} ${t.goal}${t.due_at ? `（截止 ${t.due_at}）` : ''}`),
    ]),
  ].join('\n')
}

function describeRole(role: PrincipalView): string {
  return [
    `${role.name}（${role.id}）`,
    `类别：${kindLabel(role.kind)}`,
    `项目：${role.workspaces.join('、')}`,
    `另开的能力：${role.can.length > 0 ? role.can.join('、') : '无'}`,
    `领取时长：${role.claim_minutes} 分钟`,
  ].join('\n')
}

const summaryLine = (r: RoleSummaryView) =>
  r.role
    ? `${r.id}  ${r.role.name}  ${kindLabel(r.role.kind)}  项目 ${r.role.workspaces.join('、')}  有效凭据 ${r.active_credentials}${r.last_used_at ? `  最近使用 ${r.last_used_at}` : ''}`
    : `${r.id}  文件有问题：${r.problems.map((p) => (p.path ? `${p.path} ${p.message}` : p.message)).join('；')}`

const credentialLine = (c: RoleCredentialView) =>
  [
    `  ${c.id}  ${c.delegate ? '代交凭据' : '角色凭据'}`,
    c.revoked_at ? `已撤销 ${c.revoked_at}` : '有效',
    `签发 ${c.issued_at}`,
    c.last_used_at ? `最近使用 ${c.last_used_at}` : '从未使用',
    c.file ? `文件 ${c.file}` : '',
  ]
    .filter(Boolean)
    .join('  ')

const roleId = z.string().min(1).max(200).meta({ description: '角色标识' })
const fields = {
  name: z.string().max(200).meta({ description: '显示名，1–40 字' }),
  kind: z.string().max(40).meta({ description: 'human（人带着的 agent）或 automated（自动化）' }),
  workspace: z
    .array(z.string().max(200))
    .min(1)
    .max(200)
    .meta({ description: '能进的项目（ws/<id>），可以写多次' }),
  can: z
    .array(z.string().max(40))
    .max(10)
    .meta({ description: '另开的能力；本期只有 task_create' }),
  claim_minutes: z.number().meta({ description: '领取时长（分钟），5–10080，缺省 120' }),
}

export const roleListOp = defineOperation({
  name: 'role_list',
  cli: 'role list',
  summary: '列出全部角色（能领任务的身份）：名字、类别、项目、有效凭据数（只限使用者本人）',
  input: z.strictObject({}),
  access: 'read',
  userOnly: true,
  run: async (_input: Record<string, never>, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('roles-list')
  },
  human: ({ roles }) =>
    roles.length === 0
      ? '还没有角色。用 raindown role add 新建一个。'
      : roles.map(summaryLine).join('\n'),
})

export const roleShowOp = defineOperation({
  name: 'role_show',
  cli: 'role show',
  summary: '查看一个角色的设置和它的全部凭据（只限使用者本人；不显示凭据明文）',
  input: z.strictObject({ id: roleId }),
  positional: ['id'],
  access: 'read',
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('roles-show', undefined, { id: input.id })
  },
  human: ({ role, credentials }) =>
    [
      role.role ? describeRole(role.role) : summaryLine(role),
      `凭据（有效 ${role.active_credentials} 份）：`,
      ...(credentials.length > 0 ? credentials.map(credentialLine) : ['  还没有签发过凭据']),
    ].join('\n'),
})

export const roleAddOp = defineOperation({
  name: 'role_add',
  cli: 'role add',
  summary:
    '新建一个角色（能领任务的身份），写进 config/principals/<标识>.yaml 并提交（只限使用者本人）',
  input: z.strictObject({
    id: roleId,
    name: fields.name,
    kind: fields.kind,
    workspace: fields.workspace,
    can: fields.can.optional(),
    claim_minutes: fields.claim_minutes.optional(),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: {
      id: string
      name: string
      kind: string
      workspace: string[]
      can?: string[]
      claim_minutes?: number
    },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { workspace, ...rest } = input
    return client(ctx).request('roles-add', { ...rest, workspaces: workspace })
  },
  human: ({ role }) => `已建好角色：${describeRole(role)}`,
})

export const roleEditOp = defineOperation({
  name: 'role_edit',
  cli: 'role edit',
  summary:
    '修改角色的名字、类别、项目、能力或领取时长，下一次调用就生效（只限使用者本人；标识不能改）',
  input: z.strictObject({
    id: roleId,
    name: fields.name.optional(),
    kind: fields.kind.optional(),
    workspace: fields.workspace.optional(),
    can: fields.can.optional(),
    clear_can: z.boolean().optional().meta({
      description: '收回全部另开的能力（不能和 --can 一起用）；省略 --can 时能力保持不变',
    }),
    claim_minutes: fields.claim_minutes.optional(),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: {
      id: string
      name?: string
      kind?: string
      workspace?: string[]
      can?: string[]
      clear_can?: boolean
      claim_minutes?: number
    },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, workspace, clear_can, ...rest } = input
    if (clear_can && rest.can !== undefined) {
      return fail('usage', 'invalid_arguments', '--clear-can 与 --can 不能同时使用')
    }
    return client(ctx).request(
      'roles-edit',
      {
        ...rest,
        ...(clear_can ? { can: [] } : {}),
        ...(workspace === undefined ? {} : { workspaces: workspace }),
      },
      { id },
    )
  },
  human: ({ role, affected }) =>
    [`已修改角色：${describeRole(role)}`, describeAffected(affected)].filter(Boolean).join('\n'),
})

export const roleRemoveOp = defineOperation({
  name: 'role_remove',
  cli: 'role remove',
  summary:
    '删除一个角色：先撤销它的全部凭据，再删角色文件；不会自动放回它手里的任务（只限使用者本人）',
  input: z.strictObject({ id: roleId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('roles-remove', {}, { id: input.id })
  },
  human: ({ id, revoked, files_not_removed, affected }) =>
    [
      `已删除角色 ${id}，撤销了 ${revoked.length} 份凭据。`,
      describeFilesLeft(files_not_removed),
      describeAffected(affected),
    ]
      .filter(Boolean)
      .join('\n'),
})

export const roleCredentialRevokeOp = defineOperation({
  name: 'role_credential_revoke',
  cli: 'role credential revoke',
  summary: '撤销一份角色凭据，立即生效，并删掉它的凭据文件（只限使用者本人）',
  input: z.strictObject({ id: hubTokenId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('role-credentials-revoke', {}, { id: input.id })
  },
  human: ({ credential, role, credential_file, affected }) =>
    [
      `已撤销角色 ${role} 的凭据 ${credential.id}。`,
      credential_file.removed
        ? ''
        : `凭据文件没删掉：${credential_file.path}。本机会话还能读到旧值，但中枢会拒绝它；请手动删除这个文件。`,
      describeAffected(affected),
    ]
      .filter(Boolean)
      .join('\n'),
})
