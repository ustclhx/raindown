import {
  INBOX_LEVELS,
  type InboxAction,
  type InboxItemView,
  type InboxLevel,
  type InboxSource,
  REPORT_KNOWLEDGE_PATROL_TEXT,
  RETRYABLE_BLOCKED_REASONS,
} from '@raindown/core'
import { type FC, Fragment, type ReactNode } from 'react'
import { BLOCKED_LABEL } from '../inbox/words.ts'

/**
 * "全部提醒"页面（`/ui/inbox`）的服务端渲染（add-m1-inbox 6.1，design D5；导航见 add-reviewed-knowledge D16）。
 *
 * 只用 React 的默认转义输出动态文本，不使用 raw 或 dangerouslySetInnerHTML；
 * 不写内联脚本和内联样式（CSP 只允许 'self'），脚本与样式由 `/ui/static/` 提供。
 */

/** 页面上的一个条目：正文与输出片段已在路由中脱敏。 */
export interface UiItem {
  /** 来自哪个项目（名称）；不属于某个项目的为 null。 */
  project: string | null
  external?: boolean
  canRetry?: boolean
  item: InboxItemView
  title: string
  body: string
  /** 任务最近的输出（末尾若干字符）；非任务条目或没有输出时为 null。 */
  snippet: string | null
  /** 已提交、等待送达执行器的回复；有值时条目放进"已提交"一栏。 */
  pending: { kind: string } | null
  /** 上报的推荐选项标签；回复仍使用原标签。 */
  recommended?: string
  /** 没人来领条目：任务编号、指给的角色，以及角色此刻还在不在（不在时角色页打不开）。 */
  pick?: { task_id: string; role: string; role_exists: boolean; role_name: string }
}

export interface BoardModel {
  levels: Record<InboxLevel, UiItem[]>
  waiting: UiItem[]
  now: number
}

const LEVEL_META: Record<InboxLevel, { name: string }> = {
  interrupt: { name: '立即处理' },
  decide: { name: '待决定' },
  digest: { name: '摘要' },
}

export const REASON_LABEL: Record<string, string> = {
  ...BLOCKED_LABEL,
}
/** 卡片左上角的来源标签：按收件箱来源逐个写全，新加来源漏写这里就编译不过。 */
const SOURCE_LABEL: Record<InboxSource, string> = {
  task: '任务',
  task_retry: '任务重试',
  out_of_band: '外部改动',
  reply_delivery: '回复送达',
  proposal: '修改提案',
  policy: '自动放行记录',
  digest: '日报',
  pr_comment: 'PR 评论',
  isolation: '安全限制',
  pick: '没人来领',
  suggestion: '建议',
  automation: '自动化规则',
  outcome: '成效',
}

export const ACTION_LABEL: Record<InboxAction, string> = {
  approve: '批准',
  deny: '驳回',
  reply: '回复',
  dismiss: '忽略',
}
const PENDING_LABEL: Record<string, string> = {
  approve: '已批准',
  deny: '已驳回',
  text: '已回复',
}
/** 按钮的视觉层级：主要操作、需要谨慎的操作、普通操作。 */
const ACTION_TONE: Record<InboxAction, string> = {
  approve: 'primary',
  deny: 'danger',
  reply: 'secondary',
  dismiss: 'ghost',
}

