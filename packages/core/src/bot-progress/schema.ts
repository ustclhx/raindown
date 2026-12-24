import { z } from 'zod'
import { readOnlyCommand } from '../local-command/schema.ts'
import { PATH_RE } from './paths.ts'
import {
  type ANSWER_FIELDS,
  type BotAnswersConfig,
  type BotProgressConfig,
  PROGRESS_STATES,
  type ProgressItem,
  type ProgressSnapshot,
} from './types.ts'

/** 登记文件里的 `progress` 一节，和快照落盘、跨进程时的样子（add-platform-progress D1、D2、D4）。 */

/** 下一页命令里放游标的参数。 */
export const CURSOR_ARG = '{cursor}'
const PATH_MAX = 200
const STATUS_MAX = 100
const PLATFORM_MAX = 40

const PATH_HELP = '只能写点路径，列表用 [] 摊开，例如 wait.text 或 links[].ref'
/** 点路径；登记平台上的清单也用。 */
export const listPath = z.string().max(PATH_MAX, `最多 ${PATH_MAX} 个字`).regex(PATH_RE, PATH_HELP)
/** 只能有一个值的位置。 */
export const onePath = listPath.refine((p) => !p.includes('[]'), '这里只能有一个值，不能用 []')

/** 读记录的命令里放事项编号、上一条记录编号的参数。 */
export const ITEM_ARG = '{item}'
export const AFTER_ARG = '{after}'
const OWNER_KEYS_MAX = 20
const OWNER_VALUES_MAX = 50

const answersShape = {
  read: readOnlyCommand(`从头读一个事项的记录，其中一个参数写成 ${ITEM_ARG}`),
  read_after: readOnlyCommand(
    `从某条记录之后接着读，其中一个参数写成 ${ITEM_ARG}，一个写成 ${AFTER_ARG}`,
  ),
  records: z
    .union([z.literal(''), listPath], { error: PATH_HELP })
    .meta({ description: '记录列表在输出的哪里；空串表示输出本身就是列表' }),
  fields: z
    .strictObject({
      id: onePath.meta({ description: '这条记录的编号' }),
      at: onePath.meta({ description: '这条记录的时间' }),
      questions: listPath.meta({ description: '这条记录问的题；一次问了几题就有几个' }),
      prompt: onePath.meta({ description: '题面，在一题里的位置' }),
      options: listPath.meta({ description: '选项，在一题里的位置' }),
      label: onePath.meta({ description: '选项的名称，在一个选项里的位置' }),
      answers: onePath.meta({ description: '答的是哪条提问记录；有值才算答题' }),
      text: onePath.meta({ description: '答复的文字' }),
    } satisfies Record<(typeof ANSWER_FIELDS)[number], z.ZodType>)
    .meta({ description: '每个字段在哪里：点路径，列表用 [] 摊开' }),
  owner: z
    .strictObject({
      at: onePath.meta({ description: '写入者在一条记录的哪里' }),
      only: z
        .record(
          z.string().min(1, '字段名不能留空').max(100, '字段名最多 100 个字'),
          z
            .array(z.string().min(1, '不能留空').max(200, '最多 200 个字').nullable())
            .min(1, '名单不能为空')
            .max(OWNER_VALUES_MAX, `最多 ${OWNER_VALUES_MAX} 个`)
            .refine((v) => new Set(v).size === v.length, '不能重复'),
        )
        .refine(
          (only) => Object.keys(only).length <= OWNER_KEYS_MAX,
          `最多 ${OWNER_KEYS_MAX} 个字段`,
        )
        .refine(
          (only) => Object.values(only).some((v) => !v.includes(null)),
          '至少要有一项不含 null：全都可以没有，就谁写的都算本人了',
        )
        .meta({ description: '每个字段只认这些值；null 表示可以没有。多出没写的字段不算本人' }),
    })
    .meta({ description: '哪些记录是本人写的' }),
}

/** 占位的参数要自己占一个完整的参数，恰好出现一次；`none` 是这条命令里不能出现的。 */
function placeholders(
  args: readonly string[],
  want: readonly string[],
  none: readonly string[],
  issue: (index: number | null, message: string) => void,
) {
  for (const mark of none) {
    const i = args.findIndex((a) => a.includes(mark))
    if (i >= 0) issue(i, `${mark} 只能写在 read_after 里`)
  }
  for (const mark of want) {
    const at = args.flatMap((a, i) => (a.includes(mark) ? [i] : []))
    const bad = at.find((i) => i === 0 || args[i] !== mark)
    if (bad !== undefined) issue(bad, `${mark} 要自己占一个完整的参数，不能是程序或和别的字连着写`)
    else if (at.length !== 1) issue(null, `要恰好有一个参数写成 ${mark}`)
  }
}

function answersSchema<T extends z.ZodRawShape>(more: T) {
  return z
    .strictObject({ ...answersShape, ...more })
    .superRefine((value, ctx) => {
      const a = value as unknown as BotAnswersConfig
      const report = (key: 'read' | 'read_after') => (i: number | null, message: string) =>
        ctx.addIssue({ code: 'custom', path: i === null ? [key] : [key, i], message })
      placeholders(a.read, [ITEM_ARG], [AFTER_ARG], report('read'))
      placeholders(a.read_after, [ITEM_ARG, AFTER_ARG], [], report('read_after'))
    })
    .meta({
      description: '平台上本人的答复从哪读；登记后先试读，确认过才用来签收。不写就不读',
    })
}

