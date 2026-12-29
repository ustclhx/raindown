import {
  CHAT_MSGS_MAX,
  CHAT_TEXT_MAX,
  checkAssignee,
  DECISION_TEXT_MAX,
  type HandoffBasis,
  isTerminalStatus,
  isWaitingHumanStage,
  parseRoleActor,
  reviewingStageNote,
  type TaskView,
  USER_ACTOR,
} from '@raindown/core'
import {
  Alert,
  AlertDialog,
  Badge,
  Button,
  ButtonLink,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  ChatBubble,
  ChatState,
  type ChatStateProps,
  Checkbox,
  ComposerBar,
  cn,
  Disclosure,
  DraftScope,
  EmptyState,
  Field,
  ItemRow,
  ItemRows,
  LiveItem,
  LiveList,
  LiveMark,
  LiveNow,
  type Mark,
  MetaLine,
  OnceKey,
  PageBody,
  PageHeader,
  Section,
  Select,
  type SelectOption,
  StatusBadge,
  sectionCrumb,
  Textarea,
  TextLink,
  VersionLink,
} from '@raindown/ui'
import type { FC, ReactElement, ReactNode } from 'react'
import type {
  ChatCard,
  ChatCompose,
  ChatMessage,
  ChatRecipient,
  ChatSummary,
  ChatTurnView,
} from '../chat/types.ts'
import { holderOf } from '../ledger/holder.ts'
import { EXTERNAL_TASK, type ShownCard, type ShownChat, type ShownTurn } from './chat-shown.ts'
import type { EntryCandidate } from './entry-views.tsx'
import { chatHref, Time } from './page.tsx'
import { projectHref } from './project-names.ts'
import { textareaValue } from './render.ts'
import { SitePage } from './shell.tsx'
import {
  APPROVAL_CLOSED,
  ApprovalForm,
  Concerns,
  Decided,
  NoteForm,
  NoteList,
  Undelivered,
} from './task-actions-view.tsx'
import { nameOf, roleOptionLabel } from './task-parts.tsx'
import {
  ENTRY_OWN_TEXT,
  ErrorBanner,
  external,
  isEntryOwn,
  type PageError,
  PageProblems,
  type RoleNames,
  relayedText,
  taskHref,
} from './task-shared.tsx'
import { headline } from './task-views.tsx'
import { waitingAsk } from './waiting-ask.ts'

/**
 * 对话的几页（add-conversation D15）：找一个对话或开新的、对话本身、选几句转成任务或转给别人。
 * 状态的写法都在 `turnText`；等着时只换有变化的部分，`ChatLive` 既在整页里，也是单独取的那一段。
 */

const bot = (id: string, names: RoleNames) => nameOf(`role:${id}`, names)

/** 选 bot 的下拉：谁是总入口、谁不会收到通知，选之前就看得到。`unfit` 写接不了的原因，有原因的选不了。 */
const recipientOptions = (
  list: readonly ChatRecipient[],
  {
    value = (id: string) => id,
    unfit = (_: ChatRecipient): string | null => null,
    /** 接不了是因为勾着外部内容：跟着勾选变，`now` 是此刻勾没勾着。 */
    external,
  }: {
    value?: (id: string) => string
    unfit?: (r: ChatRecipient) => string | null
    external?: { now: boolean }
  } = {},
): SelectOption[] =>
  [...list]
    .sort((a, b) => Number(b.is_entry) - Number(a.is_entry))
    .map((r) => {
      const why = unfit(r)
      const notes = [
        r.is_entry ? '总入口' : null,
        why ?? (r.notifiable ? null : '要自己来取，不会收到通知'),
      ]
      return {
        value: value(r.id),
        label: `${roleOptionLabel(r, list)}${notes.map((n) => (n === null ? '' : `（${n}）`)).join('')}`,
        ...(why === null
          ? {}
          : external
            ? { disabled: external.now, offWith: 'external' as const }
            : { disabled: true }),
      }
    })
/** 填回去的收件人；选不了的不填。 */
const usable = (options: SelectOption[], value: string) =>
  options.some((o) => o.value === value && !o.disabled) ? value : ''
/** 原来选的那个现在选不了、空出来了：写明，要他重新选。`said` 里已经提到它的不再写一遍。 */
const pickAgain = (
  options: SelectOption[],
  value: string,
  names: RoleNames,
  said = '',
): string | undefined =>
  value === '' || usable(options, value) !== '' || said.includes(bot(value, names))
    ? undefined
    : `原来选的 ${bot(value, names)} 现在选不了，请重新选。`

const cannotRead = (r: ChatRecipient) => (r.reads_external ? null : '不能读外部内容')

/** 接不了这样的任务的原因，和真的派任务同一个核对；没列出能力的不猜。 */
const cannotTake =
  (bots: readonly EntryCandidate[], task: { readonly: boolean; external: boolean }) =>
  (r: ChatRecipient): string | null => {
    const known = bots.find((b) => b.id === r.id)
    if (!known) return null
    const here = 'ws/here'
    const code = checkAssignee(
      {
        id: r.id,
        kind: 'automated',
        workspaces: [here],
        can: known.can_create ? ['task_create'] : [],
        reads_external: known.reads_external,
      },
      { workspace: here, pages: [], ...task },
    )
    if (code === 'external_task') return '不能读外部内容'
    if (code === 'external_reader_limit') return '能读外部内容，只能接只看不改的任务'
    return code === null ? null : '能建任务，接不了只看不改的任务'
  }

const formLook = cn('flex flex-col gap-4')

// ---------- 找一个对话，或开新的 ----------

