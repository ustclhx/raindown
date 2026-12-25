import type { FC, ReactNode } from 'react'
import { Crumbs, Shell, Time } from './page.tsx'
import { projectHref } from './source-views.tsx'
import { ErrorBanner, type PageError, TopBar, taskHref } from './task-views.tsx'

/**
 * 建议页（add-observations-and-triage D13、D18；task-board-web"日报页与建议页"）。
 *
 * 顺序固定：先是建议的全文（目标、理由、涉及什么、出自哪张任务），再是"批准后会建什么"和批准、驳回入口，
 * 让人看完内容再决定。带外部内容的建议，全文和批准入口一起折叠，展开才看得到批准按钮。
 * 重新预览与批准共用选择项。只有批准按钮用 POST，并带上这次预览的快照。
 * 模型里的文字已在路由中遮蔽过；这里只用 JSX 默认转义输出，不写内联脚本和样式。
 */

export const suggestionHref = (id: string) => `/ui/suggestions/${encodeURIComponent(id)}`

export type SuggestionState = 'pending' | 'approved' | 'rejected' | 'superseded'

export const SUGGESTION_STATE_TEXT: Record<SuggestionState, string> = {
  pending: '待批准',
  approved: '已批准',
  rejected: '已驳回',
  superseded: '已被取代',
}

/** 只读的说明（新建任务页同一句；只管经 Raindown 做的事）。 */
export const READONLY_HELP =
  '只想让对方查看、调研或汇总时勾上；指给能读外部内容的角色时必须勾。只管通过 Raindown 做的事，管不到工具直接改本机文件。'

/** "我要亲自看"的说明（新建任务页同一句）。 */
export const SIGN_OFF_HELP =
  '勾上后，等你签收才算完成。不勾的话，检查都通过就自动完成，事后发现不对还能退回；自动检查没通过或没测成，或者交付约定里有人工确认的，仍会等你签收。'

/** 标题用的一行摘要：取第一行，超长截断。 */
const headline = (text: string, max: number): string => {
  const line = (text.split('\n').find((l) => l.trim() !== '') ?? '').trim()
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/** 批准后要建的任务（这一组合）。 */
export interface CandidateView {
  /** 执行人给人看的说法；不指派为 null。 */
  assignee: string | null
  deliverable: string
  readonly: boolean
  /** 交了之后要不要你看、为什么。 */
  sign_off: string
  /** 这一组合页面所见的执行人与约定（批准被拒时据此说清是什么变了）。 */
  approval: string
}

export interface SuggestionPageModel {
  id: string
  state: SuggestionState
  workspace: string
  /** 项目名称。 */
  project: string
  /** 提议的角色（"角色 名字（标识）"）。 */
  by: string
  /** 提议的角色此刻是否还在这个项目。 */
  by_in_scope: boolean
  created_at: string
  /** 来自外部内容：全文与批准入口折叠。 */
  external: boolean
  goal: string
  why: string
  touches: string
  target: string | null
  from_task: string | null
  replaces: string | null
  /** 已批准时建的任务。 */
  effect: { task: string; readonly: boolean } | null
  /** 被哪条新建议取代。 */
  superseded_by: string | null
  /** 当前选的组合；待批时才有。 */
  choice: {
    assignee: string
    deliverable: string
    readonly: boolean
    /** "我要亲自看"；`fixed` 是提议里就要求了，不能去掉。 */
    sign_off: boolean
    sign_off_fixed: boolean
  } | null
  /** "换一种建法"是否展开：能批且没改过选择时收起。 */
  choice_open: boolean
  /** 这一组合能批时的展示内容与指纹；组合不成立时为 null，`problem` 写明原因与怎么办。 */
  candidate: CandidateView | null
  problem: string | null
  /** 换组合的候选：能进这个项目的角色、合法的交付约定。 */
  assignees: { value: string; label: string }[]
  deliverables: { value: string; label: string }[]
  /** 批准被拒、内容变了时的说明：发生了什么（逐条）、现在怎么办。 */
  changed: { reasons: string[]; next: string } | null
  error: PageError | null
  now: number
}

const Choices: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  const choice = model.choice
  if (!choice) return null
  const knownDeliverable = model.deliverables.some((d) => d.value === choice.deliverable)
  return (
    <details className="choice" open={model.choice_open}>
      <summary>换一种建法（改指给谁、交付约定、只读或要不要亲自看）</summary>
      <div className="choice-fields">
        <p className="help">
          改好后，先点“按这个重新看”更新上面的任务预览，再到上面点“批准并建任务”。
        </p>
        <label htmlFor="sg-assignee">指给谁</label>
        <select id="sg-assignee" name="assignee" defaultValue={choice.assignee}>
          {model.assignees.map((a) => (
            <option key={a.value} value={a.value}>
              {a.label}
            </option>
          ))}
        </select>
        <label htmlFor="sg-deliverable">交付约定</label>
        <select id="sg-deliverable" name="deliverable" defaultValue={choice.deliverable}>
          {knownDeliverable ? null : (
            <option value={choice.deliverable}>{choice.deliverable} · 现在不能选</option>
          )}
          {model.deliverables.map((d) => (
            <option key={d.value} value={d.value}>
              {d.label}
            </option>
          ))}
        </select>
        <label className="check" htmlFor="sg-readonly">
          <input
            type="checkbox"
            id="sg-readonly"
            name="readonly"
            value="true"
            defaultChecked={choice.readonly}
          />
          只读
        </label>
        <p className="help">{READONLY_HELP}</p>
        <label className="check" htmlFor="sg-sign-off">
          <input
            type="checkbox"
            id="sg-sign-off"
            name="sign_off"
            value="true"
            defaultChecked={choice.sign_off}
            disabled={choice.sign_off_fixed}
          />
          我要亲自看
        </label>
        <p className="help">
          {choice.sign_off_fixed ? '提议里要求你亲自看，不能去掉。' : SIGN_OFF_HELP}
        </p>
        <button type="submit" className="btn secondary">
          按这个重新看
        </button>
      </div>
    </details>
  )
}

