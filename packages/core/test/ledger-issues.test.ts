import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { describeIssues } from '../src/ledger/issues.ts'
import { deliveryReportRequest } from '../src/ledger/worker-report.ts'

/** 长度、条数、数值超出范围的说明要是中文，只写限制，不带 zod 的英文原文。 */
describe('校验说明：超出范围', () => {
  const messages = (schema: z.ZodType, data: unknown) => {
    const parsed = schema.safeParse(data)
    if (parsed.success) throw new Error('应当校验失败')
    return describeIssues(parsed.error.issues, data).map((f) => f.message)
  }

  test('交付上报的结论为空：提示不能为空', () => {
    const out = messages(deliveryReportRequest, {
      status: 'ready',
      claim_id: 'c-0123456789abcdef',
      summary: '',
      fields: {},
    })
    expect(out).toEqual(['summary：不能为空'])
  })

  test('文字太短或太长、条数、数值各有中文说明，不出现英文原文', () => {
    const schema = z.strictObject({
      code: z.string().min(3),
      note: z.string().max(5),
      options: z.array(z.string()).min(2).max(3),
      score: z.number().min(1).max(5),
    })
    const low = messages(schema, { code: 'ab', note: '好', options: ['a'], score: 0 })
    expect(low).toEqual(['code：太短，至少 3 个字', 'options：至少要有 2 项', 'score：不能小于 1'])
    const high = messages(schema, {
      code: 'abc',
      note: '一二三四五六',
      options: ['a', 'b', 'c', 'd'],
      score: 9,
    })
    expect(high).toEqual(['note：太长，最多 5 个字', 'options：最多 3 项', 'score：不能大于 5'])
    expect([...low, ...high].join('\n')).not.toMatch(/Too |expected/)
  })
})
