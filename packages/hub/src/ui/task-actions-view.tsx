import {
  type ApprovalVoid,
  CHECKERS,
  DECISION_TEXT_MAX,
  type DeliverableFieldSpec,
  HANDOFF_NOTE_MAX,
  IMPORTANT_ACT_TEXT,
  type ImportantThing,
  isTerminalStatus,
  NOTES_UNREAD_CHARS_MAX,
  passedCheckLabels,
  type ReportQuestion,
  type TaskDeliveryDetail,
  type TaskView,
  taskAssignee,
  USER_ACTOR,
  WITHDRAW_LIMITS_TEXT,
} from '@raindown/core'
import {
  Alert,
  AlertDialog,
  Button,
  type ButtonVariant,
  Checkbox,
  CopyBlock,
  cn,
  Disclosure,
  Field,
  Input,
  KeyValue,
  OnceKey,
  RadioGroup,
  Section,
  Select,
  Textarea,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import type { ChatCard } from '../chat/types.ts'
import type { ActsConcern, Approval } from '../delivery/approval.ts'
import { holderOf } from '../ledger/holder.ts'
import { FIELD_PREFIX } from './forms.ts'
import { AbsoluteTime, REASON_LABEL, Time } from './page.tsx'
import { textareaValue } from './render.ts'
import { notChecked, onlyReminds } from './task-knowledge.ts'
import {
  expiredBlock,
  fieldError,
  isTrialTask,
  mutedNote,
  nameOf,
  onRunPage,
  RolesUnread,
  RunPageNote,
  requiredFieldNames,
  roleHref,
  roleOptionLabel,
  taskDraft,
} from './task-parts.tsx'
import { external, Problems, taskHref } from './task-shared.tsx'
import type { HandoffModel, SubmitFormModel, TaskPageModel } from './task-views.tsx'

/**
 * 任务页上要本人做的事（redesign-web-ui D6）：回答、领取、交结果、退回、重试、换手、取消。
 * 签收和退回待签收的那份在 `task-review-view.tsx` 的签收条里。看板"去处理"落在 `#actions`。
 */

const formLook = cn('flex flex-col gap-4')

/** 只有一个按钮的表单。 */
const ActionButton: FC<{
  task: TaskView
  action: string
  form?: string
  variant?: ButtonVariant
  fields?: Record<string, string | number>
  /** 按钮自己带的值。 */
  name?: string
  value?: string
  children: ReactNode
}> = ({ task, action, form = action, variant = 'outline', fields = {}, name, value, children }) => (
  <form
    method="post"
    action={`${taskHref(task.id)}/${action}`}
    encType="multipart/form-data"
    data-form={form}
  >
    {Object.entries(fields).map(([k, v]) => (
      <input key={k} type="hidden" name={k} value={v} />
    ))}
    <Button variant={variant} {...(name === undefined ? {} : { name, value: value ?? '' })}>
      {children}
    </Button>
  </form>
)

// ---------- 交结果 ----------

/** 一个结果单字段的输入：短文本为文本框（限长）、选项为单选、数值为数字框、证据一行一条。 */
const FieldInput: FC<{
  field: DeliverableFieldSpec
  value: string
  required: boolean
  problems: string[] | undefined
}> = ({ field, value, required, problems }) => {
  const name = `${FIELD_PREFIX}${field.name}`
  const id = `f-${field.name}`
  const error = fieldError(problems)
  const label = `${field.label}${required ? '（必填）' : ''}`
  return (
    <div data-field={field.name} data-required={required ? 'true' : undefined}>
      {field.type === 'choice' ? (
        <RadioGroup
          name={name}
          legend={
            <>
              {label}
              {field.help ? (
                <span className={cn('block font-normal', mutedNote)}>{field.help}</span>
              ) : null}
            </>
          }
          options={field.options.map((o, i) => ({ value: o, label: o, id: `${id}-${i}` }))}
          defaultValue={value}
          error={error}
          required={required}
        />
      ) : (
        <Field id={id} label={label} help={field.help} error={error} required={required}>
          {field.type === 'number' ? (
            <Input
              name={name}
              type="number"
              step={field.integer ? 1 : 'any'}
              {...(field.min === undefined ? {} : { min: field.min })}
              {...(field.max === undefined ? {} : { max: field.max })}
              defaultValue={value}
            />
          ) : field.type === 'text' ? (
            <Textarea
              name={name}
              maxLength={field.max_length}
              defaultValue={textareaValue(value)}
            />
          ) : field.type === 'doc' ? (
            <Textarea name={name} rows={12} defaultValue={textareaValue(value)} />
          ) : (
            <Textarea
              name={name}
              rows={Math.min(field.max_items, 3)}
              defaultValue={textareaValue(value)}
            />
          )}
        </Field>
      )}
    </div>
  )
}

const SubmitForm: FC<{ task: TaskView; form: SubmitFormModel }> = ({ task, form }) => {
  const spec = task.deliverable?.spec
  if (!spec) return null
  const required = requiredFieldNames(spec)
  return (
    <form
      method="post"
      action={`${taskHref(task.id)}/submit`}
      encType="multipart/form-data"
      className={formLook}
      data-form="submit"
    >
      <input type="hidden" name="_claim" value={form.claim_id} />
      <input type="hidden" name="_key" value={form.key} />
      <Problems list={form.problems.other} />
      <div data-field="_summary" data-required="true">
        <Field
          id="f-_summary"
          label="结论（必填）"
          error={fieldError(form.problems.summary)}
          required
        >
          <Textarea name="_summary" maxLength={2000} defaultValue={textareaValue(form.summary)} />
        </Field>
      </div>
      {spec.fields.map((f) => (
        <FieldInput
          key={f.name}
          field={f}
          value={form.values.get(f.name) ?? ''}
          required={required.has(f.name)}
          problems={form.problems.fields.get(f.name)}
        />
      ))}
      <Button variant={task.status === 'blocked' ? 'outline' : 'primary'} className="self-start">
        交结果
      </Button>
    </form>
  )
}

// ---------- 回答 ----------

/** 问题给的选项，一行一个。带外部内容时只提交第几项，不把原文写进表单。 */
const Options: FC<{ model: TaskPageModel; question: ReportQuestion }> = ({ model, question }) => (
  <form
    method="post"
    action={`${taskHref(model.task.id)}/reply`}
    encType="multipart/form-data"
    data-form="reply"
  >
    <input type="hidden" name="_block" value={model.blocked?.seq} />
    <ul className="flex flex-col divide-y divide-border">
      {question.options.map((o, i) => (
        <li key={o.label} className="flex items-center gap-3 py-2">
          <div className="min-w-0 flex-1 wrap-anywhere">
            <p className="font-medium">
              {o.label}
              {o.label === question.recommended ? '（推荐）' : ''}
            </p>
            <p className="text-muted-foreground">{o.description}</p>
          </div>
          <Button name="_option" value={model.external ? String(i + 1) : o.label}>
            选这个<span className="sr-only">：{o.label}</span>
          </Button>
        </li>
      ))}
    </ul>
  </form>
)

const ReplyForm: FC<{ model: TaskPageModel }> = ({ model }) => {
  const choices = (model.blocked?.question?.options.length ?? 0) > 0
  return (
    <form
      method="post"
      action={`${taskHref(model.task.id)}/reply`}
      encType="multipart/form-data"
      className={formLook}
      data-form="reply"
      data-keep={taskDraft.reply(model.blocked?.seq)}
    >
      <input type="hidden" name="_block" value={model.blocked?.seq} />
      <Field id="f-reply" label={choices ? '或者写别的回复' : '你的回复'}>
        <Textarea name="_text" maxLength={16384} defaultValue={textareaValue(model.reply_draft)} />
      </Field>
      <Button variant={choices ? 'outline' : 'primary'} className="self-start">
        发送回复
      </Button>
    </form>
  )
}

// ---------- 点头 ----------

/** 要点头的那一件：做什么、对哪里、细节。 */
const Thing: FC<{ thing: ImportantThing }> = ({ thing }) => (
  <KeyValue
    items={[
      { label: '要做什么', value: IMPORTANT_ACT_TEXT[thing.action] },
      { label: '对什么做', value: thing.target },
      { label: '细节', value: <span className="whitespace-pre-wrap">{thing.detail}</span> },
    ]}
  />
)

/** 点头的卡片，任务页和对话里共用。`action` 是提交到哪。 */
export const ApprovalForm: FC<{
  action: string
  approval: Approval
  external: boolean
  /** 上次没提交成时写着的。 */
  note?: string
  /** 这张表单叫什么：写了没交的字按它带回来（见 `DraftScope`）。 */
  keep?: string
}> = ({ action, approval, external: folded, note = '', keep }) => (
  <form
    method="post"
    action={action}
    encType="multipart/form-data"
    className={formLook}
    data-form="approval"
    data-draft={note === '' ? undefined : ''}
    data-keep={keep}
    data-approval={approval.approval_id}
  >
    <input type="hidden" name="_approval" value={approval.approval_id} />
    {external(folded, <Thing thing={approval} />)}
    <Field
      id={`f-${approval.approval_id}`}
      label="附一句（可不填）"
      help="它再来取的时候会看到。"
      limit={DECISION_TEXT_MAX}
    >
      <Textarea name="_note" rows={2} defaultValue={textareaValue(note)} />
    </Field>
    <div className="flex flex-wrap gap-2">
      <Button variant="primary" name="_decision" value="agreed">
        同意
      </Button>
      <Button name="_decision" value="declined">
        不同意
      </Button>
    </div>
  </form>
)

/** 在等点头，可是没有能点的了：它断开了。 */
export const approvalClosed = (
  blocked: { reason: string } | null | undefined,
  approvals: readonly { state: string }[] = [],
): boolean => blocked?.reason === 'approval' && !approvals.some((a) => a.state === 'waiting')
export const APPROVAL_CLOSED = '它已经断开，这一次不用点了。可以换人或停。'

/** 那一次点头为什么作废。可能没等到你点就作废了，所以不写"你同意之后"，只有补话例外。 */
const VOID_TEXT: Record<ApprovalVoid, string> = {
  note: '你同意之后又补了话',
  returned: '结果被你退回过',
  failed: '它报过没做成',
  cancelled: '任务停了',
  handed_off: '任务换过人',
  released: '任务放回去重新等人领了',
  disconnected: '它断开过',
}
const thingText = (t: ImportantThing) =>
  `${IMPORTANT_ACT_TEXT[t.action]}，${t.target}（${t.detail}）`

const concernText = (c: ActsConcern): { why: string; thing: ImportantThing | null } => {
  switch (c.why) {
    case 'unasked':
      return { why: '没有事先点头，它就做了', thing: c.thing }
    case 'declined':
      return { why: '你没有同意，它还是做了', thing: c.thing }
    case 'void':
      return { why: `那次点头已经作废（${VOID_TEXT[c.void]}），它还是做了`, thing: c.thing }
    case 'unreported':
      return { why: '你同意过这一件，它没说做没做', thing: c.thing }
    case 'empty':
      return { why: '它说没有做要你点头的事', thing: null }
  }
}

/** 为什么要你看：重要动作对不上。 */
export const Concerns: FC<{ list: ActsConcern[]; external: boolean }> = ({
  list,
  external: folded,
}) =>
  list.length === 0 ? null : (
    <div data-section="concerns">
      <Alert variant="waiting" title="有重要的事要你看过再签">
        <ul className="flex flex-col gap-2">
          {list.map((c, i) => {
            const { why, thing } = concernText(c)
            return (
              <li key={`${c.why}-${i}`} data-concern={c.why}>
                <p className="text-foreground">{why}</p>
                {thing ? external(folded, <p>{thingText(thing)}</p>) : null}
              </li>
            )
          })}
        </ul>
      </Alert>
    </div>
  )

const STATE_TEXT = { agreed: '已同意，还没用', used: '已使用', declined: '没同意' } as const

/** 点过的那几件，收起来。 */
export const Decided: FC<{ approvals: Approval[]; external: boolean }> = ({
  approvals,
  external: folded,
}) => {
  const past = approvals.filter((a) => a.state !== 'waiting')
  if (past.length === 0) return null
  return (
    <Disclosure summary={`点过头的事（${past.length} 件）`}>
      {external(
        folded,
        <ul className="flex flex-col gap-2" data-section="decided">
          {past.map((a) => (
            <li key={a.approval_id} className="wrap-anywhere" data-approval-state={a.state}>
              <p>
                {a.state === 'void'
                  ? `已作废（${VOID_TEXT[a.why]}）`
                  : a.state === 'waiting'
                    ? null
                    : STATE_TEXT[a.state]}
                ：{thingText(a)}
              </p>
              {a.note ? <p className="text-muted-foreground">你附的话：{a.note}</p> : null}
            </li>
          ))}
        </ul>,
      )}
    </Disclosure>
  )
}

// ---------- 补一句 ----------

/** 没送达、原来那张表单又没了的字：留一份能复制的，不填进别的表单。 */
export const Undelivered: FC<{ text: string }> = ({ text }) => (
  <CopyBlock title="你写的这段没有送达，要用请先复制" copy="复制" data-undelivered="">
    {text}
  </CopyBlock>
)

/** 一张任务的页面上没送达的几份；没有脚本时，再提交别的带不走页面上写着的字，先写明。 */
export const UndeliveredList: FC<{
  model: Pick<TaskPageModel, 'undelivered' | 'refilled'>
}> = ({ model }) => (
  <>
    {model.undelivered.map((text) => (
      <Undelivered key={text} text={text} />
    ))}
    {model.undelivered.length > 0 || model.refilled ? (
      <noscript>
        <p className="text-note text-waiting-text" data-copy-first>
          你写的、没送出去的字请先复制：再提交别的，它就不在了。
        </p>
      </noscript>
    ) : null}
  </>
)

/** 补过的话。`who` 是现在谁在做；你自己在做的是 null，不写来没来领。 */
export const NoteList: FC<{ notes: ChatCard['notes']; who: string | null; entry: string }> = ({
  notes,
  who,
  entry,
}) =>
  notes.length === 0 ? null : (
    <ul className="flex flex-col gap-1" data-section="notes">
      {notes.map((n) => (
        <li key={n.note_id} className="wrap-anywhere">
          {n.from === 'owner' ? '你补的' : `${entry} 替你补的`}：{n.text}
          <span className="text-muted-foreground">
            {who === null ? '' : n.seen ? `（${who} 来领过）` : `（${who} 还没来领）`}
          </span>
        </li>
      ))}
    </ul>
  )

/** 给在做的任务补一句；收不下时写为什么。 */
export const NoteForm: FC<{
  action: string
  id: string
  once: string
  refusal: string | null
  draft?: { text: string; error: string } | null
  /** 同 `ApprovalForm`。 */
  keep?: string
}> = ({ action, id, once, refusal, draft = null, keep }) =>
  refusal !== null ? (
    <p className="text-muted-foreground" data-note-refused>
      {refusal}
    </p>
  ) : (
    <Disclosure summary="补一句" open={draft !== null}>
      <form
        method="post"
        action={action}
        encType="multipart/form-data"
        className={formLook}
        data-form="note"
        data-draft={draft === null ? undefined : ''}
        data-keep={keep}
      >
        <OnceKey name="_key" value={once} />
        <Field
          id={id}
          label="要补的话"
          help="它交之前会看到。同意过、还没做的事，要重新问你。"
          limit={NOTES_UNREAD_CHARS_MAX}
          error={draft?.error}
        >
          <Textarea name="_text" rows={2} defaultValue={textareaValue(draft?.text ?? '')} />
        </Field>
        <Button className="self-start">补上</Button>
      </form>
    </Disclosure>
  )

/** 任务页上现在谁在做，和看板、对话同一处算。 */
export const talkHolder = (model: Pick<TaskPageModel, 'task' | 'claims'>) =>
  holderOf(model.task, () => model.claims.at(-1)?.claimant)

/** 任务页上点过的头和补的话；不能补的老任务没有这一块。 */
export const TalkSection: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { talk, task, names } = model
  if (!talk) return null
  const over = isTerminalStatus(task.status)
  const past = talk.approvals.some((a) => a.state !== 'waiting')
  if (over && !past && talk.notes.length === 0) return null
  const who = talkHolder(model)
  return (
    <Section title="补充和点头" data-section="talk">
      <NoteList
        notes={talk.notes}
        who={who === USER_ACTOR ? null : nameOf(who ?? '', names)}
        entry={talk.entry}
      />
      {over ? null : (
        <NoteForm
          action={`${taskHref(task.id)}/notes`}
          id="f-task-note"
          once={talk.key}
          refusal={talk.note_refusal}
          draft={talk.draft ?? null}
          keep={taskDraft.note}
        />
      )}
      <Decided approvals={talk.approvals} external={model.external} />
    </Section>
  )
}