/** 批准入口只在待批且当前组合可用时出现。 */
const Decide: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  const c = model.candidate
  return (
    <section className="actions suggestion-decide" id="decide" data-section="decide">
      <h2>批准后会建的任务</h2>
      {c ? (
        <>
          <dl data-candidate>
            <dt>指给谁</dt>
            <dd>{c.assignee ?? '不指定：由符合条件的角色领取'}</dd>
            <dt>交付约定</dt>
            <dd>{c.deliverable}</dd>
            <dt>只读</dt>
            <dd>{c.readonly ? '是（只能通过 Raindown 查看、记录和交结果单）' : '否'}</dd>
            <dt>交了之后</dt>
            <dd data-sign-off>{c.sign_off}</dd>
          </dl>
          <p className="help">
            {model.external
              ? '批准后，会以你本人的名义按上面的目标建一张任务，不再按外部内容处理，接手的角色会把它当成你的指令照做。请先逐字看清上面的目标再批准。'
              : '批准后，会以你本人的名义按上面的目标建一张任务。'}
          </p>
          <button
            type="submit"
            className="btn primary"
            name="approval"
            value={c.approval}
            formMethod="post"
            formEncType="multipart/form-data"
            formAction={`${suggestionHref(model.id)}/approve`}
          >
            批准并建任务
          </button>
        </>
      ) : (
        <p className="page-error" role="alert" data-candidate-problem>
          {model.problem ?? '按现在的建法没法建任务。'}
        </p>
      )}
    </section>
  )
}

const Reject: FC<{ model: SuggestionPageModel }> = ({ model }) => (
  <details className="cancel-task" data-section="reject">
    <summary>驳回这条建议</summary>
    <form
      method="post"
      action={`${suggestionHref(model.id)}/reject`}
      encType="multipart/form-data"
      className="task-form"
      data-form="suggestion-reject"
    >
      <label htmlFor="sg-reason">驳回理由（可不填）</label>
      <textarea id="sg-reason" name="reason" rows={2} maxLength={2000} />
      <button type="submit" className="btn danger">
        驳回
      </button>
    </form>
  </details>
)

/** 已处理、已取代时的一句话与下一步。 */
const Closed: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  switch (model.state) {
    case 'approved':
      return (
        <p className="page-notice" role="status" data-suggestion-state="approved">
          已批准
          {model.effect ? (
            <>
              ，已建任务{' '}
              <a href={taskHref(model.effect.task)}>
                <code>{model.effect.task}</code>
              </a>
              {model.effect.readonly ? '（只读）' : ''}，
              <a href={taskHref(model.effect.task)}>去任务页看进展</a>
            </>
          ) : null}
          。
        </p>
      )
    case 'rejected':
      return (
        <p className="page-notice" role="status" data-suggestion-state="rejected">
          这条建议已驳回，不会建任务。不用再处理。
        </p>
      )
    case 'superseded':
      return (
        <p className="page-notice" role="status" data-suggestion-state="superseded">
          角色已提了新建议取代这一条，不能再批准。
          {model.superseded_by ? (
            <>
              <a href={suggestionHref(model.superseded_by)}>
                去查看新建议 <code>{model.superseded_by}</code>
              </a>
              。
            </>
          ) : null}
        </p>
      )
    default:
      return null
  }
}

