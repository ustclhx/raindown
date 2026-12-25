import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { classesWithoutStyle } from '../../../scripts/build-ui.ts'
import {
  classesIn,
  classProblems,
  contrastProblems,
  dependencyProblems,
  importProblems,
  ROOT,
  readSources,
  styleProblems,
  THEME_PATH,
  upstreamProblems,
} from './checks.ts'

/** 每条检查先查仓库，再拿故意写错的样例证明它会失败（redesign-web-ui D8）。 */

const HUB_CSS = 'packages/hub/src/ui/static/app.css'
const sources = await readSources('packages/*/src/**/*.{ts,tsx}')
const pages = sources.filter(
  (f) => f.path.startsWith('packages/ui/') || f.path.startsWith('packages/hub/src/ui/'),
)
const theme = await Bun.file(join(ROOT, THEME_PATH)).text()
const page = (text: string, path = 'packages/hub/src/ui/sample.tsx') => [{ path, text }]

/** 欠账：旧页面上只作记号、旧样式表里也没有样式的类。换掉一页就删掉它的，不许加。 */
const OLD_MARKERS = [
  'automation',
  'claims',
  'config',
  'config-blocks',
  'contract',
  'deliverable',
  'diff-legend',
  'evidence-note',
  'experience-group',
  'expired',
  'external-title',
  'form-limits',
  'handoff-link',
  'kind-suggestion',
  'observations',
  'outcome-page',
  'pin-head',
  'preview',
  'project-list',
  'project-page',
  'projects-page',
  'record',
  'report-note',
  'report-page',
  'result',
  'resumed',
  'review-note',
  'reviews',
  'role-page',
  'rule-notes',
  'rules',
  'scope',
  'source-list',
  'source-page',
  'submissions',
  'submitted-by',
  'suggestion-page',
  'summary',
  'task-knowledge',
  'trial-result',
  'trials',
  'wake-more-args',
  'when',
  'wizard-page',
]

describe('检查 1：谁能引用谁', () => {
  test('仓库里没有违规的引用和依赖', async () => {
    expect(sources.length).toBeGreaterThan(100)
    expect(importProblems(sources)).toEqual([])
    expect(dependencyProblems(await readSources('packages/*/package.json'))).toEqual([])
  })

  test('写错会失败，并说明该怎么改', () => {
    const one = (text: string, path?: string) => importProblems(page(text, path)).join('\n')
    expect(one("import { Select } from '@base-ui/react/select'")).toContain(
      '用 @raindown/ui 里的组件',
    )
    expect(one("import Check from 'lucide-react/icons/check'")).toContain('@raindown/ui 导出的图标')
    expect(one("import { cva } from 'class-variance-authority'")).toContain('只在 packages/ui 里用')
    expect(one("export { cn } from '@raindown/ui/client'")).toContain("只能写 from '@raindown/ui'")
    expect(one("import '../../../ui/src/cn.ts'")).toContain("只能写 from '@raindown/ui'")
    expect(
      one("import { Dialog } from '@base-ui/react/dialog'", 'packages/ui/src/raindown/a.tsx'),
    ).toContain('只有 packages/ui/src/components 能用 Base UI')
    expect(one("import { ok } from '@raindown/core'", 'packages/ui/src/raindown/a.tsx')).toContain(
      '不取数',
    )
    expect(one("import { Button } from '@raindown/ui'")).toBe('')
    expect(
      dependencyProblems([
        { path: 'packages/hub/package.json', text: '{"dependencies":{"@base-ui/react":"1.10.0"}}' },
      ]).join(),
    ).toContain('只有 packages/ui 能依赖它')
  })
})

