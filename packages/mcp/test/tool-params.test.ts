import { expect, test } from 'bun:test'
import {
  type Operation,
  operations,
  ROLE_CAPABILITY_TOOLS,
  ROLE_SESSION_TOOLS,
  roleToolInput,
} from '@raindown/core'
import { z } from 'zod'
import { toolInputSchema } from '../src/server.ts'

/**
 * 清单里不列正则（slim-agent-text D1），所以带正则的参数必须用一句话说明怎么填：
 * 否则模型按常识填了、被拒了才知道。以后加的参数自动进来。
 */

type Schema = Record<string, unknown>

/** 这个结构里（含数组项、对象字段、键名）有没有某个关键字。 */
function hasKeyword(schema: unknown, keyword: string): boolean {
  if (Array.isArray(schema)) return schema.some((s) => hasKeyword(s, keyword))
  if (schema === null || typeof schema !== 'object') return false
  return Object.entries(schema).some(([key, value]) =>
    key === 'properties'
      ? Object.values(value as Schema).some((s) => hasKeyword(s, keyword))
      : key === keyword || hasKeyword(value, keyword),
  )
}

/**
 * 中枢发给它、要它原样抄回来的编号：不用它自己拼，格式说了也没用。角色清单每次连上都读一遍，字数有上限
 * （`hub/test/agent-text-size.test.ts`），这两个不占（add-conversation D16）。
 */
const HANDED_OUT: readonly string[] = ['id', 'claim_id']

/** 带正则而清单里没有说明的参数。 */
function unexplained(input: z.ZodType, params: Readonly<Record<string, string>> = {}): string[] {
  const full = z.toJSONSchema(input, { io: 'input' }).properties as Record<string, Schema>
  const listed = toolInputSchema({ input: input as never }, params).properties as typeof full
  return Object.keys(full).filter(
    (name) => hasKeyword(full[name], 'pattern') && !hasKeyword(listed[name], 'description'),
  )
}

const roleTools: readonly string[] = [
  ...ROLE_SESSION_TOOLS,
  ...Object.values(ROLE_CAPABILITY_TOOLS),
]

test('带正则的参数都写了怎么填', () => {
  const problems = (operations as readonly Operation<never, unknown>[]).flatMap((op) => [
    ...unexplained(op.input).map((p) => `${op.name} 的 ${p}（在模式里加 description）`),
    ...(roleTools.includes(op.name)
      ? unexplained(roleToolInput(op), op.roleParams)
          .filter((p) => !HANDED_OUT.includes(p))
          .map((p) => `${op.name} 的 ${p}（在 roleParams 里写一句，不能是空串）`)
      : []),
  ])
  if (problems.length > 0)
    throw new Error(`这些参数有格式限制，清单里却没说：${problems.join('、')}`)
})

test('检查认得出没说明的正则，数组项里的也算', () => {
  const re = z.string().regex(/^[a-z]+$/)
  const input = z.strictObject({ a: re, b: z.array(re), c: re.describe('小写字母'), d: z.string() })
  expect(unexplained(input)).toEqual(['a', 'b'])
  expect(unexplained(input, { a: '小写字母', c: '' })).toEqual(['b', 'c'])
})

test('data_put 写明字段名、对象名的写法和一批几条', () => {
  const op = (operations as readonly Operation<never, unknown>[]).find((o) => o.name === 'data_put')
  if (!op) throw new Error('没有 data_put')
  const { properties } = toolInputSchema({ input: roleToolInput(op) }, op.roleParams)
  const text = (name: string) =>
    (properties?.[name] as { description: string } | undefined)?.description
  expect(text('fields')).toContain('1–32 个小写字母、数字或下划线')
  expect(text('subject')).toContain('1–64 个')
  expect(text('samples')).toContain('1–100 条')
})
