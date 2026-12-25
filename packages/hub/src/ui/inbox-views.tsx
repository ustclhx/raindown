import {
  INBOX_LEVELS,
  type InboxAction,
  type InboxItemView,
  type InboxLevel,
  type InboxSource,
  REPORT_KNOWLEDGE_PATROL_TEXT,
  RETRYABLE_BLOCKED_REASONS,
} from '@raindown/core'
import {
  Alert,
  Badge,
  Button,
  ButtonLink,
  Card,
  Disclosure,
  EmptyState,
  Field,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  StatusBadge,
  sectionCrumb,
  statusLabel,
  Textarea,
  TextLink,
} from '@raindown/ui'
import { type FC, Fragment, type ReactNode } from 'react'
import { KB_PATROL, REASON_LABEL, Time } from './page.tsx'
import { SitePage } from './shell.tsx'

/**
 * "全部提醒"页（`/ui/inbox`，add-m1-inbox 6.1）：等你处理的在前，只是告诉你的在后。
 *
 * 每个操作都是普通表单，没有脚本也能用；`app.js` 接过去原地提交并局部刷新，靠 `data-*` 找元素。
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
  /** 没有脚本时，上一次操作没成：哪一条、为什么，没发出去的回复填回去。 */
  failed?: { id: string; message: string; text?: string }
}

const LEVEL_TITLE: Record<InboxLevel, string> = {
  interrupt: '立即处理',
  decide: '待决定',
  digest: '只是告诉你',
}

const WAITING_TITLE = '已提交'

/** 来源的叫法：按收件箱来源逐个写全，新加来源漏写这里就编译不过。 */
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