export interface ChatProject {
  ref: string
  name: string
  compose: ChatCompose
}
export interface ChatRow extends Omit<ChatSummary, 'excerpt'> {
  /** 最近一句是外面来的内容时为 null，不在这里露出来。 */
  excerpt: string | null
  project: string
}
export interface ChatsModel {
  projects: ChatProject[]
  /** 先选中哪个项目；空的是要他自己选。 */
  workspace: string
  /** 原来选的现在用不了，空着等他重新选：写叫什么。 */
  unavailable: { project: string | null; to: string | null }
  rows: ChatRow[]
  names: RoleNames
  key: string
  draft: { to: string; text: string } | null
  error: PageError | null
  /** 刚删的那个对话，磁盘上的旧副本还没清完。 */
  cleaning: boolean
  now: number
}

/** 项目和 bot 写在一起：同一个 bot 能进几个项目，换项目时不会沿用上一个项目选的。 */
export const sendTarget = (workspace: string, role: string) => `${workspace}:${role}`

const entryMark = (c: ChatCompose): Mark | undefined =>
  c.entry === null
    ? 'no-entry'
    : c.entry.paused || c.entry.problem !== null
      ? 'entry-off'
      : undefined

const NewChat: FC<{ model: ChatsModel }> = ({ model }) => {
  const { projects, draft, unavailable } = model
  const chosen = projects.find((p) => p.ref === model.workspace)
  /** 只留在选中的项目里真能选的；用不了的空着，不替他换人、换项目。 */
  const kept = (p: ChatProject) =>
    p.compose.recipients.some((r) => sendTarget(p.ref, r.id) === draft?.to)
  const to =
    chosen === undefined
      ? ''
      : draft === null
        ? sendTarget(chosen.ref, chosen.compose.default_to ?? '')
        : kept(chosen)
          ? draft.to
          : sendTarget(chosen.ref, '')
  return (
    <form
      method="post"
      action="/ui/chats"
      encType="multipart/form-data"
      className={formLook}
      data-form="new-chat"
    >
      <input type="hidden" name="_key" value={model.key} />
      <Field
        id="chat-project"
        label="哪个项目"
        error={
          unavailable.project === null
            ? undefined
            : `原来选的“${unavailable.project}”现在没有能收的 bot，请重新选一个项目。`
        }
      >
        <Select
          name="workspace"
          {...(chosen === undefined ? { placeholder: '请选一个项目' } : {})}
          defaultValue={chosen?.ref ?? ''}
          options={projects.map((p) => ({
            value: p.ref,
            label: p.name,
            mark: entryMark(p.compose),
          }))}
        />
      </Field>
      <div className="flex flex-col gap-1.5">
        <Field
          id="chat-to"
          label="发给谁"
          error={
            unavailable.to === null
              ? undefined
              : `原来选的 ${unavailable.to} 现在选不了，请重新选。`
          }
        >
          <Select
            name="_to"
            {...(chosen === undefined ? { placeholder: '请选一个 bot' } : {})}
            dependsOn="workspace"
            defaultValue={to}
            options={projects.map((p) => ({
              label: p.name,
              when: p.ref,
              options: [
                // 没有默认的，要自己选一个。
                ...(p.compose.default_to === null || (p === chosen && to === sendTarget(p.ref, ''))
                  ? [{ value: sendTarget(p.ref, ''), label: '请选一个 bot' }]
                  : []),
                ...recipientOptions(p.compose.recipients, { value: (id) => sendTarget(p.ref, id) }),
              ],
            }))}
          />
        </Field>
        <p className="text-note text-muted-foreground without-no-entry:hidden" data-no-entry>
          这个项目还没有总入口。先选一个 bot 直接说，或去
          <TextLink href="/ui/projects">项目页</TextLink>设一个。
        </p>
        <p className="text-note text-muted-foreground without-entry-off:hidden" data-entry-off>
          这个项目的总入口现在不能用。先选一个 bot 直接说，或去
          <TextLink href="/ui/projects">项目页</TextLink>看原因。
        </p>
      </div>
      <Field id="chat-text" label="要说的话" limit={CHAT_TEXT_MAX}>
        <Textarea
          name="_text"
          rows={4}
          placeholder="想让谁做什么，直接说。"
          defaultValue={textareaValue(draft?.text ?? '')}
        />
      </Field>
      <Button variant="primary" className="self-start">
        发送
      </Button>
    </form>
  )
}

export const ChatsPage: FC<{ model: ChatsModel }> = ({ model }) => (
  <SitePage current="board" title="对话" crumbs={[sectionCrumb('board')]}>
    <PageBody>
      <PageHeader title="对话" />
      <ErrorBanner error={model.error} />
      {/* 一个能收的项目都没有，没有表单可填回去。 */}
      {model.projects.length === 0 && model.draft?.text ? (
        <Undelivered text={model.draft.text} />
      ) : null}
      {model.cleaning ? (
        <div data-cleaning>
          <Alert title="对话已经删了">旧的副本还在清理，会自己清完，你不用做什么。</Alert>
        </div>
      ) : null}
      <Section title="新对话" data-section="new-chat">
        {model.projects.length === 0 ? (
          <EmptyState
            kind="empty"
            title="还没有能说话的 bot"
            action={<ButtonLink href="/ui/roles">去接入一个</ButtonLink>}
          >
            接入 bot 并给它加上项目，就能在这里直接对它说。
          </EmptyState>
        ) : (
          <NewChat model={model} />
        )}
      </Section>
      {model.rows.length === 0 ? null : (
        <Section title="说过的" count={model.rows.length} data-section="chats">
          <ItemRows>
            {model.rows.map((c) => (
              <ItemRow
                key={c.chat_id}
                data-chat={c.chat_id}
                href={`${chatHref(c.chat_id)}#end`}
                title={c.excerpt ?? '最近一句来自外部，点开查看'}
                status={
                  c.needs_you ? (
                    <StatusBadge status="waiting" />
                  ) : c.waiting ? (
                    <Badge>在等回话</Badge>
                  ) : null
                }
                meta={
                  <MetaLine
                    who={c.roles.map((r) => bot(r, model.names)).join('、')}
                    project={c.project}
                    time={<Time iso={c.last_at} now={model.now} />}
                  />
                }
              />
            ))}
          </ItemRows>
        </Section>
      )}
    </PageBody>
  </SitePage>
)

