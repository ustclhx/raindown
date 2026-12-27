import { z } from 'zod'
import { automationRules } from '../automation/schema.ts'
import { workspaceRef } from '../schema/common.ts'
import {
  CLAIM_MINUTES_DEFAULT,
  CLAIM_MINUTES_MAX,
  CLAIM_MINUTES_MIN,
  codePoints,
  MAX_ACTIVE_DEFAULT,
  MAX_ACTIVE_MAX,
  MAX_ACTIVE_MIN,
  PRINCIPAL_CAPABILITIES,
  PRINCIPAL_CAPABILITIES_DESCRIPTION,
  PRINCIPAL_KINDS,
  PRINCIPAL_NAME_MAX,
  PRINCIPAL_WORKSPACES_MAX,
  principalModel,
  principalReadsExternal,
  principalWake,
  uniqueItems,
} from './types.ts'

/*
 * 角色文件的模式单独放一个文件：它要引用自动化规则模式（`automation/schema.ts`），而规则模式经数据源模式
 * 又引用 `types.ts`；放在 `types.ts` 里会形成模块循环，先加载 `types.ts` 时数据源模式读不到角色标识。
 */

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
      .refine(uniqueItems, { message: '项目不能重复' })
      .meta({
        description: `能进哪些项目，1–${PRINCIPAL_WORKSPACES_MAX} 个，不重复`,
        uniqueItems: true,
      }),
    can: z
      .array(z.enum(PRINCIPAL_CAPABILITIES))
      .refine(uniqueItems, { message: '能力不能重复' })
      .meta({
        description: PRINCIPAL_CAPABILITIES_DESCRIPTION,
        uniqueItems: true,
      }),
    claim_minutes: z
      .number()
      .int('领取时长要是整数分钟')
      .min(CLAIM_MINUTES_MIN, `领取时长至少 ${CLAIM_MINUTES_MIN} 分钟`)
      .max(CLAIM_MINUTES_MAX, `领取时长最多 ${CLAIM_MINUTES_MAX} 分钟`)
      .default(CLAIM_MINUTES_DEFAULT)
      .meta({
        description: `领取时长（分钟），${CLAIM_MINUTES_MIN}–${CLAIM_MINUTES_MAX}，缺省 ${CLAIM_MINUTES_DEFAULT}`,
      }),
    // 不设缺省值：没写的角色读出来也没有这一项，改别的字段时就不会补写进文件（add-bot-connect D13）。
    max_active: z
      .number()
      .int('同时做几张要是整数')
      .min(MAX_ACTIVE_MIN, `同时至少做 ${MAX_ACTIVE_MIN} 张`)
      .max(MAX_ACTIVE_MAX, `同时最多做 ${MAX_ACTIVE_MAX} 张`)
      .optional()
      .meta({
        description: `同时最多做几张任务，${MAX_ACTIVE_MIN}–${MAX_ACTIVE_MAX}，不写就是 ${MAX_ACTIVE_DEFAULT}`,
      }),
    // 不设缺省值：没写的不补写进文件（add-flows D7）。
    model: principalModel.optional(),
    reads_external: principalReadsExternal,
    wake: principalWake.optional(),
    automation: automationRules.optional(),
  })
  .meta({
    title: '角色文件',
    description: '能领任务的身份：config/principals/<标识>.yaml。改这个文件立即生效',
  })
export type PrincipalFile = z.infer<typeof principalFile>
