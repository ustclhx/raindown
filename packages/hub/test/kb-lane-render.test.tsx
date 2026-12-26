import { expect, test } from 'bun:test'
import { judgeLane, type LaneInput } from '@raindown/core'
import { appendToKb } from '../../core/src/write/edits.ts'
import { KnowledgeBody } from '../src/ui/knowledge-body.tsx'
import { fragment } from '../src/ui/render.ts'

/**
 * 判定说"正文没问题"的补充，在知识页上真的只是接在后面（add-knowledge-evolution D4）：补充后的页面 = 原文的页面 +
 * 补充的页面。用固定种子随机拼出容易出事的写法，不逐个列反例；失败时打印那一组，去 `lane.ts` 收紧成"由本人批"。
 */

const HEAD = '---\ntype: note\ntitle: 甲\nsummary: 乙\nworkspace: ws/demo\n'
const doc = (body: string, ...sources: string[]) =>
  `${HEAD}sources:\n${sources.map((s) => `  - ${s}\n`).join('')}---\n${body}`
const SIGNED = { workspace: 'ws/demo', external: false, accepted_by_owner: true }

const reasonsOf = (before: string, after: string): readonly string[] => {
  const input: LaneInput = {
    id: 'internal/x',
    before: doc(before, 'docs/a.md'),
    after: doc(after, 'docs/a.md', 'task:t-1'),
    workspace: 'ws/demo',
    today: '2026-12-27',
    external: false,
    reads_external: false,
    tasks: new Map([['t-1', SIGNED]]),
    entries: new Map(),
    peers: [],
  }
  const lane = judgeLane(input)
  return lane.auto ? [] : lane.reasons
}
const TEXT_REASONS = ['not_readable', 'body_changed', 'not_appended', 'not_plain_text']
const clean = (before: string, after: string) =>
  !reasonsOf(before, after).some((r) => TEXT_REASONS.includes(r))

/** 缩进代码在文末时多带一个换行，页面上看不出来，不比。 */
const page = (text: string) =>
  /^<div[^>]*>([\s\S]*)<\/div>$/
    .exec(
      fragment(
        <KnowledgeBody
          text={text}
          title="没有这个标题"
          links={{ from: 'internal/x', titles: {} }}
        />,
      ),
    )?.[1]
    ?.replaceAll('\n</pre>', '</pre>')

// ---------- 随机拼接 ----------

function random(seed: number) {
  let a = seed
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T
  return { next, pick }
}
const SPACES = ['', '', '', ' ', '\t', '    ', '\u3000', '\u00a0', '\u2003', '  '] as const
const FENCES = ['```', '~~~', '````', '~~~~', '``', '~~'] as const
// 标题只用二级（所以没有 `===`）：页面按全篇最高的标题排级，混着写时原文的标题会换大小，不算内容接错。
const LINES = [
  '甲',
  '乙[说明][a]',
  '[a]',
  '![图][a]',
  '[a]: https://example.test/a',
  '[a]:',
  '[^1]: 注',
  '见[^1]',
  'https://example.test/b',
  '- 项',
  '* 项',
  '+ 项',
  '-',
  '1. 项',
  '2) 项',
  '- [ ] 项',
  '- - 项',
  '> 引',
  '>',
  '| 甲 | 乙 |',
  '|---|---|',
  '甲 | 乙',
  '--- | ---',
  '---',
  '***',
  '- - -',
  '## 题',
  '##',
  '##题',
  '<div>',
  '</div>',
  '<pre>',
  '<b>粗</b>',
  '<https://example.test/c>',
  '<!-- 注',
  '-->',
  '`码',
  '**粗',
  '粗**',
  '\\',
  '甲\\',
  '&nbsp;',
  '[[norms/a',
  'a]]',
  '甲  ',
] as const

function sampler(seed: number) {
  const { next, pick } = random(seed)
  const line = (): string => {
    const r = next()
    if (r < 0.25) return pick(SPACES)
    const lead = next() < 0.75 ? '' : pick(SPACES)
    if (r < 0.5) return lead + pick(FENCES) + pick([...SPACES, 'sh', ' 甲', '`', '~'])
    return lead + pick(LINES) + (next() < 0.8 ? '' : pick(SPACES))
  }
  const plain = () => pick(['甲', '乙[说明][a]。', '- 项', '> 引', '| 甲 |\n|---|', '## 题', '丙'])
  /** 一半是乱拼的行，一半是成形的几块，好让足够多的能过判定。 */
  const body = (): string => {
    const n = 1 + Math.floor(next() * 5)
    if (next() < 0.5) return Array.from({ length: n }, line).join('\n')
    return Array.from({ length: n }, () => {
      const f = pick(['```', '~~~'])
      return next() < 0.4
        ? `${f}${pick(['', 'sh'])}\n${line()}\n${f}${pick(SPACES)}`
        : next() < 0.3
          ? line()
          : plain()
    }).join(pick(['\n\n', '\n']))
  }
  return { next, pick, body }
}

/** 一组：原文、补充、合起来的全文。一半由 `append` 接，一半用随机的空白接。 */
function sample(s: ReturnType<typeof sampler>) {
  const before = s.body() + s.pick(['', '\n', '\n\n', '\n \n'])
  const text = s.body()
  if (s.next() < 0.5) {
    const r = appendToKb(before, null, { text }, 65_536)
    if (r.ok) return { before, after: r.data }
  }
  return {
    before,
    after: before + s.pick(['', '\n', '\n\n', '\n\t\n', '\n\u3000\n', '\n\u00a0\n']) + text,
  }
}

test('随机拼的原文与补充：判定放过的，页面上都只是接在后面', () => {
  const s = sampler(20261227)
  let passed = 0
  const wrong: string[] = []
  for (let i = 0; i < 12000; i++) {
    const { before, after } = sample(s)
    if (!clean(before, after)) continue
    passed++
    const added = after.slice(before.length)
    if (page(after) !== `${page(before)}${page(added)}`)
      wrong.push(JSON.stringify({ before, added }))
  }
  // 失败时只打印最短的几组。
  expect(wrong.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([])
  // 真的有足够多的走到了页面比对。
  expect(passed).toBeGreaterThan(500)
}, 30_000)
