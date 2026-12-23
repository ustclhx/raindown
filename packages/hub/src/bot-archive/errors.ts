import {
  BOT_SYNC_FAILURES,
  type BotSyncFailure,
  botFailureText,
  fail,
  type Result,
} from '@raindown/core'

/**
 * bot 存档对外的失败说明（add-bot-archive D4、D8）：按错误码给固定的一句话，不转交存档模块带上来的原文和细节，
 * 里面可能有 bot 文件的内容、git 或扫描器的输出。不认识的错误码和抛出的异常一律是 `internal_error`。
 */

const TEXT: Readonly<Record<string, string>> = {
  bot_not_found: '没有登记过这个 bot。用 raindown bot list 看有哪些',
  bot_not_archived: '这个 bot 只看平台进度，没有登记文件夹，没有存档可核对',
  bot_exists: '这个标识已经有登记文件了，或者刚删掉还没提交。没有改动它，请换一个标识',
  bot_file_staged: '这份登记文件有已暂存、还没提交的改动，请先提交或取消暂存再试',
  bot_file_modified: '这份登记文件有手工改过、还没提交的内容，没有动它。请先提交或撤销再试',
  bot_write_failed: '没能写入登记文件，请确认它没有正在被别的程序改，再试一次',
  config_check_failed:
    '没能检查 config 仓库的状态，没有改动登记。请运行 raindown doctor 检查后再试',
  config_commit_failed:
    '登记没能提交到 config 仓库。请运行 raindown doctor 检查，确认没有留下改到一半的登记，再试一次',
  git_failed: '读不到存档的历史，请运行 raindown doctor 检查知识库',
  bot_version_not_found: '这个 bot 没有这一版存档。用 raindown bot history 看有哪些',
  invalid_arguments: '一次看几版要写大于 0 的整数',
  export_failed: '没能取出。请看看磁盘是不是满了、目标文件夹能不能写，然后再试',
  hub_busy: '中枢正在停止，这次没有做，请稍后再试',
}
/** 说的是本人这次填的内容哪里不对：说明由存档模块逐项写，原样给。 */
const ABOUT_INPUT = new Set(['invalid_bot', 'export_target_invalid'])
const SCAN_FOR_REGISTRATION =
  '检查密钥的工具（gitleaks）用不了，为防把密钥写进登记，没有保存。请先装好 gitleaks 再试'

const internal = () =>
  fail('failure', 'internal_error', '中枢内部出错，这次没有做成。请运行 raindown doctor 检查')

const isSyncFailure = (code: string): code is BotSyncFailure =>
  (BOT_SYNC_FAILURES as readonly string[]).includes(code)

/** 只留逐条问题的位置与说明。 */
function problemsOf(
  details: unknown,
): { problems: { path: string; message: string }[] } | undefined {
  const problems = (details as { problems?: unknown } | undefined)?.problems
  if (!Array.isArray(problems)) return undefined
  return {
    problems: problems.map((p) => ({
      path: String(p?.path ?? ''),
      message: String(p?.message ?? ''),
    })),
  }
}

/** 做一件存档的事；失败和异常都换成固定说明。`sync` 是核对，它的失败原因另有一套说明。 */
export async function safely<T>(
  what: 'sync' | 'other',
  run: () => Promise<Result<T>>,
): Promise<Result<T>> {
  let r: Result<T>
  try {
    r = await run()
  } catch {
    return internal()
  }
  if (r.ok) return r
  const { kind, code, message, details } = r.error
  if (ABOUT_INPUT.has(code)) return fail(kind, code, message, problemsOf(details))
  if (what === 'sync' && isSyncFailure(code)) return fail(kind, code, botFailureText(code))
  if (code === 'secret_scan_unavailable') return fail(kind, code, SCAN_FOR_REGISTRATION)
  const text = Object.hasOwn(TEXT, code) ? TEXT[code] : undefined
  return text === undefined ? internal() : fail(kind, code, text)
}

export const botNotFound = () => fail('failure', 'bot_not_found', TEXT.bot_not_found as string)
export const hubStopping = () => fail('retryable', 'hub_busy', TEXT.hub_busy as string)
