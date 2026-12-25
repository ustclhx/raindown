import { NO_NEWLINE_MARK } from '@raindown/core'
import { type FC, Fragment } from 'react'
import { KB_HOME } from './knowledge-views.tsx'
import { Crumbs, kbEntryHref, Shell, Time } from './page.tsx'
import { type SuggestionState, suggestionHref } from './suggestion-views.tsx'
import { ErrorBanner, type PageError, TopBar, taskHref } from './task-shared.tsx'

/**
 * 审一份知识修改（add-reviewed-knowledge D5、D16；task-board-web"审知识差异只批或驳"）。
 *
 * 给不懂技术的人：先看清改了哪里（完整差异：加上的行、删掉的行、没变的行各有记号，不只靠颜色；末尾没有换行也写出来），
 * 再决定。页面上没有能改正文的输入框；批准只带页面所见的那份的指纹，批下去的就是看到的这一份。
 * 五种审阅状态各一句话，各配能点的东西。模型里的文字已在路由中经出口函数与遮蔽；这里只用 JSX 默认转义输出。
 */

export type KbReviewState =
  | 'ready'
  | 'base_changed'
  | 'approval_pending'
  | 'history_mismatch'
  | 'unavailable'

/** 差异的一行：加上、删掉、没变；`noEol` 表示这一行后面没有换行（文件到这里就结束）。 */
export interface DiffRow {
  op: 'add' | 'del' | 'same'
  text: string
  noEol: boolean
}

/** 把完整差异（两行头 + 每行一个记号）拆成行；控制字符按码点写出，不改变批准用的字节。 */
export function diffRows(diff: string): DiffRow[] {
  const rows: DiffRow[] = []
  const lines = diff.split('\n')
  if (lines.at(-1) === '') lines.pop()
  for (const line of lines.slice(2)) {
    if (line === NO_NEWLINE_MARK) {
      const last = rows.at(-1)
      if (last) last.noEol = true
      continue
    }
    const op = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'same'
    rows.push({ op, text: visibleControls(line.slice(1)), noEol: false })
  }
  return rows
}

/**
 * 控制字符与不可见字符写成 `\u{…}`，让人看得出来。反斜线只在后面恰好跟着 `u{` 时也写成 `\u{5c}`（免得和上面的写法同形），
 * 其余原样显示：含路径、正则的正文要读得懂。
 */
