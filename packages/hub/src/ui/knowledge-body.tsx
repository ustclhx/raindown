import { entryIdToPath, markdownTarget, PLAYBOOK_FENCE, wikiTarget } from '@raindown/core'
import {
  CheckIcon,
  cn,
  Disclosure,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TextLink,
} from '@raindown/ui'
import { Lexer, Marked, type Token, type Tokens, type TokensList } from 'marked'
import { type FC, Fragment, type ReactNode } from 'react'
import { kbEntryHref } from './page.tsx'

/**
 * 知识正文按 Markdown 排版。只用 `marked` 拆出结构，元素由这里一个个写出来：正文里的 HTML 标签照原样显示成文字，
 * 图片写成链接（浏览器不许加载外站的图片）。外部调研不用它，原文照登。
 */

/** `[[条目标识]]`、`[[条目标识|显示的字]]`。 */
interface Wiki {
  type: 'wiki'
  raw: string
  target: string
  label: string | null
}

/** `marked` 给的 `Token` 里混着一种什么字段都有的，按 `type` 分不开；这里列出会遇到的。 */
type Known =
  | Tokens.Blockquote
  | Tokens.Br
  | Tokens.Checkbox
  | Tokens.Code
  | Tokens.Codespan
  | Tokens.Def
  | Tokens.Del
  | Tokens.Em
  | Tokens.Escape
  | Tokens.Heading
  | Tokens.Hr
  | Tokens.HTML
  | Tokens.Image
  | Tokens.Link
  | Tokens.List
  | Tokens.Paragraph
  | Tokens.Space
  | Tokens.Strong
  | Tokens.Table
  | Tokens.Text
  | Wiki
  | TooDeep

/** 套得太深、不再拆的那一段，照原文显示。 */
interface TooDeep {
  type: 'too-deep'
  raw: string
}

/** 列表和引用最多排几层。再深的多半是写错了；手机上也只放得下这么多。 */
const MAX_BLOCKS = 6
/** 粗体、链接这类一层套一层的，最多几层。 */
const MAX_INLINE = 12

/** 限制层数的分词：到了限定的层数，里面的原样留着，不会一直往下钻到页面打不开。 */
class ShallowLexer extends Lexer {
  #blocks = 0
  #inlines = 0

  override blockTokens(src: string, tokens: Token[] = [], clipped?: boolean): TokensList {
    if (this.#blocks >= MAX_BLOCKS) {
      tokens.push({ type: 'too-deep', raw: src })
      return tokens as TokensList
    }
    this.#blocks++
    try {
      return super.blockTokens(src, tokens as TokensList, clipped) as TokensList
    } finally {
      this.#blocks--
    }
  }

  override inlineTokens(src: string, tokens: Token[] = []): Token[] {
    if (this.#inlines > MAX_INLINE) {
      tokens.push({ type: 'too-deep', raw: src })
      return tokens
    }
    this.#inlines++
    try {
      return super.inlineTokens(src, tokens)
    } finally {
      this.#inlines--
    }
  }
}

const markdown = new Marked({
  // 一行就是一行：在网页上写的人按回车换行，不会另外空一行。
  breaks: true,
  extensions: [
    {
      name: 'wiki',
      level: 'inline',
      start: (src: string) => src.indexOf('[['),
      tokenizer(src: string) {
        const m = /^\[\[([^[\]\n|#]+)(?:#[^[\]\n|]*)?(?:\|([^[\]\n]*))?\]\]/.exec(src)
        if (!m) return undefined
        return { type: 'wiki', raw: m[0], target: m[1], label: m[2]?.trim() || null }
      },
    },
  ],
})

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
}
/** 正文里的 `&amp;`、`&#39;` 这类写法换成它代表的字；不认识的照原样。 */
const decode = (text: string): string =>
  text.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-z]+));/g, (raw, dec, hex, name) => {
    if (name) return NAMED[name] ?? raw
    const code = dec ? Number(dec) : Number.parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw
  })

const codeLook = cn('rounded-tag bg-muted px-1 font-mono text-note wrap-anywhere')

/** 知识正文里的链接去哪：网址开新页；别的知识去它的条目页；其余（文件、锚点、已经不在的知识）只显示文字。 */
export interface BodyLinks {
  /** 这条知识的标识，相对链接按它所在的文件夹算。 */
  from: string
  /** 正文引用到、现在还在的知识：标识 → 标题。 */
  titles: Record<string, string>
}

