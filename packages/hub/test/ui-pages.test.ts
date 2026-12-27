import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { STATUSES, statusLabel } from '@raindown/ui'
import { FILLED } from '../src/ui/error-text.ts'
import { currentOf, extraScripts, navOf, tabsOf } from './shell-html.ts'
import { NOT_PAGES, PAGES, type PageWorld, pageWorld, type Section } from './ui-pages.ts'
import { webWordingProblems } from './web-wording.ts'

/**
 * 检查 5（redesign-web-ui D8）：把每一页真的出一遍，查外壳、标题、状态和表单。
 * 页面清单和网页应用实际挂上的路由对得上，漏一页就失败。
 */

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
  looseStatus: string[]
  /** 收长文字、编码却不对的表单提交到哪。 */
  longForms: string[]
}

/** 把一页读一遍。 */
function read(html: string): Found {
  const out: Found = {
    h1: 0,
    styled: 0,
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
function problems(page: { name: string; section: Section | null }, html: string): string[] {
  const f = read(html)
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
  if (f.looseStatus.length > 0)
    out.push(
      `直接写了状态“${[...new Set(f.looseStatus)].join('、')}”：改用 StatusBadge 或 StatusIcon`,
    )
  return out
}

/**
 * 出错说明按 `FILLED` 称呼每一项，和页面上的标签要对得上。只看按字段核对的表单：建任务、任务页、提醒、
 * 建议、签发凭据和密钥。退回原因和换手的留言有自己的说明，不走这张表。
 */
const BY_FIELD =
  /^\/ui\/(tasks|tasks\/[^/]+\/(reply|accept|submit)|items\/[^/]+\/act|suggestions\/[^/]+\/(approve|reject)|roles\/[^/]+\/credentials|sources\/[^/]+\/keys)(\?|$)/
function wrongLabels(html: string): string[] {
  const labels = new Map<string, string>()
  const rows: { form: number; action: string; name: string; id: string; near: string }[] = []
  /** 选"驳回"的表单：里面的文字是驳回理由。 */
  const denies = new Set<number>()
  let form = -1
  let action = ''
  let target: string | null = null
  let legend = ''
  new HTMLRewriter()
    .on('form', {
      element(el) {
        form++
        action = el.getAttribute('action') ?? ''
        legend = ''
        el.onEndTag(() => {
          action = ''
        })
      },
    })
    .on('fieldset', {
      element() {
        legend = ''
      },
    })
    .on('legend', {
      text(t) {
        legend += t.text
      },
    })
    .on('label', {
      element(el) {
        target = el.getAttribute('for')
        el.onEndTag(() => {
          target = null
        })
      },
      text(t) {
        if (target !== null) labels.set(target, (labels.get(target) ?? '') + t.text)
      },
    })
    .on('input, button', {
      element(el) {
        if (el.getAttribute('value') === 'deny') denies.add(form)
      },
    })
    .on('input, textarea, select', {
      element(el) {
        const type = el.getAttribute('type')
        if (type === 'hidden' || !BY_FIELD.test(action)) return
        const near =
          type === 'checkbox' || type === 'radio'
            ? legend
            : `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('placeholder') ?? ''}`
        rows.push({
          form,
          action,
          name: (el.getAttribute('name') ?? '').replace(/^_/, ''),
          id: el.getAttribute('id') ?? '',
          near,
        })
      },
    })
    .transform(html)
  return rows.flatMap((r) => {
    const reason =
      (r.name === 'text' && denies.has(r.form)) ||
      (r.name === 'note' && r.action.startsWith('/ui/suggestions/'))
    const want = FILLED[reason ? 'reason' : r.name]
    const shown = `${labels.get(r.id) ?? ''} ${r.near}`.trim()
    return want === undefined || shown.includes(want)
      ? []
      : [
          `提交到 ${r.action} 的 ${r.name} 标签是“${shown}”，出错说明里叫“${want}”：改标签或 error-text.ts 的 FILLED，两边用同一个词`,
        ]
  })
}

let world: PageWorld
beforeAll(async () => {
  world = await pageWorld()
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
    // 演示页没交完整的一页，看到的就不是要看的那种样子。
    expect(html).not.toContain('交上来的不是完整的一页')
    if (!/missing|message|login|rejected/.test(name)) expect(status).toBe(200)
    expect(problems(page, html)).toEqual([])
    expect(wrongLabels(html)).toEqual([])
    expect(webWordingProblems(html)).toEqual([])
  })

  test('标签和出错说明的叫法不一样会失败，并说明该怎么改', () => {
    const form = (action: string, label: string, extra = '') =>
      `<form action="${action}">${extra}<label for="a">${label}</label><textarea id="a" name="_text"></textarea></form>`
    expect(wrongLabels(form('/ui/tasks/t-1/reply', '你的回复'))).toEqual([])
    expect(wrongLabels(form('/ui/tasks/t-1/reply', '你的回答')).join()).toContain('叫“回复”')
    const deny = '<input type="hidden" name="_kind" value="deny">'
    expect(wrongLabels(form('/ui/tasks/t-1/reply', '驳回理由（可不填）', deny))).toEqual([])
    expect(wrongLabels(form('/ui/tasks/t-1/reply', '你的回复', deny)).join()).toContain(
      '叫“驳回理由”',
    )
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
      ).join('\n')
    expect(at('', '')).toBe('')
    expect(at('</main>', '<h1>又一个</h1></main>')).toContain('有 2 个一级标题')
    expect(at('</main>', '<p style="color:red">x</p></main>')).toContain('有行内样式')
    expect(at('</main>', '<script>1</script></main>')).toContain('自己带了脚本')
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
    expect(problems({ ...none, section: '项目' }, html).join()).toContain('应当是“项目”')
  })
})