export const visibleControls = (text: string) =>
  text
    .replace(
      /(?:\\(?=u\{)|[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]|(?! )[\p{Zs}])/gu,
      (ch) => `\\u{${ch.codePointAt(0)?.toString(16)}}`,
    )
    .replace(/(?<! ) +$/u, (spaces) => '\\u{20}'.repeat(spaces.length))

export interface KbReviewModel {
  id: string
  state: SuggestionState
  /** 项目名称。 */
  project: string
  by: string
  by_in_scope: boolean
  created_at: string
  external: boolean
  tier: string
  /** 规范、内部知识、技能（批准的说法按它分）。 */
  tier_kind: 'norm' | 'internal' | 'skill'
  path: string
  /** 已有的规范与内部知识在知识库里现在的标题（本人确认过的内容）；新建、技能、读不到时为 null，写路径。 */
  title: string | null
  /** 这条知识现在在知识库里（"改哪一条"才链过去）。 */
  exists: boolean
  why: string
  from_task: string | null
  replaces: string | null
  superseded_by: string | null
  /** 引用的外部调研（未核实）。 */
  research: string[]
  /** 待批时：审阅状态、差异与指纹（只有 ready、approval_pending 有）。 */
  review: {
    state: KbReviewState
    rows: DiffRow[]
    masked?: boolean
    fingerprint: string | null
    created: boolean
  } | null
  /** 已处理时：角色当时提交的全文（不可见字符已写成 `\u{…}`）。 */
  after: string
  /**
   * 目标是决策、改动前后有成效目标时（add-decision-outcomes D8）：新旧各一句（没写为 null），以及批准后
   * 正在观察的那份会不会因此停止。
   */
  measure: { before: string | null; after: string | null; warn: boolean } | null
  /** 这次操作没成：页面顶部的说明（批准时内容已变等）。 */
  notice: PageError | null
  error: PageError | null
  now: number
}

const STATE_TEXT: Record<SuggestionState, string> = {
  pending: '待批准',
  approved: '已批准',
  rejected: '已驳回',
  superseded: '已被取代',
}

/** 五种审阅状态的一句话（与命令行 `raindown suggestion show` 同一件事）。`ready` 是规范与技能的说法，内部知识另见下。 */
export const KB_REVIEW_TEXT: Record<KbReviewState, string> = {
  ready:
    '核对完上面的改动再决定。批准后立刻生效，之后相关角色都会照着这份内容做事（已经建好的任务仍按原来的版本）。',
  base_changed:
    '这条知识在角色提出修改之后又被改过，不能再直接批准。请先驳回；如果还需要改，让角色按现在的内容重新提一份。',
  approval_pending:
    '这份修改已经写进知识库，只差补记一条批准记录。点“补记批准”只会补上记录，不会再改知识内容。这时不能驳回。',
  history_mismatch:
    '知识库的记录和这条批准记录对不上，Raindown 没法判断这份修改到底写进去没有，所以现在不能批准也不能驳回。请找懂的人在知识库文件夹里核对。',
  unavailable: '现在读不到知识库，看不到改了哪里，也不能批准。请稍后点下面的“刷新”再看。',
}

/** 内部知识可以批准时的一句：没有"已建任务"一说，角色查到的就是这份。 */
export const KB_REVIEW_READY_INTERNAL =
  '核对完上面的改动再决定。批准后立刻生效，之后角色查到的就是这份内容。'

/** 差异里遮住了内容：不给批准。 */
export const KB_REVIEW_MASKED =
  '上面的改动里有内容被遮住，看不全，所以不能在这里批准。请在本机核对原文件。'

/** 逐行差异：加的、删的、没变的除颜色外还有行首记号和读屏文字；bot 存档的版本页也用它。 */
export const DiffLines: FC<{ rows: DiffRow[] }> = ({ rows }) => (
  <div className="kb-diff" data-section="diff">
    {rows.length === 0 ? <p className="empty-note">（全文是空的）</p> : null}
    {rows.map((r, i) => (
      <Fragment key={i}>
        <div className={`diff-line diff-${r.op}`} data-op={r.op}>
          <span className="diff-mark" aria-hidden="true">
            {r.op === 'add' ? '+' : r.op === 'del' ? '−' : ''}
          </span>
          <span className="sr-only">
            {r.op === 'add' ? '加上：' : r.op === 'del' ? '删掉：' : '没变：'}
          </span>
          {/* 文件原文放在 code 里原样显示：头部字段名等是文件内容，不是页面说法。 */}
          <code className="diff-text">{r.text === '' ? ' ' : r.text}</code>
        </div>
        {r.noEol ? (
          <div className="diff-note" data-no-eol>
            <span className="diff-mark" aria-hidden="true" />
            <span className="diff-text">
              ↑ {r.op === 'del' ? '原来' : r.op === 'add' ? '改后' : '这里'}
              到这一行就结束（末尾没有换行，一般不影响使用）
            </span>
          </div>
        ) : null}
      </Fragment>
    ))}
  </div>
)

const DiffView: FC<{ rows: DiffRow[]; created: boolean }> = ({ rows, created }) => (
  <>
    <p className="help diff-legend">
      {created
        ? '这是一条新知识，下面每一行都是新加的（行首“+”）。'
        : '行首“+”是加上的，“−”是删掉的，没有记号的是没变的。'}
      {rows.some((r) => r.text === '---')
        ? '两条 --- 之间是这条知识的设置（标题、版本、生效日期等），下面是正文。'
        : ''}
    </p>
    <DiffLines rows={rows} />
  </>
)

const RejectForm: FC<{ id: string }> = ({ id }) => (
  <form
    method="post"
    action={`${suggestionHref(id)}/reject`}
    encType="multipart/form-data"
    className="task-form"
    data-form="suggestion-reject"
  >
    <label htmlFor="sg-reason">驳回理由（可不填，提的角色看得到）</label>
    <textarea id="sg-reason" name="reason" rows={2} maxLength={2000} />
    <button type="submit" className="btn danger">
      驳回
    </button>
  </form>
)

const Decide: FC<{ model: KbReviewModel }> = ({ model }) => {
  const r = model.review
  if (!r) return null
  return (
    <section
      className="actions suggestion-decide"
      id="decide"
      data-section="decide"
      data-review={r.state}
    >
      <h2>你的决定</h2>
      <p
        className={r.state === 'ready' || r.state === 'approval_pending' ? 'help' : 'page-error'}
        data-review-text
      >
        {r.masked
          ? KB_REVIEW_MASKED
          : r.state === 'ready' && model.tier_kind === 'internal'
            ? KB_REVIEW_READY_INTERNAL
            : KB_REVIEW_TEXT[r.state]}
      </p>
      {!r.masked && r.fingerprint && (r.state === 'ready' || r.state === 'approval_pending') ? (
        <form
          method="post"
          action={`${suggestionHref(model.id)}/approve`}
          encType="multipart/form-data"
          className="task-form"
          data-form={r.state === 'ready' ? 'kb-approve' : 'kb-record'}
        >
          <input type="hidden" name="fingerprint" value={r.fingerprint} />
          {model.external && r.state === 'ready' ? (
            <p className="help warn">
              这份修改含外部内容，还没有人核实。一旦批准，就会去掉“外部 ·
              未核实”标记，当作你确认过的知识，之后角色都会照着它做事。请逐行看完再批准。
            </p>
          ) : null}
          <button type="submit" className="btn primary">
            {r.state === 'ready' ? '批准' : '补记批准'}
          </button>
        </form>
      ) : null}
      {r.state === 'ready' ? (
        <details className="cancel-task" data-section="reject">
          <summary>不批准，驳回这份修改</summary>
          <RejectForm id={model.id} />
        </details>
      ) : null}
      {/* 只能驳回时不折叠：按钮直接摆出来。 */}
      {r.state === 'base_changed' ? (
        <div data-section="reject">
          <RejectForm id={model.id} />
        </div>
      ) : null}
      {r.state === 'unavailable' ? (
        <p>
          <a className="btn secondary small" href={suggestionHref(model.id)}>
            刷新
          </a>
        </p>
      ) : null}
    </section>
  )
}

const Closed: FC<{ model: KbReviewModel }> = ({ model }) => {
  switch (model.state) {
    case 'approved':
      return (
        <p className="page-notice" role="status" data-suggestion-state="approved">
          已批准，这份修改已写进知识库并生效。
          <a href={kbEntryHref(model.path)}>去看现在的内容</a>。
        </p>
      )
    case 'rejected':
      return (
        <p className="page-notice" role="status" data-suggestion-state="rejected">
          这份修改已驳回，知识库没有变。不用再处理。
        </p>
      )
    case 'superseded':
      return (
        <p className="page-notice" role="status" data-suggestion-state="superseded">
          角色已提了新的一份取代这一份，这份不能再批准。
          {model.superseded_by ? (
            <a href={suggestionHref(model.superseded_by)}>
              去看新的一份 <code>{model.superseded_by}</code>
            </a>
          ) : null}
        </p>
      )
    default:
      return null
  }
}

/** 审决策的修改：差异上方把新旧成效目标各写成一句；会让正在观察的那份停止时提醒。 */
const MeasureChange: FC<{ change: NonNullable<KbReviewModel['measure']> }> = ({ change }) => (
  <div className="measure-change" data-section="measure-change">
    <p>
      <b>成效目标</b>
    </p>
    <p data-measure="before">原来：{change.before ?? '没写成效目标'}</p>
    <p data-measure="after">改成：{change.after ?? '不写成效目标了'}</p>
    {change.warn ? (
      <p className="warn-note" data-measure-warn>
        {MEASURE_CUT_WARNING}
      </p>
    ) : null}
  </div>
)

/** 批准后正在观察的那份会停止时的提醒（D8）。 */
export const MEASURE_CUT_WARNING =
  '批准后，如果下一次算日报时观察期还没结束，正在观察的那份会停止，判为证据不足。'

export const KbReviewPage: FC<{ model: KbReviewModel }> = ({ model }) => {
  const pending = model.state === 'pending'
  const content = (
    <>
      <dl className="fields" data-section="content">
        <dt>{model.exists ? '改哪一条' : '新建哪一条'}</dt>
        <dd>
          {model.tier}{' '}
          {model.exists ? (
            <a href={kbEntryHref(model.path)}>
              <code>{model.path}</code>
            </a>
          ) : (
            <>
              <code>{model.path}</code>
              {pending ? '（新建，批准后才会创建）' : ''}
            </>
          )}
        </dd>
        <dt>理由</dt>
        <dd>
          <pre className="field-text">{model.why}</pre>
        </dd>
        {model.research.length > 0 ? (
          <>
            <dt>参考的外部调研</dt>
            <dd data-research-refs>
              {model.research.map((id) => (
                <Fragment key={id}>
                  <a href={kbEntryHref(id)}>
                    <code>{id}</code>
                  </a>{' '}
                </Fragment>
              ))}
              <span className="tag external" data-external="true">
                外部 · 未核实
              </span>
            </dd>
          </>
        ) : null}
      </dl>
      <h2>{pending ? '改了哪里' : '提的全文'}</h2>
      {pending && model.measure ? <MeasureChange change={model.measure} /> : null}
      {pending && model.review ? (
        model.review.state === 'unavailable' ? (
          <p className="empty-note">现在读不到知识库，显示不了和现在内容的对比。</p>
        ) : (
          <DiffView rows={model.review.rows} created={model.review.created} />
        )
      ) : (
        <>
          <p className="help">下面是角色当时提交的完整内容：</p>
          <pre className="field-text" data-section="after">
            {model.after}
          </pre>
        </>
      )}
    </>
  )
  return (
    <Shell title={`知识修改：${model.title ?? model.path} · Raindown`}>
      <body>
        <TopBar current="knowledge" />
        <main className="task-page suggestion-page kb-review" data-suggestion-id={model.id}>
          <Crumbs trail={[{ label: '知识', href: KB_HOME }, { label: '知识修改' }]} />
          {model.notice ? (
            <div
              className="page-error"
              role="alert"
              data-error-code={model.notice.code}
              data-notice
            >
              <p>{model.notice.message}</p>
              <p>
                <a href={suggestionHref(model.id)}>重新打开本页</a>
              </p>
            </div>
          ) : null}
          <ErrorBanner error={model.error} />
          <h1 className="goal">知识修改：{model.title ?? model.path}</h1>
          <p className="sid">
            <code>{model.id}</code> · {model.project} · {model.by} 提的 ·{' '}
            <Time iso={model.created_at} now={model.now} /> ·{' '}
            <span data-state={model.state}>{STATE_TEXT[model.state]}</span>
            {model.external ? (
              <span className="tag external" data-external="true">
                含外部内容
              </span>
            ) : null}
          </p>
          <Closed model={model} />
          {!pending || model.by_in_scope ? null : (
            <p className="page-notice" role="status" data-by-out-of-scope>
              提的角色现在不能进这个项目了。你仍可决定批准或驳回。
            </p>
          )}
          {model.from_task || model.replaces ? (
            <p className="help" data-section="origin">
              {model.from_task ? (
                <>
                  来自{' '}
                  <a href={taskHref(model.from_task)}>
                    任务 <code>{model.from_task}</code>
                  </a>
                  。
                </>
              ) : null}
              {model.replaces ? (
                <>
                  取代了更早的{' '}
                  <a href={suggestionHref(model.replaces)}>
                    一份 <code>{model.replaces}</code>
                  </a>
                  。
                </>
              ) : null}
            </p>
          ) : null}
          {model.external ? (
            <section className="external-box" data-external="true" data-section="external">
              <p className="external-label">
                外部内容 ·
                未核实：这份修改的理由和内容可能混有外人写的话，没有人核实过，不要当成角色自己的判断。
              </p>
              {content}
            </section>
          ) : (
            content
          )}
          {pending ? <Decide model={model} /> : null}
        </main>
      </body>
    </Shell>
  )
}