/** 停下来等你的：问的是什么、缺什么、试过什么，下面接着能做的。 */
export const Blocked: FC<{ model: TaskPageModel }> = ({ model }) => {
  const info = model.blocked
  if (!info) return null
  if (expiredBlock(model)) {
    const due = model.claims.at(-1)?.due_at
    return (
      <Section
        title="领取已到截止时间，等你安排"
        id="actions"
        data-section="blocked"
        data-expired="true"
      >
        <p>
          它在截止时间
          {due ? (
            <>
              （<AbsoluteTime iso={due} />）
            </>
          ) : null}
          之前没有交结果。
          {onRunPage(model.task) ? null : '请接管、转给别的角色或放回待领，也可以取消这张任务。'}
        </p>
        <Arrange model={model} open />
      </Section>
    )
  }
  if (info.reason === 'approval') {
    // 打字回复不算点头，这里没有回复框。
    const asked = model.talk?.approvals.find((a) => a.state === 'waiting')
    return (
      <Section title="等你点头" id="actions" data-section="blocked">
        {asked ? (
          <ApprovalForm
            action={`${taskHref(model.task.id)}/approval`}
            approval={asked}
            external={model.external}
            keep={taskDraft.approval(asked.approval_id)}
            note={
              model.talk?.approval_note?.approval_id === asked.approval_id
                ? model.talk.approval_note.text
                : ''
            }
          />
        ) : (
          <>
            <p data-approval-closed>{APPROVAL_CLOSED}</p>
            <Arrange model={model} open />
          </>
        )}
      </Section>
    )
  }
  const actionable = !isTrialTask(model.task)
  const q = info.question
  return (
    <Section
      title={q ? '等你回答' : (REASON_LABEL[info.reason] ?? '卡住了')}
      {...(actionable ? { id: 'actions' } : {})}
      data-section="blocked"
    >
      {external(
        model.external,
        <div className="flex flex-col gap-2 whitespace-pre-wrap wrap-anywhere">
          <p className={q ? 'font-medium' : undefined}>{q ? q.text : info.message}</p>
          {q ? <p className="text-muted-foreground">{info.message}</p> : null}
          {info.missing ? <p>缺什么：{info.missing}</p> : null}
          {info.tried ? <p>试过什么：{info.tried}</p> : null}
          {q && actionable ? <Options model={model} question={q} /> : null}
        </div>,
      )}
      {actionable ? (
        <div className={formLook} data-section="actions">
          <ReplyForm model={model} />
          {model.submit ? (
            <Section title="或者不等回答，直接交结果" level={3}>
              <SubmitForm task={model.task} form={model.submit} />
            </Section>
          ) : null}
        </div>
      ) : null}
    </Section>
  )
}

