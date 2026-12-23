import { z } from 'zod'
import {
  LOCAL_COMMAND_ARGS_MAX,
  LOCAL_COMMAND_ITEM_MAX_BYTES,
  localCommandProblems,
} from '../local-command/limits.ts'
import { PATH_RE } from './paths.ts'
import {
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

const command = (description: string) =>
  z
    .array(z.string())
    .superRefine((argv, ctx) => {
      for (const p of localCommandProblems(argv))
        ctx.addIssue({ code: 'custom', path: p.path, message: p.message })
    })
    .meta({
      description: `${description}。第一项是程序的绝对路径，之后最多 ${LOCAL_COMMAND_ARGS_MAX} 个参数，每项最长 ${LOCAL_COMMAND_ITEM_MAX_BYTES} 字节；不经过外壳。必须是只读的命令`,
    })

const PATH_HELP = '只能写点路径，列表用 [] 摊开，例如 wait.text 或 links[].ref'
const listPath = z.string().max(PATH_MAX, `最多 ${PATH_MAX} 个字`).regex(PATH_RE, PATH_HELP)
/** 只能有一个值的位置。 */
const onePath = listPath.refine((p) => !p.includes('[]'), '这里只能有一个值，不能用 []')

/** 登记文件里的 `progress` 一节（D1）。平台差异只写在这里，代码不认识任何一家平台。 */
export const botProgress = z
  .strictObject({
    platform: z
      .string()
      .trim()
      .min(1, '请写平台的名字')
      .max(PLATFORM_MAX, `平台的名字最多 ${PLATFORM_MAX} 个字`)
      .meta({ description: '平台的名字，显示成"去某平台处理"' }),
    open: command('列出没关的全部事项'),
    open_next: command(`取下一页没关的事项，其中一个参数写成 ${CURSOR_ARG}`).exactOptional(),
    recent: command('列出最近变化的一页事项，含关闭的'),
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
      issue(['open_next', bad], `${CURSOR_ARG} 要自己占一个完整的参数，不能是程序或和别的字连着写`)
    else if (at.length !== 1) issue(['open_next'], `要恰好有一个参数写成 ${CURSOR_ARG}`)
  })
  .meta({
    description:
      '平台上的进度从哪读：一条只读命令和一张字段对照；不写就不读。命令以中枢的身份运行，是不是真的只读由登记的人负责',
    dependentRequired: { next: ['open_next'], open_next: ['next'] },
  }) satisfies z.ZodType<BotProgressConfig>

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
