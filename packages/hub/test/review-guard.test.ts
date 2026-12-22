import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { initRaindownHome, loadDeliverable, NO_REGISTERED_SECRETS } from '@raindown/core'

/**
 * 审查意见不是验收（add-observations-and-triage D15；tasks 7.5、第 7 节完成标准）的两道守卫：
 *
 * 1. 中枢里没有"读审查结论再做动作"的路径：审查约定的字段名与结论选项，在 `packages/hub/src` 里只能出现在
 *    显示代码（`ui/`）。要据审查意见做任何决定（签收、退回、批准合并……）就得按字段名或选项去读它，这里会拦住。
 * 2. 界面、文档和代码里不出现把审查说成验收的说法（"签收审查""审查通过即可"一类）。
 *
 * 失败时说明写清是哪个文件、哪个词、该怎么改，不打印文件原文。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')
const HUB_SRC = join(ROOT, 'packages', 'hub', 'src')

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p, exts))
    else if (exts.some((e) => name.endsWith(e))) out.push(p)
  }
  return out
}

/** `raindown init` 写的审查约定里的字段名与选项（规则缺省用它）。 */
async function reviewVocabulary(): Promise<{ fields: string[]; options: string[] }> {
  const root = mkdtempSync(join(tmpdir(), 'raindown-review-guard-'))
  roots.push(root)
  const home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  const d = loadDeliverable(home, 'review', { registeredSecrets: NO_REGISTERED_SECRETS })
  if (!d.ok) throw new Error(d.error.message)
  return {
    fields: d.data.spec.fields.map((f) => f.name),
    options: d.data.spec.fields.flatMap((f) =>
      'options' in f && Array.isArray(f.options) ? (f.options as string[]) : [],
    ),
  }
}

/** 一段源码里按名字读审查意见的地方：字段名作字符串或属性访问，选项作字符串。 */
export function reviewReads(
  source: string,
  vocab: { fields: readonly string[]; options: readonly string[] },
): string[] {
  const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const hits: string[] = []
  for (const w of vocab.fields) {
    if (
      new RegExp(`(['"\`])${esc(w)}\\1|\\.${esc(w)}\\b|\\[\\s*(['"\`])${esc(w)}\\2\\s*\\]`).test(
        source,
      )
    )
      hits.push(w)
  }
  for (const w of vocab.options) {
    if (new RegExp(`(['"\`])${esc(w)}\\1`).test(source)) hits.push(w)
  }
  return hits
}

/**
 * 与审查无关、恰好同名的已有用法（只许删、不许加）：GitHub 检查结果自带的 `conclusion` 字段。
 * 每条都必须仍然命中，改掉了就从表里删。
 */
const UNRELATED: readonly { file: string; word: string; why: string }[] = [
  { file: 'pr/watcher.ts', word: 'conclusion', why: 'GitHub check run 的结论字段' },
]

test('中枢里审查约定的字段名与结论选项只出现在显示代码（ui/）', async () => {
  const vocab = await reviewVocabulary()
  // 期望值非空：约定里确有这些字段与选项。
  expect(vocab.fields.length).toBeGreaterThan(0)
  expect(vocab.options.length).toBeGreaterThan(0)
  const files = walk(HUB_SRC, ['.ts', '.tsx'])
  expect(files.length).toBeGreaterThan(50)
  const problems: string[] = []
  const used = new Set<number>()
  for (const file of files) {
    const rel = relative(HUB_SRC, file)
    if (rel.startsWith('ui/')) continue
    for (const word of reviewReads(readFileSync(file, 'utf8'), vocab)) {
      const known = UNRELATED.findIndex((u) => u.file === rel && u.word === word)
      if (known >= 0) {
        used.add(known)
        continue
      }
      problems.push(
        `${rel} 按名字读了审查约定的"${word}"：审查意见只是参考，中枢不能据它做任何动作（签收、退回、批准、重试……）。只在 ui/ 里显示它；确实与审查无关的同名用法，写进本测试的 UNRELATED 并说明原因`,
      )
    }
  }
  expect(problems).toEqual([])
  expect(UNRELATED.filter((_, i) => !used.has(i)).map((u) => u.file)).toEqual([])
})

test('守卫本身：一段"按审查结论签收"的源码会被认出来；不相干的文字不会', async () => {
  const vocab = await reviewVocabulary()
  const bad = [
    "if (sub.fields.find((f) => f.name === 'conclusion')?.value === '没发现问题') accept(task)",
    'const ok = opinion.conclusion',
    "const v = fields['comments']",
  ]
  for (const src of bad) expect(reviewReads(src, vocab).length).toBeGreaterThan(0)
  expect(reviewReads("const note = '配置有问题，审查任务没有开'", vocab)).toEqual([])
})

/** 把审查说成验收的说法：一处都不能有。 */
const ACCEPTANCE_WORDS = ['签收审查', '审查通过即可', '审查通过后自动签收', '审查即验收']

test('界面、文档与代码里没有把审查说成验收的说法', () => {
  const files = [
    ...walk(join(ROOT, 'docs'), ['.md']),
    ...['core', 'hub', 'cli', 'mcp', 'node'].flatMap((p) => {
      const dir = join(ROOT, 'packages', p, 'src')
      return walk(dir, ['.ts', '.tsx', '.md', '.yaml'])
    }),
  ]
  expect(files.length).toBeGreaterThan(100)
  const problems: string[] = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const w of ACCEPTANCE_WORDS) {
      if (text.includes(w)) {
        problems.push(
          `${relative(ROOT, file)} 写了"${w}"：审查意见只是参考，不是签收；改成"审查意见供参考，签收仍由你决定"一类说法`,
        )
      }
    }
  }
  expect(problems).toEqual([])
})