// ---------- 换手、取消 ----------

/** 旧领取又来写、被拒收的一行：换手区和领取记录共用同一句。 */
export const RejectedLine: FC<{ r: TaskDeliveryDetail['rejected'][number]; now: number }> = ({
  r,
  now,
}) => (
  <p className="text-destructive" data-rejected={r.claim_id}>
    {r.reason === 'expired' ? '到期后' : '换手后'}，旧的一方又来写了 {r.count}{' '}
    次，都被拒收（最近一次 <Time iso={r.last_at} now={now} />
    ）。它可能还在运行，请检查并关掉它。
  </p>
)

/** 换手的保证与不保证（D11）：只在需要停手确认时显示。 */
const HandoffPromise: FC = () => (
  <div data-handoff-promise>
    <Disclosure summary="换手能保证什么、不能保证什么">
      <ul className="flex list-disc flex-col gap-1 pl-4 text-muted-foreground">
        <li>旧的领取不能再往 Raindown 写任何东西；你确认它停下之后，新接手的人才能写。</li>
        <li>
          旧工具在本机上已经在跑的程序、改过的文件、推过的提交、发出的消息，Raindown
          看不见，也拦不住。
        </li>
        <li>“已停下”是否属实，Raindown 没法核实。</li>
        <li>旧角色如果还能进这个项目，照样能读这张任务。</li>
        <li>同一个角色的另一份凭据，仍有这个角色的权限。</li>
        <li>不同任务之间不互相拦：别的任务也在改同一份内容时，Raindown 不会拦着两边同时改。</li>
      </ul>
    </Disclosure>
  </div>
)

