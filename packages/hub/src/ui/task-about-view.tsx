import {
  AUTO_ACCEPTED_TEXT,
  CHECKERS,
  type ClaimEndReason,
  type DeliverableSpec,
  expectsOwner,
  isTerminalStatus,
  NO_SIGN_OFF_TEXT,
  OBSERVATION_MEASURE_HINT,
  observationWords,
  SELF_CLOSING_TEXT,
  type SubmissionView,
  signOffText,
  taskAssignee,
} from '@raindown/core'
import { Badge, Disclosure, KeyValue, type KeyValueProps, Section, TextLink } from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { fieldText } from './flow-words.ts'
import { OUTCOMES_DOC } from './outcome-views.tsx'
import { AbsoluteTime, chatHref, kbEntryHref, NORMS_HREF, Time } from './page.tsx'
import { RejectedLine } from './task-actions-view.tsx'
import type { PinNow, TaskKnowledgeView, TaskPageView } from './task-knowledge.ts'
import {
  mutedNote,
  NormVerdict,
  nameOf,
  OnPlatform,
  onRunPage,
  Pinned,
  requiredFieldNames,
  selfClosing,
  submissionState,
} from './task-parts.tsx'
import { Checks, Delivered } from './task-review-view.tsx'
import { confirmationLabel, ENTRY_OWN_TEXT, isEntryOwn, type RoleNames } from './task-shared.tsx'
import type { ContextRef, TaskPageModel } from './task-views.tsx'
import { webWording } from './wording.tsx'

/** 任务页下半部分（redesign-web-ui D6）：目标与约定、经过和以前的结果、编号。只读，没有操作。 */

// ---------- 目标与约定 ----------

/** 约定里一条检查在页面上的整句说明：什么时候查、查什么。 */
const checkSentence = (ch: DeliverableSpec['checks'][number]): string => {
  const known = Object.hasOwn(CHECKERS, ch.checker)
    ? CHECKERS[ch.checker as keyof typeof CHECKERS]
    : null
  const prompt = typeof ch.params.prompt === 'string' ? ch.params.prompt : ''
  if (ch.checker === 'hub_probe') return `提交后：自动检查数据源 ${ch.params.source} 登记的地址`
  if (ch.checker === 'human_confirm') return `签收时：要本人${prompt}`
  return `${known?.phase === 'review' ? '签收时' : '交的时候'}：${known?.label ?? ch.checker}`
}

const List: FC<{ children: ReactNode }> = ({ children }) => (
  <ul className="flex list-disc flex-col gap-1 pl-4">{children}</ul>
)

/** `inRun`：工作流里的一步。每项怎么填是写给 bot 的，这里不写；名字和运行页叫得一样。 */
const Spec: FC<{ spec: DeliverableSpec; selfClosing: boolean; inRun: boolean }> = ({
  spec,
  selfClosing: auto,
  inRun,
}) => {
  const required = requiredFieldNames(spec)
  // 必填的已经写在每一项后面。
  const checks = spec.checks.filter(
    (ch) => ch.checker !== 'required_fields' && (!auto || ch.checker !== 'human_confirm'),
  )
  return (
    <div className="flex flex-col gap-2" data-section="deliverable">
      <p className="font-medium">{spec.title}</p>
      {spec.description ? <p>{spec.description}</p> : null}
      <List>
        {spec.fields.map((f) => (
          <li key={f.name} data-spec-field={f.name}>
            {inRun ? fieldText(f.label) : f.label}
            {required.has(f.name) ? '（必填）' : ''}
            {f.help && !inRun ? <span className="text-muted-foreground">：{f.help}</span> : null}
          </li>
        ))}
      </List>
      {checks.length > 0 ? (
        <List>
          {checks.map((ch, i) => (
            <li key={i}>{checkSentence(ch)}</li>
          ))}
        </List>
      ) : null}
      {spec.observation ? (
        <p data-observation={String(spec.observation.days)}>
          {observationWords(spec.observation.days).slice(0, -OBSERVATION_MEASURE_HINT.length)}
          <TextLink href={OUTCOMES_DOC}>{OBSERVATION_MEASURE_HINT}</TextLink>
        </p>
      ) : null}
    </div>
  )
}