// ---------- 对话 ----------

/** 卡片上没提交成的：同一张表单还在就填回去。 */
export interface CardDraft {
  task: string
  kind: 'approval' | 'note' | 'reply' | 'review' | 'handoff'
  /** 当时那张表单是对着哪一次的：点头编号、提问序号、结果编号；补话、改派不分。 */
  on: string
  text: string
  message: string
}

/** 页面脚本带草稿时，每张表单叫什么（见 `packages/ui/src/drafts.ts`）。 */
export const SEND_FORM = 'send'
const CARD_FORMS: readonly string[] = ['approval', 'note', 'reply', 'review', 'handoff']
type CardForm = Pick<CardDraft, 'task' | 'kind' | 'on'>
const cardForm = ({ kind, task, on }: CardForm) => `${kind} ${task} ${on}`
export function cardOfForm(name: string): CardForm | null {
  const [kind = '', task = '', on = ''] = name.split(' ')
  return CARD_FORMS.includes(kind) && task !== ''
    ? { kind: kind as CardDraft['kind'], task, on }
    : null
}

export interface ChatPageModel {
  view: ShownChat
  /** 项目名称。 */
  project: string
  compose: ChatCompose
  names: RoleNames
  /** 能进这个项目的 bot 各会什么，用来先标出接不了的。 */
  bots: readonly EntryCandidate[]
  /** 只看不改的任务。 */
  readonly: ReadonlySet<string>
  /** 还没结束的任务换人时要带回去的。 */
  handoff: ReadonlyMap<string, HandoffBasis>
  /** 输入框里先选着发给谁。 */
  to: string
  draft: { to: string; text: string; message: string } | null
  /** 这次没提交成的，和一起带来的别的表单里的；带来的没有原因。 */
  cards: CardDraft[]
  /** 没送达、又没有地方填回去的字。 */
  undelivered: string[]
  /** 每日备份留多少天。 */
  backup_days: number
  error: PageError | null
  /** 每次要一个新的重发号。 */
  key: () => string
  now: number
}

/** 对话叫什么：第一句的开头。 */
export const chatTitle = (view: ShownChat): string => {
  const first = view.messages[0]?.text ?? ''
  const line = headline(first)
  return [...line].length > 40 ? `${[...line].slice(0, 40).join('')}…` : line
}

const minutes = (from: string, now: number) =>
  Math.max(1, Math.floor((now - Date.parse(from)) / 60_000))

/** 通知为什么没发出去。对方回的数字、命令的退出码对使用者没有用，换成一句话。 */
const undelivered = ({ result, reason }: { result: string; reason: string }): string => {
  if (/^http_40[13]$/.test(result)) return '对方拒绝了'
  if (/^http_5/.test(result)) return '对方出错了'
  if (/^http_/.test(result)) return '对方没有收下'
  return /^(exit|signal)_/.test(result) ? '用来通知它的命令出错了' : reason
}

/** 一轮到哪了，写给使用者看。已经答了、改走了的不写。`outside` 是要折起来的那一段。 */
function turnText(
  t: ShownTurn,
  who: string,
  now: number,
): { tone: NonNullable<ChatStateProps['tone']>; text: string; outside?: string } | null {
  if (t.state === 'claimed') return { tone: 'quiet', text: `${who} 取走了，正在回` }
  if (t.state === 'waiting') {
    const late = `${minutes(t.since, now)} 分钟了，${who} 还没来取`
    const slow = t.waited !== 'ok'
    if (t.notice.state === 'none')
      return {
        tone: slow ? 'waiting' : 'quiet',
        text: slow ? `${late}。它不会收到通知，要自己来取` : `${who} 要自己来取，不会收到通知`,
      }
    if (t.notice.state === 'failed')
      return {
        tone: 'danger',
        text: `通知没发出去：${undelivered(t.notice)}${slow ? `。${late}` : ''}`,
      }
    if (slow) return { tone: 'waiting', text: late }
    return {
      tone: 'quiet',
      text: t.notice.state === 'tried' ? '通知过，还没来取' : `已发出，等 ${who} 来取`,
    }
  }
  if (t.how === 'failed' || t.how === 'expired')
    return t.reason !== null && t.reason_external
      ? { tone: 'danger', text: '这次没回成。它写的原因：', outside: t.reason }
      : { tone: 'danger', text: `这次没回成：${t.reason ?? '没有写原因'}` }
  if (t.how === 'stopped')
    return {
      tone: 'quiet',
      text: `已停止等待。${t.claimed_at === null ? '' : '它在自己平台上可能还在跑。'}`,
    }
  return null
}

/** 改发给别的 bot。 */
const MoveForm: FC<{ model: ChatPageModel; turn: ChatTurnView; open: boolean }> = ({
  model,
  turn,
  open,
}) => {
  const others = model.compose.recipients.filter((r) => r.id !== turn.to)
  if (others.length === 0) return null
  const { messages } = model.view
  /** 跟着这几句一起走的资料里有外部内容。 */
  const outside = messages.some(
    (m) => turn.msgs.includes(m.n) && m.refs.some((n) => messages[n - 1]?.external),
  )
  return (
    <Disclosure summary="改发给…" open={open} className="max-w-full">
      <form
        method="post"
        action={`${chatHref(model.view.chat_id)}/turns/${turn.turn_id}/move`}
        className="flex flex-wrap items-center gap-2"
        data-form="move"
      >
        <input type="hidden" name="_seen" value={model.view.seen} />
        <OnceKey name="_key" value={model.key()} />
        <Select
          name="_to"
          aria-label="改发给谁"
          placeholder="请选一个 bot"
          defaultValue=""
          options={recipientOptions(others, outside ? { unfit: cannotRead } : {})}
          className="w-sidebar max-w-full"
        />
        <Button>改发</Button>
      </form>
    </Disclosure>
  )
}