const handoffTitle = (task: TaskView) =>
  task.status !== 'queued' ? '换手' : taskAssignee(task) !== null ? '转给某个角色' : '指给某个角色'

const HandoffForm: FC<{ model: TaskPageModel; h: HandoffModel }> = ({ model, h }) => {
  const { task, now } = model
  const verb = task.status === 'queued' && taskAssignee(task) === null ? '指给' : '转给'
  const reassign = h.modes.includes('reassign') && h.roles.length > 0
  return (
    <div className="flex flex-col gap-3">
      {h.previous?.role ? (
        <p data-previous-call>
          上一位是{h.previous.label}。
          {h.previous.last_used_at ? (
            <>
              它最近一次联系 Raindown：
              <Time iso={h.previous.last_used_at} now={now} />。
            </>
          ) : (
            '还没有它联系 Raindown 的记录。'
          )}
        </p>
      ) : null}
      {h.rejected.map((r) => (
        <RejectedLine key={r.claim_id} r={r} now={now} />
      ))}
      {h.stop_required ? (
        <>
          <p data-stop-hint>
            <strong>换手不会自动停掉正在运行的工具。</strong>
            请先关掉它的会话。
            {h.previous?.role_id ? (
              <>
                不确定它停没停，可以先到
                <TextLink href={roleHref(h.previous.role_id)}>角色页</TextLink>
                撤销它的凭据。
              </>
            ) : null}
          </p>
          <HandoffPromise />
        </>
      ) : null}
      {h.pending_submission_id ? <p>换手会作废当前结果单。</p> : null}
      <form
        method="post"
        action={`${taskHref(task.id)}/handoff`}
        encType="multipart/form-data"
        className={formLook}
        data-form="handoff"
        data-keep={taskDraft.handoff(h)}
      >
        <input type="hidden" name="seen_claim_id" value={h.latest_claim_id ?? ''} />
        {h.pending_submission_id ? (
          <input type="hidden" name="seen_submission_id" value={h.pending_submission_id} />
        ) : null}
        {h.stop_required ? (
          <Checkbox name="stop_confirmed" value="yes" id="f-stop" label="我已确认它停下了" />
        ) : null}
        {reassign ? (
          <Field
            id="f-handoff-to"
            label={`${verb}哪个角色`}
            help="同一个角色开了几个会话时，后领的会接手，先领的那个就要停手；要分开干，请给它们各建一个角色。"
          >
            <Select
              name="to"
              placeholder="请选择角色"
              defaultValue={h.roles.some((r) => r.id === h.to) ? h.to : ''}
              options={h.roles.map((r) => ({
                value: r.id,
                label: `${roleOptionLabel(r, h.roles)}${r.id === h.previous?.role_id ? '（上一位）' : ''}`,
              }))}
            />
          </Field>
        ) : h.modes.includes('reassign') ? (
          h.roles_unread ? null : (
            <p className="text-muted-foreground">
              还没有能进这个项目的角色，可以先在
              <TextLink href="/ui/roles">bot 和角色</TextLink>
              页给某个角色加上这个项目。
            </p>
          )
        ) : null}
        {h.roles_unread && h.modes.includes('reassign') ? <RolesUnread /> : null}
        <Field
          id="f-handoff-note"
          label="留言（可不填）"
          help="接手的一方能看到。"
          limit={HANDOFF_NOTE_MAX}
        >
          <Textarea name="note" rows={2} defaultValue={textareaValue(h.note)} />
        </Field>
        <div className="flex flex-wrap gap-2">
          {h.modes.includes('takeover') ? (
            <Button name="mode" value="takeover">
              我来接管
            </Button>
          ) : null}
          {reassign ? (
            <Button name="mode" value="reassign">
              {verb}所选角色
            </Button>
          ) : null}
          {h.modes.includes('release') ? (
            <Button name="mode" value="release">
              放回待领
            </Button>
          ) : null}
        </div>
      </form>
    </div>
  )
}

