import { git } from '../git.ts'
import { fail, type Result } from '../result.ts'

/**
 * 设置写了却没能记进 `config/` 历史时，按实际结果分三种说：
 *
 * - `applied`：操作已经生效，只是没记进历史（例如角色已删除）；
 * - `undone`：改动已经全部撤回，和没做一样；
 * - `partial`：没能完整撤回，文件或暂存区可能停在改了一半的样子。
 *
 * `raindown doctor` 查不出为什么没记进去，所以只写该检查什么。
 */
export const UNRECORDED_OUTCOMES = ['applied', 'undone', 'partial'] as const
export type UnrecordedOutcome = (typeof UNRECORDED_OUTCOMES)[number]

/** 历史记不进去时该检查什么；命令行与网页同一句。 */
export const UNRECORDED_CHECK =
  '请检查 Raindown 数据文件夹能不能写入、有没有别的程序正占着它、config 文件夹里有没有没存进历史的改动'

export const unrecorded = (
  outcome: UnrecordedOutcome,
  message: string,
  code = 'config_commit_failed',
): Result<never> => fail('failure', code, `${message}。${UNRECORDED_CHECK}`, { outcome })

/** 从错误的附加信息里取结果；不是这一类返回 null。 */
export function unrecordedOutcome(details: unknown): UnrecordedOutcome | null {
  const outcome = (details as { outcome?: unknown } | null | undefined)?.outcome
  return UNRECORDED_OUTCOMES.find((o) => o === outcome) ?? null
}

/**
 * 把这几个路径的暂存项恢复成 HEAD 的样子，返回是否已经一致。仓库被别的程序锁着时 `reset` 会失败，
 * 但这时往往什么都没暂存进去，所以以实际比对为准。
 */
export async function unstage(dir: string, paths: readonly string[]): Promise<boolean> {
  await git(dir, ['reset', '-q', '--', ...paths])
  return (await git(dir, ['diff', '--cached', '--quiet', '--', ...paths])).code === 0
}
