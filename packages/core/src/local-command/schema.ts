import { z } from 'zod'
import {
  LOCAL_COMMAND_ARGS_MAX,
  LOCAL_COMMAND_ITEM_MAX_BYTES,
  localCommandProblems,
} from './limits.ts'

/** 登记文件里的一条只读命令；`description` 写它用来做什么。 */
export const readOnlyCommand = (description: string) =>
  z
    .array(z.string())
    .superRefine((argv, ctx) => {
      for (const p of localCommandProblems(argv))
        ctx.addIssue({ code: 'custom', path: p.path, message: p.message })
    })
    .meta({
      description: `${description}。第一项是程序的绝对路径，之后最多 ${LOCAL_COMMAND_ARGS_MAX} 个参数，每项最长 ${LOCAL_COMMAND_ITEM_MAX_BYTES} 字节；不经过外壳。必须是只读的命令`,
    })