/** 换人做、取消。`open`：现在就等你安排，直接摊开；其余时候换手收起来。 */
export const Arrange: FC<{ model: TaskPageModel; open?: boolean }> = ({ model, open = false }) => {
  const { task, handoff } = model
  if (isTerminalStatus(task.status) || isTrialTask(task)) return null
  if (onRunPage(task)) return <RunPageNote run={model.run} />
  const title = handoffTitle(task)
  // 换手没成功时，填的东西和出错原因要看得见。
  const failed = handoff !== null && (handoff.note !== '' || handoff.to !== '')
  return (
    <div className="flex flex-col gap-4" data-section="arrange">
      {handoff ? (
        <div id="handoff" data-section="handoff">
          {open ? (
            <Section title={title} level={3}>
              <HandoffForm model={model} h={handoff} />
            </Section>
          ) : (
            <Disclosure
              summary={title}
              open={failed || handoff.rejected.length > 0 || model.holder_ineligible !== null}
            >
              <HandoffForm model={model} h={handoff} />
            </Disclosure>
          )}
        </div>
      ) : null}
      <div data-cancel-scope>
        <AlertDialog
          trigger="取消任务"
          title="取消这张任务？"
          description="取消后任务就结束了，不能恢复。Raindown 不会停掉正在运行的工具；停手确认只管这一张任务，之后如果另建任务去改同一份内容，不会拦着两边同时改。"
          confirm="取消这张任务"
          action={`${taskHref(task.id)}/cancel`}
        />
      </div>
    </div>
  )
}

