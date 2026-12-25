import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { botProgress } from '../bot-progress/schema.ts'
import { KB_NAME_RE } from '../kb/paths.ts'
import { principalId, uniqueItems } from '../principals/types.ts'
import { botListItem, botLists } from './list-schema.ts'
import { BOT_SKIP_REASONS, BOT_SYNC_FAILURES, type BotRegistration } from './types.ts'

/** bot 存档在磁盘上的三种格式（add-bot-archive D2、D4、D6）：登记文件、清单、核对状态。 */

export const BOT_FILE_MAX_BYTES = 64 * 1024
export const BOT_NAME_MAX = 40
const PATHS_MAX = 200
const ROLES_MAX = 16

/** 控制字符、反斜杠，以及文件系统给不出原字节时的替换字符。 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 要找的就是控制字符
export const UNSAFE_NAME_RE = /[\u0000-\u001f\u007f-\u009f\\\ufffd]/

export const botId = z
  .string()
  .regex(KB_NAME_RE, 'bot 的标识只能用 1–64 个小写字母、数字或短横线（-），并以字母或数字开头')
  .meta({ description: 'bot 的标识，与文件名一致；建好不能改' })

/** 登记里相对 bot 文件夹的一条路径；`what` 用在说明里。不认通配符，写什么就是什么。 */
const botPath = (what: string, example: string) =>
  z
    .string()
    .min(1, `${what}不能为空`)
    .max(1000, `${what}太长`)
    .refine(
      (p) =>
        !UNSAFE_NAME_RE.test(p) &&
        !p
          .replace(/\/$/, '')
          .split('/')
          .some((s) => s === '' || s === '.' || s === '..'),
      `要写成相对 bot 文件夹的路径，例如 ${example}；不能以 / 开头，也不能含 . 或 .. 段`,
    )

/** `config/bots/<标识>.yaml`（D2）。平台差异只写在这里，代码不认识任何一家平台。 */
export const botFile = z
  .strictObject({
    id: botId,
    name: z
      .string()
      .trim()
      .min(1, '请填写名称')
      .max(BOT_NAME_MAX, `名称最多 ${BOT_NAME_MAX} 个字`)
      .meta({ description: '显示名称' }),
    root: z
      .string()
      .max(1000, '文件夹的路径太长')
      .refine(
        (p) => isAbsolute(p) && !UNSAFE_NAME_RE.test(p) && !p.split('/').includes('..'),
        '要写文件夹的完整路径，从 / 开始，不能用 ~ 开头，也不能含 ..',
      )
      .meta({
        description: 'bot 文件夹的绝对路径，登记后不能改；不写就不存档，这时要写 progress',
      })
      .exactOptional(),
    exclude: z
      .array(botPath('不存的路径', 'AGENTS.md 或 cache/'))
      .max(PATHS_MAX, `不存的路径最多 ${PATHS_MAX} 条`)
      .refine(uniqueItems, '不存的路径不能重复')
      .default([])
      .meta({ description: '不存的路径，相对 root；目录以 / 结尾' }),
    append_only: z
      .array(
        botPath('只能补行的文件', 'MEMORY.md 或 notes/plan.md').refine(
          (p) => /\.md$/i.test(p),
          '只能写 .md 文件，逐个写，不能写目录',
        ),
      )
      .max(PATHS_MAX, `只能补行的文件最多 ${PATHS_MAX} 个`)
      .refine(uniqueItems, '只能补行的文件不能重复')
      .default([])
      .meta({
        description:
          '只能补行的文件，相对 root，只能是 .md，不支持通配符。平台会把直接删掉的行补回去的文件写在这里',
      }),
    lists: botLists.default([]),
    roles: z
      .array(principalId)
      .max(ROLES_MAX, `对应的角色最多 ${ROLES_MAX} 个`)
      .refine(uniqueItems, '对应的角色不能重复')
      .default([])
      .meta({ description: '对应的角色标识；只用来连到角色页' }),
    progress: botProgress.exactOptional(),
  })
  .superRefine((b, ctx) => {
    if (b.root !== undefined) return
    if (b.progress === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['root'],
        message: '要写 bot 的文件夹；只看平台进度、不存档的，就要写 progress',
      })
    if (b.exclude.length > 0)
      ctx.addIssue({ code: 'custom', path: ['exclude'], message: '没有写 root，用不上不存的名单' })
    if (b.append_only.length > 0)
      ctx.addIssue({
        code: 'custom',
        path: ['append_only'],
        message: '没有写 root，不存档，用不上只能补行的文件',
      })
    if (b.lists.length > 0)
      ctx.addIssue({
        code: 'custom',
        path: ['lists'],
        message: '没有写 root，不存档，平台上的清单没有地方存',
      })
  })
  .meta({
    title: 'Raindown bot',
    description: 'config/bots/<标识>.yaml 的内容；root 和 progress 至少写一个',
    anyOf: [{ required: ['root'] }, { required: ['progress'] }],
  }) satisfies z.ZodType<BotRegistration>

const count = z.number().int().nonnegative()

/** 存档里的清单 `archive.json`（D4）。 */
export const botManifest = z.strictObject({
  version: z.literal(1),
  files: z.array(z.strictObject({ path: z.string(), sha256: z.string(), bytes: count })),
  skipped: z.array(
    z.strictObject({
      path: z.string(),
      reason: z.enum(BOT_SKIP_REASONS),
      count,
      rules: z.array(z.string()).optional(),
    }),
  ),
  lists: z
    .array(z.strictObject({ title: z.string(), source: z.string(), items: z.array(botListItem) }))
    .optional(),
})

const time = z.iso.datetime()

/** `state/bot-archive.json`（D6）：按标识一项。 */
export const botStatusFile = z.record(
  z.string(),
  z.strictObject({
    first_attempt_at: time.nullable(),
    last_attempt_at: time.nullable(),
    last_success_at: time.nullable(),
    failure: z.enum(BOT_SYNC_FAILURES).nullable(),
    consecutive_failures: count,
    // 旧的状态文件里没有下面两项。
    lists: z
      .array(
        z.strictObject({
          source: z.string(),
          title: z.string(),
          last_success_at: time.nullable(),
          failed_since: time.nullable(),
          reason: z.string().nullable(),
        }),
      )
      .default([]),
    restored: z
      .array(z.strictObject({ commit: z.string(), paths: z.array(z.string()) }))
      .default([]),
  }),
)