const Link: FC<{ href: string; links: BodyLinks; children: ReactNode }> = ({
  href,
  links,
  children,
}) => {
  if (/^https?:\/\//i.test(href))
    return (
      <TextLink href={href} external>
        {children}
      </TextLink>
    )
  const target = markdownTarget(href, entryIdToPath(links.from) ?? links.from)?.target
  if (target === undefined || !Object.hasOwn(links.titles, target)) return <>{children}</>
  return <TextLink href={kbEntryHref(target)}>{children}</TextLink>
}

const WikiLink: FC<{ token: Wiki; links: BodyLinks }> = ({ token, links }) => {
  const { target } = wikiTarget(token.target)
  if (!Object.hasOwn(links.titles, target)) return <>{token.label ?? target}</>
  return <TextLink href={kbEntryHref(target)}>{token.label ?? links.titles[target]}</TextLink>
}

const Inline: FC<{ tokens: Token[] | undefined; links: BodyLinks }> = ({ tokens = [], links }) =>
  tokens.map((t, i) => <Fragment key={i}>{inline(t, links)}</Fragment>)

function inline(token: Token, links: BodyLinks): ReactNode {
  const t = token as Known
  switch (t.type) {
    case 'strong':
      return (
        <strong className="font-semibold">
          <Inline tokens={t.tokens} links={links} />
        </strong>
      )
    case 'em':
      return (
        <em>
          <Inline tokens={t.tokens} links={links} />
        </em>
      )
    case 'del':
      return (
        <del>
          <Inline tokens={t.tokens} links={links} />
        </del>
      )
    case 'codespan':
      return <code className={codeLook}>{t.text}</code>
    case 'br':
      return <br />
    case 'link':
      return (
        <Link href={t.href} links={links}>
          <Inline tokens={t.tokens} links={links} />
        </Link>
      )
    case 'image':
      return (
        <Link href={t.href} links={links}>
          图片：{decode(t.text) || t.href}
        </Link>
      )
    case 'wiki':
      return <WikiLink token={t} links={links} />
    case 'escape':
      return t.text
    case 'text':
      return 'tokens' in t && t.tokens ? <Inline tokens={t.tokens} links={links} /> : decode(t.text)
    // 勾选框由列表那一项写。
    case 'checkbox':
      return null
    default:
      return token.raw
  }
}

/** 代码块：不折行，太宽时只有它自己左右滚动。 */
export const CodeBlock: FC<{ children: string; label: string }> = ({ children, label }) => (
  <section
    aria-label={label}
    // biome-ignore lint/a11y/noNoninteractiveTabindex: 能滚动的框要能用键盘滚
    tabIndex={0}
    className="min-w-0 overflow-x-auto rounded-control bg-muted px-4 py-3 focus-ring"
  >
    <pre className="w-fit font-mono text-note text-foreground">{children}</pre>
  </section>
)

const HEADING = [cn('pt-2 text-group'), cn('pt-2 text-section'), cn('text-body')] as const

interface Place {
  links: BodyLinks
  /** 正文里最高的标题写的几级（引用和列表里的也算）：它排成二级，下面的依次往下。 */
  top: number
  /** 外面套了几层列表或引用。 */
  depth: number
}

const Blocks: FC<{ tokens: Token[]; at: Place }> = ({ tokens, at }) =>
  tokens.map((t, i) => <Fragment key={i}>{block(t, at)}</Fragment>)

/** 手机上只有外面几层往里缩，再深的和上一层对齐，免得越缩越窄、把整页撑宽。 */
const INDENT_LEVELS = 3

function block(token: Token, at: Place): ReactNode {
  const t = token as Known
  const { links, top, depth: outside } = at
  const inner = { ...at, depth: outside + 1 }
  const narrow = outside >= INDENT_LEVELS
  switch (t.type) {
    case 'space':
    case 'def':
    case 'checkbox':
      return null
    case 'heading': {
      const depth = t.depth - top
      const Tag = `h${Math.min(depth + 2, 6)}` as 'h2'
      return (
        <Tag className={cn('font-semibold wrap-anywhere', HEADING[Math.min(depth, 2)])}>
          <Inline tokens={t.tokens} links={links} />
        </Tag>
      )
    }
    case 'paragraph':
      return (
        <p className="wrap-anywhere">
          <Inline tokens={t.tokens} links={links} />
        </p>
      )
    case 'code':
      // 做法页上面已经拆开写过这一段。
      if (t.lang === PLAYBOOK_FENCE)
        return (
          <Disclosure summary="原文">
            <CodeBlock label="原文">{t.text}</CodeBlock>
          </Disclosure>
        )
      return <CodeBlock label={t.lang ? `代码（${t.lang}）` : '代码'}>{t.text}</CodeBlock>
    case 'blockquote':
      return (
        <blockquote
          className={cn(
            'flex min-w-0 flex-col gap-2 border-l-2 border-border-strong text-muted-foreground',
            narrow ? 'pl-1 sm:pl-4' : 'pl-4',
          )}
        >
          <Blocks tokens={t.tokens} at={inner} />
        </blockquote>
      )
    case 'hr':
      return <hr className="border-t border-border" />
    case 'list': {
      const items = t.items.map((item, i) => (
        <li key={i} className={cn('min-w-0 pl-1', item.task && 'list-none')}>
          <div className="flex min-w-0 gap-2">
            {item.task ? (
              <span
                role="img"
                aria-label={item.checked ? '做完了' : '没做完'}
                className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-tag border border-input small-icons"
              >
                {item.checked ? <CheckIcon /> : null}
              </span>
            ) : null}
            <div className={cn('flex min-w-0 flex-1 flex-col', item.loose ? 'gap-2' : 'gap-1')}>
              <Blocks tokens={item.tokens} at={inner} />
            </div>
          </div>
        </li>
      ))
      const look = cn('flex min-w-0 flex-col gap-1', narrow ? 'sm:pl-6' : 'pl-6')
      return t.ordered ? (
        <ol start={t.start === '' ? 1 : t.start} className={cn('list-decimal', look)}>
          {items}
        </ol>
      ) : (
        <ul className={cn('list-disc', look)}>{items}</ul>
      )
    }
    case 'table':
      return (
        <Table label="正文里的表格">
          <TableHeader>
            <TableRow>
              {t.header.map((c, i) => (
                <TableHead key={i} numeric={c.align === 'right'}>
                  <Inline tokens={c.tokens} links={links} />
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {t.rows.map((row, i) => (
              <TableRow key={i}>
                {row.map((c, j) => (
                  <TableCell key={j} numeric={c.align === 'right'}>
                    <Inline tokens={c.tokens} links={links} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )
    case 'too-deep':
      return <p className="wrap-anywhere whitespace-pre-wrap">{t.raw.trim()}</p>
    case 'html':
      return <p className="wrap-anywhere whitespace-pre-wrap">{t.text.trim()}</p>
    case 'text':
      return (
        <p className="wrap-anywhere">
          <Inline tokens={t.tokens ?? [token]} links={links} />
        </p>
      )
    default:
      return <p className="wrap-anywhere">{inline(token, links)}</p>
  }
}

/** 所有标题写的几级，引用和列表里的也算。 */
const headingDepths = (tokens: Token[]): number[] =>
  tokens.flatMap((token) => {
    const t = token as Known
    if (t.type === 'heading') return [t.depth]
    if (t.type === 'blockquote') return headingDepths(t.tokens)
    return t.type === 'list' ? t.items.flatMap((i) => headingDepths(i.tokens)) : []
  })

/** 一篇正文。开头那个和条目标题一样的标题不再写一遍。 */
export const KnowledgeBody: FC<{ text: string; title: string; links: BodyLinks }> = ({
  text,
  title,
  links,
}) => {
  const all = new ShallowLexer(markdown.defaults).lex(text)
  const first = all.findIndex((t) => t.type !== 'space')
  const head = all[first] as Tokens.Heading | undefined
  const tokens =
    head?.type === 'heading' && head.text.trim() === title.trim() ? all.slice(first + 1) : all
  const top = Math.min(6, ...headingDepths(tokens))
  return (
    <div data-section="body" className="flex min-w-0 flex-col gap-3 text-body text-foreground">
      <Blocks tokens={tokens} at={{ links, top, depth: 0 }} />
    </div>
  )
}
