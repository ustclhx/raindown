import { readdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { raindownPaths } from '../home.ts'
import { fail, ok, type Result } from '../result.ts'

/**
 * 旧账本识别（add-delivery-tasks D10；add-role-claims D20）。本版本的账本叫 `state/ledger-v2.db`；
 * 之前版本用过的 `raindown.db`、`flow.db`、上一版的 `ledger.db` 及其附属文件（`-wal`、`-shm`、
 * `-journal` 等）只按文件名判断，永远不打开、不读取内容，因此判断和打开不会落到不同的文件上，旧文件也不会被改动。
 * 中枢启动（取得单实例锁后、初始化令牌前）和第 3B 节体检共用这一个检查。
 */

export const LEDGER_INCOMPATIBLE = 'ledger_incompatible'

const LEGACY_LEDGER_NAMES = ['raindown.db', 'flow.db', 'ledger.db'] as const

const isLegacyLedgerName = (name: string) =>
  LEGACY_LEDGER_NAMES.some((base) => name === base || name.startsWith(`${base}-`))

/**
 * 列出 `stateDir` 下旧版本账本留下的条目名（排好序）。只读目录项，不跟随链接：
 * 悬空链接、零字节文件、只剩日志没有主文件都算。目录不存在时返回空列表。
 */
export async function findLegacyLedgerFiles(stateDir: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(stateDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  return names.filter(isLegacyLedgerName).sort()
}

/** 有旧账本文件时返回 `ledger_incompatible`，提示写给不懂技术的使用者。 */
export async function checkNoLegacyLedger(stateDir: string): Promise<Result<void>> {
  const files = await findLegacyLedgerFiles(stateDir)
  if (files.length === 0) return ok(undefined)
  return fail(
    'failure',
    LEDGER_INCOMPATIBLE,
    [
      `数据目录 ${dirname(stateDir)} 是旧版本建的，新版不能接着用。`,
      '请换一个新的数据目录：把环境变量 RAINDOWN_HOME 设成一个新的空文件夹，例如 export RAINDOWN_HOME="$HOME/raindown-home-new"，运行 raindown init 之后再试。',
      '这个设置只对当前终端有效，另开的终端要重新设一次；想一直生效，就把这一行写进终端的启动文件（例如 ~/.zshrc）。',
      `旧文件原样保留，没有被改动：${files.join('、')}（在 ${stateDir}）。`,
    ].join('\n'),
    { stateDir, files },
  )
}

/**
 * 往数据目录里写东西之前的检查：旧版本建的目录一律拒绝。所有会写数据目录的命令和操作共用这一处
 * （`initRaindownHome`、`installDaemons`、`invokeOperation`、密钥命令、`hub start`、`node start`），
 * 命令行有没有漏由 `cli/test/legacy-home.test.ts` 检查。
 * 没有权限列 `state/` 时放行：隔离里的 worker 用命令行调用时没有会话绑定，走的就是这里，而沙箱
 * 不让它读 `state/`；它的写操作经中枢，数据目录由节点启动时检查过。改成拒绝会让这些操作全部失败。
 */
export async function checkWritableHome(home: string): Promise<Result<void>> {
  const { state } = raindownPaths(home)
  try {
    return await checkNoLegacyLedger(state)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') return ok(undefined)
    return fail('failure', 'state_unreadable', `无法检查 ${state}：${(err as Error).message}`)
  }
}
