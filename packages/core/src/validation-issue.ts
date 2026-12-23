import { z } from 'zod'

/** 校验发现的一个问题。错误码稳定，供脚本与 agent 判断。 */
export interface ValidationIssue {
  /** 相对 raindown-home 的文件路径，例如 `brain/resources/domains/x.md`。 */
  file: string
  /** 条目标识（仅 brain 条目）。 */
  id?: string
  /** 出问题的字段，嵌套字段用 `.` 连接；给程序用，给人看的一律经 `placeText`。 */
  field?: string
  code: string
  message: string
}

/**
 * 设置文件里的位置写成人话，全仓库只有这一处：`fields.0.type` → `fields 第 1 项的 type`。
 * 给人看的文字不直接拼点分路径（守卫见 `test/config-problem-text.test.ts`）。
 */
export function placeText(path: string | readonly PropertyKey[]): string {
  const parts = typeof path === 'string' ? (path === '' ? [] : path.split('.')) : path.map(String)
  return parts.reduce((out, part, i) => {
    const afterItem = i > 0 && /^\d+$/.test(parts[i - 1] as string)
    if (/^\d+$/.test(part)) {
      const item = `第 ${Number(part) + 1} 项`
      return i === 0 ? item : afterItem ? `${out}的${item}` : `${out} ${item}`
    }
    return i === 0 ? part : afterItem ? `${out}的 ${part}` : `${out}.${part}`
  }, '')
}

/** 带位置的一条问题写成一句：`位置：说明`；整份文件的问题没有位置。 */
export const problemText = (p: { path: string; message: string }): string =>
  p.path === '' ? p.message : `${placeText(p.path)}：${p.message}`

/** 一份文件的几条问题连成一句。 */
export const problemsText = (problems: readonly { path: string; message: string }[]): string =>
  problems.map(problemText).join('；')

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
  nan: '数字',
  int: '整数',
  bigint: '整数',
  boolean: '是或否（写 true 或 false）',
  date: '日期',
  array: '列表',
  tuple: '列表',
  set: '列表',
  object: '一组设置',
  record: '一组设置',
  map: '一组设置',
}
/** 设置文件里列表与一组设置怎么写。 */
const FILE_HOW: Readonly<Record<string, string>> = {
  列表: '（每行一项，以 "- " 开头）',
  一组设置: '（每行一个"名字: 值"）',
}

/**
 * 类型写错时的说明，全仓库只有这一处把 zod 的类型名换成中文；认不出的类型不写是什么，不露英文名。
 * `inFile` 是使用者写的设置文件，附上列表和一组设置怎么写。
 */
export function typeProblemText(expected: string, inFile: boolean): string {
  const text = Object.hasOwn(TYPE_TEXT, expected) ? (TYPE_TEXT[expected] as string) : undefined
  if (text === undefined) return '类型不对'
  return `类型不对，应为${text}${inFile ? (FILE_HOW[text] ?? '') : ''}`
}

type Schema = z.core.$ZodType

/** 去掉缺省值、可缺省这些外壳。 */
function unwrap(schema: Schema): Schema {
  let cur = schema
  while (true) {
    if (cur instanceof z.ZodDefault || cur instanceof z.ZodOptional || cur instanceof z.ZodNullable)
      cur = cur.def.innerType
    else return cur
  }
}

/** 一处能写的几种对象结构：联合类型按已经写对的固定值（例如 `on: data`）挑，挑不出就都算。 */
function objectsOf(schema: Schema, data: unknown): z.ZodObject[] {
  const cur = unwrap(schema)
  if (cur instanceof z.ZodObject) return [cur]
  if (!(cur instanceof z.ZodUnion)) return []
  const options = cur.def.options.flatMap((o: Schema) => objectsOf(o, data))
  const fits = options.filter((o) =>
    Object.entries(o.shape).every(([key, value]) => {
      const literal = unwrap(value as Schema)
      return (
        !(literal instanceof z.ZodLiteral) ||
        literal.def.values.includes(valueAt(data, [key]) as never)
      )
    }),
  )
  return fits.length > 0 ? fits : options
}

