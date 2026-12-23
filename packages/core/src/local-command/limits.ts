/**
 * 使用者登记的本机命令要守的规矩，只有这一份：叫醒命令（add-bot-access D7、D11）与读平台进度的命令
 * （add-platform-progress D1）共用。绝对路径、固定参数、不经过外壳、最小环境；运行见 `run.ts`。
 */

/** 命令：程序加最多 15 个参数（共 1–16 项）。 */
export const LOCAL_COMMAND_ARGS_MAX = 15
/** 命令每一项的上限（UTF-8 字节）。 */
export const LOCAL_COMMAND_ITEM_MAX_BYTES = 512
/** 命令全部项合计的上限（UTF-8 字节）。只是输入上限，写入时另按渲染后的整份文件核对大小。 */
export const LOCAL_COMMAND_TOTAL_MAX_BYTES = 4096

/** SIGTERM 之后多久整组 SIGKILL；中枢停止时回收在途命令也用它。 */
export const LOCAL_COMMAND_KILL_GRACE_MS = 2_000

/** 命令只拿得到这些环境变量（本进程的环境里有就照抄）。 */
export const LOCAL_COMMAND_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
] as const

/** 命令每一项与整体的问题；没有问题时为空。说明里不带参数原文。 */
export function localCommandProblems(
  command: readonly string[],
): { path: (string | number)[]; message: string }[] {
  if (command.length === 0) return [{ path: [], message: '命令至少要写程序' }]
  if (command.length > LOCAL_COMMAND_ARGS_MAX + 1) {
    return [{ path: [], message: `命令最多 ${LOCAL_COMMAND_ARGS_MAX} 个参数` }]
  }
  const out: { path: (string | number)[]; message: string }[] = []
  command.forEach((item, i) => {
    const bytes = Buffer.byteLength(item, 'utf8')
    if (bytes < 1 || bytes > LOCAL_COMMAND_ITEM_MAX_BYTES) {
      out.push({
        path: [i],
        message:
          i === 0
            ? `程序路径不能为空，最长 ${LOCAL_COMMAND_ITEM_MAX_BYTES} 字节`
            : `每个参数不能为空，最长 ${LOCAL_COMMAND_ITEM_MAX_BYTES} 字节（大约 170 个汉字）`,
      })
    } else if (/[\0\n\r]/.test(item)) {
      out.push({ path: [i], message: '不能含换行或空字符' })
    }
  })
  if (command[0] !== undefined && !command[0].startsWith('/')) {
    out.push({ path: [0], message: '要运行的程序必须写以 / 开头的完整路径' })
  }
  const total = command.reduce((sum, item) => sum + Buffer.byteLength(item, 'utf8'), 0)
  if (total > LOCAL_COMMAND_TOTAL_MAX_BYTES) {
    out.push({ path: [], message: `命令全部项合计不能超过 ${LOCAL_COMMAND_TOTAL_MAX_BYTES} 字节` })
  }
  return out
}
