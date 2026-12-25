import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { STATUSES, statusLabel } from '@raindown/ui'
import { classesWithoutStyle } from '../../../scripts/build-ui.ts'
import { currentOf, extraScripts, navOf, tabsOf } from './shell-html.ts'
import { NOT_PAGES, PAGES, type PageWorld, pageWorld, type Section } from './ui-pages.ts'

/**
 * 检查 5（redesign-web-ui D8）：把每一页真的出一遍，查外壳、标题、状态和旧样式。
 * 页面清单和网页应用实际挂上的路由对得上，漏一页就失败。
 */

/**
 * 欠账：内容还是旧样子的页面。换完一页删掉它那一行，不许加。
 * 第 2 组七项都换完后，这份名单、`data-legacy` 和旧 `app.css` 一起删。
 */
const OLD_PAGES = [
  // 2.2
  'task-new',
  'task-todo',
  'task-review',
  'task-done',
  'task-returned',
  'task-managed',
  'task-new-rejected',
  'task-claim-rejected',
  'task-submit-rejected',
  'task-reply-rejected',
  'task-accept-rejected',
  'task-return-rejected',
  'task-cancel-rejected',
  'task-retry-rejected',
  'task-handoff-rejected',
  // 2.6
  'knowledge',
  'knowledge-tier',
  'knowledge-entry',
  'knowledge-research',
  'knowledge-edit',
  'knowledge-new',
  'knowledge-patrol',
  'knowledge-review',
  'knowledge-new-rejected',
  'knowledge-approve-rejected',
]

const TAB: Record<Section, string> = {
  看板: '看板',
  日报: '看板',
  项目: '项目',
  知识: '知识',
  'bot 和角色': 'bot',
}
const LABELS = new Set(STATUSES.map(statusLabel))
/**
 * 这些元素里出现状态的名称是导航、标题、分组名或选项，不是在说哪件事的状态。
 * 链接只看它自己的字：整块都是链接的卡片里，另写一个元素放状态名称照样要查。
 */
const NOT_A_STATUS = /^(nav|h[1-6]|button|label|option|legend|summary|title)$/

interface Found {
  h1: number
  styled: number
  legacy: boolean
  oldClasses: string[]
  looseStatus: string[]
  /** 收长文字、编码却不对的表单提交到哪。 */
  longForms: string[]
}

/** 把一页读一遍。`old` 是旧样式表里的类。 */
function read(html: string, old: ReadonlySet<string>): Found {
  const out: Found = {
    h1: 0,
    styled: 0,
    legacy: false,
    oldClasses: [],
    looseStatus: [],
    longForms: [],
  }
  const forms: { id: string | null; action: string; multipart: boolean; long: boolean }[] = []
  /** 用 `form` 指到别处表单的多行输入框。 */
  const pointed = new Set<string>()
  const open: { tag: string; status: boolean; text: string }[] = []
  new HTMLRewriter()
    .on('*', {
      element(el) {
        if (el.tagName === 'h1') out.h1++
        if (el.hasAttribute('style')) out.styled++
        if (el.hasAttribute('data-legacy')) out.legacy = true
        for (const c of (el.getAttribute('class') ?? '').split(/\s+/))
          if (old.has(c)) out.oldClasses.push(c)
        if (el.tagName === 'form')
          forms.push({
            id: el.getAttribute('id'),
            action: el.getAttribute('action') ?? '',
            multipart: el.getAttribute('enctype')?.toLowerCase() === 'multipart/form-data',
            long: false,
          })
        if (el.tagName === 'textarea') {
          const to = el.getAttribute('form')
          const own = forms.at(-1)
          if (to !== null) pointed.add(to)
          else if (own && open.some((n) => n.tag === 'form')) own.long = true
        }
        const node = { tag: el.tagName, status: el.hasAttribute('data-status'), text: '' }
        if (!el.canHaveContent || el.selfClosing) return
        open.push(node)
        el.onEndTag(() => {
          const at = open.lastIndexOf(node)
          const inside = open.slice(0, at + 1)
          open.length = at
          if (
            LABELS.has(node.text.trim()) &&
            node.tag !== 'a' &&
            !inside.some((n) => n.status || NOT_A_STATUS.test(n.tag))
          )
            out.looseStatus.push(node.text.trim())
        })
      },
      text(t) {
        const top = open.at(-1)
        if (top) top.text += t.text
      },
    })
    .transform(html)
  for (const f of forms)
    if ((f.long || (f.id !== null && pointed.has(f.id))) && !f.multipart)
      out.longForms.push(f.action)
  return out
}

/** 一页有哪些问题，写明该怎么改。 */
function problems(
  page: { name: string; section: Section | null },
  html: string,
  old: ReadonlySet<string>,
  owed: readonly string[],
): string[] {
  const f = read(html, old)
  const out: string[] = []
  if (f.h1 !== 1)
    out.push(`有 ${f.h1} 个一级标题：每页恰好一个，有上级的页面写在 PageHeader，顶层页面由外壳写`)
  if (f.styled > 0) out.push('有行内样式：浏览器会拦下，改用类')
  if (f.longForms.length > 0)
    out.push(
      `提交到 ${f.longForms.join('、')} 的表单有多行输入框：加上 encType="multipart/form-data"，不然中文会膨胀到超过上限`,
    )
  if (page.section !== null) {
    if (extraScripts(html).length > 0) out.push('自己带了脚本：外壳已经带上，删掉它')
    if (currentOf(html).join() !== page.section)
      out.push(
        `导航标出的是“${currentOf(html).join()}”，应当是“${page.section}”：改 SitePage 的 current`,
      )
    const tab = tabsOf(html).filter((t) => t.current)
    if (tab.map((t) => t.label).join() !== TAB[page.section]) out.push('手机底部栏标错了')
  }
  if (owed.includes(page.name)) {
    if (!f.legacy) out.push('已经换完：从 OLD_PAGES 里删掉它')
    return out
  }
  if (f.legacy) out.push('还有 data-legacy：新页面不能用旧样式')
  if (f.oldClasses.length > 0)
    out.push(`用了旧样式的类 ${[...new Set(f.oldClasses)].join('、')}：改用 @raindown/ui 的组件`)
  if (f.looseStatus.length > 0)
    out.push(
      `直接写了状态“${[...new Set(f.looseStatus)].join('、')}”：改用 StatusBadge 或 StatusIcon`,
    )
  return out
}

