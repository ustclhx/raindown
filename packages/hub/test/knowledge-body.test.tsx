import { expect, test } from 'bun:test'
import { KnowledgeBody } from '../src/ui/knowledge-body.tsx'
import { fragment } from '../src/ui/render.ts'

/** 知识正文的排版：结构写成对应的元素，正文里的 HTML、网址和图片不会变成能执行、能加载的东西。 */

const titles = { 'norms/a': '规范甲', 'skills/w/templates/page.md': 'page.md' }
const body = (text: string, from = 'internal/x', title = '标题') =>
  fragment(<KnowledgeBody text={text} title={title} links={{ from, titles }} />)

test('标题从二级排起，和条目标题一样的那个不重复；列表、代码、引用、表格都有对应的元素', () => {
  const h = body(
    '# 标题\n\n# 大节\n\n### 小节\n\n1. 一\n   - 里层\n\n- [x] 做了\n- [ ] 没做\n\n> 引用\n\n```sh\na  b\n```\n\n| 甲 | 乙 |\n| --- | ---: |\n| 1 | 2 |\n',
  )
  expect(h).not.toContain('>标题<')
  expect([...h.matchAll(/<(h\d)[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]])).toEqual([
    ['h2', '大节'],
    ['h4', '小节'],
  ])
  expect(h).toMatch(/<ol[\s\S]*<ul[\s\S]*里层[\s\S]*<\/ol>/)
  expect([...h.matchAll(/role="img" aria-label="([^"]+)"/g)].map((m) => m[1])).toEqual([
    '做完了',
    '没做完',
  ])
  expect(h).toMatch(/<blockquote[\s\S]*引用/)
  expect(h).toMatch(/overflow-x-auto[^>]*><pre[^>]*>a {2}b<\/pre>/)
  expect(h).toMatch(/<table[\s\S]*<th[^>]*>甲[\s\S]*<td[^>]*>2/)
})

test('HTML 照原样显示成文字；脚本网址不成链接；图片写成链接，不加载', () => {
  const h = body(
    '<script>alert(1)</script>\n\n一段 <b onclick="x">粗</b>\n\n[点](javascript:alert(1)) ![图](https://example.test/a.png)\n\nA &amp; B',
  )
  expect(h).not.toMatch(/<script|<b |<img|javascript:/)
  expect(h).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  expect(h).toContain('&lt;b onclick=&quot;x&quot;&gt;')
  expect(h).toMatch(
    /<a href="https:\/\/example.test\/a.png" target="_blank" rel="noopener noreferrer"/,
  )
  expect(h).toContain('A &amp; B')
})

test('引用别的知识：还在的链过去并写标题；不在的只有文字；技能里的相对链接按所在文件夹算', () => {
  const h = body('见 [[norms/a]]、[[norms/a|这条]]、[[norms/gone]]、[规范](../norms/a.md)')
  expect([...h.matchAll(/<a href="([^"]+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]])).toEqual([
    ['/ui/knowledge/entry/norms/a', '规范甲'],
    ['/ui/knowledge/entry/norms/a', '这条'],
    ['/ui/knowledge/entry/norms/a', '规范'],
  ])
  expect(h).toContain('norms/gone')
  expect(body('[模板](templates/page.md)', 'skills/w')).toContain(
    'href="/ui/knowledge/entry/skills/w/templates/page.md"',
  )
})
