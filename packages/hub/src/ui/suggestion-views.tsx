/** @jsxImportSource hono/jsx */
import type { Child, FC } from 'hono/jsx'
import { Shell, Time } from './page.tsx'
import { ErrorBanner, type PageError, TopBar, taskHref } from './task-views.tsx'

/**
 * 建议页（add-observations-and-triage D13、D18；task-board-web"日报页与建议页"）。
 *
 * 顺序固定：先是建议的全文（目标、理由、涉及什么、出自哪张任务），再是"批准后会建什么"和批准、驳回入口，
 * 让人看完内容再决定。带外部内容的建议，全文和批准入口一起折叠，展开才看得到批准按钮。
 * 换执行人、交付约定或只读用一个独立的 GET 表单重新取这一组合的展示内容和指纹；批准表单只带这一页算好的组合。
 * 模型里的文字已在路由中遮蔽过；这里只用 JSX 默认转义输出，不写内联脚本和样式。
 */

export const suggestionHref = (id: string) => `/ui/suggestions/${encodeURIComponent(id)}`

export type SuggestionState = 'pending' | 'approved' | 'rejected' | 'superseded'

const STATE_TEXT: Record<SuggestionState, string> = {
  pending: '等你处理',
  approved: '已批准',
  rejected: '已驳回',
  superseded: '已被取代',
}

/** 批准后要建的任务（这一组合）。 */
export interface CandidateView {
  /** 执行人的选择值（`none`、角色标识或 `role:none`），批准表单原样带回。 */
  choice: string
  /** 执行人给人看的说法；不指派为 null。 */
  assignee: string | null
  deliverable: { name: string; label: string; version: string }
  readonly: boolean
  fingerprint: string
  /** 这一组合页面所见的执行人与约定（批准被拒时据此说清是什么变了）。 */
  seen: string
}

export interface SuggestionPageModel {
  id: string
  state: SuggestionState
  workspace: string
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
  choice: { assignee: string; deliverable: string; readonly: boolean } | null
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

const ChoiceForm: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  const choice = model.choice
  if (!choice) return null
  const known = model.assignees.some((a) => a.value === choice.assignee)
  const knownDeliverable = model.deliverables.some((d) => d.value === choice.deliverable)
  return (
    <form
      method="get"
      action={suggestionHref(model.id)}
      class="task-form suggestion-choice"
      data-form="suggestion-choice"
    >
      <h3>换一种建法</h3>
      <p class="help">
        改了执行人、交付约定或只读之后，先点“按这个重新看”，再核对下面的内容并批准。
      </p>
      <label for="sg-assignee">指给谁</label>
      <select id="sg-assignee" name="assignee">
        {known ? null : (
          <option value={choice.assignee} selected>
            {choice.assignee === 'none' ? '不指定' : `角色 ${choice.assignee}（现在不能用）`}
          </option>
        )}
        {model.assignees.map((a) => (
          <option value={a.value} selected={a.value === choice.assignee}>
            {a.label}
          </option>
        ))}
      </select>
      <label for="sg-deliverable">交付约定</label>
      <select id="sg-deliverable" name="deliverable">
        {knownDeliverable ? null : (
          <option value={choice.deliverable} selected>
            {choice.deliverable}（现在不能用）
          </option>
        )}
        {model.deliverables.map((d) => (
          <option value={d.value} selected={d.value === choice.deliverable}>
            {d.label}
          </option>
        ))}
      </select>
      <label class="check" for="sg-readonly">
        <input
          type="checkbox"
          id="sg-readonly"
          name="readonly"
          value="true"
          checked={choice.readonly}
        />
        只读（领这张任务的只能读和记录；能读外部内容的角色只能接只读任务）
      </label>
      <button type="submit" class="btn secondary">
        按这个重新看
      </button>
    </form>
  )
}

/** 批准与驳回（只在待批时有）。批准表单只带页面算好的组合与指纹。 */
const Decide: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  const c = model.candidate
  return (
    <section class="actions suggestion-decide" id="decide" data-section="decide">
      <h2>批准后会建的任务</h2>
      {c ? (
        <>
          <dl data-candidate>
            <dt>指给谁</dt>
            <dd>{c.assignee ?? '不指定：能进这个项目的角色都能领'}</dd>
            <dt>交付约定</dt>
            <dd>{c.deliverable.label}</dd>
            <dt>只读</dt>
            <dd>{c.readonly ? '是，领它的只能读和记录' : '不是'}</dd>
          </dl>
          <form
            method="post"
            action={`${suggestionHref(model.id)}/approve`}
            enctype="multipart/form-data"
            class="task-form"
            data-form="suggestion-approve"
          >
            <input type="hidden" name="assignee" value={c.choice} />
            <input type="hidden" name="deliverable" value={c.deliverable.name} />
            <input type="hidden" name="readonly" value={c.readonly ? 'true' : 'false'} />
            <input type="hidden" name="fingerprint" value={c.fingerprint} />
            <input type="hidden" name="seen" value={c.seen} />
            <p class="help">
              {model.external
                ? '批准后，上面的目标会以你自己的名义建成任务发出去，不再标为外部内容。请确认目标全文可信再批。'
                : '批准后，上面的目标会以你自己的名义建成任务。'}
            </p>
            <button type="submit" class="btn primary">
              批准并建任务
            </button>
          </form>
        </>
      ) : (
        <p class="page-error" role="alert" data-candidate-problem>
          {model.problem ?? '这一组合现在不能批。'}
        </p>
      )}
    </section>
  )
}

