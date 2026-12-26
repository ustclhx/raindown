import { describe, expect, test } from 'bun:test'
import {
  bodyLinks,
  bodyLinksResearch,
  codeFreeText,
  extractLinks,
  sourceLinks,
  sourcePointsAt,
  stripResearchSources,
} from '../src/kb/links.ts'

const targets = (body: string, from = 'internal/a.md') => bodyLinks(body, from).map((l) => l.target)
const R = 'research/demo/r-0123456789ab'

describe('正文链接', () => {
  test('[[标识]] 与相对 .md 链接', () => {
    expect(targets('见 [[norms/x]] 和 [[internal/b|别名]]、[[skills/hello#用法]]')).toEqual([
      'norms/x',
      'internal/b',
      'skills/hello',
    ])
    expect(targets('[规范](../norms/x.md) [同级](b.md "标题") [锚点](./c.md#sec)')).toEqual([
      'norms/x',
      'internal/b',
      'internal/c',
    ])
    expect(targets('[入口](../skills/hello/SKILL.md) [附件](../skills/hello/readme.md)')).toEqual([
      'skills/hello',
      'skills/hello/readme.md',
    ])
  })
  test('`../norms/x.md` 解析到 `norms/x`，按所在目录解析', () => {
    expect(targets('[x](../norms/x.md)', 'internal/a.md')).toEqual(['norms/x'])
    expect(targets('[x](../../norms/x.md)', 'internal/sub/a.md')).toEqual(['norms/x'])
    expect(targets('[x](../norms/x.md)', 'internal/sub/a.md')).toEqual(['internal/norms/x'])
  })
  test('引用式链接定义', () => {
    expect(targets('[x][ref]\n\n[ref]: ../norms/x.md')).toEqual(['norms/x'])
  })
  test('网址、绝对路径、锚点、非 .md、跳出 brain/ 的不算', () => {
    expect(
      targets(
        '[a](https://x.com/a.md) [b](mailto:a@b.c) [c](/norms/x.md) [d](#top) [e](../raw/x.txt) [f](../../etc/x.md)',
      ),
    ).toEqual([])
  })
  test('围栏、缩进、行内代码里的不算', () => {
    expect(targets('```\n[[norms/a]]\n```\n')).toEqual([])
    expect(targets('~~~~md\n[[norms/a]]\n~~~~\n')).toEqual([])
    expect(targets('段落\n\n    [[norms/a]]\n')).toEqual([])
    expect(targets('用 `[[norms/a]]` 写链接，``[x](../norms/b.md)`` 也是')).toEqual([])
    // 正向对照：同一行在代码外就算。
    expect(targets('段落\n\n[[norms/a]]\n')).toEqual(['norms/a'])
    // 缩进不能打断段落：段落里的续行不是代码。
    expect(targets('段落\n    [[norms/a]]\n')).toEqual(['norms/a'])
    // 未闭合的栅栏吃掉后面全部。
    expect(targets('```\n[[norms/a]]\n')).toEqual([])
    // 收尾栅栏比开头短不算收尾。
    expect(targets('````\n```\n[[norms/a]]\n````\n[[norms/b]]')).toEqual(['norms/b'])
  })
  test('codeFreeText 保留段落结构', () => {
    expect(codeFreeText('a\n```\nx\n```\nb')).toBe('a\n\n\n\nb')
  })
  test('不合规的目标照样列出（巡检报断链），entry 为 null', () => {
    const [l] = bodyLinks('[[Norms/X]]', 'internal/a.md')
    expect(l).toEqual({ kind: 'wiki', target: 'Norms/X', entry: null })
  })
})

describe('sources 里的链接', () => {
  test('条目标识与 raw/ 路径算；task:、网址、用户确认不算', () => {
    const got = sourceLinks([
      'internal/b',
      R,
      'raw/inbox/2026-12-01.md',
      'task:t-1',
      'https://example.com',
      '用户确认（2026-12-01）',
      'packages/core/src/x.ts',
      3,
    ])
    expect(got.map((l) => [l.kind, l.target])).toEqual([
      ['source', 'internal/b'],
      ['source', R],
      ['raw', 'raw/inbox/2026-12-01.md'],
    ])
  })
  test('出处指不指向一个条目：标识、带 .md 的路径、技能文件夹里的文件都算；技能文件的扩展名是标识的一部分', () => {
    for (const [value, id, want] of [
      ['internal/b', 'internal/b', true],
      [' internal/b.md ', 'internal/b', true],
      ['internal/b2', 'internal/b', false],
      ['skills/hello/a.md', 'skills/hello', true],
      ['skills/hello/SKILL.md', 'skills/hello', true],
      ['skills/hello/a.md', 'skills/hello/a.md', true],
      ['skills/hello/a.md', 'skills/hello/a', false],
      ['skills/hello/a', 'skills/hello/a.md', false],
    ] as const)
      expect([value, id, sourcePointsAt(value, id)]).toEqual([value, id, want])
  })
  test('extractLinks 正文在前', () => {
    expect(
      extractLinks('[[norms/x]]', 'internal/a.md', ['internal/b']).map((l) => l.target),
    ).toEqual(['norms/x', 'internal/b'])
  })
})

describe('可信正文链接外部调研', () => {
  test('wiki 与相对链接都算；代码里的不算', () => {
    expect(bodyLinksResearch(`[[${R}]]`, 'internal/a.md')).toBe(true)
    expect(bodyLinksResearch(`[x](../${R}.md)`, 'internal/a.md')).toBe(true)
    expect(bodyLinksResearch(`\`[[${R}]]\``, 'internal/a.md')).toBe(false)
    expect(bodyLinksResearch('[[internal/b]]', 'internal/a.md')).toBe(false)
  })
})

describe('公开视图去掉外部调研出处', () => {
  test('去掉后与从没引用外部调研的条目同形', () => {
    const a = stripResearchSources(['用户确认（2026-12-01）', R])
    const b = stripResearchSources(['用户确认（2026-12-01）'])
    expect(a).toEqual(['用户确认（2026-12-01）'])
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
  })
  test('只按标识写法过滤，不看条目存不存在；不合规的写法保留', () => {
    expect(stripResearchSources(['research/other/r-aaaaaaaaaaaa', 'research/demo/r-XYZ'])).toEqual([
      'research/demo/r-XYZ',
    ])
  })
})

test('引用围栏、列表续段、图片与带括号的锚点', () => {
  expect(targets('> ~~~\n> [[internal/x]]\n> ~~~')).toEqual([])
  expect(targets('![图](absent.md) [锚](#x) [文](%62.md#s(1))')).toEqual(['internal/b'])
  expect(bodyLinksResearch(`- 说明\n\n    [见](../${R}.md)`, 'internal/a.md')).toBe(true)
  expect(targets('[![图](image.png)](b.md)')).toEqual(['internal/b'])
  expect(targets('- 说明\n\n      [[internal/x]]')).toEqual([])
  expect(stripResearchSources([` ${R} `, `${R}.md`])).toEqual([])
})