const ACTION_LABEL: Record<InboxAction, string> = {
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

/** 卡片上的标签：任务来的按原因，其余按来源。 */
const tagOf = (item: InboxItemView): string =>
  item.source === 'task' && item.reason
    ? (REASON_LABEL[item.reason] ?? item.reason)
    : (SOURCE_LABEL[item.source] ?? item.source)

const Tag: FC<{ item: InboxItemView }> = ({ item }) => {
  const tag = tagOf(item)
  return tag === statusLabel('stuck') ? <StatusBadge status="stuck" /> : <Badge>{tag}</Badge>
}

const Meta: FC<{ entry: UiItem; now: number }> = ({ entry, now }) => (
  <MetaLine project={entry.project} time={<Time iso={entry.item.created_at} now={now} />} />
)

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

/** 去哪处理或去哪看：一条提醒至多一个。 */
interface Go {
  href: string
  label: string
  /** 给测试找元素用。 */
  mark?: Record<`data-${string}`, string | boolean>
}

const taskHref = (id: string, hash = '') => `/ui/tasks/${encodeURIComponent(id)}${hash}`

/** 正文里写着的地址换成按钮，正文去掉那一行；推送和接口照旧。 */
function linkInBody(item: InboxItemView, body: string): { body: string; go: Go } | null {
  if (item.source === 'outcome') {
    const m = OUTCOME_LINK_RE.exec(body)
    return m
      ? {
          body: body.slice(0, m.index),
          go: {
            href: m[2] as string,
            label: m[1] === '详情' ? '查看成效' : '去项目页看',
            mark: { 'data-outcome-link': true },
          },
        }
      : null
  }
  if (item.source === 'digest') {
    const m = REPORT_LINK_RE.exec(body)
    return m
      ? {
          body: body.slice(m[0].length),
          go: { href: m[1] as string, label: '打开日报', mark: { 'data-report-link': true } },
        }
      : null
  }
  const m = item.source === 'automation' ? ROLE_LINK_RE.exec(body) : null
  return m
    ? {
        body: body.slice(0, m.index),
        go: {
          href: m[1] as string,
          label: '去角色页看这条规则',
          mark: { 'data-role-link': true },
        },
      }
    : null
}

/** 要到别的页面处理或看后续的。 */
function goOf({ item, external, canRetry, pick }: UiItem): Go | null {
  if (item.source === 'suggestion' && item.source_ref)
    return {
      href: `/ui/suggestions/${encodeURIComponent(item.source_ref)}`,
      label: '去查看并决定',
    }
  if (pick)
    return {
      href: taskHref(pick.task_id),
      label: '去任务页处理',
      mark: { 'data-pick-link': 'task' },
    }
  if (!item.task_id) return null
  if (external)
    return {
      href: taskHref(item.task_id),
      label: item.source === 'task' ? '去任务页查看并回复' : '去任务页查看',
    }
  if (item.source === 'task' && item.reason === 'claim_expired')
    return { href: taskHref(item.task_id, '#handoff'), label: '去任务页换手' }
  const mark = { 'data-task-link': true }
  if (
    item.source === 'task_retry' ||
    item.source === 'reply_delivery' ||
    (item.source === 'isolation' && item.reason === 'mds_reset_repeated')
  )
    return { href: taskHref(item.task_id), label: '去任务页看', mark }
  // 能重试的卡住（崩溃、掉线等）：处理和后续都在任务页。
  return canRetry &&
    item.source === 'task' &&
    (RETRYABLE_BLOCKED_REASONS as readonly string[]).includes(item.reason ?? '')
    ? { href: taskHref(item.task_id, '#actions'), label: '去任务页处理', mark }
    : null
}

/** 日报条目正文开头的地址一行（命令和 `/ui/reports/…`）：网页上换成按钮，推送和接口照旧。 */
const REPORT_LINK_RE = /^详细内容：[^\n]*(\/ui\/reports\/\d{4}-\d{2}-\d{2})\n+/

/** 日报正文里一行末尾的地址，网页上换成链接；"见日报页 /ui/reports/…"已有"打开日报"按钮，只留"见日报"。 */
const reportLine = (line: string): ReactNode => {
  if (line.endsWith(REPORT_KNOWLEDGE_PATROL_TEXT)) {
    return (
      <>
        {line.slice(0, -REPORT_KNOWLEDGE_PATROL_TEXT.length)}
        <TextLink href={KB_PATROL}>具体是哪些，到知识页“需要整理”看</TextLink>。
      </>
    )
  }
  const outcome = /^(- .+) (\/ui\/outcomes\/\S+)$/.exec(line)
  if (outcome) {
    return (
      <>
        {outcome[1]} <TextLink href={outcome[2] as string}>查看成效</TextLink>
      </>
    )
  }
  return line.replace(
    /^(- 还有 \d+ (?:份没写下，见|条没写下，见收件箱和)日报)页 \/ui\/reports\/\S+$/,
    '$1',
  )
}

/**
 * 没人来领的正文里的一行（D15）：角色页那一行换成可点的链接，写角色名字；角色已被删除时去掉那一行，
 * 改说角色已经删除。链接按账本事实生成。返回 null 的不显示。
 */
const pickLine =
  (pick: NonNullable<UiItem['pick']>) =>
  (text: string): ReactNode => {
    if (text.startsWith('想调整它怎么收通知')) {
      if (!pick.role_exists) return null
      return (
        <>
          想调整它怎么收通知、等多久，去
          <TextLink href={`/ui/roles/${encodeURIComponent(pick.role)}#wake`} data-pick-link="role">
            {pick.role_name}的角色页
          </TextLink>
          。
        </>
      )
    }
    if (text.startsWith('任务仍在待领；这个角色如果还在') && !pick.role_exists)
      return (
        <span data-pick-role-gone>任务仍在待领。角色 {pick.role} 已经删除，不会再来领了。</span>
      )
    return text
  }

/** 先显示这么多，多出来的收起；只多一两行时不收。 */
const SHOWN = { lines: 8, chars: 500 }
const MIN_HIDDEN = 3

const Lines: FC<{ lines: ReactNode[] }> = ({ lines }) => (
  <div className="whitespace-pre-wrap wrap-anywhere">
    {lines.map((line, i) => (
      <Fragment key={i}>
        {i > 0 ? '\n' : ''}
        {line}
      </Fragment>
    ))}
  </div>
)

/** 正文：按整行收起太长的部分。 */
const Text: FC<{ text: string; line?: (text: string) => ReactNode }> = ({
  text,
  line = (t) => t,
}) => {
  const lines = text.split('\n')
  let shown = 0
  for (let chars = 0; shown < lines.length && shown < SHOWN.lines; shown++) {
    chars += (lines[shown] as string).length
    if (shown > 0 && chars > SHOWN.chars) break
  }
  if (lines.length - shown < MIN_HIDDEN) shown = lines.length
  const render = (part: string[]) => part.map(line).filter((x) => x !== null)
  return (
    <>
      <Lines lines={render(lines.slice(0, shown))} />
      {shown < lines.length ? (
        <Disclosure summary={`其余 ${lines.length - shown} 行`}>
          <Lines lines={render(lines.slice(shown))} />
        </Disclosure>
      ) : null}
    </>
  )
}

const Body: FC<{ entry: UiItem; text: string }> = ({ entry, text }) => {
  if (!text) return null
  const quote = entry.item.source === 'pr_comment' ? text.indexOf('\n\n') : -1
  if (quote >= 0)
    return (
      <>
        <Text text={text.slice(0, quote)} />
        <blockquote className="border-l border-border-strong pl-3 text-muted-foreground">
          <Text text={text.slice(quote + 2)} />
        </blockquote>
      </>
    )
  if (entry.pick) return <Text text={text} line={pickLine(entry.pick)} />
  return entry.item.source === 'digest' ? (
    <Text text={text} line={reportLine} />
  ) : (
    <Text text={text} />
  )
}

/** 任务最近的输出，可能很宽：只让它自己滚动。 */
const Output: FC<{ text: string }> = ({ text }) => (
  <Disclosure summary={`最近的输出 · ${text.split('\n').length} 行`}>
    <pre className="overflow-x-auto rounded-control bg-muted p-3 font-mono text-note">{text}</pre>
  </Disclosure>
)

const actHref = (id: string) => `/ui/items/${encodeURIComponent(id)}/act`

/** 有选项的先点选项，也可以自己写。 */
const Reply: FC<{ entry: UiItem; draft: string | undefined }> = ({ entry, draft }) => {
  const { item } = entry
  // 等批准时，文字回复等于不批准：按钮和输入框都写明，免得写了"可以"却没批。
  const approval = item.actions.includes('approve')
  return (
    <>
      {item.options?.length ? (
        <form method="post" action={actHref(item.id)} className="flex flex-wrap gap-2">
          <input type="hidden" name="action" value="reply" />
          {item.options.map((o) => (
            // 长选项整句换行：没看全就点会选错。
            <Button
              key={o}
              name="text"
              value={o}
              className="h-auto min-h-control max-w-full py-1.5 text-left wrap-anywhere whitespace-normal touch:h-auto touch:min-h-touch touch:px-4"
            >
              {o}
              {o === entry.recommended ? '（推荐）' : ''}
            </Button>
          ))}
        </form>
      ) : null}
      {item.actions.includes('reply') ? (
        <Disclosure
          summary={approval ? '不批准，并说明' : item.options?.length ? '自己写回复' : '写回复'}
          open={draft !== undefined}
        >
          <form
            method="post"
            action={actHref(item.id)}
            encType="multipart/form-data"
            className="flex flex-col items-start gap-3"
          >
            <input type="hidden" name="action" value="reply" />
            <Field
              id={`reply-${item.id}`}
              label={approval ? '不批准，告诉它该怎么做' : '写下回复'}
              required
            >
              <Textarea name="text" maxLength={16_384} defaultValue={draft} />
            </Field>
            <Button>{approval ? '不批准并发送' : '发送回复'}</Button>
          </form>
        </Disclosure>
      ) : null}
    </>
  )
}

const Item: FC<{ entry: UiItem; model: BoardModel }> = ({ entry, model }) => {
  const { item } = entry
  const full = item.source === 'pr_comment' ? entry.body : webBody(entry.body, tagOf(item))
  const found = entry.external ? null : linkInBody(item, full)
  const next = found?.go ?? goOf(entry)
  const failed = model.failed?.id === item.id ? model.failed : undefined
  return (
    <article
      className="group data-done:opacity-50"
      id={`item-${item.id}`}
      data-id={item.id}
      data-level={item.level}
      data-updated={item.updated_at}
      data-state="open"
    >
      <Card className="gap-3 p-4">
        <Tag item={item} />
        <div className="flex flex-col gap-1">
          <h3 className="text-body font-semibold wrap-anywhere">{entry.title}</h3>
          <Meta entry={entry} now={model.now} />
        </div>
        <Body entry={entry} text={found?.body ?? full} />
        {entry.snippet ? <Output text={entry.snippet} /> : null}
        <div className="flex flex-col gap-3 group-data-done:hidden">
          <Reply entry={entry} draft={failed?.text} />
          <form method="post" action={actHref(item.id)} className="flex flex-wrap gap-2">
            {next ? (
              <ButtonLink href={next.href} {...next.mark}>
                {next.label}
              </ButtonLink>
            ) : null}
            {item.actions.map((a) =>
              a === 'reply' ? null : (
                <Button
                  key={a}
                  name="action"
                  value={a}
                  variant={a === 'approve' ? 'primary' : 'outline'}
                >
                  {ACTION_LABEL[a]}
                </Button>
              ),
            )}
            <Button name="action" value="dismiss" variant="ghost" className="ml-auto">
              {/* 建议条目：只收起这条提醒，不驳回建议，看板上的待批建议还在 */}
              {item.source === 'suggestion' ? '收起提醒' : ACTION_LABEL.dismiss}
            </Button>
          </form>
        </div>
        <p
          className="text-note text-muted-foreground empty:hidden data-done:text-done-text data-error:text-destructive"
          role="status"
          data-progress
        />
      </Card>
    </article>
  )
}

const Waiting: FC<{ entry: UiItem; now: number }> = ({ entry, now }) => (
  <article data-id={entry.item.id} data-updated={entry.item.updated_at} data-state="waiting">
    <Card className="gap-1 p-4">
      <h3 className="font-medium wrap-anywhere">{entry.title}</h3>
      <Meta entry={entry} now={now} />
      <p className="text-note text-muted-foreground">
        {`${PENDING_LABEL[entry.pending?.kind ?? ''] ?? '已提交'}，正在送达`}
      </p>
    </Card>
  </article>
)

/** 局部刷新的片段：`/ui/inbox` 与 `/ui/items` 共用。`data-urgent` 给浏览器标题里的计数用。 */
export const Board: FC<{ model: BoardModel }> = ({ model }) => {
  const { levels, waiting } = model
  const jumpTo = (level: InboxLevel) => ({
    id: `lvl-${level}`,
    title: LEVEL_TITLE[level],
    count: levels[level].length,
  })
  const group = (level: InboxLevel) =>
    levels[level].length === 0 ? null : (
      <Section
        key={level}
        title={LEVEL_TITLE[level]}
        id={`lvl-${level}`}
        count={levels[level].length}
      >
        {levels[level].map((entry) => (
          <Item key={entry.item.id} entry={entry} model={model} />
        ))}
      </Section>
    )
  // 只有一组时没有可跳的。
  const jumps = [
    ...(['interrupt', 'decide'] as const).map(jumpTo),
    { id: 'waiting', title: WAITING_TITLE, count: waiting.length },
    jumpTo('digest'),
  ].filter((j) => j.count > 0)
  const mine = levels.interrupt.length + levels.decide.length + waiting.length
  return (
    <div className="flex flex-col gap-8" data-urgent={levels.interrupt.length}>
      {jumps.length > 1 ? (
        <nav aria-label="跳到" className="flex flex-wrap gap-2">
          {jumps.map((j) => (
            <ButtonLink key={j.id} href={`#${j.id}`} size="sm">
              {j.title} {j.count}
            </ButtonLink>
          ))}
        </nav>
      ) : null}
      {waiting.length === 0 && INBOX_LEVELS.every((l) => levels[l].length === 0) ? (
        <EmptyState kind="empty" title="没有提醒">
          有新提醒时会自动出现在这里。等你签收的任务在看板上。
        </EmptyState>
      ) : null}
      {group('interrupt')}
      {group('decide')}
      {waiting.length === 0 ? null : (
        <Section title={WAITING_TITLE} id="waiting" count={waiting.length}>
          {waiting.map((entry) => (
            <Waiting key={entry.item.id} entry={entry} now={model.now} />
          ))}
        </Section>
      )}
      {levels.digest.length > 0 && mine > 0 ? (
        <div className="border-t border-border pt-8">{group('digest')}</div>
      ) : (
        group('digest')
      )}
    </div>
  )
}

export const InboxPage: FC<{ model: BoardModel }> = ({ model }) => {
  const urgent = model.levels.interrupt.length
  return (
    <SitePage
      current="board"
      title="全部提醒"
      tabTitle={urgent > 0 ? `(${urgent}) 全部提醒` : '全部提醒'}
      crumbs={[sectionCrumb('board')]}
      actions={
        <>
          <span className="text-note text-muted-foreground" id="sync" aria-live="polite" />
          <ButtonLink href="/ui/inbox" id="refresh">
            刷新
          </ButtonLink>
        </>
      }
    >
      <PageBody>
        <PageHeader title="全部提醒" />
        {model.failed ? (
          <Alert variant="danger" title="刚才的操作没有生效">
            {model.failed.message}
          </Alert>
        ) : null}
        {/* 登录失效时由 app.js 显示：写着回复就不跳走，留着草稿。 */}
        <div id="expired" hidden>
          <Alert variant="danger" title="登录已失效，这一页不再自动刷新">
            写好的回复还留在这里。请在终端运行 raindown ui 登录，再回到这一页重做刚才的操作。
          </Alert>
        </div>
        <div id="board">
          <Board model={model} />
        </div>
      </PageBody>
    </SitePage>
  )
}