const TurnButton: FC<{
  model: ChatPageModel
  turn: ChatTurnView
  action: 'again' | 'stop'
  children: ReactNode
}> = ({ model, turn, action, children }) => (
  <form
    method="post"
    action={`${chatHref(model.view.chat_id)}/turns/${turn.turn_id}/${action}`}
    data-form={action}
  >
    <input type="hidden" name="_seen" value={model.view.seen} />
    {action === 'again' ? <OnceKey name="_key" value={model.key()} /> : null}
    <Button>{children}</Button>
  </form>
)

/** 从别的轮重新排过来的几句。 */
const requeued = (t: ChatTurnView, view: ShownChat, names: RoleNames): string[] =>
  t.from.flatMap((f) => {
    if (f.why === 'rest') return [`其余几句已重新发给 ${bot(t.to, names)}`]
    if (f.why === 'moved') {
      const from = view.turns.find((x) => x.turn_id === f.turn_id)
      return [from ? `原来发给 ${bot(from.to, names)}，已改发给 ${bot(t.to, names)}` : '']
    }
    return [`又问了 ${bot(t.to, names)} 一次`]
  })

/** 总入口补进、停掉了哪张任务。 */
const handled = (t: ChatTurnView, view: ShownChat): string[] =>
  t.done.flatMap((d) => {
    if (d.op !== 'attach' && d.op !== 'stop') return []
    const card = view.cards.find((c) => c.task.id === d.task)
    const title = card && !card.external ? `“${cardTitle(card.task)}”` : '那张任务'
    return [d.op === 'attach' ? `已补进${title}` : `已停掉${title}`]
  })

/** 没有要写的时是 null，那一项就不出。 */
const turnState = (model: ChatPageModel, turn: ShownTurn): ReactElement | null => {
  const { view, names, now } = model
  const state = turnText(turn, bot(turn.to, names), now)
  const open = turn.state !== 'ended'
  const before = open ? requeued(turn, view, names).filter(Boolean) : handled(turn, view)
  if (state === null && before.length === 0) return null
  const retry = turn.how === 'failed' || turn.how === 'expired'
  return (
    <ChatState
      data-turn={turn.turn_id}
      data-turn-state={turn.how ?? turn.state}
      tone={state?.tone ?? 'quiet'}
      text={
        <>
          {[...new Set(before)].map((line) => (
            <p key={line} className="text-muted-foreground">
              {line}
            </p>
          ))}
          {state ? <p>{state.text}</p> : null}
          {state?.outside === undefined ? null : (
            <div className="text-left text-foreground">
              {external(true, <p className="whitespace-pre-wrap">{state.outside}</p>)}
            </div>
          )}
        </>
      }
    >
      {open ? (
        <>
          <MoveForm model={model} turn={turn} open={turn.waited !== 'ok'} />
          <TurnButton model={model} turn={turn} action="stop">
            停止等待
          </TurnButton>
        </>
      ) : retry ? (
        <TurnButton model={model} turn={turn} action="again">
          再问一次
        </TurnButton>
      ) : null}
    </ChatState>
  )
}

const Message: FC<{ model: ChatPageModel; m: ChatMessage }> = ({ model, m }) => {
  const { view, names, now } = model
  const mine = m.from === 'owner'
  const turn = view.turns.find((t) => t.turn_id === m.turn_id)
  const to = turn?.to ?? m.to
  const base = chatHref(view.chat_id)
  return (
    <ChatBubble
      mine={mine}
      data-message={m.n}
      meta={
        <MetaLine
          who={mine ? '你' : bot((m.from as { role: string }).role, names)}
          project={mine && to !== null ? `发给 ${bot(to, names)}` : null}
          time={<Time iso={m.at} now={now} />}
          more={[
            m.refs.length > 0 ? `附了上面 ${m.refs.length} 句` : null,
            m.ignored ? '没有处理' : null,
          ]}
        />
      }
      actions={
        <>
          {mine ? (
            <VersionLink id={`task-${m.n}`} href={`${base}/task?n=${m.n}&seen=${view.seen}`}>
              转成任务
            </VersionLink>
          ) : null}
          <VersionLink id={`forward-${m.n}`} href={`${base}/forward?n=${m.n}&seen=${view.seen}`}>
            转给
          </VersionLink>
        </>
      }
    >
      {external(m.external, <p className="whitespace-pre-wrap">{m.text}</p>)}
    </ChatBubble>
  )
}

// ---------- 任务卡 ----------

const cardTitle = (task: TaskView) => task.contract.title ?? headline(task.contract.goal)

/** 正在等点头的那一件；它断开以后没有能点的了。 */
const askedOf = (card: ChatCard) =>
  card.task.blocked?.reason === 'approval' && card.block_seq !== null
    ? card.approvals.find((a) => a.state === 'waiting')
    : undefined
const awaitsApproval = (card: ChatCard) => askedOf(card) !== undefined
/** 在等一句回答。 */
const awaitsReply = ({ task, block_seq }: ChatCard) =>
  task.blocked !== null &&
  task.blocked.reason !== 'approval' &&
  task.blocked.reason !== 'claim_expired' &&
  block_seq !== null