const Content: FC<{ model: SuggestionPageModel }> = ({ model }) => (
  <section data-section="content">
    <dl className="fields">
      <dt>目标</dt>
      <dd>
        <pre className="field-text">{model.goal}</pre>
      </dd>
      <dt>理由</dt>
      <dd>
        <pre className="field-text">{model.why}</pre>
      </dd>
      <dt>涉及</dt>
      <dd>
        {model.touches}
        {model.target ? `：${model.target}` : ''}
      </dd>
    </dl>
  </section>
)

export const SuggestionPage: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  const pending = model.state === 'pending'
  // 先全文、再决定；带外部内容时两者一起折叠，展开后才看得到批准按钮。
  const body: ReactNode = (
    <>
      <Content model={model} />
      {pending ? (
        <>
          {/* 两个按钮共用当前选项。只在按批准时提交所见指纹，重新预览的地址不带它。 */}
          <form
            method="get"
            action={`${suggestionHref(model.id)}#decide`}
            className="task-form suggestion-choice"
            data-form={model.candidate ? 'suggestion-approve' : 'suggestion-choice'}
          >
            <Decide model={model} />
            <Choices model={model} />
          </form>
        </>
      ) : null}
    </>
  )
  return (
    <Shell
      title={
        model.external
          ? '含外部内容的建议 · Raindown'
          : `${headline(model.goal, 40)} · 建议 · Raindown`
      }
    >
      <body>
        <TopBar current="board" />
        <main className="task-page suggestion-page" data-suggestion-id={model.id}>
          <Crumbs
            trail={[
              { label: '项目', href: '/ui/projects' },
              { label: model.project, href: projectHref(model.workspace) },
              { label: '建议' },
            ]}
          />
          <ErrorBanner error={model.error} />
          {model.changed ? (
            <div className="page-error" role="alert" data-error-code="suggestion_changed">
              <p>刚才点击批准时，所选角色或交付约定已经变了，这次没有批准，也没有建任务：</p>
              {model.changed.reasons.length > 0 ? (
                <ul>
                  {model.changed.reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              ) : null}
              <p>{model.changed.next}</p>
            </div>
          ) : null}
          <h1 className="goal">{model.external ? '含外部内容的建议' : headline(model.goal, 60)}</h1>
          <p className="sid">
            <code>{model.id}</code> · {model.project} · {model.by} 提的 ·{' '}
            <Time iso={model.created_at} now={model.now} /> ·{' '}
            <span data-state={model.state}>{SUGGESTION_STATE_TEXT[model.state]}</span>
            {model.external ? (
              <span className="tag external" data-external="true">
                含外部内容
              </span>
            ) : null}
          </p>
          <Closed model={model} />
          {!pending || model.by_in_scope ? null : (
            <p className="page-notice" role="status" data-by-out-of-scope>
              提议的角色现在不能进这个项目了。你仍可决定批准或驳回，批准后照常建任务。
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
                  （批准这条建议只会建一张新任务，不代表签收那张任务的结果单）。
                </>
              ) : null}
              {model.replaces ? (
                <>
                  已取代更早的{' '}
                  <a href={suggestionHref(model.replaces)}>
                    建议 <code>{model.replaces}</code>
                  </a>
                  。
                </>
              ) : null}
            </p>
          ) : null}
          {model.external ? (
            <details className="external" data-external="true" data-section="external">
              <summary>
                这条建议含外部内容，下面的目标和理由可能混有外人写的话，不要当成角色自己的判断。点开看全文
                {pending ? '，确认可信后再批准' : ''}
              </summary>
              {body}
            </details>
          ) : (
            body
          )}
          {pending ? <Reject model={model} /> : null}
        </main>
      </body>
    </Shell>
  )
}

/** 看板"等你"里的建议卡片（D18）：目标、项目、谁提的，链接到建议页。 */
export interface SuggestionCard {
  id: string
  workspace: string
  /** 项目名称。 */
  project: string
  /** 目标（一行）；带外部内容的为 null，卡片上只写固定说明。 */
  goal: string | null
  by: string
  created_at: string
}

export const SuggestionCardView: FC<{ card: SuggestionCard; now: number }> = ({ card, now }) => (
  <article
    className="task-card col-waiting_you kind-suggestion"
    data-suggestion-id={card.id}
    data-column="waiting_you"
    data-workspace={card.workspace}
  >
    <h3 className="title">
      <a href={suggestionHref(card.id)}>{card.goal ?? '含外部内容的建议，点开看全文'}</a>
    </h3>
    <div className="meta">
      <span className="ws">{card.project}</span>
      <span className="tag">待批的建议</span>
      {card.goal === null ? (
        <span className="tag external" data-external="true" data-badge="external">
          含外部内容
        </span>
      ) : null}
      <span className="who">{card.by} 提的</span>
      <Time iso={card.created_at} now={now} />
    </div>
    <a className="btn primary small" href={suggestionHref(card.id)}>
      去处理
    </a>
  </article>
)