// ---------- 还没人做、没做成、交结果 ----------

/**
 * 通知后没人来领（D13）：任务仍在待领，指给的角色之后来领照样能领；使用者可以转给别人、自己领或取消。
 * 角色已删除时角色页打不开，不给它的链接。
 */
const PickupOverdue: FC<{ model: TaskPageModel }> = ({ model }) => {
  const o = model.overdue
  if (!o) return null
  const who = nameOf(`role:${o.role}`, model.names)
  return (
    <>
      <p>
        这张任务{o.role_exists ? '' : '原来'}指给了 {who}，从 <AbsoluteTime iso={o.queued_at} />{' '}
        进入待领时起，已经等了至少 {o.pickup_minutes} 分钟，一直没人来领。
        {o.role_exists
          ? `任务仍在待领；${who} 只要配置正常、凭据有效、还能进这个项目，之后来领照样能领。`
          : '这个角色已经删除，不会再来领了，别的角色也领不到。'}
      </p>
      <p>
        {onRunPage(model.task) ? null : '请把它转给别的角色，或者自己领取；不需要了也可以取消。'}
        {o.role_exists ? (
          <>
            想调整它怎么收通知、等多久，去{' '}
            <TextLink href={`${roleHref(o.role)}#wake`}>{who} 的角色页</TextLink>。
          </>
        ) : null}
      </p>
    </>
  )
}