/** 没提交成的那张表单还在不在：换了一次点头、一次提问、一份结果，就不是同一张了。 */
export function stillOpen(card: ChatCard, { kind, on }: Pick<CardDraft, 'kind' | 'on'>): boolean {
  if (isTerminalStatus(card.task.status)) return false
  switch (kind) {
    case 'approval':
      return askedOf(card)?.approval_id === on
    case 'reply':
      return awaitsReply(card) && String(card.block_seq) === on
    case 'review':
      return card.task.status === 'verifying' && card.submission?.submission_id === on
    case 'note':
      return card.note_refusal === null
    case 'handoff':
      return true
  }
}

/** 现在谁在做，和看板同一处算。 */
const cardHolder = (task: TaskView) => holderOf(task, () => task.last_claimant)

/** 到哪一步了，和看板、任务页同一套说法。 */
const CardStatus: FC<{ card: ChatCard; names: RoleNames }> = ({ card, names }) => {
  const { task, stage, norms } = card
  const stage_note =
    stage === 'working' && norms
      ? reviewingStageNote(norms.reviewers.map((id) => names.get(id) || id))
      : card.stage_note
  if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled')
    return <StatusBadge status={task.status} />
  if (task.blocked?.reason === 'approval' && !awaitsApproval(card))
    return <StatusBadge status="waiting" detail="换人或停" />
  if (isWaitingHumanStage(stage)) {
    const { reason } = waitingAsk({
      stage,
      note: stage_note,
      blocked_reason: task.blocked?.reason ?? null,
      sign_off: null,
    })
    return <StatusBadge status="waiting" detail={reason.replace(/^等你/, '')} />
  }
  return stage === 'unclaimed' ? (
    <StatusBadge status="todo" />
  ) : (
    <StatusBadge status="doing" detail={stage_note} />
  )
}

interface CardProps {
  model: ChatPageModel
  card: ShownCard
}
const cardAction = (model: ChatPageModel, card: ChatCard, action: string) =>
  `${chatHref(model.view.chat_id)}/cards/${encodeURIComponent(card.task.id)}/${action}`
/** 这张卡上没提交成的那一种。 */
const draftOf = ({ model, card }: CardProps, kind: CardDraft['kind']) =>
  model.cards.find((d) => d.task === card.task.id && d.kind === kind) ?? null