/** 新增、编辑登记时写的：不收确认标记，它只由确认命令写（D7）。 */
export const botAnswersInput = answersSchema({})
/** 登记文件里的。 */
export const botAnswers = answersSchema({
  confirmed: z
    .strictObject({
      digest: z.string().regex(/^[0-9a-f]{64}$/, '不是有效的摘要'),
      at: z.iso.datetime(),
    })
    .meta({ description: '确认启用时这份登记的摘要；登记改了就不算数。只由确认命令写' })
    .exactOptional(),
}) satisfies z.ZodType<BotAnswersConfig>

const progressSchema = <A extends z.ZodType<BotAnswersConfig>>(answers: A) =>
  z
    .strictObject({
      platform: z
        .string()
        .trim()
        .min(1, '请写平台的名字')
        .max(PLATFORM_MAX, `平台的名字最多 ${PLATFORM_MAX} 个字`)
        .meta({ description: '平台的名字，显示成"去某平台处理"' }),
      open: readOnlyCommand('列出没关的全部事项'),
      open_next: readOnlyCommand(
        `取下一页没关的事项，其中一个参数写成 ${CURSOR_ARG}`,
      ).exactOptional(),
      recent: readOnlyCommand('列出最近变化的一页事项，含关闭的'),
      items: z
        .union([z.literal(''), listPath], { error: PATH_HELP })
        .meta({ description: '事项列表在输出的哪里；空串表示输出本身就是列表' }),
      next: onePath
        .meta({ description: '下一页的游标在输出的哪里；没有或为空就是没有下一页' })
        .exactOptional(),
      fields: z
        .strictObject({
          id: onePath.meta({ description: '稳定的编号，文字或整数' }),
          title: onePath.meta({ description: '标题' }),
          status: onePath.meta({ description: '状态，按 status 一节对照' }),
          updated_at: onePath.meta({
            description: '最后更新时间：带时区的 ISO 8601 文字，或从 1970 年起的秒、毫秒',
          }),
          waiting_for: listPath.meta({ description: '在等谁、等什么' }).exactOptional(),
          question: listPath.meta({ description: '在问什么' }).exactOptional(),
          note: listPath.meta({ description: '说明' }).exactOptional(),
          place: listPath.meta({ description: '在平台的哪里处理，例如对话的名字' }).exactOptional(),
          number: onePath.meta({ description: '给人看的编号' }).exactOptional(),
          links: listPath.meta({ description: '链接，一般写成 links[].ref' }).exactOptional(),
        })
        .meta({ description: '每个字段在一个事项的哪里：点路径，列表用 [] 摊开' }),
      status: z
        .record(
          z.string().min(1, '平台的状态不能留空').max(STATUS_MAX, `最多 ${STATUS_MAX} 个字`),
          z.enum(PROGRESS_STATES),
        )
        .refine((s) => Object.keys(s).length > 0, '至少要写一个状态')
        .refine((s) => Object.keys(s).length <= STATUS_MAX, `最多 ${STATUS_MAX} 个状态`)
        .meta({ description: '平台的状态对应哪一种；平台给出没写在这里的状态时，整份不收' }),
      answers: answers.exactOptional(),
    })
    .superRefine((p, ctx) => {
      const issue = (path: (string | number)[], message: string) =>
        ctx.addIssue({ code: 'custom', path, message })
      for (const key of ['open', 'recent'] as const) {
        p[key].forEach((arg, i) => {
          if (arg.includes(CURSOR_ARG)) issue([key, i], `${CURSOR_ARG} 只能写在 open_next 里`)
        })
      }
      if (p.open_next !== undefined && p.next === undefined)
        issue(['next'], '写了 open_next，就要写 next：下一页的游标在输出的哪里')
      if (p.next !== undefined && p.open_next === undefined)
        issue(['open_next'], '写了 next，就要写 open_next：取下一页的命令')
      if (p.open_next === undefined) return
      const at = p.open_next.flatMap((arg, i) => (arg.includes(CURSOR_ARG) ? [i] : []))
      const bad = at.find((i) => i === 0 || p.open_next?.[i] !== CURSOR_ARG)
      if (bad !== undefined)
        issue(
          ['open_next', bad],
          `${CURSOR_ARG} 要自己占一个完整的参数，不能是程序或和别的字连着写`,
        )
      else if (at.length !== 1) issue(['open_next'], `要恰好有一个参数写成 ${CURSOR_ARG}`)
    })
    .meta({
      description:
        '平台上的进度从哪读：一条只读命令和一张字段对照；不写就不读。命令以中枢的身份运行，是不是真的只读由登记的人负责',
      dependentRequired: { next: ['open_next'], open_next: ['next'] },
    })

/** 登记文件里的 `progress` 一节（D1）。平台差异只写在这里，代码不认识任何一家平台。 */
export const botProgress = progressSchema(botAnswers) satisfies z.ZodType<BotProgressConfig>
/** 新增、编辑登记时写的 `progress`：不收确认标记。 */
export const botProgressInput = progressSchema(
  botAnswersInput,
) satisfies z.ZodType<BotProgressConfig>

const text = z.string().nullable()
/** 快照里的时间；读取时转换出来的也用它核对，免得读成了却存不回来。 */
export const progressTime = z.iso.datetime()

/** 一个平台事项；中枢存状态文件、收别的进程发来的快照都用它校验。 */
export const progressItem = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  state: z.enum(PROGRESS_STATES),
  updated_at: progressTime,
  waiting_for: text,
  question: text,
  note: text,
  place: text,
  number: text,
  links: z.array(z.string()),
  task_ids: z.array(z.string()),
}) satisfies z.ZodType<ProgressItem>

export const progressSnapshot = z.strictObject({
  platform: z.string().min(1),
  read_at: progressTime,
  open: z.array(progressItem),
  closed: z.array(progressItem),
}) satisfies z.ZodType<ProgressSnapshot>
