import type { z } from 'zod'

/** 校验发现的一个问题。错误码稳定，供脚本与 agent 判断。 */
export interface ValidationIssue {
  /** 相对 raindown-home 的文件路径，例如 `brain/resources/domains/x.md`。 */
  file: string
  /** 条目标识（仅 brain 条目）。 */
  id?: string
  /** 出问题的字段，嵌套字段用 `.` 连接。 */
  field?: string
  code: string
  message: string
}

function valueAt(data: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = data
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<PropertyKey, unknown>)[key]
  }
  return cur
}

const TYPE_TEXT: Readonly<Record<string, string>> = {
  string: '文字',
  number: '数字',
  int: '整数',
  boolean: ' true 或 false',
  array: '列表（每行一项，以 "- " 开头）',
  object: '一组设置（每行一个"名字: 值"）',
  record: '一组设置（每行一个"名字: 值"）',
}

/** 中文说明；模式里自己写了中文的照原样给出，zod 的英文原文不出现在说明里。 */
function issueDetail(issue: z.core.$ZodIssue): string {
  if (issue.code !== 'unrecognized_keys' && /[\u4e00-\u9fff]/.test(issue.message))
    return issue.message
  switch (issue.code) {
    case 'invalid_type':
      return `类型错误，应为${TYPE_TEXT[issue.expected] ?? ` ${issue.expected}`}`
    case 'invalid_value':
      return `取值无效，应为 ${issue.values.map((v) => JSON.stringify(v)).join(' | ')}`
    case 'too_small':
      return issue.origin === 'string'
        ? issue.minimum === 1
          ? '不能留空'
          : `不能少于 ${issue.minimum} 个字`
        : issue.origin === 'array'
          ? `至少要有 ${issue.minimum} 项`
          : issue.inclusive === false
            ? `要大于 ${issue.minimum}`
            : `不能小于 ${issue.minimum}`
    case 'too_big':
      return issue.origin === 'string'
        ? `不能超过 ${issue.maximum} 个字`
        : issue.origin === 'array'
          ? `最多 ${issue.maximum} 项`
          : issue.inclusive === false
            ? `要小于 ${issue.maximum}`
            : `不能大于 ${issue.maximum}`
    case 'unrecognized_keys':
      return `有不认识的设置项 ${issue.keys.join('、')}，请删掉或改对名字`
    default:
      return '写法不对'
  }
}

/** 把 zod 的 issue 转成带文件与字段名的中文问题描述。 */
export function formatZodIssues(
  issues: readonly z.core.$ZodIssue[],
  data: unknown,
  ctx: { file: string; id?: string },
): ValidationIssue[] {
  return issues.map((issue) => {
    const field = issue.path.map(String).join('.')
    const base = ctx.id === undefined ? { file: ctx.file } : { file: ctx.file, id: ctx.id }
    const withField = field === '' ? base : { ...base, field }
    if (issue.code === 'invalid_type' && valueAt(data, issue.path) === undefined) {
      return { ...withField, code: 'missing_field', message: `缺少必填字段 ${field}` }
    }
    const detail = issueDetail(issue)
    return {
      ...withField,
      code: 'invalid_field',
      message: field === '' ? detail : `字段 ${field}：${detail}`,
    }
  })
}

/** 一个问题的说明：说明里已经写了字段名就不再重复一遍。 */
export const issueText = (issue: Pick<ValidationIssue, 'field' | 'message'>): string =>
  issue.field === undefined || issue.message.includes(issue.field)
    ? issue.message
    : `${issue.field}：${issue.message}`
