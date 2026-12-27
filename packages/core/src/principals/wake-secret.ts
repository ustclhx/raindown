import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { raindownPaths } from '../home.ts'
import { HUB_UNAVAILABLE } from '../ledger/protocol.ts'
import { fail, type Result } from '../result.ts'
import { addSecrets, removeSecrets, type SecretsOptions } from '../secrets.ts'

/** 请求头能带的值：非空、首尾不是空白，只含可见 ASCII 与中间的空格或制表符。 */
const SENDABLE_RE = /^[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?$/

/** 系统代存的通知密钥都在这个前缀下，不和使用者自己起的位置（`bots/…`）混在一起。 */
export const WAKE_SECRET_PREFIX = 'wake-secrets'

/** 是不是系统代存的位置（不带 `secret://`）。 */
export const isStoredWakeSecret = (path: string): boolean =>
  path.startsWith(`${WAKE_SECRET_PREFIX}/`)

/** 中枢没给出明确结果：角色可能已经保存成了。 */
const UNKNOWN_OUTCOME = new Set<string>([HUB_UNAVAILABLE, 'invalid_hub_response'])

/** 角色文件此刻用没用这个位置；没有文件算没用，读不出时当成用了。 */
async function usedBy(home: string, role: string, paths: readonly string[]): Promise<boolean> {
  try {
    const text = await readFile(
      join(raindownPaths(home).config, 'principals', `${role}.yaml`),
      'utf8',
    )
    return paths.some((path) => text.includes(path))
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/**
 * 存这次新填的通知网址、请求头密钥，再保存角色文件（add-bot-connect D15）。命令行和网页共用。
 *
 * 每个值各用一个新位置 `wake-secrets/<角色>/<8 位随机>`，只新建、不覆盖；`save` 收到与 `values` 一一对应的
 * `secret://` 引用，由它去保存角色。明确没保存成，就把这次新建的删掉，原来的设置和旧位置都没动过，照样能用；
 * 没等到明确结果的留着，免得删掉已经启用的值。
 */
export async function withWakeSecrets<T>(
  home: string,
  role: string,
  values: readonly string[],
  save: (refs: string[]) => Promise<Result<T>>,
  opts: SecretsOptions & { random?: () => string } = {},
): Promise<Result<T>> {
  if (values.length === 0) return save([])
  if (!values.every((value) => SENDABLE_RE.test(value))) {
    return fail(
      'usage',
      'invalid_arguments',
      '密钥不能为空、不能换行，首尾不能有空格，只能用英文字母、数字和符号',
    )
  }
  const random = opts.random ?? (() => randomBytes(4).toString('hex'))
  const stored = await addSecrets(
    home,
    values,
    () => `${WAKE_SECRET_PREFIX}/${role}/${random()}`,
    opts,
  )
  if (!stored.ok) return stored
  const paths = stored.data
  let saved: Result<T> | null = null
  try {
    saved = await save(paths.map((path) => `secret://${path}`))
    return saved
  } finally {
    const failed = saved === null || (!saved.ok && !UNKNOWN_OUTCOME.has(saved.error.code))
    if (failed && !(await usedBy(home, role, paths))) await removeSecrets(home, paths, opts)
  }
}

export const wakeSecretNotLoaded = () =>
  fail(
    'failure',
    'wake_secret_not_loaded',
    '新填的密钥现在读不出来，所以没有保存，原来的设置照旧。请运行 raindown doctor 检查密钥库，再试一次',
  )