/** 它在问你，或做不下去了：选一个，或者写回复。 */
const CardQuestion: FC<CardProps> = ({ model, card }) => {
  const { blocked } = card.task
  if (!blocked) return null
  const q = blocked.question
  const action = cardAction(model, card, 'reply')
  const draft = draftOf({ model, card }, 'reply')
  const seq = <input type="hidden" name="_block" value={card.block_seq ?? ''} />
  return (
    <div className="flex flex-col gap-3">
      {external(
        card.external,
        <div className="flex flex-col gap-2 whitespace-pre-wrap wrap-anywhere">
          {q ? <p className="font-medium">{q.text}</p> : null}
          <p className={cn(q && 'text-muted-foreground')}>{blocked.message}</p>
          {blocked.missing ? <p>缺什么：{blocked.missing}</p> : null}
          {blocked.tried ? <p>试过什么：{blocked.tried}</p> : null}
          {q && q.options.length > 0 ? (
            <form method="post" action={action} data-form="reply">
              {seq}
              <ul className="flex flex-col divide-y divide-border">
                {q.options.map((o, i) => (
                  <li key={o.label} className="flex items-center gap-3 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">
                        {o.label}
                        {o.label === q.recommended ? '（推荐）' : ''}
                      </p>
                      <p className="text-muted-foreground">{o.description}</p>
                    </div>
                    {/* 只交第几项，外面来的原文不写进表单。 */}
                    <Button name="_option" value={String(i + 1)}>
                      选这个<span className="sr-only">：{o.label}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            </form>
          ) : null}
        </div>,
      )}
      <form
        method="post"
        action={action}
        encType="multipart/form-data"
        className="flex flex-col gap-3"
        data-form="reply"
        data-draft={draft === null ? undefined : ''}
        data-keep={cardForm({
          kind: 'reply',
          task: card.task.id,
          on: String(card.block_seq ?? ''),
        })}
      >
        {seq}
        <Field
          id={`f-reply-${card.task.id}`}
          label={q && q.options.length > 0 ? '或者写别的回复' : '你的回复'}
          error={draft?.message}
        >
          <Textarea name="_text" rows={2} defaultValue={textareaValue(draft?.text ?? '')} />
        </Field>
        <Button className="self-start">发送回复</Button>
      </form>
    </div>
  )
}

/** 交上来的结果：为什么要你看、写了什么，签收或退回。 */
const CardReview: FC<CardProps> = ({ model, card }) => {
  const sub = card.submission
  if (!sub) return null
  const draft = draftOf({ model, card }, 'review')
  return (
    <div className="flex flex-col gap-3">
      <Concerns list={card.concerns} external={card.external} />
      {external(card.external, <p className="whitespace-pre-wrap wrap-anywhere">{sub.summary}</p>)}
      <p>
        <TextLink href={`${taskHref(card.task.id)}#actions`}>看整份结果</TextLink>
        {card.norms ? '。有规范还没核过，签收前先去看是哪几条。' : null}
      </p>
      <form
        method="post"
        action={cardAction(model, card, 'accept')}
        encType="multipart/form-data"
        className="flex flex-col gap-3"
        data-form="review"
        data-draft={draft === null ? undefined : ''}
        data-keep={cardForm({ kind: 'review', task: card.task.id, on: sub.submission_id })}
      >
        <input type="hidden" name="_submission" value={sub.submission_id} />
        <Field
          id={`f-review-${card.task.id}`}
          label="备注（退回时写原因）"
          limit={DECISION_TEXT_MAX}
          error={draft?.message}
        >
          <Textarea name="_note" rows={2} defaultValue={textareaValue(draft?.text ?? '')} />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary">签收</Button>
          <Button formAction={cardAction(model, card, 'return')}>退回</Button>
        </div>
      </form>
    </div>
  )
}

/** 换一个 bot 做。 */
const Reassign: FC<CardProps & { open: boolean }> = ({ model, card, open }) => {
  const { task } = card
  const h = model.handoff.get(task.id)
  const now = parseRoleActor(cardHolder(task) ?? '')
  const others = model.compose.recipients.filter((r) => r.id !== now)
  if (!h || others.length === 0) return null
  const draft = draftOf({ model, card }, 'handoff')
  /** 要停下的是最近领它的那个：和一起带回去的领取编号是同一次。 */
  const last = nameOf(task.claim?.claimant ?? task.last_claimant ?? '', model.names)
  const options = recipientOptions(others, {
    unfit: cannotTake(model.bots, {
      readonly: model.readonly.has(task.id),
      external: card.external,
    }),
  })
  return (
    <Disclosure summary="改派" open={open || draft !== null}>
      <form
        method="post"
        action={cardAction(model, card, 'handoff')}
        className="flex flex-col gap-3"
        data-form="handoff"
        data-draft={draft === null ? undefined : ''}
        data-keep={cardForm({ kind: 'handoff', task: task.id, on: '' })}
      >
        <input type="hidden" name="_claim" value={h.latest_claim_id ?? ''} />
        <input type="hidden" name="_submission" value={h.pending_submission_id ?? ''} />
        {h.pending_submission_id ? <p>改派会作废它刚交的结果。</p> : null}
        <Field
          id={`f-handoff-${card.task.id}`}
          label="改派给谁"
          error={
            `${draft?.message ?? ''}${pickAgain(options, draft?.text ?? '', model.names, draft?.message) ?? ''}` ||
            undefined
          }
        >
          <Select
            name="_to"
            placeholder="请选一个 bot"
            defaultValue={usable(options, draft?.text ?? '')}
            options={options}
          />
        </Field>
        {h.stop_required ? (
          <Checkbox
            name="_stopped"
            value="yes"
            label={`我已确认 ${last} 停下了`}
            help="改派不会停掉它在自己平台上正在做的事，请先去那边停掉。"
          />
        ) : null}
        <Button className="self-start">改派</Button>
      </form>
    </Disclosure>
  )
}

/** 现在要你做的，或它到哪了。 */
const cardBody = ({ model, card }: CardProps): ReactElement | null => {
  const { task } = card
  const reason = task.blocked?.reason
  if (reason === 'approval') {
    const asked = askedOf(card)
    return asked ? (
      <ApprovalForm
        action={cardAction(model, card, 'approval')}
        approval={asked}
        external={card.external}
        note={draftOf({ model, card }, 'approval')?.text ?? ''}
        keep={cardForm({ kind: 'approval', task: task.id, on: asked.approval_id })}
      />
    ) : (
      <p data-approval-closed>{APPROVAL_CLOSED}</p>
    )
  }
  if (reason === 'claim_expired') return <p>到时间了还没交，可以换人或停。</p>
  if (awaitsReply(card)) return <CardQuestion model={model} card={card} />
  if (task.status === 'verifying')
    return card.submission ? (
      <CardReview model={model} card={card} />
    ) : (
      <p>已经交了，正在自动检查。</p>
    )
  if (task.status === 'done')
    return (
      <p>
        做完了，<TextLink href={taskHref(task.id)}>看结果</TextLink>
      </p>
    )
  if (task.status === 'failed')
    return (
      <p>
        它说没做成，<TextLink href={`${taskHref(task.id)}#actions`}>看原因、重试</TextLink>
      </p>
    )
  const mine = cardHolder(task) === USER_ACTOR
  if (task.status === 'cancelled')
    return (
      <p data-stopped>
        已停。{task.started_at === null || mine ? '' : '它在自己平台上可能还在跑。'}
      </p>
    )
  if (mine)
    return (
      <p>
        你接手了，做完<TextLink href={`${taskHref(task.id)}#actions`}>去交结果</TextLink>。
      </p>
    )
  return null
}

const TaskChatCard: FC<CardProps> = ({ model, card }) => {
  const { task, notes, approvals } = card
  const { names, now } = model
  const over = isTerminalStatus(task.status)
  const holder = cardHolder(task)
  const mine = holder === USER_ACTOR
  const who = nameOf(holder ?? '', names)
  const stuck =
    task.blocked?.reason === 'claim_expired' ||
    (task.blocked?.reason === 'approval' && !awaitsApproval(card))
  const draft = draftOf({ model, card }, 'note')
  const past = approvals.some((a) => a.state !== 'waiting')
  return (
    <div className="max-w-form" data-card={task.id} data-card-state={task.status}>
      <Card>
        <CardHeader
          level={2}
          title={
            <TextLink href={taskHref(task.id)}>
              {card.external ? EXTERNAL_TASK : cardTitle(task)}
            </TextLink>
          }
          action={<CardStatus card={card} names={names} />}
        />
        <CardContent className="flex flex-col gap-3">
          <MetaLine who={who} time={<Time iso={task.updated_at} now={now} />} />
          {task.basis?.kind === 'relayed' ? (
            <p data-relayed>{relayedText(bot(task.basis.entry, names))}</p>
          ) : null}
          {isEntryOwn(task) && holder === task.created_by ? (
            <p data-entry-own>
              {who} {ENTRY_OWN_TEXT}
            </p>
          ) : null}
          {card.external ? external(true, <p>要做的事：{cardTitle(task)}</p>) : null}
          {cardBody({ model, card })}
          <NoteList
            notes={notes}
            who={mine ? null : who}
            entry={model.compose.entry?.name ?? '总入口'}
          />
          {past ? <Decided approvals={approvals} external={card.external} /> : null}
        </CardContent>
        {over ? null : (
          <CardFooter className="items-start gap-4">
            <Reassign model={model} card={card} open={stuck} />
            <NoteForm
              action={cardAction(model, card, 'notes')}
              id={`f-note-${task.id}`}
              once={model.key()}
              refusal={card.note_refusal}
              draft={draft ? { text: draft.text, error: draft.message } : null}
              keep={cardForm({ kind: 'note', task: task.id, on: '' })}
            />
            {/* 小按钮比旁边两个入口高（触屏上矮），错开这一点才在一条线上。 */}
            <div className="-my-1.5 touch:my-1.5">
              <AlertDialog
                trigger="停"
                triggerSize="sm"
                title="停掉这张任务？"
                description={`停了就结束了，不能恢复。${mine ? '' : '它在自己平台上可能还在跑，要到那边去停。'}`}
                confirm="停掉"
                action={cardAction(model, card, 'cancel')}
              />
            </div>
          </CardFooter>
        )}
      </Card>
    </div>
  )
}

// ---------- 整页 ----------

type LivePart = { id: string; node: ReactNode }

/** 按说话的次序排：一句话，跟着它那一轮到哪了，再跟着从它起的任务。 */
function streamOf(model: ChatPageModel): LivePart[] {
  const { messages, turns, cards } = model.view
  const last = (ns: number[]) => Math.max(0, ...ns)
  /** 没回成的原因写在那一轮的状态里，不再当一句话出一遍。 */
  const reasons = new Set(turns.flatMap((t) => (t.how === 'failed' ? (t.reply ?? []) : [])))
  const parts: LivePart[] = []
  const turnAt = new Map(
    turns.map((t) => [
      t,
      last(messages.filter((m) => m.from === 'owner' && m.turn_id === t.turn_id).map((m) => m.n)),
    ]),
  )
  const cardAt = new Map(cards.map((c) => [c, last(c.from.flatMap((f) => f.msgs))]))
  for (const m of messages) {
    if (!reasons.has(m.n)) parts.push({ id: `m-${m.n}`, node: <Message model={model} m={m} /> })
    for (const [t, at] of turnAt) {
      if (at !== m.n) continue
      const node = turnState(model, t)
      if (node) parts.push({ id: t.turn_id, node })
    }
    for (const [card, at] of cardAt)
      if (at === m.n)
        parts.push({ id: card.task.id, node: <TaskChatCard model={model} card={card} /> })
  }
  return parts
}

/** 会变的几块：整页里直接出，等着时单独取的也是它。 */
const chatLists = (model: ChatPageModel) => {
  const { view } = model
  const waiting = view.turns.some((t) => t.state !== 'ended')
  const going = waiting || view.cards.some((c) => !isTerminalStatus(c.task.status))
  return {
    mark: <LiveMark src={`${chatHref(view.chat_id)}/live`} on={waiting} />,
    stream: (
      <LiveList name="stream" log className="gap-6">
        {streamOf(model).map(({ id, node }) => (
          <LiveItem key={id} id={id}>
            {node}
          </LiveItem>
        ))}
      </LiveList>
    ),
    more: (
      <LiveList name="more">
        {going ? (
          <LiveItem id="look">
            <LiveNow href={`${chatHref(view.chat_id)}?t=${model.key()}#end`}>
              看看有没有新回复
            </LiveNow>
          </LiveItem>
        ) : null}
      </LiveList>
    ),
    notice: (
      <LiveList name="notice">
        {view.cards.some(awaitsApproval) ? (
          <LiveItem id="approval">
            <p className="text-note text-waiting-text">要同意请点上面的卡片，打字不算。</p>
          </LiveItem>
        ) : null}
      </LiveList>
    ),
  }
}

/** 等着时单独取的那一段。 */
export const ChatLive: FC<{ model: ChatPageModel }> = ({ model }) => {
  const l = chatLists(model)
  return (
    <>
      {l.mark}
      {l.stream}
      {l.more}
      {l.notice}
    </>
  )
}

/** 删除前要知道的：什么没了，什么还在，在哪。 */
const removeText = (days: number) =>
  `说过的话会从这里删掉，找不回来，还在等的回话也不等了。已经建的任务和补过的话会保留，里面有你的原话。删除前的每日备份约 ${days} 天后才换完，升级时另存的备份要自己删。bot 在自己平台上可能还在跑。`

export const ChatPage: FC<{ model: ChatPageModel }> = ({ model }) => {
  const { view, compose, draft } = model
  const l = chatLists(model)
  const title = chatTitle(view)
  const recipients = recipientOptions(compose.recipients)
  /** 没有脚本时，再提交别的带不走上面没送达的，先写明。 */
  const above = model.undelivered.length > 0 || model.cards.some((d) => d.kind !== 'handoff')
  const below = (draft?.text ?? '') !== ''
  return (
    <SitePage
      current="board"
      title={title}
      crumbs={[sectionCrumb('board'), { label: '对话', href: '/ui/chats' }]}
      project={view.workspace}
    >
      <PageBody
        footer={
          <ComposerBar
            action={`${chatHref(view.chat_id)}/messages`}
            hidden={<OnceKey name="_key" value={model.key()} />}
            keep={SEND_FORM}
            notice={
              <>
                {l.notice}
                {above || below ? (
                  <noscript>
                    <p className="text-note text-waiting-text" data-copy-first>
                      {above ? '上面' : '下面'}那一份请先复制：再提交别的，它就不在了。
                    </p>
                  </noscript>
                ) : null}
              </>
            }
            to={{
              name: '_to',
              options: recipients,
              defaultValue: usable(recipients, model.to),
            }}
            text={{
              name: '_text',
              limit: CHAT_TEXT_MAX,
              defaultValue: textareaValue(draft?.text ?? ''),
              placeholder: '接着说',
            }}
            error={
              `${draft?.message ?? ''}${pickAgain(recipients, model.to, model.names, draft?.message) ?? ''}` ||
              undefined
            }
          />
        }
      >
        <ErrorBanner error={model.error} />
        {/* 不在会自己换的几块里：看完、复制走之前一直在。 */}
        {model.undelivered.map((text) => (
          <Undelivered key={text} text={text} />
        ))}
        <DraftScope within={chatHref(view.chat_id)} />
        <PageHeader
          title={title}
          meta={
            <MetaLine
              project={<TextLink href={projectHref(view.workspace)}>{model.project}</TextLink>}
            />
          }
          actions={
            <AlertDialog
              trigger="删除对话"
              triggerSize="sm"
              title="删除这个对话？"
              description={removeText(model.backup_days)}
              confirm="删除"
              action={`${chatHref(view.chat_id)}/remove`}
            />
          }
        />
        {l.mark}
        {l.stream}
        {l.more}
        <div id="end" />
      </PageBody>
    </SitePage>
  )
}

// ---------- 选几句 ----------

export interface PickModel {
  kind: 'task' | 'forward'
  view: ShownChat
  compose: ChatCompose
  bots: readonly EntryCandidate[]
  names: RoleNames
  picked: ReadonlySet<number>
  to: string
  text: string
  /** 填错的地方。 */
  problem: string | null
  /** 要先改好的规范。 */
  links?: PageError['links']
  key: string
  now: number
}

const PICK = {
  task: {
    title: '转成任务',
    intro:
      '选中的话会成为任务的要求。这几句要是还在等回话，就不等了，原来的 bot 可能还在跑；当时一起发出、这次没选的话，会重新发给它。',
    to: '指给谁',
    button: '转成任务',
  },
  forward: {
    title: '转给别的 bot',
    intro: '它只看得到你选的这几句和你新写的话，看不到这个对话里别的内容。',
    to: '转给谁',
    button: '转给它',
  },
} as const

/** 选几句转成任务（只能是自己的话），或转给别的 bot 再附一句。 */
export const PickPage: FC<{ model: PickModel }> = ({ model }) => {
  const { kind, view, names, now } = model
  const words = PICK[kind]
  const base = chatHref(view.chat_id)
  const list = view.messages.filter((m) => kind === 'forward' || m.from === 'owner')
  /** 选中的里有外部内容，读不了的就不能选；跟着勾选变。 */
  const outside = list.some((m) => m.external)
  const options = recipientOptions(
    model.compose.recipients,
    kind === 'task'
      ? { unfit: cannotTake(model.bots, { readonly: false, external: false }) }
      : outside
        ? {
            unfit: cannotRead,
            external: { now: list.some((m) => m.external && model.picked.has(m.n)) },
          }
        : {},
  )
  return (
    <SitePage
      current="board"
      title={words.title}
      crumbs={[
        sectionCrumb('board'),
        { label: '对话', href: '/ui/chats' },
        { label: chatTitle(view), href: `${base}#end` },
      ]}
      project={view.workspace}
    >
      <PageBody width="form">
        <PageHeader title={words.title} />
        <p>{words.intro}</p>
        <form
          method="post"
          action={kind === 'task' ? `${base}/task` : `${base}/forward`}
          encType="multipart/form-data"
          className={formLook}
          data-form={kind}
        >
          <input type="hidden" name="_seen" value={view.seen} />
          <input type="hidden" name="_key" value={model.key} />
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1.5 font-medium">选哪几句（最多 {CHAT_MSGS_MAX} 句）</legend>
            {list.map((m) => (
              <div key={m.n}>
                <Checkbox
                  name="_msgs"
                  value={String(m.n)}
                  defaultChecked={model.picked.has(m.n)}
                  {...(m.external ? { mark: 'external' as const } : {})}
                  label={
                    <span className="line-clamp-3 wrap-anywhere">
                      {m.external ? '来自外部的内容，只能转给能读它的 bot' : m.text}
                    </span>
                  }
                  help={
                    <>
                      {m.from === 'owner' ? '你' : bot(m.from.role, names)} ·{' '}
                      <Time iso={m.at} now={now} />
                    </>
                  }
                />
                {/* 几句外部内容写法一样，点开才分得清是哪一句。 */}
                {m.external ? <div className="pl-6">{external(true, <p>{m.text}</p>)}</div> : null}
              </div>
            ))}
          </fieldset>
          <Field
            id="pick-to"
            label={words.to}
            error={pickAgain(options, model.to, names, model.problem ?? '')}
          >
            <Select
              name="_to"
              placeholder="请选一个 bot"
              defaultValue={usable(options, model.to)}
              options={options}
            />
          </Field>
          {kind === 'forward' ? (
            <Field id="pick-text" label="要它做什么" limit={CHAT_TEXT_MAX}>
              <Textarea name="_text" defaultValue={textareaValue(model.text)} />
            </Field>
          ) : null}
          {model.problem === null ? null : (
            <div role="alert" className="text-destructive" data-problems="">
              <p>{model.problem}</p>
              <PageProblems list={[]} links={model.links} />
            </div>
          )}
          <div className="flex gap-2">
            <Button variant="primary">{words.button}</Button>
            <ButtonLink href={`${base}#end`}>返回</ButtonLink>
            {outside ? (
              <noscript>
                <Button name="_refresh" value="yes">
                  按选的句子更新名单
                </Button>
              </noscript>
            ) : null}
          </div>
        </form>
      </PageBody>
    </SitePage>
  )
}