describe('检查 2：样式只用现有的取值', () => {
  test('仓库里没有颜色字面量、任意值、行内样式、confirm()，也没有多出来的样式表', async () => {
    expect(styleProblems(pages)).toEqual([])
    const sheets = await readSources('packages/{ui,hub}/src/**/*.css')
    expect(sheets.map((s) => s.path).sort()).toEqual([HUB_CSS, THEME_PATH])
  })

  test('用到的类都能生成出样式', async () => {
    const css = (await Bun.file(join(ROOT, HUB_CSS)).text()).replace(/\/\*[\s\S]*?\*\//g, '')
    const old = [...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1] as string)
    expect(
      await classProblems(pages, classesWithoutStyle, new Set([...old, ...OLD_MARKERS])),
    ).toEqual([])
  })

  test('欠账里的类都还有页面在用', () => {
    const used = new Set(pages.flatMap(classesIn))
    expect(OLD_MARKERS.filter((c) => !used.has(c))).toEqual([])
  })

  test('写错会失败，并说明该怎么改', async () => {
    const one = (text: string) => styleProblems(page(text)).join('\n')
    expect(one(`const a = '#ff0000'`)).toContain('写了颜色 #ff0000：改用')
    expect(one(`const a = 'rgb(1 2 3)'`)).toContain('写了颜色 rgb(')
    expect(one(`const a = <p className="mt-2 p-[13px]" />`)).toContain('写了任意值 p-[13px]')
    expect(one(`const a = <p className="[&_svg]:size-4" />`)).toContain('写了任意值')
    expect(one(`const a = <p className="w-(--x)" />`)).toContain('写了任意值 w-(--x)')
    expect(one(`const a = <p style={{ margin: 1 }} />`)).toContain('写了行内样式')
    expect(one(`if (confirm('删？')) go()`)).toContain('AlertDialog')
    expect(one(`const a = <a href="#board" className="p-4 bg-card">见 #288</a>`)).toBe('')

    const wrong = `const a = <p className={cn('p-5 bg-red-500', on ? 'text-lg' : 'p-4', x === 'plain')} />`
    const problems = await classProblems(page(wrong), classesWithoutStyle)
    expect(problems.map((p) => /的类 (\S+) 没有样式/.exec(p)?.[1])).toEqual([
      'p-5',
      'bg-red-500',
      'text-lg',
    ])
  })
})

describe('检查 3：对比度', () => {
  test('深浅两套里的字、图标、焦点环、控件边框都看得清', () => {
    expect(contrastProblems(theme)).toEqual([])
  })

  test('写错会失败，并说明该怎么改', () => {
    const pale = theme.replace(
      '--color-muted-foreground: #62666d',
      '--color-muted-foreground: #a0a0a0',
    )
    expect(contrastProblems(pale).join('\n')).toMatch(
      /浅色的 muted-foreground（#a0a0a0）放在 background（#ffffff）上对比度是 2\.\d+，至少要 4\.5/,
    )
    const dark = theme.replace('--color-icon: #7f848d', '--color-icon: #33363b')
    expect(contrastProblems(dark).join('\n')).toContain('深色的 icon')
    const extra = theme.replace('--color-ring:', '--color-pink: #ff00ff;\n    --color-ring:')
    expect(contrastProblems(extra)).toEqual([expect.stringContaining('颜色 pink 没有登记')])
  })
})

describe('检查 4：搬入的组件登记了来源', () => {
  test('每个文件一行，不多不少', async () => {
    const files = (await readSources('packages/ui/src/components/*')).map(
      (f) => f.path.split('/').pop() as string,
    )
    const markdown = await Bun.file(join(ROOT, 'packages/ui/UPSTREAM.md')).text()
    expect(files.length).toBeGreaterThan(10)
    expect(upstreamProblems(files, markdown)).toEqual([])
  })

  test('写错会失败，并说明该怎么改', () => {
    expect(upstreamProblems(['tabs.tsx'], '| `old.tsx` | x | y |')).toEqual([
      expect.stringContaining('缺 tabs.tsx 一行'),
      expect.stringContaining('还列着 old.tsx'),
    ])
  })
})
