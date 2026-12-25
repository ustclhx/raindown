import { z } from 'zod'
import { listPath, onePath } from '../bot-progress/schema.ts'
import { readOnlyCommand } from '../local-command/schema.ts'
import type { BotList, BotListItem } from './types.ts'

/** 登记文件里的 `lists` 一节，和存档里的清单项（add-bot-restore D7）。平台差异只写在登记里，代码不认识任何一家平台。 */

const LISTS_MAX = 5
const LABEL_MAX = 40
const FIELDS_MAX = 30
const VALUE_MAX = 1000

const label = (what: string) =>
  z
    .string()
    .min(1, `${what}不能为空`)
    .max(LABEL_MAX, `${what}最多 ${LABEL_MAX} 个字`)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 要找的就是控制字符
    .regex(/^(?!\s)[^\u0000-\u001f\u007f-\u009f]*(?<!\s)$/, `${what}前后不能有空格，也不能换行`)

const scalar = z.union([z.string(), z.number(), z.boolean()])
const fields = (description: string) =>
  z
    .record(label('字段名'), onePath)
    .refine((f) => Object.keys(f).length <= FIELDS_MAX, `最多 ${FIELDS_MAX} 个字段`)
    .meta({ description })

const botList = z
  .strictObject({
    title: label('清单的名字').meta({ description: '清单的名字，例如 日程；几份清单不能重名' }),
    command: readOnlyCommand('列出这份清单的全部内容，要一次给全'),
    items: z
      .union([z.literal(''), listPath], {
        error: '只能写点路径，例如 result.items；空串是输出本身',
      })
      .meta({ description: '列表在输出的哪里；空串表示输出本身就是列表' }),
    where: z
      .record(onePath, z.union([z.string().max(VALUE_MAX), z.number(), z.boolean()]))
      .meta({ description: '只要这个位置等于这个值的，例如 bot.id: demo-1' })
      .exactOptional(),
    fields: fields('要存的字段：显示名 → 在一项的哪里。每一项都必须有').refine(
      (f) => Object.keys(f).length > 0,
      '至少要写一个字段',
    ),
    optional: fields('有的项没有的字段：缺了或为 null 就不记').exactOptional(),
  })
  .superRefine((l, ctx) => {
    for (const name of Object.keys(l.optional ?? {})) {
      if (Object.hasOwn(l.fields, name))
        ctx.addIssue({ code: 'custom', path: ['optional', name], message: '和 fields 里的重名了' })
    }
  })

export const botLists = z
  .array(botList)
  .max(LISTS_MAX, `最多 ${LISTS_MAX} 份清单`)
  .superRefine((lists, ctx) => {
    const seen = new Set<string>()
    lists.forEach(({ title }, i) => {
      if (seen.has(title))
        ctx.addIssue({ code: 'custom', path: [i, 'title'], message: '和前面的清单重名了' })
      seen.add(title)
    })
  })
  .meta({
    description:
      '平台上的清单（日程、工具这类不在文件里的内容）从哪读，每次存档时读、随存档按版本保存。命令以中枢的身份运行，是不是真的只读由登记的人负责',
  }) satisfies z.ZodType<BotList[]>

export const botListItem = z.record(z.string(), scalar) satisfies z.ZodType<BotListItem>
