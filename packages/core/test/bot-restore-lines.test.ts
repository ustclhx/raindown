import { expect, test } from 'bun:test'
import { addLines, planLines } from '../src/bot-archive/lines.ts'

const b = (text: string) => Buffer.from(text)
test('前一条还在，即使顺序变过也紧跟它', () => {
  const old = b('A\nX\nB')
  expect(addLines(b('A\n新\nB'), old, [2]).toString()).toBe('A\nX\n新\nB')
  expect(planLines(b('B\nA'), old)).toEqual([{ line: 2, text: 'X', after: 2 }])
  expect(addLines(b('B\nA'), old, [2]).toString()).toBe('B\nA\nX')
})

test('前面都不在或只有空行，按旧版顺序放到末尾，空文件不多一行', () => {
  const old = b('\nX\nY\nB\n')
  expect(planLines(b('B\n'), old).map((x) => x.after)).toEqual([null, null])
  expect(addLines(b('B'), old, [3, 2]).toString()).toBe('B\nX\nY')
  expect(addLines(b(''), old, [2, 3]).toString()).toBe('X\nY')
})

test('同文按出现次数定位，不够用最后一处，重复的缺行分别选择', () => {
  const now = b('A\nB\nA\nC\n'),
    old = b('A\nX\nA\n\nX\nA\nZ')
  expect(planLines(now, old).map((x) => [x.line, x.after])).toEqual([
    [2, 1],
    [5, 3],
    [7, 3],
  ])
  expect(addLines(now, old, [5]).toString()).toBe('A\nB\nA\nX\nC\n')
  expect(addLines(now, old, [7, 5, 2]).toString()).toBe('A\nX\nB\nA\nX\nZ\nC\n')
})

test('忽略空行和行尾回车，保留缩进、空格及混合换行，新增行跟第一行', () => {
  const now = b('A\r\nB\n')
  expect(planLines(now, b('\nB\n\nA\n'))).toEqual([])
  expect(addLines(now, b('A\n A\nA \nB\r\n尾'), [2, 3, 5]).toString()).toBe(
    'A\r\n A\r\nA \r\nB\n尾\r\n',
  )
  expect(addLines(b('A\r\nB'), b('B\nX'), [2]).toString()).toBe('A\r\nB\r\nX')
})

test('非 UTF-8 字节不被替换', () => {
  const now = Buffer.from([255, 10, 254])
  expect(addLines(now, Buffer.from([255, 10, 253]), [2])).toEqual(
    Buffer.from([255, 10, 253, 10, 254]),
  )
})

test('随机输入：逐行对照预览，单选和多选都原样保留现有行，每个选中行只插一次', () => {
  let seed = 728
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * n)
  }
  for (let i = 0; i < 120; i++) {
    const current = Array.from({ length: 1 + pick(12) }, () => String(pick(5)))
    const now = b(current.join('\n'))
    const past = Array.from({ length: 20 }, (_, j) => (pick(2) ? String(pick(5)) : `缺${j}`))
    const old = b(past.join('\n'))
    const plan = planLines(now, old)
    expect(plan.map((x) => x.line)).toEqual(
      past.flatMap((s, j) => (current.includes(s) ? [] : [j + 1])),
    )
    const some = plan.filter(() => pick(2))
    for (const chosen of [plan, some, ...some.map((x) => [x])]) {
      const expected = current.flatMap((s, j) => [
        s,
        ...chosen
          .filter((x) => (x.after ?? current.length) === j + 1)
          .map((x) => past[x.line - 1] as string),
      ])
      expect(
        addLines(
          now,
          old,
          chosen.map((x) => x.line),
        )
          .toString()
          .split('\n'),
      ).toEqual(expected)
    }
  }
})