const ContextItem: FC<{ item: ContextRef }> = ({ item }) =>
  'text' in item ? (
    item.text
  ) : (
    <TextLink href={item.href} data-context-link>
      {item.name}
    </TextLink>
  )

const ContextList: FC<{ items: TaskPageModel['context'] }> = ({ items }) => (
  <ul className="flex flex-col gap-1">
    {items.map((item, i) => (
      <li key={i}>
        {'text' in item ? null : `${item.kind} `}
        <ContextItem item={item} />
      </li>
    ))}
  </ul>
)

/** 谁建的：自动化规则、批准的建议，或某个人。 */
const Origin: FC<{ model: TaskPageModel }> = ({ model }) => {
  if (model.automation)
    return (
      <span data-automation-origin>
        由{nameOf(`role:${model.automation.role}`, model.names)}的自动化规则 {model.automation.rule}{' '}
        自动开出
      </span>
    )
  if (model.from_suggestion)
    return (
      <span data-from-suggestion={model.from_suggestion}>
        你本人（批准了一条
        <TextLink href={`/ui/suggestions/${encodeURIComponent(model.from_suggestion)}`}>
          建议
        </TextLink>
        后建的）
      </span>
    )
  const { basis, created_by } = model.task
  if (basis?.kind === 'chat')
    return (
      <span data-from-chat={basis.chat_id}>
        {nameOf(created_by, model.names)}（从一段
        <TextLink href={chatHref(basis.chat_id)}>对话</TextLink>里
        {isEntryOwn(model.task) ? ENTRY_OWN_TEXT : '起的'}）
      </span>
    )
  return nameOf(created_by, model.names)
}

/** 还没交的时候，重要的事会让"要不要签收"反过来的那一种。 */
const actsException = (model: TaskPageModel): string => {
  if (model.pending !== null || model.readonly) return ''
  if (model.why === 'owner_sign_off')
    return '；重要的事你都点过头、交的时候也都写明了的，不用再签收一次'
  return model.why === null && model.task.deliverable?.spec.acts?.length
    ? '；重要的事没点头就做了，或没写明是哪次点的头，等你签收'
    : ''
}

export const About: FC<{ model: TaskPageModel; goal: string | null }> = ({ model, goal }) => {
  const { task, names } = model
  const c = task.contract
  const spec = task.deliverable?.spec
  const due = task.claim?.due_at ?? null
  const assignee = taskAssignee(task)
  const open = !isTerminalStatus(task.status)
  const items: KeyValueProps['items'] = [
    { label: '目标', value: goal === null ? null : <p className="whitespace-pre-wrap">{goal}</p> },
    {
      label: '要交什么',
      value: spec ? (
        <Spec spec={spec} selfClosing={selfClosing(model)} inRun={onRunPage(model.task)} />
      ) : null,
    },
    {
      label: '交了之后',
      value: open ? (
        <span data-sign-off>
          {selfClosing(model)
            ? SELF_CLOSING_TEXT
            : `${webWording(signOffText(model.why))}${actsException(model)}`}
        </span>
      ) : null,
    },
    {
      label: '只读',
      value: model.readonly ? (
        <span data-readonly-note>
          只能通过 Raindown 查看、记录和交结果单；管不到工具直接改本机文件。
        </span>
      ) : null,
    },
    {
      label: '负责人',
      value: c.owner !== task.created_by ? nameOf(c.owner, names) : null,
    },
    {
      label: '指给',
      value:
        assignee === null ? null : <span data-assignee>{nameOf(`role:${assignee}`, names)}</span>,
    },
    {
      label: '截止时间',
      value: due ? (
        <span data-due-at={due}>
          <AbsoluteTime iso={due} />
        </span>
      ) : null,
    },
    {
      label: '参考资料',
      value: model.context.length > 0 ? <ContextList items={model.context} /> : null,
    },
    {
      label: '上级任务',
      value: model.parent ? <ContextItem item={model.parent} /> : null,
    },
    {
      label: '谁建的',
      value: <Origin model={model} />,
    },
  ]
  return (
    <Section title="目标与约定" data-section="contract">
      <KeyValue items={items} />
    </Section>
  )
}

