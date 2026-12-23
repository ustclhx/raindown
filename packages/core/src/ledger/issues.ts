import type { z } from 'zod'
import { fail, type Result } from '../result.ts'
import { typeProblemText } from '../validation-issue.ts'
import { managedContractBase } from './task.ts'

/**
 * 交付相关请求的校验失败说明（add-delivery-tasks D10、D13）：中枢交付服务与本地操作出口共用这一份。
 * 不回显请求里的键和值：
 * - 不认识的键只报个数，不写键名原文；只点名协议里另有含义的字段（托管合同的字段名，固定词表）；
 *   顶层写错时附上这个操作可以填写的字段名（来自 schema 的固定键）；
 * - 类型错误只写期望的类型，不写收到的值；schema 自定义的说明保留；
 * - 路径的每一段与说明都先经 `hide` 处理（中枢传入写账同一份登记值的替换函数）；
 *   使用者自定名字的位置（例如结果单 `fields` 下的字段名）由 `segment` 换成"第 N 个字段"这类固定说法。
 */

type Issue = z.core.$ZodIssue

export interface IssueField {
  /** 出问题的位置（已处理，不含使用者自定的键名）。 */
  field: string
  code: 'missing_field' | 'invalid_field'
  message: string
}

export interface DescribeIssuesOptions {
  /** 路径与说明里的文本先经它处理；缺省原样。 */
  hide?: (text: string) => string
  /** 这个操作可以填写的顶层字段名（固定键）。 */
  allowed?: readonly string[]
  /** 路径第 `index` 段的替换写法；返回 undefined 时用原段（再经 `hide`）。 */
  segment?: (path: readonly PropertyKey[], index: number, data: unknown) => string | undefined
}

/** 不认识的键里可以点名的：托管任务合同的字段名（固定词表，不是请求里的原文）。 */
const PROTOCOL_FIELDS: ReadonlySet<string> = new Set(Object.keys(managedContractBase.shape))

export function valueAt(data: unknown, path: readonly PropertyKey[]): unknown {
  let node = data
  for (const segment of path) {
    if (node === null || typeof node !== 'object') return undefined
    node = (node as Record<PropertyKey, unknown>)[segment]
  }
  return node
}

/** 长度、条数、数值超出范围时的中文说明（只写限制本身，不写收到的值）。 */
function sizeDetail(issue: Extract<Issue, { code: 'too_small' | 'too_big' }>): string {
  const small = issue.code === 'too_small'
  const limit = Number(small ? issue.minimum : issue.maximum)
  if (issue.origin === 'string') {
    if (small) return limit <= 1 ? '不能为空' : `太短，至少 ${limit} 个字`
    return `太长，最多 ${limit} 个字`
  }
  if (issue.origin === 'array' || issue.origin === 'set') {
    return small ? `至少要有 ${limit} 项` : `最多 ${limit} 项`
  }
  return small ? `不能小于 ${limit}` : `不能大于 ${limit}`
}

/** 把 zod 的问题转成不回显输入的说明（每条问题一项）。 */
export function describeIssues(
  issues: readonly Issue[],
  data: unknown,
  opts: DescribeIssuesOptions = {},
): IssueField[] {
  const hide = opts.hide ?? ((text: string) => text)
  const allowed = opts.allowed ?? []
  return issues.map((issue) => {
    const field = issue.path
      .map((segment, i) => opts.segment?.(issue.path, i, data) ?? hide(String(segment)))
      .join('.')
    let detail: string
    if (issue.code === 'unrecognized_keys') {
      const known = issue.keys.filter((k) => PROTOCOL_FIELDS.has(k))
      const others = issue.keys.length - known.length
      detail = [
        ...(known.length > 0 ? [`${known.join('、')} 不是这里的字段`] : []),
        ...(others > 0 ? [`另有 ${others} 个不认识的字段`] : []),
      ]
        .join('；')
        .concat('，请删掉')
        .concat(
          issue.path.length === 0 && allowed.length > 0 ? `；可以填写：${allowed.join('、')}` : '',
        )
    } else if (issue.code === 'invalid_type' && valueAt(data, issue.path) === undefined) {
      return { field, code: 'missing_field', message: `缺少必填字段 ${field}` }
    } else if (issue.code === 'invalid_type' && issue.expected !== 'never') {
      detail = typeProblemText(issue.expected, false)
    } else if (issue.code === 'invalid_value') {
      detail = `取值无效，应为 ${issue.values.map((v) => JSON.stringify(v)).join(' | ')}`
    } else if (issue.code === 'too_small' || issue.code === 'too_big') {
      detail = sizeDetail(issue)
    } else {
      // 只留模式里自己写的中文说明，zod 的英文原句不给人看。
      detail = /[\u4e00-\u9fff]/.test(issue.message) ? hide(issue.message) : '写法不对'
    }
    return { field, code: 'invalid_field', message: field ? `${field}：${detail}` : detail }
  })
}

/** 用法错误 `invalid_arguments`：说明逐条列出问题，`details` 是处理过的问题列表（不含原始 issues）。 */
export function invalidArgumentsFailure(
  what: string,
  issues: readonly Issue[],
  data: unknown,
  opts: DescribeIssuesOptions = {},
): Result<never> {
  const fields = describeIssues(issues, data, opts)
  return fail(
    'usage',
    'invalid_arguments',
    `${what}不合法：${fields.map((f) => f.message).join('；')}`,
    fields,
  )
}

/**
 * 结果单 `fields` 下的键是使用者自定的字段名：换成"第 N 个字段"（按输入里的顺序）。
 * 本地出口没有登记值可用，所以一律不写原名。
 */
export function userFieldSegment(
  path: readonly PropertyKey[],
  index: number,
  data: unknown,
): string | undefined {
  if (index !== 1 || path[0] !== 'fields') return undefined
  const fields = valueAt(data, ['fields'])
  const keys = fields !== null && typeof fields === 'object' ? Object.keys(fields) : []
  const at = keys.indexOf(String(path[1]))
  return at >= 0 ? `第 ${at + 1} 个字段` : '某个字段'
}
