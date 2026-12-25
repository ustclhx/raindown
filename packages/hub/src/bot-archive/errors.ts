import { basename, isAbsolute } from 'node:path'
import {
  BOT_LEFT_FOLDER_WHY,
  BOT_SYNC_FAILURES,
  type BotSyncFailure,
  botFailureText,
  botOriginalsHint,
  botRestorePartial,
  fail,
  RESTORE_PREFIX,
  type Result,
  UNRECORDED_CHECK,
  unrecordedOutcome,
} from '@raindown/core'

/**
 * bot 存档对外的失败说明（add-bot-archive D4、D8）：按错误码给固定的一句话，不转交存档模块带上来的原文和细节，
 * 里面可能有 bot 文件的内容、git 或扫描器的输出。不认识的错误码和抛出的异常一律是 `internal_error`。
 */

const TEXT: Readonly<Record<string, string>> = {
  bot_not_found: '没有登记过这个 bot。用 raindown bot list 看有哪些',
  bot_not_archived: '这个 bot 只看平台进度，没有登记文件夹，没有要存档的',
  bot_exists: '这个标识已经有登记文件了，或者刚删掉还没提交。没有改动它，请换一个标识',
  bot_file_staged: '这份登记文件有已暂存、还没提交的改动，请先提交或取消暂存再试',
  bot_file_modified: '这份登记文件有手工改过、还没提交的内容，没有动它。请先提交或撤销再试',
  bot_write_failed: '没能写入登记文件，请确认它没有正在被别的程序改，再试一次',
  config_check_failed: `没能读出 config 的历史，没有改动登记。${UNRECORDED_CHECK}`,
  config_commit_failed: `登记没能记进 config 的历史，改动已撤回，和原来一样。${UNRECORDED_CHECK}`,
  git_failed: '读不到存档的历史，请运行 raindown doctor 检查知识库',
  bot_version_not_found: '这个 bot 没有这一版存档。用 raindown bot history 看有哪些',
  answers_not_enabled: '这份登记和你试读时的不一样了，没有启用。请重新试读一遍，再用新的摘要确认',
  bot_changed: '你看过之后，bot 的文件或登记又变了。这次一个文件都没有换，请重新看一遍再选',
  bot_restore_failed:
    '恢复没做成，文件都已经换回原来的样子。可能是 bot 正好在写这些文件，也可能是磁盘满了或文件夹写不了。请等 bot 停下、看过磁盘，再试一次',
  invalid_arguments: '一次看几版要写大于 0 的整数',
  export_failed: '没能取出。请看看磁盘是不是满了、目标文件夹能不能写，然后再试',
  hub_busy: '中枢正在停止，这次没有做，请稍后再试',
}
/** 说的是本人这次填的、选的内容哪里不对：说明由存档模块写，原样给。 */
const ABOUT_INPUT = new Set(['invalid_bot', 'export_target_invalid', 'bot_restore_blocked'])
/** 登记改到一半、没能完整撤回，不管停在哪一步。 */
const HALF_WRITTEN = `登记没有保存，也没能完整撤回，请先用 raindown bot list 看一眼对不对。${UNRECORDED_CHECK}`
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

/** 存档的失败原因出现在恢复里时，先说清恢复做到哪了。 */
const SYNC_FAILURE_PREFIX = {
  sync: '',
  'restore-plan': '现在比不出能恢复什么。',
  restore: '恢复之前要先把现在的样子存一版，这一步没有做成，所以一个文件都没有换。',
} as const

/**
 * 做一件存档的事；失败和异常都换成固定说明。`sync` 是存档，它的失败原因另有一套说明，看能恢复什么和恢复也会遇到。
 */
export async function safely<T>(
  what: keyof typeof SYNC_FAILURE_PREFIX | 'other',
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
  if (what !== 'other' && isSyncFailure(code)) {
    return fail(kind, code, `${SYNC_FAILURE_PREFIX[what]}${botFailureText(code)}`)
  }
  const outcome = unrecordedOutcome(details)
  if (outcome === 'partial') return fail(kind, code, HALF_WRITTEN, { outcome })
  if (code === 'secret_scan_unavailable') return fail(kind, code, SCAN_FOR_REGISTRATION)
  const text = Object.hasOwn(TEXT, code) ? TEXT[code] : undefined
  if (text === undefined) return internal()
  return outcome === null ? fail(kind, code, text) : fail(kind, code, text, { outcome })
}

/**
 * 恢复：没能全部换回去时，另外放行没换回去的文件名和原件所在的文件夹（add-bot-restore D8）。文件名只留本次选过的，
 * 文件夹只认恢复自己建的那种名字（bot 的文件夹被挪动过时只有名字，没有路径）；对不上就当内部错误，不把来路不明的文字带出去。
 */
export async function safelyRestore<T>(
  chosen: readonly string[],
  run: () => Promise<Result<T>>,
): Promise<Result<T>> {
  let partial: Result<never> | undefined
  const r = await safely('restore', async () => {
    const done = await run()
    if (!done.ok && done.error.code === 'bot_restore_partial') {
      partial = partialFailure(chosen, done.error.details)
    }
    return done
  })
  return partial ?? r
}

function partialFailure(chosen: readonly string[], details: unknown): Result<never> {
  const parsed = botRestorePartial.safeParse(details)
  if (!parsed.success) return internal()
  const { originals } = parsed.data
  const left = parsed.data.left.filter((path) => chosen.includes(path))
  const name = basename(originals)
  if (!(isAbsolute(originals) || originals === name) || !name.startsWith(RESTORE_PREFIX)) {
    return internal()
  }
  return fail(
    'failure',
    'bot_restore_partial',
    `恢复中途出错，还有 ${left.length} 个文件没能换回原来的样子：${left.join('、')}。请核对这些文件，现场都留在 ${originals}${botOriginalsHint(originals)}。${BOT_LEFT_FOLDER_WHY}`,
    { left, originals },
  )
}

export const botNotFound = () => fail('failure', 'bot_not_found', TEXT.bot_not_found as string)
export const hubStopping = () => fail('retryable', 'hub_busy', TEXT.hub_busy as string)