let world: PageWorld
let old: ReadonlySet<string>
beforeAll(async () => {
  world = await pageWorld()
  const css = await Bun.file(new URL('../src/ui/static/app.css', import.meta.url)).text()
  const names = new Set(
    [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([a-zA-Z][\w-]*)/g)].map(
      (m) => m[1] as string,
    ),
  )
  // `group` 新旧都在用，不算。
  old = new Set((await classesWithoutStyle([...names])).filter((c) => c !== 'group'))
}, 30_000)
afterAll(() => world?.cleanup())

describe('检查 5：每一页', () => {
  test('页面清单和实际挂上的网页地址一一对应', () => {
    const mounted = new Set(
      world.u.ui.routes
        .filter((r) => /^(GET|POST)$/.test(r.method) && r.path.startsWith('/ui'))
        .map((r) => `${r.method} ${r.path}`),
    )
    const listed = new Set([...NOT_PAGES, ...PAGES.flatMap((p) => p.route ?? [])])
    // 漏了：在 ui-pages.ts 的 PAGES 补一行，并配好能打开它的内容；不出整页的写进 NOT_PAGES。
    expect([...mounted].filter((r) => !listed.has(r))).toEqual([])
    expect([...listed].filter((r) => !mounted.has(r))).toEqual([])
    expect(new Set(PAGES.map((p) => p.name)).size).toBe(PAGES.length)
  })

  test.each(PAGES.map((p) => [p.name, p] as const))('%s', async (name, page) => {
    const { status, html } = await page.open(world)
    expect(status).toBeLessThan(500)
    if (!/missing|message|login|rejected/.test(name)) expect(status).toBe(200)
    expect(problems(page, html, old, OLD_PAGES)).toEqual([])
  })

  test('欠账名单里都是真有的页面', () => {
    expect(OLD_PAGES.filter((n) => !PAGES.some((p) => p.name === n))).toEqual([])
  })

  test('侧栏和底部栏上等你的数量，和看板"等你"一组的一样；侧栏列出项目', async () => {
    const { html } = await world.u.get('/ui/board')
    const group = /data-group="waiting_you" data-count="(\d+)"/.exec(html)?.[1]
    expect(Number(group)).toBeGreaterThan(0)
    expect([...html.matchAll(/等你 <\/span>(\d+)/g)].map((m) => m[1])).toEqual([
      group as string,
      group as string,
    ])
    const projects = navOf(html).filter((n) => n.href.startsWith('/ui/projects/'))
    expect(projects.length).toBeGreaterThan(0)
  })

  test('写错会失败，并说明该怎么改', async () => {
    const none = PAGES.find((p) => p.name === 'report-none')
    if (!none) throw new Error('没有 report-none')
    const { html } = await none.open(world)
    const at = (from: string, to: string) =>
      problems(
        none,
        html.replace(from, () => to),
        old,
        [],
      ).join('\n')
    expect(at('', '')).toBe('')
    expect(at('</main>', '<h1>又一个</h1></main>')).toContain('有 2 个一级标题')
    expect(at('</main>', '<p style="color:red">x</p></main>')).toContain('有行内样式')
    expect(at('</main>', '<script>1</script></main>')).toContain('自己带了脚本')
    expect(at('</main>', '<div data-legacy=""></div></main>')).toContain('还有 data-legacy')
    expect(at('</main>', '<p class="task-page">x</p></main>')).toContain('旧样式的类 task-page')
    const area = '<textarea name="t"></textarea>'
    expect(at('</main>', `<form action="/f">${area}</form></main>`)).toContain('提交到 /f 的表单')
    expect(
      at('</main>', `<form id="x" action="/f"></form>${area.replace(' ', ' form="x" ')}</main>`),
    ).toContain('提交到 /f 的表单')
    expect(
      at('</main>', `<form action="/f" enctype="multipart/form-data">${area}</form></main>`),
    ).toBe('')
    expect(at('</main>', '<span>进行中</span></main>')).toContain('直接写了状态“进行中”')
    expect(at('</main>', '<a href="/x"><b>标题</b><span>失败</span></a></main>')).toContain(
      '直接写了状态“失败”',
    )
    expect(at('</main>', '<a href="/x">失败</a></main>')).toBe('')
    expect(at('</main>', '<h2>进行中</h2><b data-status="doing">进行中</b></main>')).toBe('')
    expect(problems({ ...none, section: '项目' }, html, old, []).join()).toContain('应当是“项目”')
    expect(problems(none, html, old, ['report-none'])).toEqual(['已经换完：从 OLD_PAGES 里删掉它'])
  })
})
