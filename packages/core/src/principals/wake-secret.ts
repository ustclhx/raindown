import { randomBytes } from 'node:crypto'
import { fail, ok, type Result } from '../result.ts'
import { type SecretsOptions, setSecret } from '../secrets.ts'

/** 请求头能带的值：非空、首尾不是空白，只含可见 ASCII 与中间的空格或制表符。 */
const SENDABLE_RE = /^[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?$/

/**
 * 存一个通知用的密钥（add-bot-connect D15），返回写进角色文件的 `secret://` 引用。每个值都用一个新位置
 * `bots/<角色>/wake-<8 位随机>`：角色没保存成功时，用的还是旧位置旧值；几个请求头也不会互相盖掉。
 * 次序由调用方保证：先存、中枢重新加载密钥，再保存角色文件。命令行和网页共用。
 */
export async function storeWakeSecret(
  home: string,
  role: string,
  value: string,
  opts: SecretsOptions = {},
): Promise<Result<string>> {
  if (!SENDABLE_RE.test(value)) {
    return fail(
      'usage',
      'invalid_arguments',
      '密钥不能为空、不能换行，首尾不能有空格，只能用英文字母、数字和符号',
    )
  }
  const path = `bots/${role}/wake-${randomBytes(4).toString('hex')}`
  const stored = await setSecret(home, path, value, opts)
  return stored.ok ? ok(`secret://${path}`) : stored
}
