import { createHash } from 'node:crypto'
import { humanConfirmParams, storedDeliverableSpec } from './schema.ts'
import type { DeliverableSpec, DeliverableSpecInput, StoredDeliverableSpec } from './types.ts'

/**
 * 规范 JSON：对象键按码点排序，数组保留顺序，值为 `undefined` 的键省略。
 * 约定版本、结果单摘要与大小判定都用它，保证内容相同则字节相同。
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) as string
}

/**
 * 补齐约定全文的缺省值（说明、字段提示、长度上限、人工确认的提示语等）。不合法时抛出
 * zod 错误：调用方应先校验并报告问题。人工确认的参数在这里按 `humanConfirmParams` 补齐，
 * 使省略提示语与写明默认提示语得到同一个版本；其余检查器的参数原样保留，
 * 登记与参数校验仍由加载按登记表完成。
 */
export const withDeliverableDefaults = (
  spec: DeliverableSpecInput | DeliverableSpec | StoredDeliverableSpec,
): StoredDeliverableSpec => {
  const parsed = storedDeliverableSpec.parse(spec)
  return {
    ...parsed,
    checks: parsed.checks.map((check) =>
      check.checker === 'human_confirm'
        ? { ...check, params: humanConfirmParams.parse(check.params) }
        : check,
    ),
  }
}

/** 约定版本：补齐缺省值后的规范 JSON 的 SHA-256 前 16 位十六进制。不用手写版本号。 */
export const deliverableVersion = (
  spec: DeliverableSpecInput | DeliverableSpec | StoredDeliverableSpec,
): string =>
  createHash('sha256')
    .update(canonicalJson(withDeliverableDefaults(spec)))
    .digest('hex')
    .slice(0, 16)