const Reject: FC<{ model: SuggestionPageModel }> = ({ model }) => (
  <details class="cancel-task" data-section="reject">
    <summary>驳回这条建议</summary>
    <form
      method="post"
      action={`${suggestionHref(model.id)}/reject`}
      enctype="multipart/form-data"
      class="task-form"
      data-form="suggestion-reject"
    >
      <label for="sg-reason">驳回理由（可不填）</label>
      <textarea id="sg-reason" name="reason" rows={2} maxlength={2000} />
      <button type="submit" class="btn danger">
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
        <p class="page-notice" role="status" data-suggestion-state="approved">
          这条建议已批准
          {model.effect ? (
            <>
              ，建了任务{' '}
              <a href={taskHref(model.effect.task)}>
                <code>{model.effect.task}</code>
              </a>
              {model.effect.readonly ? '（只读）' : ''}。去任务页看它现在的进展
            </>
          ) : null}
          。
        </p>
      )
    case 'rejected':
      return (
        <p class="page-notice" role="status" data-suggestion-state="rejected">
          这条建议已驳回，不会建任务。不用再处理。
        </p>
      )
    case 'superseded':
      return (
        <p class="page-notice" role="status" data-suggestion-state="superseded">
          提议的角色后来提了一条新的建议取代了它，这条不能再批。
          {model.superseded_by ? (
            <>
              请去看新的那条：
              <a href={suggestionHref(model.superseded_by)}>
                <code>{model.superseded_by}</code>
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
    <dl class="fields">
      <dt>目标</dt>
      <dd>
        <pre class="field-text">{model.goal}</pre>
      </dd>
      <dt>理由</dt>
      <dd>
        <pre class="field-text">{model.why}</pre>
      </dd>
      <dt>涉及什么</dt>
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
  const body: Child = (
    <>
      <Content model={model} />
      {pending ? (
        <>
          <Decide model={model} />
          <ChoiceForm model={model} />
        </>
      ) : null}
    </>
  )
  return (
    <Shell title={`建议 ${model.id} · Raindown`}>
      <body>
        <TopBar />
        <main class="task-page suggestion-page" data-suggestion-id={model.id}>
          <ErrorBanner error={model.error} />
          {model.changed ? (
            <div class="page-error" role="alert" data-error-code="suggestion_changed">
              <p>这条建议涉及的内容变了，请重新看一遍再批。这次没有批准，也没有建任务。</p>
              {model.changed.reasons.length > 0 ? (
                <ul>
                  {model.changed.reasons.map((r) => (
                    <li>{r}</li>
                  ))}
                </ul>
              ) : null}
              <p>{model.changed.next}</p>
            </div>
          ) : null}
          <h1>建议 {model.id}</h1>
          <p class="sid">
            {model.workspace} · {model.by} 提的 · <Time iso={model.created_at} now={model.now} /> ·{' '}
            <span data-state={model.state}>{STATE_TEXT[model.state]}</span>
            {model.external ? (
              <span class="tag external" data-external="true">
                含外部内容
              </span>
            ) : null}
          </p>
          <Closed model={model} />
          {model.by_in_scope ? null : (
            <p class="page-notice" role="status" data-by-out-of-scope>
              提议的角色已不在这个项目里。这条建议仍由你决定批不批，批准后照常建任务。
            </p>
          )}
          {model.from_task || model.replaces ? (
            <p class="help" data-section="origin">
              {model.from_task ? (
                <>
                  出自任务{' '}
                  <a href={taskHref(model.from_task)}>
                    <code>{model.from_task}</code>
                  </a>
                  。只代表这条建议从那里来，批准不等于认可那张任务的结果。
                </>
              ) : null}
              {model.replaces ? (
                <>
                  {' '}
                  它取代了之前的建议{' '}
                  <a href={suggestionHref(model.replaces)}>
                    <code>{model.replaces}</code>
                  </a>
                  。
                </>
              ) : null}
            </p>
          ) : null}
          {model.external ? (
            <details class="external" data-external="true" data-section="external">
              <summary>
                这条建议带外部内容，下面的文字可能是外部写的。点开看全文
                {pending ? '，看完才能批准' : ''}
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
  /** 目标（一行）；带外部内容的为 null，卡片上只写固定说明。 */
  goal: string | null
  by: string
  created_at: string
}

export const SuggestionCardView: FC<{ card: SuggestionCard; now: number }> = ({ card, now }) => (
  <article
    class="task-card col-waiting_you kind-suggestion"
    data-suggestion-id={card.id}
    data-column="waiting_you"
    data-workspace={card.workspace}
  >
    <h3 class="title">
      <a href={suggestionHref(card.id)}>
        {card.goal ?? `含外部内容的建议（${card.id}），点开查看`}
      </a>
    </h3>
    <div class="meta">
      <span class="ws">{card.workspace}</span>
      <span class="tag">待批的建议</span>
      {card.goal === null ? (
        <span class="tag external" data-external="true" data-badge="external">
          含外部内容
        </span>
      ) : null}
      <span class="who">{card.by} 提的</span>
      <Time iso={card.created_at} now={now} />
    </div>
    <a
      class="btn primary small"
      href={card.goal === null ? suggestionHref(card.id) : `${suggestionHref(card.id)}#decide`}
    >
      去处理
    </a>
  </article>
)