// ---------- 按哪几页做 ----------

const NOW_TEXT: Partial<Record<PinNow, string>> = {
  newer: '已有新版，这张任务仍按建任务时的版本',
  gone: '知识库里已经没有这一条，这张任务仍按建任务时的版本',
}

const PinnedNow: FC<{ now: PinNow }> = ({ now }) =>
  NOW_TEXT[now] === undefined ? null : (
    <p className="text-note text-waiting-text" data-pin-now={now}>
      {NOW_TEXT[now]}
    </p>
  )

const Page: FC<{ page: TaskPageView; what: string; now: number }> = ({ page, what, now }) => (
  <li className="flex flex-col gap-0.5 wrap-anywhere" data-page={page.id}>
    <p>
      {what}：
      <Pinned id={page.id} label={page.title ?? page.id} now={page.now} />
      {page.version === null ? '' : ` · 第 ${page.version} 版`}
    </p>
    <p className={mutedNote} data-page-read={page.read.state}>
      {page.read.state === 'read' ? (
        <>
          已读 · <Time iso={page.read.at} now={now} />
        </>
      ) : page.read.state === 'own' ? (
        '你本人做的，不核对是否已读'
      ) : page.read.state === 'waiting' ? (
        '还没人领'
      ) : (
        '还没读'
      )}
    </p>
    <PinnedNow now={page.now} />
  </li>
)

