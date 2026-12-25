import {
  CHECKERS,
  DECISION_TEXT_MAX,
  type DeliverableFieldSpec,
  HANDOFF_NOTE_MAX,
  isTerminalStatus,
  passedCheckLabels,
  type ReportQuestion,
  type TaskDeliveryDetail,
  type TaskView,
  taskAssignee,
  USER_ACTOR,
  WITHDRAW_LIMITS_TEXT,
} from '@raindown/core'
import {
  AlertDialog,
  Button,
  type ButtonVariant,
  Checkbox,
  cn,
  Disclosure,
  Field,
  Input,
  RadioGroup,
  Section,
  Select,
  Textarea,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { FIELD_PREFIX } from './forms.ts'
import { AbsoluteTime, REASON_LABEL, Time } from './page.tsx'
import { textareaValue } from './render.ts'
import {
  expiredBlock,
  fieldError,
  isTrialTask,
  mutedNote,
  nameOf,
  Output,
  RolesUnread,
  requiredFieldNames,
  roleHref,
  roleOptionLabel,
} from './task-parts.tsx'
import { external, Problems, taskHref } from './task-shared.tsx'
import type { HandoffModel, SubmitFormModel, TaskPageModel } from './task-views.tsx'

/**
 * 任务页上要本人做的事（redesign-web-ui D6）：回答、批准、领取、交结果、退回、重试、换手、取消。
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

const ReplyForm: FC<{ model: TaskPageModel; second?: boolean }> = ({ model, second = false }) => {
  // 等批准时，文字回复等于不批准。
  const approval = model.managed?.approval ?? false
  const choices = (model.blocked?.question?.options.length ?? 0) > 0
  return (
    <form
      method="post"
      action={`${taskHref(model.task.id)}/reply`}
      encType="multipart/form-data"
      className={formLook}
      data-form="reply"
    >
      <input type="hidden" name="_block" value={model.blocked?.seq} />
      <Field
        id="f-reply"
        label={
          approval
            ? '或者不批准，告诉它该怎么做'
            : choices
              ? '或者写别的回答'
              : second
                ? '或者写几句，让它带着你的话接着做'
                : '你的回复'
        }
      >
        <Textarea name="_text" maxLength={16384} defaultValue={textareaValue(model.reply_draft)} />
      </Field>
      <Button
        variant={approval || second || choices ? 'outline' : 'primary'}
        className="self-start"
      >
        {approval ? '不批准并发送' : '发送回复'}
      </Button>
    </form>
  )
}

const RETRY_FIRST: ReadonlySet<string> = new Set(['crashed', 'node_lost', 'workdir_missing'])

/** 托管任务卡住时能做的：批准或驳回、重试、回复。 */
const ManagedActions: FC<{ model: TaskPageModel; seq: number }> = ({ model, seq }) => {
  const m = model.managed
  if (!m) return null
  // 工具已经不在了：先给重试，回复放后面，免得以为非得写点什么才能继续。
  const retryFirst = m.retry && RETRY_FIRST.has(model.blocked?.reason ?? '')
  const reply = (kind: 'approve' | 'deny', variant: ButtonVariant, text: string) => (
    <ActionButton
      task={model.task}
      action="reply"
      form={kind}
      variant={variant}
      fields={{ _block: seq }}
      name="_kind"
      value={kind}
    >
      {text}
    </ActionButton>
  )
  const retry = m.retry ? (
    <ActionButton
      task={model.task}
      action="retry"
      variant={retryFirst ? 'primary' : 'outline'}
      fields={{ _block: seq }}
    >
      重试（重新做一次）
    </ActionButton>
  ) : null
  return (
    <>
      {m.approval ? (
        <div className="flex flex-wrap gap-2">
          {reply('approve', 'primary', '批准')}
          {reply('deny', 'outline', '驳回')}
        </div>
      ) : null}
      {retryFirst ? retry : null}
      <ReplyForm model={model} second={retryFirst} />
      {retryFirst ? null : retry}
    </>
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
          之前没有交结果。请接管、转给别的角色或放回待领，也可以取消这张任务。
        </p>
        <Arrange model={model} open />
      </Section>
    )
  }
  const managed = model.task.contract.kind === 'managed'
  const actionable = managed ? model.managed !== null : !isTrialTask(model.task)
  // 原来的请求和你的回复都在"经过"里，这里只写现在到哪一步。
  if (!actionable && managed) {
    const cancelling = model.task.cancel_requested
    return (
      <Section
        title={cancelling ? '正在取消' : '已经回复'}
        data-section="blocked"
        data-progress={cancelling ? 'cancelling' : 'replied'}
      >
        <p>
          {cancelling
            ? '你已经要求取消，等它停下就结束，现在不用操作。'
            : '你的回复正在送过去，它收到后会接着做，现在不用操作。'}
        </p>
      </Section>
    )
  }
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
          {info.tail.length > 0 ? <Output text={info.tail.join('\n')} /> : null}
          {q && actionable ? <Options model={model} question={q} /> : null}
        </div>,
      )}
      {actionable ? (
        <div className={formLook} data-section="actions">
          {managed ? (
            <ManagedActions model={model} seq={info.seq} />
          ) : (
            <>
              <ReplyForm model={model} />
              {model.submit ? (
                <Section title="或者不等回答，直接交结果" level={3}>
                  <SubmitForm task={model.task} form={model.submit} />
                </Section>
              ) : null}
            </>
          )}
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
            help="同一个角色接了几个工具时，它们共用这次领取；要隔开，请给它们各建一个角色。"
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
              <TextLink href="/ui/roles">角色页</TextLink>
              给某个角色加上这个项目。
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
  if (task.contract.kind !== 'delivery' || isTerminalStatus(task.status) || isTrialTask(task))
    return null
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
        请把它转给别的角色，或者自己领取；不需要了也可以取消。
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
      <ActionButton
        task={task}
        action="claim"
        variant={assigned && !overdue ? 'outline' : 'primary'}
      >
        由我本人领取
      </ActionButton>
      <Arrange model={model} open={overdue !== null || !assigned} />
    </Section>
  )
}

/** 角色自己报了失败。 */
export const Retry: FC<{ model: TaskPageModel }> = ({ model }) => (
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
  const unchecked =
    model.knowledge?.state === 'ok'
      ? model.knowledge.norms.filter((n) => n.checked_by === null).length
      : 0
  return (
    <Section title="自动完成" data-section="actions">
      <p data-auto-accepted>没有经过你确认。通过的检查：{passed.join('、')}。</p>
      {unchecked > 0 ? (
        <p data-norms-unchecked>
          任务带的规范里有 {unchecked}{' '}
          条要人核对，自动完成时没有人核对过，具体见下面的“规范与技能”。
        </p>
      ) : null}
      <p data-return-note className="text-muted-foreground">
        发现不对可以退回，任务会回到待领，{nextHolder(sub.submitted_by)}
        。已经写进知识库的内容不会撤回，接着做的其他任务也不会停，需要你另外处理。
      </p>
      <ReturnForm model={model} submissionId={sub.submission_id} />
    </Section>
  )
}