/** `path` 这一层能写的设置项，从结构定义里取，不手写名单。 */
function settingsAt(schema: Schema, path: readonly PropertyKey[], data: unknown): string[] {
  let level: Schema[] = [schema]
  let value = data
  for (const key of path) {
    level = level.flatMap((s) => {
      const cur = unwrap(s)
      if (cur instanceof z.ZodArray) return [cur.def.element]
      if (cur instanceof z.ZodRecord) return [cur.def.valueType]
      return objectsOf(cur, value).flatMap((o) => o.shape[String(key)] ?? [])
    })
    value = valueAt(value, [key])
  }
  return [
    ...new Set(level.flatMap((s) => objectsOf(s, value)).flatMap((o) => Object.keys(o.shape))),
  ]
}

/** 不认识的设置项怎么改：删掉或改对名字，并列出这一层能写哪些。各种设置文件共用。 */
export function unknownSettingHelp(
  schema: Schema | null,
  path: readonly PropertyKey[],
  data: unknown,
): string {
  const known = schema === null ? [] : settingsAt(schema, path, data)
  return `请删掉或改对名字${known.length > 0 ? `；这里能写的设置项：${known.join('、')}` : ''}`
}

/** 中文说明；模式里自己写了中文的照原样给出，zod 的英文原文不出现在说明里。 */
export function issueDetail(issue: z.core.$ZodIssue, help: () => string, inFile: boolean): string {
  if (issue.code !== 'unrecognized_keys' && /[\u4e00-\u9fff]/.test(issue.message))
    return issue.message
  switch (issue.code) {
    case 'invalid_type':
      return typeProblemText(issue.expected, inFile)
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
      return `有不认识的设置项 ${issue.keys.join('、')}，${help()}`
    default:
      return '写法不对'
  }
}

export interface FormatIssuesContext {
  file: string
  id?: string
  /** 整份内容的结构，用来列出"这里能写的设置项"；请求体这类不是设置文件的给 null。 */
  schema: Schema | null
  /** 不认识的设置项逐个报，`field` 写到那一项（缺省按所在的那一层合成一条）。 */
  eachUnknown?: boolean
}

/** 把 zod 的 issue 转成带文件与字段名的中文问题描述。 */
export function formatZodIssues(
  issues: readonly z.core.$ZodIssue[],
  data: unknown,
  ctx: FormatIssuesContext,
): ValidationIssue[] {
  return issues.flatMap((issue) => {
    const base = ctx.id === undefined ? { file: ctx.file } : { file: ctx.file, id: ctx.id }
    const help = () => unknownSettingHelp(ctx.schema, issue.path, data)
    const one = (path: readonly PropertyKey[], detail: string): ValidationIssue => {
      if (path.length === 0) return { ...base, code: 'invalid_field', message: detail }
      const message = `字段 ${placeText(path)}：${detail}`
      return { ...base, field: path.map(String).join('.'), code: 'invalid_field', message }
    }
    if (issue.code === 'invalid_type' && valueAt(data, issue.path) === undefined) {
      const field = issue.path.map(String).join('.')
      const message = `缺少必填字段 ${placeText(issue.path)}`
      return [{ ...base, ...(field === '' ? {} : { field }), code: 'missing_field', message }]
    }
    if (issue.code === 'unrecognized_keys' && ctx.eachUnknown)
      return issue.keys.map((key) => one([...issue.path, key], `不认识的设置项，${help()}`))
    return [one(issue.path, issueDetail(issue, help, ctx.schema !== null))]
  })
}

/** 一个问题的说明：说明里已经写了位置（或第几条规则）就不再重复一遍。 */
export function issueText(
  issue: Pick<ValidationIssue, 'field' | 'message'> & { rule_index?: number | undefined },
): string {
  if (issue.field === undefined || issue.rule_index !== undefined) return issue.message
  const place = placeText(issue.field)
  return issue.message.includes(place) ? issue.message : `${place}：${issue.message}`
}