/** 待领：自己领，或指给某个角色。 */
export const Unclaimed: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task, overdue } = model
  const assigned = taskAssignee(task) !== null
  return (
    <Section
      title={overdue ? '通知后没人来领，等你安排' : assigned ? '等它来领' : '谁来做'}
      id="actions"
      data-section={overdue ? 'pickup-overdue' : 'actions'}
    >
      <PickupOverdue model={model} />
      {onRunPage(task) || model.review_task?.norms ? null : (
        <ActionButton
          task={task}
          action="claim"
          variant={assigned && !overdue ? 'outline' : 'primary'}
        >
          由我本人领取
        </ActionButton>
      )}
      <Arrange model={model} open={overdue !== null || !assigned} />
    </Section>
  )
}

/** 角色自己报了失败。 */
export const Retry: FC<{ model: TaskPageModel }> = ({ model }) =>
  onRunPage(model.task) ? (
    <Section title="没做成" id="actions" data-section="actions">
      <RunPageNote run={model.run} />
    </Section>
  ) : model.review_task?.norms ? (
    <Section title="没核成" id="actions" data-section="actions">
      <p data-no-retry>
        这张不能重试，要不要通过由你在
        <TextLink href={taskHref(model.review_task.task)}>原任务</TextLink>里定。
      </p>
    </Section>
  ) : (
    <Section title="重试" id="actions" data-section="actions">
      <p data-retry-note>
        它自己报了失败，通常表示它已经停下；但它如果其实还在运行，重试后可能和新的处理方同时改同一份内容。
      </p>
      <ActionButton task={model.task} action="retry" variant="primary">
        重试（放回待领）
      </ActionButton>
    </Section>
  )

/** 本人领着、正在做。 */
export const Submit: FC<{ model: TaskPageModel; form: SubmitFormModel }> = ({ model, form }) => (
  <Section title="交结果" id="actions" data-section="actions">
    <SubmitForm task={model.task} form={form} />
  </Section>
)

