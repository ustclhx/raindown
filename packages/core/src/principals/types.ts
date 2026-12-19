import { z } from 'zod'
import { HUB_ISSUED_ACTORS, RESERVED_ACTORS } from '../ledger/common.ts'
import { workspaceRef } from '../schema/common.ts'

/**
 * 角色（能领任务的身份，add-role-claims D1–D5）的类型与角色文件模式。
 * 文件 `config/principals/<标识>.yaml`；在账本、接口和命令行输出里写成身份 `role:<标识>`。
 */

/** 角色标识：2–24 个小写字母、数字或连字符，以字母开头（D2）。 */
export const PRINCIPAL_ID_RE = /^[a-z][a-z0-9-]{1,23}$/

/**
 * 不能用作角色标识的名字（不区分大小写）：保留身份，以及 `raindown role` 的子命令名
 * （免得 `raindown role trial show` 这类命令被解析成别的意思，D2、D16）。
 */
export const PRINCIPAL_RESERVED_IDS = [
  ...RESERVED_ACTORS,
  ...HUB_ISSUED_ACTORS,
  'list',
  'show',
  'add',
  'edit',
  'remove',
  'credential',
  'config',
  'trial',
  'start',
] as const

export const PRINCIPAL_KINDS = ['human', 'automated'] as const
/** human：人带着的 agent（凭据为代交凭据）；automated：自动化（凭据为角色凭据）。 */
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number]

/** 另开的能力；本期只有建交付任务。 */
export const PRINCIPAL_CAPABILITIES = ['task_create'] as const
export type PrincipalCapability = (typeof PRINCIPAL_CAPABILITIES)[number]

export const PRINCIPAL_NAME_MAX = 40
export const PRINCIPAL_WORKSPACES_MAX = 64
export const CLAIM_MINUTES_MIN = 5
export const CLAIM_MINUTES_MAX = 10_080
export const CLAIM_MINUTES_DEFAULT = 120

const codePoints = (text: string) => [...text].length

export const principalId = z
  .string()
  .regex(PRINCIPAL_ID_RE, '角色标识只能用 2–24 个小写字母、数字或连字符，并以字母开头')
  .refine((id) => !(PRINCIPAL_RESERVED_IDS as readonly string[]).includes(id.toLowerCase()), {
    message: `角色标识不能是 ${PRINCIPAL_RESERVED_IDS.join('、')}`,
  })
  .meta({ description: '角色标识，也是文件名 config/principals/<标识>.yaml' })

const unique = (items: readonly string[]) => new Set(items).size === items.length

/** 角色文件 `config/principals/<标识>.yaml` 的内容（D2）。标识取自文件名，不写在文件里。 */
export const principalFile = z
  .strictObject({
    name: z
      .string()
      .refine((name) => codePoints(name) >= 1 && codePoints(name) <= PRINCIPAL_NAME_MAX, {
        message: `显示名要 1–${PRINCIPAL_NAME_MAX} 个字`,
      })
      // 运行时按码点计数；导出的 JSON Schema 另写上同样的长度限制。
      .meta({
        description: `显示名，1–${PRINCIPAL_NAME_MAX} 个字`,
        minLength: 1,
        maxLength: PRINCIPAL_NAME_MAX,
      }),
    kind: z.enum(PRINCIPAL_KINDS).meta({
      description:
        'human：人带着的 agent；automated：自动化。一经签发凭据或用角色凭据写进账本就不能再变',
    }),
    owner: z.literal('user').meta({ description: '负责人；本期只能是 user（使用者本人）' }),
    workspaces: z
      .array(workspaceRef)
      .min(1, '至少要能进一个项目')
      .max(PRINCIPAL_WORKSPACES_MAX, `最多 ${PRINCIPAL_WORKSPACES_MAX} 个项目`)
      .refine(unique, { message: '项目不能重复' })
      .meta({
        description: `能进哪些项目，1–${PRINCIPAL_WORKSPACES_MAX} 个，不重复`,
        uniqueItems: true,
      }),
    can: z
      .array(z.enum(PRINCIPAL_CAPABILITIES))
      .refine(unique, { message: '能力不能重复' })
      .meta({ description: '另开的能力；本期只能写 task_create', uniqueItems: true }),
    claim_minutes: z
      .number()
      .int('领取时长要是整数分钟')
      .min(CLAIM_MINUTES_MIN, `领取时长至少 ${CLAIM_MINUTES_MIN} 分钟`)
      .max(CLAIM_MINUTES_MAX, `领取时长最多 ${CLAIM_MINUTES_MAX} 分钟`)
      .default(CLAIM_MINUTES_DEFAULT)
      .meta({
        description: `领取时长（分钟），${CLAIM_MINUTES_MIN}–${CLAIM_MINUTES_MAX}，缺省 ${CLAIM_MINUTES_DEFAULT}`,
      }),
  })
  .meta({
    title: '角色文件',
    description: '能领任务的身份：config/principals/<标识>.yaml。改这个文件立即生效',
  })
export type PrincipalFile = z.infer<typeof principalFile>

/** 加载后的角色：文件内容加上取自文件名的标识。 */
export interface Principal {
  id: string
  name: string
  kind: PrincipalKind
  owner: 'user'
  workspaces: string[]
  can: PrincipalCapability[]
  claim_minutes: number
}

/** 角色身份的前缀：账本与接口里写成 `role:<标识>`（D1、D4）。 */
export const ROLE_ACTOR_PREFIX = 'role:'

export const roleActor = (id: string): string => `${ROLE_ACTOR_PREFIX}${id}`

/** `role:<合法标识>` 返回标识，其他返回 null。 */
export function parseRoleActor(actor: string): string | null {
  if (!actor.startsWith(ROLE_ACTOR_PREFIX)) return null
  const id = actor.slice(ROLE_ACTOR_PREFIX.length)
  return principalId.safeParse(id).success ? id : null
}

/** 角色凭据明文的前缀（与绑定令牌的 `fht_` 区分，D3）。 */
export const ROLE_TOKEN_PREFIX = 'fhr_'

/**
 * 认证出的角色凭据（D3、D4）：编号、签发时的类别、是否代交凭据（`delegate === (kind === 'human')`）。
 * 账本里的凭据快照另由 `Caller.principal.id` 补 `role_id`（第 1 节）。
 */
export interface RoleCredential {
  id: string
  kind: PrincipalKind
  delegate: boolean
}

/**
 * 交付服务看到的调用者（D5），由 `callerFrom(auth, actor)` 从认证结果推导：
 * - `user`：真正的本人，使用者令牌且没有降级，或已认证的网页会话；
 * - `role`：角色凭据认证出的角色与凭据；
 * - `other`：降级的身份、唤醒、派工、节点。
 */
export type Caller =
  | { kind: 'user' }
  | { kind: 'role'; principal: Principal; credential: RoleCredential }
  | { kind: 'other'; actor: string }
