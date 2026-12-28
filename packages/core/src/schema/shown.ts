import { z } from 'zod'

/** 不含别的模式、原样留着的几种。 */
const LEAVES: ReadonlySet<string> = new Set([
  'number',
  'boolean',
  'null',
  'undefined',
  'literal',
  'enum',
  'unknown',
  'any',
  'never',
  'custom',
  'transform',
  'template_literal',
])

/** 只留条数这类和文字长短无关的核对。 */
const COUNTS: ReadonlySet<string> = new Set(['min_length', 'max_length', 'length_equals'])

const checksOf = (s: z.core.$ZodType) =>
  ((s._zod.def as { checks?: z.core.$ZodCheck[] }).checks ?? []) as z.core.$ZodCheck[]

/** 有固定写法的（编号、时间、网址、名字）：不是自由文字，原样留着。 */
const isFormatted = (s: z.core.$ZodType): boolean =>
  (s._zod.def as { check?: string }).check === 'string_format' ||
  checksOf(s).some((c) => c._zod.def.check === 'string_format')

/**
 * 从写入用的模式得到给人看的模式：文字先遮蔽再给，会变长、也可能变得一样，所以自由文字不限长，也不再跑写入时
 * 的互相核对（不重复、必须是其中一项）。字段、类型、可选值、编号写法和条数照旧。写入的上限在原来那份里，不变。
 *
 * 先遮蔽后校验的输出都用它包一层，不要直接引用写入的模式；以后在原来那份里加字段，这里自动跟着变。
 */
export function shownSchema<S extends z.core.$ZodType>(schema: S): S {
  const def = schema._zod.def as unknown as Record<string, unknown> & { type: string }
  const inner = (s: unknown) => shownSchema(s as z.core.$ZodType)
  const all = (list: unknown) => (list as unknown[]).map(inner)
  const changed = (): Record<string, unknown> | null => {
    switch (def.type) {
      case 'object':
        return {
          shape: Object.fromEntries(
            Object.entries(def.shape as object).map(([key, s]) => [key, inner(s)]),
          ),
        }
      case 'array':
        return { element: inner(def.element) }
      case 'tuple':
        return { items: all(def.items), rest: def.rest === null ? null : inner(def.rest) }
      case 'union':
        return { options: all(def.options) }
      case 'record':
        return { valueType: inner(def.valueType) }
      case 'intersection':
        return { left: inner(def.left), right: inner(def.right) }
      case 'pipe':
        return { in: inner(def.in), out: inner(def.out) }
      case 'optional':
      case 'nullable':
      case 'default':
      case 'prefault':
      case 'nonoptional':
      case 'readonly':
      case 'catch':
        return { innerType: inner(def.innerType) }
      default:
        return null
    }
  }
  let out: z.core.$ZodType
  if (def.type === 'string') {
    if (isFormatted(schema)) return schema
    const min = checksOf(schema).filter((c) => c._zod.def.check === 'min_length')
    out = z.string().check(...(min as z.core.$ZodCheck<string>[]))
  } else {
    const parts = changed()
    if (parts === null) {
      if (LEAVES.has(def.type)) return schema
      throw new Error(
        `shownSchema 还不认识 ${def.type} 这种模式：请在 schema/shown.ts 里写明怎么转`,
      )
    }
    const checks = checksOf(schema).filter((c) => COUNTS.has(c._zod.def.check))
    out = z.core.clone(schema, { ...def, ...parts, checks } as never)
  }
  const meta = z.globalRegistry.get(schema)
  if (meta === undefined) return out as S
  const { maxLength: _max, ...rest } = meta as Record<string, unknown>
  return (out as z.ZodType).meta(rest) as unknown as S
}
