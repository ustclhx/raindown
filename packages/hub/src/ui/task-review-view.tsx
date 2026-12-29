import {
  agreedOnPlatform,
  CHECKERS,
  type CheckResult,
  DECISION_TEXT_MAX,
  KNOWLEDGE_PROBLEM_TEXT,
  NORM_RETURNS_MAX,
  type NormalizedField,
  PLATFORM_SIGN_OFF_TEXT,
  type PlatformSignOffStatus,
  platformSignOffProblem,
  type SubmissionKnowledge,
  type SubmissionView,
  showsLastRead,
  signOffText,
} from '@raindown/core'
import {
  Button,
  Card,
  CardContent,
  Checkbox,
  LinkIcon,
  Section,
  SignOffBar,
  type Status,
  StatusIcon,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { fieldText, fieldValue } from './flow-words.ts'
import { kbEntryHref, NORMS_HREF } from './page.tsx'
import { textareaValue } from './render.ts'
import { Concerns } from './task-actions-view.tsx'
import { type NormOutcome, needsLook } from './task-knowledge.ts'
import { NormVerdict, onRunPage, Pinned, taskDraft } from './task-parts.tsx'
import { EVIDENCE_KIND_LABEL, external, LastRead, taskHref } from './task-shared.tsx'
import type { EvidenceModel, TaskPageModel } from './task-views.tsx'
import { webWording } from './wording.tsx'

/**
 * 一份结果单交了什么、检查得怎么样，和签收条（redesign-web-ui D5、D6）。任务页和看板的清单共用：
 * `TaskReview` 放正文里，`TaskSignOff` 放 `PageBody` 的 `footer`。文字在路由里已经遮蔽过。
 */

/** 用到的几项；任务页的 `TaskPageModel` 直接能传。 */
export type TaskReviewModel = Pick<
  TaskPageModel,
  | 'task'
  | 'stage'
  | 'stage_note'
  | 'settling'
  | 'submissions'
  | 'pending'
  | 'evidence'
  | 'external'
  | 'knowledge'
  | 'why'
  | 'entry_titles'
  | 'reviews'
  | 'review_task'
  | 'sign_off'
  | 'decision'
  | 'talk'
  | 'names'
>

/** 当前待签收的那份；没有时是最近一份，一份都没交过为 undefined。 */
export const currentSubmission = (
  model: Pick<TaskReviewModel, 'submissions' | 'pending'>,
): SubmissionView | undefined =>
  model.submissions.find((s) => s.submission_id === model.pending) ?? model.submissions.at(-1)

/** 交了就自动结束的（试单、自动开的审查、规范复核）：没有人要签收。 */
const selfClosing = ({ task, review_task }: TaskReviewModel) =>
  review_task !== null || task.contract.trial !== undefined

const isWebLink = (ref: string) => /^https?:$/.test(URL.parse(ref)?.protocol ?? '')

const FieldValue: FC<{ field: NormalizedField; plain: boolean }> = ({ field, plain }) => {
  switch (field.type) {
    case 'text':
      return <p className="whitespace-pre-wrap">{field.text}</p>
    case 'doc':
      return <p className="whitespace-pre-wrap">{field.doc}</p>
    case 'choice':
      return field.choice
    case 'number':
      return String(field.number)
    case 'evidence':
      return (
        <ul className="flex flex-col gap-1">
          {field.refs.map((r) => (
            <li key={`${r.kind}:${r.ref}`} className="flex items-start gap-1.5 touch:items-center">
              {r.kind === 'url' && isWebLink(r.ref) && !plain ? (
                <>
                  <LinkIcon className="mt-0.5 text-icon touch:mt-0" />
                  <a
                    href={r.ref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-w-0 rounded-tag underline focus-ring touch:flex touch:min-h-touch touch:items-center"
                  >
                    {r.ref}
                  </a>
                </>
              ) : (
                <span className="min-w-0">
                  {EVIDENCE_KIND_LABEL[r.kind]}：{r.ref}
                </span>
              )}
            </li>
          ))}
        </ul>
      )
  }
}

/** 知识条目：有标题的链过去；已经不在的只写标识。 */
const EntryName: FC<{ id: string; titles: ReadonlyMap<string, string> }> = ({ id, titles }) => {
  const title = titles.get(id)
  return title === undefined ? id : <TextLink href={kbEntryHref(id)}>{title}</TextLink>
}

/** 交的人说用到了哪几条知识、里面有什么问题。 */
const KnowledgeUsed: FC<{ k: SubmissionKnowledge; titles: ReadonlyMap<string, string> }> = ({
  k,
  titles,
}) => (
  <>
    {k.used ? (
      <div className="flex flex-col gap-0.5" data-knowledge="used">
        <dt className="text-note text-muted-foreground">用到的知识</dt>
        <dd>
          <ul className="flex flex-col gap-1">
            {k.used.map((id) => (
              <li key={id}>
                <EntryName id={id} titles={titles} />
              </li>
            ))}
          </ul>
        </dd>
      </div>
    ) : null}
    {k.problems ? (
      <div className="flex flex-col gap-0.5" data-knowledge="problems">
        <dt className="text-note text-muted-foreground">知识里的问题</dt>
        <dd>
          <ul className="flex flex-col gap-1">
            {k.problems.map((p) => (
              <li key={JSON.stringify(p)} className="whitespace-pre-wrap">
                {p.kind === 'missing' ? null : (
                  <>
                    <EntryName id={p.id} titles={titles} />{' '}
                  </>
                )}
                {KNOWLEDGE_PROBLEM_TEXT[p.kind]}：{p.note}
              </li>
            ))}
          </ul>
        </dd>
      </div>
    ) : null}
  </>
)

/** 交了什么：结论和各项内容。来自外部的折起来，里面的网址不做成链接。 */
export const Delivered: FC<{ model: TaskReviewModel; sub: SubmissionView }> = ({ model, sub }) => {
  const labels = new Map(model.task.deliverable?.spec.fields.map((f) => [f.name, f.label]))
  // 工作流里的一步：每项的名字和选的结论，和运行页叫得一样。
  const inRun = onRunPage(model.task)
  const labelOf = (name: string) => {
    const label = labels.get(name) ?? name
    return inRun ? fieldText(label) : label
  }
  return external(
    model.external,
    <Card>
      <CardContent className="flex flex-col gap-3 wrap-anywhere">
        <p className="whitespace-pre-wrap">{sub.summary}</p>
        {sub.fields.length > 0 || sub.knowledge ? (
          <dl className="flex flex-col gap-3">
            {sub.fields.map((f) => (
              <div key={f.name} className="flex flex-col gap-0.5">
                <dt className="text-note text-muted-foreground">{labelOf(f.name)}</dt>
                <dd>
                  {inRun && f.type === 'choice' ? (
                    fieldValue(f.name, f.choice)
                  ) : (
                    <FieldValue field={f} plain={model.external} />
                  )}
                </dd>
              </div>
            ))}
            {sub.knowledge ? <KnowledgeUsed k={sub.knowledge} titles={model.entry_titles} /> : null}
          </dl>
        ) : null}
      </CardContent>
    </Card>,
  )
}

const CheckRow: FC<{
  status: Status
  children: ReactNode
  data: Record<`data-${string}`, string | number>
}> = ({ status, children, data }) => (
  <li className="flex items-start gap-2" {...data}>
    <StatusIcon status={status} className="mt-0.5" />
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 wrap-anywhere">
      {children}
    </div>
  </li>
)

const checkText = (r: CheckResult): string => {
  if (r.outcome === 'needs_human') return `要你确认：${r.prompt}`
  if (r.outcome === 'pending') return '自动检查：已安排'
  if (r.checker === 'required_fields' && r.outcome === 'pass') return '必填的都交了'
  const label =
    r.checker === 'hub_probe'
      ? '自动检查'
      : Object.hasOwn(CHECKERS, r.checker)
        ? CHECKERS[r.checker as keyof typeof CHECKERS].label
        : r.checker
  return r.outcome === 'pass'
    ? `${label}：通过`
    : `${label}：没通过（${r.problems.map((p) => p.message).join('；')}）`
}
const CHECK_STATUS: Record<CheckResult['outcome'], Status> = {
  pass: 'passed',
  fail: 'not_passed',
  needs_human: 'waiting',
  pending: 'pending',
}
const EVIDENCE_STATUS: Record<EvidenceModel['outcome'], Status> = {
  pass: 'passed',
  fail: 'not_passed',
  unknown: 'unchecked',
  pending: 'pending',
}

const NORM_STATUS: Partial<Record<string, Status>> = {
  met: 'passed',
  unmet: 'not_passed',
  pending: 'pending',
}
const normStatus = (o: NormOutcome | null): Status =>
  o?.kind === 'remind'
    ? 'only_reminds'
    : ((o?.kind === 'review' ? NORM_STATUS[o.state] : undefined) ?? 'unchecked')

const HELD_TEXT = {
  unchecked: '有规范没核过，要你看一下。',
  unmet: `规范没做到，已经自动退回改过 ${NORM_RETURNS_MAX} 次，这次由你决定。`,
} as const

/** 为什么要你看；不用你看的写明不用管。已经在平台上同意了的，只说到哪一步了。 */
const WhyYou: FC<{ model: TaskReviewModel; evidence: EvidenceModel | null }> = ({
  model,
  evidence,
}) => {
  const reason = model.why
  const signs = reason === null ? '' : `${webWording(signOffText(reason))}。`
  const { outcome, held = null } = model.settling ?? {}
  if (outcome === 'review')
    return (
      <p data-why="review">
        现在不用操作：{model.stage_note}，核完再看下一步。{signs === '' ? '' : `核完以后${signs}`}
        你也可以不等，现在就签收或退回。
      </p>
    )
  return (
    <p data-why={held ?? reason ?? (model.stage === 'working' ? 'waiting' : 'check')}>
      {held !== null
        ? `${HELD_TEXT[held]}${signs}`
        : reason !== null
          ? signs
          : model.stage === 'working'
            ? '现在不用操作：检查通过就自动完成，没通过或没测成再找你。'
            : `自动检查${evidence?.text ?? '没有全部通过'}，所以没有自动完成，要你看一下。`}
    </p>
  )
}

/** 平台那边到哪一步了。 */
const OnPlatform: FC<{ status: PlatformSignOffStatus }> = ({ status: s }) => {
  const problem = platformSignOffProblem(s)
  return (
    <p data-platform-sign-off={s.state} data-agreed={agreedOnPlatform(s)}>
      {PLATFORM_SIGN_OFF_TEXT[s.state].full(s.platform)}
      {showsLastRead(s) ? (
        <>
          <LastRead status={s} />。
        </>
      ) : null}
      {problem === null ? null : <span data-platform-problem>{problem}。之后会自动再读。</span>}
    </p>
  )
}

/** 检查的结果；待签收的那份另有没核过的规范，和为什么要你看。 */
export const Checks: FC<{
  model: TaskReviewModel
  sub: SubmissionView
  fields?: Record<string, string>
}> = ({ model, sub, fields = {} }) => {
  const evidence = model.evidence?.submission_id === sub.submission_id ? model.evidence : null
  const pending = model.pending === sub.submission_id && !selfClosing(model)
  const norms =
    pending && model.knowledge?.state === 'ok' ? model.knowledge.norms.filter(needsLook) : []
  const k = pending ? model.knowledge : null
  // 以前的一份：当时核出来的结论跟着它自己。
  const then =
    model.knowledge?.state === 'ok'
      ? (model.knowledge.earlier.find((e) => e.submission_id === sub.submission_id)?.norms ?? [])
      : []
  const warnings =
    k?.state === 'unavailable'
      ? [
          {
            key: 'unavailable',
            text: '建任务时读不到知识库，这张任务没带规范，请自己多核对',
          },
        ]
      : k?.state === 'ok'
        ? [
            ...k.broken.map((b) => ({
              key: b.id,
              text: (
                <>
                  规范 <TextLink href={kbEntryHref(b.id)}>{b.title ?? b.id}</TextLink>{' '}
                  没带进这张任务，做的人没看到：{b.problem}
                </>
              ),
            })),
            ...(k.omitted > 0
              ? [
                  {
                    key: 'omitted',
                    text: (
                      <>
                        有 {k.omitted} 条<TextLink href={NORMS_HREF}>规范</TextLink>
                        太长，没放进这张任务，做的人没看到，请自己多核对
                      </>
                    ),
                  },
                ]
              : []),
          ]
        : []
  const checks = (sub.checks ?? [])
    .filter((r) => !selfClosing(model) || r.outcome !== 'needs_human')
    // 自动检查已有最新状态（单独一行）时，不再写"已安排"。
    .filter((r) => evidence === null || r.outcome !== 'pending')
  const reviewing =
    pending &&
    model.reviews
      ?.find((r) => r.submission_id === sub.submission_id)
      ?.lines.some((l) => l.kind === 'waiting')
  return (
    <>
      {checks.length + norms.length + then.length > 0 ||
      evidence !== null ||
      reviewing ||
      warnings.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {checks.map((r) => (
            <CheckRow
              key={r.index}
              status={CHECK_STATUS[r.outcome]}
              data={{ 'data-check': r.checker, 'data-outcome': r.outcome }}
            >
              {checkText(r)}
            </CheckRow>
          ))}
          {evidence ? (
            <CheckRow
              status={EVIDENCE_STATUS[evidence.outcome]}
              data={{
                'data-evidence': evidence.outcome,
                'data-evidence-attempt': evidence.attempt,
              }}
            >
              自动检查：{evidence.text}（第 {evidence.attempt} 次）
              {pending ? (
                <form
                  method="post"
                  action={`${taskHref(model.task.id)}/evidence`}
                  encType="multipart/form-data"
                  data-form="evidence"
                >
                  {Object.entries(fields).map(([name, value]) => (
                    <input key={name} type="hidden" name={name} value={value} />
                  ))}
                  <Button size="sm">再查一次</Button>
                </form>
              ) : null}
            </CheckRow>
          ) : null}
          {norms.map((n) => (
            <CheckRow key={n.id} status={normStatus(n.outcome)} data={{ 'data-norm': n.id }}>
              <div className="flex min-w-0 flex-col gap-0.5">
                <p>
                  规范：
                  <Pinned id={n.id} label={n.title ?? n.id} now={n.now} />
                </p>
                <p className="whitespace-pre-wrap">{n.text}</p>
                {n.outcome ? <NormVerdict outcome={n.outcome} names={model.names} /> : null}
              </div>
            </CheckRow>
          ))}
          {then.map((n) => (
            <CheckRow key={n.id} status={normStatus(n.outcome)} data={{ 'data-norm': n.id }}>
              <div className="flex min-w-0 flex-col gap-0.5">
                <p>
                  规范：
                  <Pinned id={n.id} label={n.title ?? n.id} now={n.now} />
                </p>
                {n.outcome ? <NormVerdict outcome={n.outcome} names={model.names} /> : null}
              </div>
            </CheckRow>
          ))}
          {warnings.map(({ key, text }) => (
            <CheckRow
              key={key}
              status="waiting"
              data={{ 'data-knowledge-warning': k?.state ?? '' }}
            >
              {text}
            </CheckRow>
          ))}
          {reviewing ? (
            <CheckRow status="pending" data={{ 'data-review-pending': '' }}>
              审查还没交，你可以现在签收
            </CheckRow>
          ) : null}
        </ul>
      ) : null}
      {pending ? (
        <div className="flex flex-col gap-1 text-note wrap-anywhere text-muted-foreground">
          {model.sign_off && agreedOnPlatform(model.sign_off) ? null : (
            <WhyYou model={model} evidence={evidence} />
          )}
          {model.sign_off ? <OnPlatform status={model.sign_off} /> : null}
        </div>
      ) : null}
    </>
  )
}

/**
 * 一份结果单的"交了什么"和"检查"两块；没有检查结果时没有后一块。要你看是因为重要动作的，最上面先写明。`level` 按它在页面里的层次写，
 * `fields` 是"再查一次"另外带上的隐藏字段。
 */
export const TaskReview: FC<{
  model: TaskReviewModel
  sub: SubmissionView
  level?: 2 | 3
  fields?: Record<string, string>
}> = ({ model, sub, level = 2, fields }) => (
  <>
    {model.talk && model.pending === sub.submission_id ? (
      <Concerns list={model.talk.concerns} external={model.external} />
    ) : null}
    <Section
      title="交了什么"
      level={level}
      data-submission-id={sub.submission_id}
      data-state={sub.state}
    >
      <Delivered model={model} sub={sub} />
    </Section>
    {sub.checks?.length || model.pending === sub.submission_id ? (
      <Section title="检查" level={level} data-section="checks">
        <Checks model={model} sub={sub} {...(fields ? { fields } : {})} />
      </Section>
    ) : null}
  </>
)

/**
 * 签收条；没有要签收的为 null。签收和退回是同一个表单，备注框里的字签收时是备注、退回时是原因。
 * `fields` 是另外随表单带上的隐藏字段。
 */
export function taskSignOff(
  model: TaskReviewModel,
  fields: Record<string, string> = {},
): ReactNode {
  if (model.pending === null || selfClosing(model) || onRunPage(model.task)) return null
  const draft = model.decision?.submission_id === model.pending ? model.decision : null
  const evidence = model.evidence?.submission_id === model.pending ? model.evidence : null
  // 自动检查不是"通过"时，签收要另外勾选确认，并带上页面所见的第几次和状态。
  const unverified = evidence && evidence.outcome !== 'pass' ? evidence : null
  const href = taskHref(model.task.id)
  return (
    <SignOffBar
      action={`${href}/accept`}
      returnAction={`${href}/return`}
      fields={{
        _submission: model.pending,
        ...(unverified
          ? {
              _evidence_attempt: String(unverified.attempt),
              _evidence_outcome: unverified.outcome,
            }
          : {}),
        ...fields,
      }}
      keep={taskDraft.decision(model.pending)}
      note={{
        limit: DECISION_TEXT_MAX,
        defaultValue: textareaValue(draft?.text ?? ''),
        error: draft?.problem,
      }}
    >
      {unverified ? (
        <Checkbox
          name="_evidence_ack"
          value="yes"
          label={`自动检查结果是${unverified.text}，我仍然签收`}
          help="签收后任务就会完成，之后即使没通过也不会自动重开。"
        />
      ) : null}
    </SignOffBar>
  )
}
