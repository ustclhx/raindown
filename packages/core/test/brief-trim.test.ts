import { expect, test } from 'bun:test'
import { BRIEF_READ_FIRST_BYTES, BRIEF_TRIM_ORDER, briefReadFirst } from '../src/index.ts'
import { jsonBytes } from '../src/kb/text.ts'

/** 说明放不下时怎么省（add-flows D9）：次序、必有的那句话、给它预留多少。 */

test('省的次序：先缺席原因，再技能，最后才是规范', () => {
  expect([...BRIEF_TRIM_ORDER]).toEqual([
    'missing_why',
    'skill_descriptions',
    'skill_names',
    'norm_texts',
    'norm_ids',
  ])
})

test('省了任何一条都写清还差几条、去哪读全、读不到怎么办；没省不写', () => {
  expect(briefReadFirst({ norms: 0, skills: 0 })).toBeNull()
  for (const [left, has] of [
    [{ norms: 2, skills: 0 }, ['2 条规范']],
    [{ norms: 0, skills: 3 }, ['3 项技能', 'kb_get 带本任务编号']],
    [{ norms: 2, skills: 3 }, ['2 条规范', '3 项技能', 'kb_get 带本任务编号']],
  ] as const) {
    const text = briefReadFirst(left) as string
    for (const part of [...has, 'task_show 的 section=contract', '读全再动手', '读不到就提问'])
      expect(text).toContain(part)
  }
  // 没有技能要读，就不提 kb_get。
  expect(briefReadFirst({ norms: 2, skills: 0 })).not.toContain('kb_get')
})

test('预留的装得下最长的一句', () => {
  for (const left of [
    { norms: 1, skills: 1 },
    { norms: 99, skills: 0 },
    { norms: 999, skills: 999 },
  ])
    expect(jsonBytes(briefReadFirst(left) as string)).toBeLessThanOrEqual(BRIEF_READ_FIRST_BYTES)
})
