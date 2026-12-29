import { findHighConfidenceSecrets, redactKnownSecrets, redactSecrets } from '../ledger/redact.ts'
import type { SpecProblem } from './types.ts'

/**
 * 约定与结果单里的密钥检查（add-delivery-tasks D2、D5）。
 *
 * 已登记的密钥值由调用方以替换函数的形式传入：与账本写入时 `hub/ledger/scrub.ts` 用的是同一份
 * 名单（中枢注入）。名单本身不可枚举，这里只能看替换后文本有没有变化来判断是否含有登记值。
 * 进程内通过 `registerKnownSecrets` 注册的名单也一并套用，与账本写入一致。
 * 任何检查结果、问题路径与说明都不回显命中的值。
 */

/** 已登记密钥值的替换函数：把文本中的登记值换成标记，其余不变。 */
export type RegisteredSecrets = (text: string) => string

/** 没有登记值时的名单（例如命令行在本地体检时）。 */
export const NO_REGISTERED_SECRETS: RegisteredSecrets = (text) => text

/** 只看已登记的值，不猜像不像密钥。 */
export const hasRegisteredSecret = (text: string, registered: RegisteredSecrets): boolean =>
  registered(text) !== text || redactKnownSecrets(text) !== text

/**
 * 约定用的判定：已登记的值或高置信疑似密钥。约定是使用者写的配置，
 * 低置信规则（按键名猜）容易误伤正常说明，所以只用高置信规则。
 */
export const containsSpecSecret = (text: string, registered: RegisteredSecrets): boolean =>
  hasRegisteredSecret(text, registered) || findHighConfidenceSecrets(text).length > 0

/**
 * 结果单结构化值（证据、选项、键）用的判定：已登记的值或任何一条脱敏规则命中。
 * 这些值入账时不改写，只能整体拒收，所以宁可多拦，例如带 `access_token=` 的网址。
 */
export const containsSheetSecret = (text: string, registered: RegisteredSecrets): boolean =>
  hasRegisteredSecret(text, registered) || redactSecrets(text) !== text

/** 把要返回给调用方的文字（问题路径、字段名、说明）里的登记值与疑似密钥换成标记。 */
export const hideSecrets = (text: string, registered: RegisteredSecrets): string =>
  redactSecrets(registered(text))

/**
 * 在约定（解析后的 YAML）里查找含密钥的字符串，键名也查。返回问题路径与说明，不含命中的值；
 * 键名本身含密钥时，路径里的这一段换成标记。
 */
export function scanSpecSecrets(value: unknown, registered: RegisteredSecrets): SpecProblem[] {
  const problems: SpecProblem[] = []
  const walk = (node: unknown, path: string[]): void => {
    if (typeof node === 'string') {
      if (containsSpecSecret(node, registered)) {
        problems.push({
          path: path.join('.'),
          message: '这里疑似含有密钥，请删掉，不要把密钥写进约定',
        })
      }
    } else if (Array.isArray(node)) {
      node.forEach((item, i) => {
        walk(item, [...path, String(i)])
      })
    } else if (node !== null && typeof node === 'object') {
      for (const key of Object.keys(node)) {
        const keyHasSecret = containsSpecSecret(key, registered)
        const segment = keyHasSecret ? hideSecrets(key, registered) : key
        if (keyHasSecret) {
          problems.push({
            path: [...path, segment].join('.'),
            message: '这个键名疑似含有密钥，请删掉，不要把密钥写进约定',
          })
        }
        walk((node as Record<string, unknown>)[key], [...path, segment])
      }
    }
  }
  walk(value, [])
  return problems
}