/** 建单时固定的做法、必读页、规范和技能（add-playbook-pages P10）。 */
export const TaskKnowledge: FC<{
  k: TaskKnowledgeView
  names: RoleNames
  now: number
}> = ({ k, names, now }) =>
  k.state === 'ok' &&
  k.playbook === null &&
  k.norms.length + k.skills.length + k.omitted + k.broken.length === 0 ? null : (
    <Section
      title="按哪几页做"
      id="knowledge"
      data-section="knowledge"
      data-knowledge-state={k.state}
    >
      {k.state === 'missing' ? (
        <p className="text-muted-foreground" data-knowledge-note="missing">
          这张任务建于知识库启用之前，没有附带规范和技能。
        </p>
      ) : k.state === 'unavailable' ? (
        <p className="text-muted-foreground" data-knowledge-note="unavailable">
          建任务时读不到知识库，这张任务没带规范。
        </p>
      ) : (
        <>
          {k.playbook ? (
            <ul className="flex flex-col gap-3">
              <Page page={k.playbook} what="做法" now={now} />
              {k.reads.map((page) => (
                <Page key={page.id} page={page} what="必读" now={now} />
              ))}
            </ul>
          ) : null}
          {k.norms.length > 0 ? (
            <Section title="规范" level={3}>
              <ul className="flex flex-col gap-3">
                {k.norms.map((n) => (
                  <li key={n.id} className="flex flex-col gap-0.5 wrap-anywhere" data-norm={n.id}>
                    <p>
                      <Pinned id={n.id} label={n.title ?? n.id} now={n.now} /> · 第 {n.version} 版
                    </p>
                    <p className="whitespace-pre-wrap">{n.text}</p>
                    {n.outcome ? <NormVerdict outcome={n.outcome} names={names} /> : null}
                    <PinnedNow now={n.now} />
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
          {k.broken.map((b) => (
            <p key={b.id} className="text-waiting-text wrap-anywhere" data-knowledge-note="broken">
              规范 <TextLink href={kbEntryHref(b.id)}>{b.title ?? b.id}</TextLink>{' '}
              没带进这张任务，做的人看不到它：{b.problem}
            </p>
          ))}
          {k.omitted > 0 ? (
            <p className="text-waiting-text" data-knowledge-note="omitted">
              有 {k.omitted} 条规范太长，没放进这张任务，做的人看不到它们。想让以后的任务带上，把
              <TextLink href={NORMS_HREF}>规范</TextLink>改短。
            </p>
          ) : null}
          {k.skills.length > 0 ? (
            <Section title="另外参考的技能" level={3}>
              <ul className="flex flex-col gap-3">
                {k.skills.map((s) => (
                  <li key={s.id} className="flex flex-col gap-0.5 wrap-anywhere" data-skill={s.id}>
                    <p>
                      <Pinned id={s.id} label={s.id.replace(/^skills\//, '')} now={s.now} />
                      {s.version === null
                        ? ''
                        : typeof s.version === 'number'
                          ? ` · 第 ${s.version} 版`
                          : ` · 版本 ${s.version}`}
                    </p>
                    {s.description ? <p className={mutedNote}>{s.description}</p> : null}
                    <PinnedNow now={s.now} />
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
        </>
      )}
    </Section>
  )

// ---------- 经过 ----------

/** 签收、退回的结果和当时的话。 */
export const Decision: FC<{ model: TaskPageModel; sub: SubmissionView }> = ({ model, sub }) => {
  const d = sub.decision
  const ack = model.evidence_acks.get(sub.submission_id)
  const withdrawn = model.withdrawn.get(sub.submission_id)
  const platform = d?.platform_answer
  if (!d) return null
  if (sub.state === 'accepted')
    return (
      <>
        <p data-decision="accepted">
          签收人 <span className="font-medium">{nameOf(d.by, model.names)}</span>
          {confirmationLabel(d.self_confirmed, sub.on_behalf_of === 'user')}
          {platform ? <OnPlatform platform={platform.platform} at={platform.answered_at} /> : null}
          {d.text ? `：${d.text}` : ''}
        </p>
        {ack ? <p data-evidence-ack>签收时自动检查：{ack}</p> : null}
      </>
    )
  if (sub.state !== 'returned') return null
  // 自动退回的说明是拼给做的人看的，里面的外部内容带着标记；这里直接列账本里的结论。
  if (d.by === 'hub') {
    const norms =
      model.knowledge?.state === 'ok'
        ? (model.knowledge.earlier.find((e) => e.submission_id === sub.submission_id)?.norms ?? [])
        : []
    return (
      <div className="flex flex-col gap-1" data-decision="returned-by-norms">
        <p>有规范没做到，自动退回给做的人改：</p>
        <ul className="flex list-disc flex-col gap-1 pl-4">
          {norms
            .filter((n) => n.outcome?.kind === 'review' && n.outcome.state === 'unmet')
            .map((n) => (
              <li key={n.id} data-returned-norm={n.id}>
                <Pinned id={n.id} label={n.title ?? n.id} now={n.now} />
                {n.outcome ? <NormVerdict outcome={n.outcome} names={model.names} /> : null}
              </li>
            ))}
        </ul>
      </div>
    )
  }
  return (
    <p data-decision="returned">
      {withdrawn ? (
        <>
          你 <AbsoluteTime iso={withdrawn.at} /> 在 {withdrawn.platform} 上签收过，后来撤回了
        </>
      ) : (
        <>
          由 <span className="font-medium">{nameOf(d.by, model.names)}</span>
          {platform ? <OnPlatform platform={platform.platform} at={platform.answered_at} /> : null}{' '}
          退回
        </>
      )}
      ，原因：{d.text ?? ''}
    </p>
  )
}

/** 谁交的；凭据编号收在最下面的"编号"里。 */
export const submitterName = (sub: SubmissionView, model: TaskPageModel): string =>
  sub.credential.kind === 'user'
    ? '你本人'
    : `${nameOf(sub.submitted_by, model.names)}（${sub.on_behalf_of === 'user' ? '代你交' : '角色自己交'}）`

/** 一份以前的结果：第几份、怎么样了、为什么退回，点开看交了什么。 */
export const EarlierSubmission: FC<{ model: TaskPageModel; sub: SubmissionView }> = ({
  model,
  sub,
}) => (
  <article
    className="flex flex-col gap-1 wrap-anywhere"
    data-submission-id={sub.submission_id}
    data-state={sub.state}
  >
    <h3 className="font-medium">
      第 {model.submissions.indexOf(sub) + 1} 份结果单 · {submissionState(model, sub)}
    </h3>
    <p className={mutedNote} data-submitted-by={sub.submission_id}>
      {submitterName(sub, model)} · <Time iso={sub.submitted_at} now={model.now} />
    </p>
    <Decision model={model} sub={sub} />
    <Disclosure summary="看交了什么">
      <div className="flex flex-col gap-3">
        <Delivered model={model} sub={sub} />
        <Checks model={model} sub={sub} />
      </div>
    </Disclosure>
  </article>
)

const CLAIM_END_LABEL: Record<ClaimEndReason, string> = {
  done: '已完成',
  failed: '任务失败',
  cancelled: '任务取消',
  expired: '已到期',
  handed_off: '已换手',
  trial_finished: '试一试结束',
  auto_closed: '交了就自动结束',
  superseded: '被新的结果单取代',
  reclaimed: '同一个 bot 的另一个会话接手',
}

/** 谁处理、谁交的、谁签收（D12）：只按中枢给的事实显示，不在页面里重算。 */
const Record3: FC<{ model: TaskPageModel }> = ({ model }) => {
  const r = model.record
  if (!r) return null
  const { names, submissions: subs } = model
  const platform = subs.findLast((s) => s.state === 'accepted')?.decision?.platform_answer?.platform
  const last = subs.find((s) => s.submission_id === r.submitted?.submission_id)
  const handled =
    r.handled_by === null
      ? null
      : `${nameOf(r.handled_by, names)}${r.handled_active ? '' : '（最近一次领取，已经结束）'}`
  const submitted = last
    ? submitterName(last, model)
    : subs.length === 0
      ? null
      : subs.some((s) => s.state === 'trial_closed')
        ? '练习任务已交回，自动结束，无需签收'
        : '交过的结果单均已作废，无需签收'
  const signed =
    r.signed !== null
      ? `${nameOf(r.signed.by, names)}${confirmationLabel(
          r.signed.self_confirmed,
          r.submitted?.on_behalf_of === 'user',
        )}${platform === undefined ? '' : `，在 ${platform} 上`}`
      : r.auto_accepted
        ? AUTO_ACCEPTED_TEXT
        : selfClosing(model)
          ? SELF_CLOSING_TEXT
          : r.submitted === null
            ? subs.length > 0
              ? '无需签收'
              : null
            : model.why !== null || expectsOwner(model.task, model.stage)
              ? null
              : NO_SIGN_OFF_TEXT
  if (handled === null && submitted === null && signed === null) return null
  return (
    <div data-section="record">
      <KeyValue
        items={[
          { label: '谁处理', value: handled && <span data-record="handled">{handled}</span> },
          { label: '谁交的', value: submitted && <span data-record="submitted">{submitted}</span> },
          { label: '谁签收', value: signed && <span data-record="signed">{signed}</span> },
        ]}
      />
    </div>
  )
}

/** 交付任务的经过：谁做的、每次领取、以前的结果。`shown`：上面已经整份显示过的那一份，不再重复。 */
export const History: FC<{ model: TaskPageModel; shown: SubmissionView | null }> = ({
  model,
  shown,
}) => {
  const earlier = model.submissions.filter((s) => s !== shown).reverse()
  // 还没人领过、也没交过：没有经过可写。
  if (model.claims.length === 0 && model.submissions.length === 0 && !model.record?.handled_by)
    return null
  return (
    <Section title="经过" data-section="history">
      <Record3 model={model} />
      {model.claims.length > 0 ? (
        <div data-section="claims">
          <Disclosure
            summary={`领取记录（${model.claims.length}）`}
            open={model.handoff === null && model.rejected.length > 0}
          >
            <ul className="flex flex-col gap-2">
              {model.claims.map((cl) => (
                <li
                  key={cl.claim_id}
                  className="wrap-anywhere"
                  data-claim-id={cl.claim_id}
                  data-state={cl.state}
                >
                  {nameOf(cl.claimant, model.names)}
                  {cl.assigned_by === 'user' ? '（由你指派）' : ''} ·{' '}
                  <Time iso={cl.claimed_at} now={model.now} /> ·{' '}
                  {cl.state === 'active'
                    ? '正在做'
                    : cl.end_reason
                      ? CLAIM_END_LABEL[cl.end_reason]
                      : '已结束'}
                  {/* 正在做的这一次，截止时间已经写在"目标与约定"里。 */}
                  {cl.due_at && cl.claim_id !== model.task.claim?.claim_id ? (
                    <>
                      {' '}
                      · 截止 <AbsoluteTime iso={cl.due_at} />
                    </>
                  ) : null}
                  {/* 有换手区时被拒次数只显示在换手区；任务已结束没有换手区，显示在对应的领取旁边。 */}
                  {model.handoff === null
                    ? model.rejected
                        .filter((r) => r.claim_id === cl.claim_id)
                        .map((r) => <RejectedLine key={r.claim_id} r={r} now={model.now} />)
                    : null}
                </li>
              ))}
            </ul>
          </Disclosure>
        </div>
      ) : null}
      {earlier.length > 0 ? (
        <Section title="以前的结果" level={3} count={earlier.length} data-section="submissions">
          <div className="flex flex-col gap-4">
            {earlier.map((sub) => (
              <EarlierSubmission key={sub.submission_id} model={model} sub={sub} />
            ))}
          </div>
        </Section>
      ) : null}
    </Section>
  )
}

// ---------- 编号 ----------

const Code: FC<{ children: ReactNode }> = ({ children }) => (
  <code className="font-mono text-note">{children}</code>
)

/** 排查问题时才用得上的各种编号。 */
export const Details: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task } = model
  const items: KeyValueProps['items'] = [
    { label: '任务编号', value: <Code>{task.id}</Code> },
    { label: '类型', value: '交付任务' },
    {
      label: '交付约定的版本',
      value: task.deliverable ? <Code>{task.deliverable.version}</Code> : null,
    },
    ...model.submissions.map((s, i) => ({
      label: `第 ${i + 1} 份结果单`,
      value: (
        <>
          <Code>{s.submission_id}</Code>
          {s.credential.kind === 'user' ? null : (
            <span data-credential={s.submission_id}>
              {' '}
              · 凭据 <Code>{s.credential.id}</Code>
            </span>
          )}
        </>
      ),
    })),
    ...(model.review_task
      ? [
          {
            label: model.review_task.norms ? '核的结果单' : '审的结果单',
            value: <Code>{model.review_task.submission_id}</Code>,
          },
        ]
      : []),
  ]
  return (
    <div data-section="run-details">
      <Disclosure summary="编号">
        <KeyValue items={items} />
      </Disclosure>
    </div>
  )
}

export const TaskBadges: FC<{ model: TaskPageModel }> = ({ model }) => (
  <>
    {model.readonly ? (
      <span data-badge="readonly">
        <Badge>只读</Badge>
      </span>
    ) : null}
    {model.external ? (
      <span data-external="true">
        <Badge>含外部内容</Badge>
      </span>
    ) : null}
  </>
)