const pad = (n: number) => String(n).padStart(2, '0')
export function absoluteTime(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
function relativeTime(iso: string, now: number): string {
  const diff = Math.max(0, now - Date.parse(iso))
  const min = Math.floor(diff / 60_000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} 小时前`
  const d = new Date(iso)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 绝对时间（年月日时分）：给截止时间这类可能在将来的时刻用，"多久以前"只用于过去的时刻。 */
export const AbsoluteTime: FC<{ iso: string; seconds?: boolean }> = ({ iso, seconds }) => (
  <time dateTime={iso}>
    {absoluteTime(iso)}
    {seconds ? `:${pad(new Date(iso).getSeconds())}` : ''}
  </time>
)

export const Time: FC<{ iso: string; now: number }> = ({ iso, now }) => (
  <time dateTime={iso} title={absoluteTime(iso)}>
    {relativeTime(iso, now)}
  </time>
)

/** 卡片左上角的标签：任务来的按原因，其余按来源。 */
const tagOf = (item: InboxItemView): string =>
  item.source === 'task' && item.reason
    ? (REASON_LABEL[item.reason] ?? item.reason)
    : (SOURCE_LABEL[item.source] ?? item.source)

const Meta: FC<{ entry: UiItem; now: number }> = ({ entry, now }) => {
  const { item } = entry
  const tag = tagOf(item)
  return (
    <div className="meta">
      {entry.project ? <span className="ws">{entry.project}</span> : null}
      <span className="tag">{tag}</span>
      {entry.external && item.source === 'suggestion' ? (
        <span className="tag external" data-external="true">
          含外部内容
        </span>
      ) : null}
      <span className="sid" title={item.id}>
        #{item.short_id}
      </span>
      <Time iso={item.created_at} now={now} />
    </div>
  )
}

export const Snippet: FC<{ text: string }> = ({ text }) => {
  const lines = text.split('\n').length
  return (
    <details className="snippet">
      <summary>输出片段 · {lines} 行</summary>
      <pre>{text}</pre>
    </details>
  )
}

/**
 * 正文里的"来源：…"一行给推送和接口用；和卡片标签说的是同一件事时（没人来领、领取到期），网页上不再重复。
 * 卡住的条目写的是谁上报的（worker 上报、从终端推断），标签里没有，照常显示。
 */
const webBody = (body: string, tag: string): string =>
  body
    .split('\n')
    .filter((line) => line !== `来源：${tag}`)
    .join('\n')

/** 成效提醒正文末尾的地址一行（"详情：/ui/outcomes/…""项目页：/ui/projects/…"）：网页上换成按钮，推送和接口照旧。 */
const OUTCOME_LINK_RE = /\n(详情|项目页)：(\/ui\/(?:outcomes|projects)\/\S+)$/
/** 自动化提醒正文末尾的角色页地址一行，同样换成按钮。 */
const ROLE_LINK_RE = /\n+角色页：(\/ui\/roles\/[a-z0-9-]+#automation)$/

function roleLinkOf(body: string): { body: string; href: string; label: string } | null {
  const m = ROLE_LINK_RE.exec(body)
  return m
    ? { body: body.slice(0, m.index), href: m[1] as string, label: '去角色页看这条规则' }
    : null
}

/** 能重试的卡住（崩溃、掉线等）、重试提醒和回复没送到：给任务页的入口，处理和后续都在那里。 */
function taskLinkOf({ item, canRetry }: UiItem): { href: string; label: string } | null {
  if (!item.task_id) return null
  const href = `/ui/tasks/${encodeURIComponent(item.task_id)}`
  if (
    item.source === 'task_retry' ||
    item.source === 'reply_delivery' ||
    (item.source === 'isolation' && item.reason === 'mds_reset_repeated')
  )
    return { href, label: '去任务页看' }
  return canRetry &&
    item.source === 'task' &&
    (RETRYABLE_BLOCKED_REASONS as readonly string[]).includes(item.reason ?? '')
    ? { href: `${href}#actions`, label: '去任务页处理' }
    : null
}

const OUTCOME_LINK_TEXT = { 详情: '查看成效', 项目页: '去项目页看' } as const

function outcomeLinkOf(body: string): { body: string; href: string; label: string } | null {
  const m = OUTCOME_LINK_RE.exec(body)
  if (!m) return null
  return {
    body: body.slice(0, m.index),
    href: m[2] as string,
    label: OUTCOME_LINK_TEXT[m[1] as keyof typeof OUTCOME_LINK_TEXT],
  }
}

/** 日报条目正文开头的地址一行（命令和 `/ui/reports/…`）：网页上换成按钮，推送和接口照旧。 */
const REPORT_LINK_RE = /^详细内容：[^\n]*(\/ui\/reports\/\d{4}-\d{2}-\d{2})\n+/

function reportLinkOf(body: string): { body: string; href: string; label: string } | null {
  const m = REPORT_LINK_RE.exec(body)
  return m ? { body: body.slice(m[0].length), href: m[1] as string, label: '打开日报' } : null
}

/** 知识页"需要整理"。 */
export const KB_PATROL = '/ui/knowledge/patrol'

/** 日报正文里一行末尾的地址，网页上换成链接；"见日报页 /ui/reports/…"已有"打开日报"按钮，只留"见日报"。 */
const reportLine = (line: string): ReactNode => {
  if (line.endsWith(REPORT_KNOWLEDGE_PATROL_TEXT)) {
    return (
      <>
        {line.slice(0, -REPORT_KNOWLEDGE_PATROL_TEXT.length)}
        <a href={KB_PATROL}>具体是哪些，到知识页“需要整理”看</a>。
      </>
    )
  }
  const outcome = /^(- .+) (\/ui\/outcomes\/\S+)$/.exec(line)
  if (outcome) {
    return (
      <>
        {outcome[1]} <a href={outcome[2]}>查看成效</a>
      </>
    )
  }
  return line.replace(
    /^(- 还有 \d+ (?:份没写下，见|条没写下，见收件箱和)日报)页 \/ui\/reports\/\S+$/,
    '$1',
  )
}

const ReportBody: FC<{ body: string }> = ({ body }) => (
  <>
    {body.split('\n').map((line, i) => (
      <Fragment key={i}>
        {i > 0 ? '\n' : ''}
        {reportLine(line)}
      </Fragment>
    ))}
  </>
)

/**
 * 没人来领条目的正文（D15）：角色页那一行换成可点的链接，链接文字用角色名字；
 * 角色已被删除时去掉"如果还在"那句和角色页一行，改说角色已经删除。链接按账本事实生成。
 */
const PickBody: FC<{ body: string; pick: NonNullable<UiItem['pick']> }> = ({ body, pick }) => {
  const roleHref = `/ui/roles/${encodeURIComponent(pick.role)}#wake`
  // 与任务页的叫法一致：有名字时写"角色 名字（标识）"。
  const roleLabel =
    pick.role_name !== pick.role ? `角色 ${pick.role_name}（${pick.role}）` : `角色 ${pick.role}`
  const lines: ReactNode[] = []
  for (const text of body.split('\n')) {
    if (text.startsWith('想调整它怎么收通知')) {
      if (!pick.role_exists) continue
      lines.push(
        <>
          想调整它怎么收通知、等多久，去
          <a href={roleHref} data-pick-link="role">
            {roleLabel}的角色页
          </a>
          。
        </>,
      )
    } else if (text.startsWith('任务仍在待领；这个角色如果还在') && !pick.role_exists) {
      lines.push(
        <span data-pick-role-gone>任务仍在待领。角色 {pick.role} 已经删除，不会再来领了。</span>,
      )
    } else lines.push(text)
  }
  return (
    <>
      {lines.map((line, i) => (
        <Fragment key={i}>
          {i > 0 ? '\n' : ''}
          {line}
        </Fragment>
      ))}
    </>
  )
}

export const Card: FC<{ entry: UiItem; now: number }> = ({ entry, now }) => {
  const { item } = entry
  const actions: InboxAction[] = [...item.actions, 'dismiss']
  const replyable = item.actions.includes('reply')
  // 等批准时，文字回复等于不批准：按钮和输入框都写明，免得写了"可以"却没批。
  const approval = item.actions.includes('approve')
  const full = item.source === 'pr_comment' ? entry.body : webBody(entry.body, tagOf(item))
  const quote = item.source === 'pr_comment' ? full.indexOf('\n\n') : -1
  // 成效提醒和日报：正文里的地址换成按钮。
  const link =
    item.source === 'outcome'
      ? outcomeLinkOf(full)
      : item.source === 'digest'
        ? reportLinkOf(full)
        : item.source === 'automation'
          ? roleLinkOf(full)
          : null
  const taskLink = entry.external ? null : taskLinkOf(entry)
  const body = link ? link.body : full
  return (
    <article
      className={`card lvl-${item.level}`}
      id={`item-${item.id}`}
      data-id={item.id}
      data-updated={item.updated_at}
      data-state="open"
    >
      <Meta entry={entry} now={now} />
      <h3 className="title">
        {item.source === 'suggestion' && item.source_ref ? (
          <a href={`/ui/suggestions/${encodeURIComponent(item.source_ref)}`} data-suggestion-link>
            {entry.title}
          </a>
        ) : entry.external && item.task_id ? (
          <a href={`/ui/tasks/${encodeURIComponent(item.task_id)}`}>
            含外部内容，去任务页查看{item.source === 'task' ? '并回复' : ''}（{item.task_id}）
          </a>
        ) : (
          entry.title
        )}
      </h3>
      {body ? (
        <div className={entry.pick ? 'body pick-body' : 'body'}>
          {quote >= 0 ? (
            <>
              {body.slice(0, quote)}
              <blockquote>{body.slice(quote + 2)}</blockquote>
            </>
          ) : entry.pick ? (
            <PickBody body={body} pick={entry.pick} />
          ) : item.source === 'digest' ? (
            <ReportBody body={body} />
          ) : (
            body
          )}
        </div>
      ) : null}
      {entry.snippet ? <Snippet text={entry.snippet} /> : null}
      {item.source === 'task' && item.reason === 'claim_expired' && item.task_id ? (
        <p className="handoff-link">
          <a href={`/ui/tasks/${encodeURIComponent(item.task_id)}#handoff`}>去任务页换手</a>
        </p>
      ) : null}
      {item.options && item.options.length > 0 ? (
        <div className="options">
          {item.options.map((o) => (
            <button key={o} type="button" className="btn secondary" data-option={o}>
              {o}
              {o === entry.recommended ? '（推荐）' : ''}
            </button>
          ))}
        </div>
      ) : null}
      <div
        className={
          item.actions.length === 0 &&
          !entry.pick &&
          item.source !== 'suggestion' &&
          !link &&
          !taskLink
            ? 'actions only-dismiss'
            : 'actions'
        }
      >
        {entry.pick ? (
          <a
            className="btn primary"
            href={`/ui/tasks/${encodeURIComponent(entry.pick.task_id)}`}
            data-pick-link="task"
          >
            去任务页处理
          </a>
        ) : null}
        {item.source === 'suggestion' && item.source_ref ? (
          <a
            className="btn primary"
            href={`/ui/suggestions/${encodeURIComponent(item.source_ref)}`}
            data-suggestion-link="button"
          >
            去查看并决定
          </a>
        ) : null}
        {link ? (
          <a
            className="btn primary"
            href={link.href}
            {...(item.source === 'outcome'
              ? { 'data-outcome-link': true }
              : item.source === 'automation'
                ? { 'data-role-link': true }
                : { 'data-report-link': true })}
          >
            {link.label}
          </a>
        ) : null}
        {taskLink ? (
          <a
            className={`btn ${item.source === 'task_retry' ? 'secondary' : 'primary'}`}
            href={taskLink.href}
            data-task-link
          >
            {taskLink.label}
          </a>
        ) : null}
        {actions.map((a) => (
          <button
            key={a}
            type="button"
            className={`btn ${ACTION_TONE[a]}${a === 'dismiss' ? ' push' : ''}`}
            data-act={a}
          >
            {/* 建议条目：只收起这条提醒，不驳回建议，看板上的待批建议还在 */}
            {a === 'dismiss' && item.source === 'suggestion'
              ? '收起提醒'
              : a === 'reply' && approval
                ? '不批准，并说明'
                : ACTION_LABEL[a]}
          </button>
        ))}
      </div>
      {replyable ? (
        <div className="reply" hidden>
          <label className="sr" htmlFor={`reply-${item.id}`}>
            {approval ? '不批准的说明' : '回复内容'}
          </label>
          <textarea
            id={`reply-${item.id}`}
            rows={3}
            maxLength={16384}
            placeholder={`${approval ? '不批准，告诉它该怎么做' : '写下回复'}，⌘/Ctrl + Enter 发送，Esc 取消`}
          />
          <div className="reply-actions">
            <button type="button" className="btn primary" data-send>
              {approval ? '不批准并发送' : '发送回复'}
            </button>
            <button type="button" className="btn ghost" data-cancel>
              取消
            </button>
          </div>
        </div>
      ) : null}
      <p className="status" role="status" aria-live="polite" />
    </article>
  )
}

const WaitingRow: FC<{ entry: UiItem; now: number }> = ({ entry, now }) => (
  <article
    className={`card waiting lvl-${entry.item.level}`}
    data-id={entry.item.id}
    data-updated={entry.item.updated_at}
    data-state="waiting"
  >
    <Meta entry={entry} now={now} />
    <h3 className="title">{entry.title}</h3>
    <p className="note">{PENDING_LABEL[entry.pending?.kind ?? ''] ?? '已提交'}，等工具收到</p>
  </article>
)

/** 局部刷新的片段：级别导航、三个分组、已提交一栏。`/ui` 与 `/ui/items` 共用。 */
export const Board: FC<{ model: BoardModel }> = ({ model }) => {
  const total = INBOX_LEVELS.reduce((n, l) => n + model.levels[l].length, 0)
  return (
    <>
      {total === 0 ? null : (
        <nav className="levels" aria-label="按级别跳转">
          {INBOX_LEVELS.map((l) => (
            <a
              key={l}
              className={`chip lvl-${l}${model.levels[l].length === 0 ? ' zero' : ''}`}
              href={`#lvl-${l}`}
            >
              <span className="dot" />
              {LEVEL_META[l].name}
              <b>{model.levels[l].length}</b>
            </a>
          ))}
        </nav>
      )}
      {total === 0 ? (
        <div className="empty">
          <p className="empty-title">没有需要你处理的事项</p>
          <p>新条目出现时，页面会自动刷新。</p>
        </div>
      ) : null}
      {INBOX_LEVELS.map((l) =>
        model.levels[l].length === 0 ? null : (
          <section key={l} className={`group lvl-${l}`} id={`lvl-${l}`}>
            <h2>
              {LEVEL_META[l].name}
              <span className="count">{model.levels[l].length}</span>
            </h2>
            {model.levels[l].map((entry) => (
              <Card key={entry.item.id} entry={entry} now={model.now} />
            ))}
          </section>
        ),
      )}
      {model.waiting.length === 0 ? null : (
        <section className="group waiting-group" id="waiting">
          <h2>
            已提交<span className="hint">等待任务恢复</span>
            <span className="count">{model.waiting.length}</span>
          </h2>
          {model.waiting.map((entry) => (
            <WaitingRow key={entry.item.id} entry={entry} now={model.now} />
          ))}
        </section>
      )}
    </>
  )
}

export const Shell: FC<{ title: string; children?: ReactNode }> = ({ title, children }) => (
  <html lang="zh-CN">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
      <meta name="color-scheme" content="light dark" />
      <meta name="referrer" content="same-origin" />
      <title>{title}</title>
      <link rel="icon" href="/ui/static/icon.svg" type="image/svg+xml" />
      <link rel="stylesheet" href="/ui/static/app.css" />
    </head>
    {children}
  </html>
)

export type SiteSection = 'projects' | 'board' | 'inbox' | 'new' | 'roles' | 'knowledge'

/**
 * 页头的页面导航（add-reviewed-knowledge D16）：四项"项目、看板、角色、知识"，当前所在的页用 aria-current 标出。
 * "全部提醒"（`/ui/inbox`）不在导航里，从看板"等你"一组的页头进；它和新建任务页都标"看板"。
 */
export const SiteNav: FC<{ current?: SiteSection | undefined }> = ({ current }) => {
  const at = (s: SiteSection) =>
    current === s || (s === 'board' && (current === 'new' || current === 'inbox'))
      ? 'page'
      : undefined
  return (
    <nav className="site-nav" aria-label="页面">
      <a href="/ui/projects" aria-current={at('projects')}>
        项目
      </a>
      <a href="/ui/board" aria-current={at('board')}>
        看板
      </a>
      <a href="/ui/roles" aria-current={at('roles')}>
        角色
      </a>
      <a href="/ui/knowledge" aria-current={at('knowledge')}>
        知识
      </a>
    </nav>
  )
}

/** 面包屑（D18）：项目 › <项目> › <数据源 / 日报 / 建议>；最后一项是当前页，不做链接。 */
export const Crumbs: FC<{ trail: { label: string; href?: string }[] }> = ({ trail }) => (
  <nav className="crumbs" aria-label="位置">
    {trail.map((t, i) => (
      <Fragment key={t.label}>
        {i > 0 ? <span aria-hidden="true"> › </span> : null}
        {t.href && i < trail.length - 1 ? (
          <a href={t.href}>{t.label}</a>
        ) : (
          <span aria-current="page">{t.label}</span>
        )}
      </Fragment>
    ))}
  </nav>
)

export const BoardPage: FC<{ model: BoardModel }> = ({ model }) => {
  const urgent = model.levels.interrupt.length
  return (
    <Shell title={urgent > 0 ? `(${urgent}) 全部提醒 · Raindown` : '全部提醒 · Raindown'}>
      <body>
        <header className="top">
          <a className="brand" href="/ui/board">
            <span className="logo" aria-hidden="true" />
            <span className="brand-name">Raindown</span>
          </a>
          <SiteNav current="inbox" />
          <div className="tools">
            <span className="sync" id="sync" aria-live="polite" />
            <button type="button" className="btn ghost small" id="refresh">
              刷新
            </button>
            <form method="post" action="/ui/logout">
              <button type="submit" className="btn ghost small">
                退出
              </button>
            </form>
          </div>
        </header>
        <h1 className="inbox-title">全部提醒</h1>
        <main id="board" className="board">
          <Board model={model} />
        </main>
        <script src="/ui/static/app.js" defer />
      </body>
    </Shell>
  )
}

const LOGIN_TEXT = {
  missing: ['请运行 raindown ui 登录', '这个页面只对本机已登录的浏览器开放。'],
  not_done: ['刚才的操作没有生效', '登录已失效，请登录后再做一次。'],
  invalid: ['登录链接无效或已过期', '登录链接只能使用一次，并在 60 秒后失效。'],
} as const

/** 没有有效会话时的页面：只提示登录，不包含任何条目。`not_done`：提交了操作，但没有登录。 */
export const LoginPage: FC<{ reason: keyof typeof LOGIN_TEXT }> = ({ reason }) => (
  <Shell title="登录 · Raindown">
    <body className="center">
      <main className="login">
        <span className="logo big" aria-hidden="true" />
        <h1>{LOGIN_TEXT[reason][0]}</h1>
        <p>{LOGIN_TEXT[reason][1]}</p>
        <p>在终端中运行下面的命令，它会生成一次性登录链接并在浏览器中打开：</p>
        <pre className="cmd">raindown ui</pre>
      </main>
    </body>
  </Shell>
)

/** 条目页地址。标识末段恰好是 `edit` 时，最后一个斜杠写成 `%2F`，免得和编辑页混淆。 */
export const kbEntryHref = (id: string): string =>
  `/ui/knowledge/entry/${id.endsWith('/edit') ? `${id.slice(0, -'/edit'.length)}%2Fedit` : id}`
