import { STATUSES, statusLabel } from '@raindown/ui'
import { currentOf, extraScripts, tabsOf } from './shell-html.ts'
import type { Section } from './ui-pages.ts'

/** 检查 5 里逐页看的那几样：`ui-pages.test.ts` 和 `chat-pages.test.ts` 共用。 */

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
        const node = {
          tag: el.tagName,
          // 流程图上资料读到哪了，和状态有一个说法相同，说的是另一回事。
          status: el.hasAttribute('data-status') || el.hasAttribute('data-read-state'),
          text: '',
        }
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
export function problems(page: { name: string; section: Section | null }, html: string): string[] {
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
  if (/:\d{2}<\/time>(?:<!-- -->)?[\u4e00-\u9fff]/.test(html))
    out.push('几点几分后面紧跟着字：改用 `<Time then="…" />`，中间会空一格')
  return out
}