// ---------- 已经完成、还能退回的 ----------

const ReturnForm: FC<{ model: TaskPageModel; submissionId: string; withdraw?: boolean }> = ({
  model,
  submissionId,
  withdraw = false,
}) => {
  const draft = model.decision?.kind === 'return' ? model.decision : null
  const what = withdraw ? '撤回' : '退回'
  return (
    <Disclosure summary={withdraw ? '撤回签收' : '退回这个结果'} open={draft !== null}>
      <form
        method="post"
        action={`${taskHref(model.task.id)}/return`}
        encType="multipart/form-data"
        className={formLook}
        data-form="return"
        data-keep={taskDraft.decision(submissionId)}
      >
        <input type="hidden" name="_submission" value={submissionId} />
        <Field
          id="f-reason"
          label={`${what}原因（必填）`}
          limit={DECISION_TEXT_MAX}
          error={draft?.problem}
          required
        >
          <Textarea name="_note" defaultValue={textareaValue(draft?.text ?? '')} />
        </Field>
        <Button variant="danger" className="self-start">
          {withdraw ? '撤回签收' : '退回'}
        </Button>
      </form>
    </Disclosure>
  )
}

const nextHolder = (by: string) =>
  by === USER_ACTOR ? '由你接着做或转给某个角色' : '原角色还能接就指给它，否则由你重新安排'

/** 在平台上签收的任务（add-platform-signoff D8）：在哪、什么时候签的；不是本人的意思可以撤回。 */
export const PlatformAccepted: FC<{ model: TaskPageModel }> = ({ model }) => {
  const sub = model.submissions.find((s) => s.submission_id === model.withdrawable)
  const answer = sub?.decision?.platform_answer
  if (!sub || !answer) return null
  return (
    <Section title={`已在 ${answer.platform} 上签收`} data-section="actions">
      <p data-platform-accepted>
        <AbsoluteTime iso={answer.answered_at} />
        ，你在 {answer.platform} 上同意了，任务已经完成，不用再做什么。
      </p>
      <p data-withdraw-note className="text-muted-foreground">
        如果不是你的意思，可以撤回。撤回后任务回到待领，{nextHolder(sub.submitted_by)}。
        {WITHDRAW_LIMITS_TEXT}
      </p>
      <ReturnForm model={model} submissionId={sub.submission_id} withdraw />
    </Section>
  )
}

/** 自动完成的任务（add-auto-accept D4、D5）：通过了哪几项；不对就写原因退回。 */
export const AutoAccepted: FC<{ model: TaskPageModel }> = ({ model }) => {
  const sub = model.submissions.find((s) => s.submission_id === model.auto_accepted)
  if (!sub) return null
  // 同一段里不能只写"自动检查"：读的人分不出它和必填项有什么不同。
  const probe = CHECKERS.hub_probe.label
  const passed = passedCheckLabels(sub.checks).map((l) => (l === probe ? '数据源地址检查' : l))
  const norms = model.knowledge?.state === 'ok' ? model.knowledge.norms : []
  const unchecked = norms.filter(notChecked).length
  const reminds = norms.filter(onlyReminds).length
  return (
    <Section title="自动完成" data-section="actions">
      <p data-auto-accepted>没有经过你确认。通过的检查：{passed.join('、')}。</p>
      {unchecked + reminds > 0 ? (
        <p data-norms-unchecked>
          {unchecked > 0
            ? `有 ${unchecked} 条规范没核过${reminds > 0 ? `，另有 ${reminds} 条只作提醒，没有核对` : ''}`
            : `有 ${reminds} 条规范只作提醒，没有核对`}
          ，具体见<TextLink href="#knowledge">按哪几页做</TextLink>。
        </p>
      ) : null}
      {onRunPage(model.task) ? (
        <RunPageNote run={model.run} when="发现不对" />
      ) : (
        <>
          <p data-return-note className="text-muted-foreground">
            发现不对可以退回，任务会回到待领，{nextHolder(sub.submitted_by)}
            。已经写进知识库的内容不会撤回，接着做的其他任务也不会停，需要你另外处理。
          </p>
          <ReturnForm model={model} submissionId={sub.submission_id} />
        </>
      )}
    </Section>
  )
}
