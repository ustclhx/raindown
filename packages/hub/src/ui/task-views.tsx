import {
  AWAITING_EVIDENCE_TEXT,
  type ClaimView,
  type DeliverableSpec,
  type HandoffMode,
  isTerminalStatus,
  isWaitingHumanStage,
  type PlatformSignOffStatus,
  type ReportQuestion,
  resumedText,
  type SignOffReason,
  type SubmissionView,
  type TaskDeliveryDetail,
  type TaskStage,
  type TaskView,
  taskAssignee,
} from '@raindown/core'
import {
  Alert,
  DraftScope,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  type Status,
  StatusBadge,
  sectionCrumb,
  TextLink,
} from '@raindown/ui'
import type { FC } from 'react'
import type { ChatCard } from '../chat/types.ts'
import type { AwaitAdvice } from '../delivery/claim-again.ts'
import type { Settling } from '../ledger/task-stage.ts'
import { EXTERNAL_TASK, type FoldedTask } from './chat-shown.ts'
import type { TaskRun } from './flow-words.ts'
import type { TaskOutcomeLine, TaskSuggestionLine } from './outcome-views.tsx'
import { AbsoluteTime, Time } from './page.tsx'
import type { TaskProgress } from './progress-views.tsx'
import { SitePage } from './shell.tsx'
import {
  About,
  Decision,
  Details,
  EarlierSubmission,
  History,
  TaskBadges,
  TaskKnowledge,
} from './task-about-view.tsx'
import {
  Arrange,
  AutoAccepted,
  approvalClosed,
  Blocked,
  PlatformAccepted,
  Retry,
  Submit,
  TalkSection,
  talkHolder,
  Unclaimed,
  UndeliveredList,
} from './task-actions-view.tsx'
import type { TaskKnowledgeView } from './task-knowledge.ts'
import { TaskOutcomes, TaskProgressSection, TaskSuggestions } from './task-links-view.tsx'
import {
  expiredBlock,
  isTrialTask,
  mutedNote,
  nameOf,
  onRunPage,
  RunLink,
  RunOf,
  submissionState,
} from './task-parts.tsx'
import { Observations, Reviews } from './task-record-view.tsx'
import { currentSubmission, TaskReview, taskSignOff } from './task-review-view.tsx'
import {
  ErrorBanner,
  external,
  type PageError,
  type RoleNames,
  relayedText,
  taskHref,
} from './task-shared.tsx'
import { waitingAsk } from './waiting-ask.ts'

/** 任务页（`/ui/tasks/:id`）要用的数据，和各块的次序；每一块在 `task-*-view.tsx` 里。 */

/** 交结果表单：保留的输入与逐字段的问题；疑似密钥的值已清空。 */
export interface SubmitFormModel {
  claim_id: string
  key: string
  summary: string
  /**
   * 按字段名保留的输入（证据为一行一条的文字）。按字段名查的表一律用 Map：约定字段可以叫
   * constructor 这类名字，普通对象会读到继承的属性。
   */
  values: Map<string, string>
  problems: { summary: string[]; fields: Map<string, string[]>; other: string[] }
}

/** 签收、退回没通过时回填的文字与框旁的提示；只针对当时待验收的那份结果单。 */
export interface DecisionDraft {
  kind: 'accept' | 'return'
  submission_id: string
  text: string
  problem: string | null
}

export interface BlockedInfo {
  /** 现在这一问（或这次卡住）在账本里的序号：回答和重试都带上它，问题变了就不算数。 */
  seq: number
  reason: string
  message: string
  question: ReportQuestion | null
  missing: string | null
  tried: string | null
}

/** 换手区（D11）：只给本人；试单、已结束的任务没有。 */
export interface HandoffModel {
  /** 能做的动作：待领只能转给，进行中、卡住、等验收三种都能做。 */
  modes: HandoffMode[]
  /** 页面看到的最近一次领取（含已结束的）；从没被领过为 null。作隐藏字段回传。 */
  latest_claim_id: string | null
  /** 等验收时页面看到的待验收结果单；作隐藏字段回传。 */
  pending_submission_id: string | null
  /** 中枢给的"要不要停手确认"，页面不再自己推。 */
  stop_required: boolean
  /** 能进这个项目的角色（转给的目标）。 */
  roles: { id: string; name: string }[]
  /** 有角色读不出来：列出的不全，不能说"还没有"。 */
  roles_unread: boolean
  /** 最近一次领取的领取人；是角色时带它各凭据最近使用时间里最晚的那个。 */
  previous: {
    label: string
    role: boolean
    /** 上一位角色的标识（角色还在时才有），用来做直达角色页的链接和下拉框里的标注。 */
    role_id: string | null
    last_used_at: string | null
  } | null
  /** 换手或到期后旧领取被拒的次数（只在内存里，重启清零）。 */
  rejected: TaskDeliveryDetail['rejected']
  /** 换手失败后回填的留言与所选角色（勾选框一律不回填）。 */
  note: string
  to: string
}

/** 任务页上的中枢取证：说法由路由用 core 的同一份文字算好，页面不另起说法。 */
export interface EvidenceModel {
  submission_id: string
  attempt: number
  /** 页面所见的状态：签收确认原样带回（pending 正在查、pass、fail、unknown）。 */
  outcome: 'pending' | 'pass' | 'fail' | 'unknown'
  /** "没通过""没测成（Raindown 检查中途停了）"这样的说法（不带第几次）。 */
  text: string
}

/** 点头和补话（add-conversation D11–D13），和对话里的卡片是同一份。 */
export interface TaskTalk
  extends Pick<ChatCard, 'approvals' | 'concerns' | 'notes' | 'note_refusal'> {
  /** 这个项目的总入口叫什么：它替你补的话写它的名字。 */
  entry: string
  /** 补话的重发号。 */
  key: string
  /** 没补上时写着的和原因。 */
  draft?: { text: string; error: string } | null
  /** 没点成时附的话，和当时那张卡：只有还是那一张才有。 */
  approval_note?: { approval_id: string; text: string }
}

export interface TaskPageModel {
  task: TaskView
  /** 项目名称。 */
  project: string
  stage: TaskStage | null
  /** 阶段的补充说明（core 的 taskStageNote）；没有为 null。 */
  stage_note: string | null
  /** 这一轮没人来领（D13）或没来取（add-bot-connect D16）：记下的角色、起算时间和等待时长；都不是为 null。 */
  overdue: {
    role: string
    queued_at: string
    pickup_minutes: number
    /** 角色此刻还在（角色页打得开）。 */
    role_exists: boolean
    /** 没来取的：要不要管；没人来领的为 null。 */
    advice: AwaitAdvice | null
  } | null
  /** 这一轮由角色建单、仍在首轮待领时，建单的角色标识（D8）；其余为 null。 */
  role_created: string | null
  /** 你退回了自动完成的结果、还没人重新领：原因，现在指给谁（没指给谁为 null），上一版是不是你自己交的。 */
  returned: {
    reason: string
    assignee: string | null
    by_self: boolean
    /** 撤回的是在哪个平台上的签收；退回自动完成的为 null。 */
    platform: string | null
  } | null
  claims: ClaimView[]
  submissions: SubmissionView[]
  /** 谁处理、谁交的、谁签收（中枢给的三行事实）。 */
  record: TaskDeliveryDetail['record']
  /** 换手时作废的结果单编号。 */
  voided_by_handoff: string[]
  /** 刚换手作废的那份结果单（换手成功后的结果页写明）。 */
  voided_now: string | null
  handoff: HandoffModel | null
  /** 领取结束后旧的一方又来写、被拒收的次数（中枢内存计数，只给本人看）。有换手区时显示在换手区，任务已结束时显示在领取记录里。 */
  rejected: TaskDeliveryDetail['rejected']
  /** 角色标识 → 显示名。 */
  names: RoleNames
  /** 这张任务带外部内容（D12）：角色写来的文字折叠起来、标明来自外部。 */
  external: boolean
  /** 从对话里起、带外部内容的：标题写固定说法，原来的标题和要求折起来；别的没有。 */
  folded?: FoldedTask | null
  /** 现在的持有人（领取人，或待领时指给的角色）按领取规则已不能继续时的角色标识（D11）；其余为 null。 */
  holder_ineligible: string | null
  blocked: BlockedInfo | null
  /** 点头和补话；没接上时没有。 */
  talk?: TaskTalk
  /** 没等到你回答就接着做了的最后一问（或卡住说明）和一共几次；没有为 null。 */
  resumed: { text: string; actor: string; count: number } | null
  /** 写了没送达、当时那张表单已经不在或换了一次的字：留着给复制，不填进别的表单。 */
  undelivered: string[]
  /** 有填回原处的字：没有脚本时，再提交别的带不走它。 */
  refilled: boolean
  /** 回答没发出去时写着的文字，只有还是那一问才有；没有为空。 */
  reply_draft: string
  /** 本人领着、正在做或提问后没等到回答时的交结果表单。 */
  submit: SubmitFormModel | null
  /** 当前待验收的结果单（签收、退回针对它）。 */
  pending: string | null
  /** 自动完成、还能退回的结果单；其余为 null。 */
  auto_accepted: string | null
  /** 在平台上签收、还能撤回的结果单（add-platform-signoff D8）；其余为 null。 */
  withdrawable: string | null
  /** 等你签收时平台那边到哪一步了；没启用、不在等你签收时为 null。 */
  sign_off: PlatformSignOffStatus | null
  /** 在平台上签收过、后来由你撤回的：结果单编号 → 当时的签收。 */
  withdrawn: ReadonlyMap<string, { platform: string; at: string }>
  /** 签收或退回失败后回填的文字（同一份待验收单才有）。 */
  decision: DecisionDraft | null
  /** 中枢取证（add-observations-and-triage D22）：当前结果单的状态；约定里没有中枢取证时为 null。 */
  evidence: EvidenceModel | null
  /** 签收时确认过的取证：结果单编号 → "没通过（已确认）· 第 1 次"这样的说法。 */
  evidence_acks: ReadonlyMap<string, string>
  /**
   * 这张任务的结果单被自动审查的情况（add-observations-and-triage D15），按结果单列出；不参与审查的任务为 null。
   */
  reviews: ReviewSection[] | null
  /** 这张任务本身是自动化开的审查或规范复核时：看的是哪张任务的哪一份结果单、怎么结束的；其余为 null。 */
  review_task: ReviewTaskInfo | null
  /** 只读任务（D14）：领它的只能读和记录。 */
  readonly: boolean
  /** 自动化开的任务（D14）：哪个角色的哪条规则开的；其余为 null。 */
  automation: { role: string; rule: string } | null
  /** 由建议批出的任务（D13）：建议编号；其余为 null。 */
  from_suggestion: string | null
  /** 参考资料：数据源、建议、任务的标识换成名称和链接，查不到的照旧显示标识。 */
  context: ContextRef[]
  /** 上级任务，写成目标和链接；没有为 null。 */
  parent: ContextRef | null
  /** 监测记录里的数据源标识 → 名称；查不到的没有这一项。 */
  source_names: ReadonlyMap<string, string>
  /** 监测记到这张任务上的越线与恢复（D14 的"观察"），新的在前；对象只写摘要。 */
  observations: {
    seq: number
    at: string
    kind: 'crossed' | 'recovered'
    source: string
    /** 没写对象名（数据源整体）为 null。 */
    subject: string | null
  }[]
  /** 按哪几页做；试单为 null。 */
  knowledge: TaskKnowledgeView | null
  /** 等签收的这一份走到哪一步；没有在等的为 null。 */
  settling: Settling | null
  /** 为什么要你签收，不用你看为 null：等你签收的那一份按它写的重要的事算，没有就按约定算。 */
  why: SignOffReason | null
  /** 结果单里写到的知识条目的标题；查不到的没有。 */
  entry_titles: ReadonlyMap<string, string>
  /** 这张任务提出的建议、出处里写了这张任务的决策的度量（add-decision-outcomes D8）；没接上时为 null。 */
  links: { suggestions: TaskSuggestionLine[]; outcomes: TaskOutcomeLine[] } | null
  /** 关联的平台事项（add-platform-progress D6）；没有时没有。 */
  progress?: TaskProgress | null
  /** 属于哪个工作流的哪一步（add-flows D12）；普通任务、工作流没接上时为 null。 */
  run: TaskRun | null
  error?: PageError | null
  now: number
}

/** 参考资料里的一条：能认出是什么的带种类、名称和链接，其余原样显示。 */
export type ContextRef = { text: string } | { kind: string; name: string; href: string }

/** 一份结果单的一条审查记录（D15）：没开、已开待交、受限没开、被取代、失败、已完成。 */
export type ReviewLine =
  | { kind: 'waiting'; actor: string | null; task: string }
  | { kind: 'failed' | 'superseded' | 'cancelled'; task: string }
  | {
      kind: 'done'
      task: string
      /** 审查任务交的结果单（交了就结束的那一份）与它的约定副本，原样按字段显示，不按字段名做任何判断。 */
      opinion: { sub: SubmissionView; spec: DeliverableSpec } | null
      external: boolean
    }
  | { kind: 'limit'; role: string; rule: string }
  | { kind: 'misconfigured'; role: string; rule: string; reason: string }

export interface ReviewSection {
  submission_id: string
  /** 第几份结果单（从 1 数）。 */
  nth: number
  lines: ReviewLine[]
}

export interface ReviewTaskInfo {
  task: string
  submission_id: string
  /** 是规范复核：核的是第几份结果单，和不能领、不能转的原因。自动化开的审查为 null。 */
  norms: { nth: number; only: string } | null
  closed: 'review_submitted' | 'superseded' | null
}

/** 标题太长时只写开头，全文放在"目标与约定"里。 */
const TITLE_MAX = 80
export const headline = (goal: string): string => {
  const line = goal.trim().split('\n')[0] ?? ''
  return [...line].length > TITLE_MAX ? `${[...line].slice(0, TITLE_MAX).join('')}…` : line
}

/** 现在到哪一步了，和看板同一套名称。 */
const TaskStatusBadge: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task, stage } = model
  const badge = (status: Status, detail?: string) => (
    <StatusBadge status={status} {...(detail === undefined ? {} : { detail })} />
  )
  if (task.status === 'done')
    return badge('done', model.auto_accepted === null ? undefined : '自动完成')
  if (task.status === 'failed' || task.status === 'cancelled') return badge(task.status)
  // 等点头时断开了：没有可点的了，和对话里的卡片同一个说法。
  if (approvalClosed(model.blocked, model.talk?.approvals)) return badge('waiting', '换人或停')
  if (isWaitingHumanStage(stage))
    return badge(
      'waiting',
      // 角标上已经有\"等你\"，后面不再说一遍。
      waitingAsk({
        stage,
        note: model.stage_note,
        blocked_reason: model.blocked?.reason ?? null,
        sign_off: model.sign_off,
      }).reason.replace(/^等你/, ''),
    )
  if (stage === 'unclaimed') return badge('todo')
  return badge(
    'doing',
    model.stage_note ?? (task.status === 'verifying' ? AWAITING_EVIDENCE_TEXT : undefined),
  )
}

/** 现在归谁：领着的人，其次指给的角色。 */
const holder = (model: TaskPageModel): string => {
  const { task, record, names } = model
  if (model.talk) return nameOf(talkHolder(model) ?? '', names) || '没指定'
  const assignee = taskAssignee(task)
  if (record.handled_by && (record.handled_active || isTerminalStatus(task.status)))
    return nameOf(record.handled_by, names)
  return assignee === null ? '没指定' : nameOf(`role:${assignee}`, names)
}

/** 标题下面的提示：发生过什么、要留意什么。一条也没有时不显示。 */
const Notices: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task, names, returned: r, resumed, review_task } = model
  const review = review_task?.norms ? null : review_task
  const norms = review_task?.norms ?? null
  return (
    <>
      {r ? (
        <div data-returned>
          <Alert
            title={
              r.platform === null ? '你退回了自动完成的结果' : `你撤回了在 ${r.platform} 上的签收`
            }
          >
            <p>原因：{r.reason}</p>
            <p>
              {r.assignee !== null
                ? `已经指给 ${nameOf(`role:${r.assignee}`, names)}，等它重新领取。`
                : r.by_self
                  ? '上一版是你自己交的，没有指给任何角色：你可以自己接着做，也可以转给某个角色。'
                  : '上次交的角色现在接不了这张任务，没有指给任何角色：请转给别的角色，或自己接手。'}
            </p>
          </Alert>
        </div>
      ) : null}
      {resumed ? (
        <div data-section="resumed">
          <Alert title={resumedText(resumed.actor)}>
            {external(model.external, <p className="whitespace-pre-wrap">{resumed.text}</p>)}
            {resumed.count > 1 ? <p>一共 {resumed.count} 次，这是最后一次。</p> : null}
          </Alert>
        </div>
      ) : null}
      {model.holder_ineligible ? (
        <div data-holder-ineligible={model.holder_ineligible}>
          <Alert variant="waiting" title="当前角色已不能继续处理这张任务">
            {onRunPage(task) ? (
              <>
                请到
                <RunLink run={model.run} />
                换一个。
              </>
            ) : norms ? (
              norms.only
            ) : (
              '请在下方接管或转给别的角色。'
            )}
          </Alert>
        </div>
      ) : null}
      {model.overdue && task.status === 'running' ? (
        <div data-section="await-overdue">
          <Alert variant="waiting" title={model.stage_note ?? ''}>
            <p>
              {nameOf(`role:${model.overdue.role}`, names)} 从{' '}
              <AbsoluteTime iso={model.overdue.queued_at} /> 起已经等了至少{' '}
              {model.overdue.pickup_minutes} 分钟没来取这张任务。
              {model.overdue.role_exists ? model.overdue.advice : '这个角色已经删除，不会再来了。'}
            </p>
            {onRunPage(task) ? null : <p>不想等的话，可以在下面转给别的角色，或者自己接管。</p>}
          </Alert>
        </div>
      ) : null}
      {model.role_created ? (
        <div data-role-created={model.role_created}>
          <Alert title={`这张任务是 ${nameOf(`role:${model.role_created}`, names)} 建的`}>
            不是你本人建的，所以 Raindown 不会通知指给的角色，到时间没人领也不会转给你。
          </Alert>
        </div>
      ) : null}
      {task.basis?.kind === 'relayed' ? (
        <div data-relayed={task.basis.entry}>
          <Alert title={relayedText(nameOf(`role:${task.basis.entry}`, names))}>
            不对的话，可以在下面换人或取消。
          </Alert>
        </div>
      ) : null}
      {review_task && norms ? (
        <div data-norm-review-task={task.status}>
          <Alert
            title={
              task.status === 'done'
                ? '规范核完了，任务自动结束，无需签收'
                : isTerminalStatus(task.status)
                  ? '这张规范复核没有核完就结束了'
                  : '这是一张规范复核，交了就自动结束，无需签收'
            }
          >
            核的是<TextLink href={taskHref(review_task.task)}>这张任务</TextLink>的第 {norms.nth}{' '}
            份结果单，看它有没有做到下面几条规范。
            {isTerminalStatus(task.status) ? null : norms.only}
          </Alert>
        </div>
      ) : null}
      {review ? (
        <div data-review-task={review.closed ?? 'open'}>
          <Alert
            title={
              review.closed === 'review_submitted'
                ? '审查已交，任务自动结束，无需签收'
                : review.closed === 'superseded'
                  ? '被审的任务交了新的结果单，这张审查任务自动结束'
                  : '这是一张审查任务，交了结果单就自动结束，无需签收'
            }
          >
            审的是<TextLink href={taskHref(review.task)}>这张任务</TextLink>
            的一份结果单。审查意见只供参考，不是对原任务的签收。
          </Alert>
        </div>
      ) : null}
    </>
  )
}

/** 上面整份显示的那一份结果单：待签收的，已经完成的，或退回后正在重做的。 */
const shownSubmission = (model: TaskPageModel): SubmissionView | null => {
  const last = currentSubmission(model) ?? null
  const redoing = model.task.status === 'running' && model.submit !== null
  return model.pending !== null || model.task.status === 'done' || redoing ? last : null
}

/** 要你做的事和交了什么，按现在到哪一步排。 */
const Now: FC<{ model: TaskPageModel; shown: SubmissionView | null }> = ({ model, shown }) => {
  const { task, submit } = model
  const trial = isTrialTask(task)
  if (task.status === 'blocked') return <Blocked model={model} />
  if (task.status === 'running' && submit)
    return (
      <>
        {shown ? (
          <Section title="上一份结果" data-section="last-submission">
            <EarlierSubmission model={model} sub={shown} />
          </Section>
        ) : null}
        <Submit model={model} form={submit} />
      </>
    )
  if (shown)
    return (
      <div id="actions" className="flex flex-col gap-6" data-section="submissions">
        <TaskReview model={model} sub={shown} />
        <div className="flex flex-col gap-1 wrap-anywhere">
          <Decision model={model} sub={shown} />
          <p className={mutedNote} data-submitted-by={shown.submission_id}>
            {model.submissions.length > 1
              ? `第 ${model.submissions.indexOf(shown) + 1} 份结果单 · `
              : ''}
            {model.pending === shown.submission_id && model.stage === 'working' ? (
              <span data-submission-state={shown.submission_id}>
                {submissionState(model, shown)} ·{' '}
              </span>
            ) : null}
            {/* 谁交的写在"经过"里，这里不再写一遍。 */}
            <Time iso={shown.submitted_at} now={model.now} /> 交的
          </p>
        </div>
        <AutoAccepted model={model} />
        <PlatformAccepted model={model} />
      </div>
    )
  if (trial) return null
  if (task.status === 'failed') return <Retry model={model} />
  return task.status === 'queued' ? <Unclaimed model={model} /> : null
}

/**
 * 任务页（redesign-web-ui D6）：标题和状态 → 要你做的事、交了什么、检查 → 目标与约定 → 经过。
 * 签收条在底部。`data-*` 标出测试要定位的元素。
 */
export const TaskPage: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task, now } = model
  const folded = model.folded ?? null
  const goal = task.contract.goal
  const title = folded ? EXTERNAL_TASK : (task.contract.title ?? headline(goal))
  const short = [...title].length > 40 ? `${[...title].slice(0, 40).join('')}…` : title
  const shown = shownSubmission(model)
  // 待领、领取到期、等点头时断开的，换手和取消就在要你做的事里面。
  const arranged =
    task.status === 'queued' ||
    expiredBlock(model) ||
    approvalClosed(model.blocked, model.talk?.approvals)
  return (
    <SitePage
      current="board"
      title={short}
      crumbs={[sectionCrumb('board')]}
      project={task.workspace}
    >
      <PageBody footer={taskSignOff(model)}>
        <div className="contents" data-task-id={task.id}>
          <ErrorBanner error={model.error} />
          <UndeliveredList model={model} />
          <DraftScope within={taskHref(task.id)} />
          {model.voided_now ? (
            <div role="status" data-voided={model.voided_now}>
              <Alert variant="done" title="已换手">
                原来那份结果单作废了，不能再签收或退回。
              </Alert>
            </div>
          ) : null}
          <PageHeader
            title={title}
            status={
              <>
                <TaskStatusBadge model={model} />
                <TaskBadges model={model} />
              </>
            }
            meta={
              <MetaLine
                who={holder(model)}
                project={model.project}
                time={<Time iso={task.created_at} now={now} />}
              />
            }
          />
          {folded
            ? external(
                true,
                <>
                  {folded.title === null ? null : <p>{folded.title}</p>}
                  <p className="whitespace-pre-wrap">{folded.goal}</p>
                </>,
              )
            : null}
          <RunOf run={model.run} />
          <Notices model={model} />
          <Now model={model} shown={shown} />
          <TalkSection model={model} />
          <Reviews model={model} />
          {model.progress ? <TaskProgressSection progress={model.progress} now={now} /> : null}
          <Observations model={model} />
          {model.links ? (
            <>
              <TaskSuggestions list={model.links.suggestions} now={now} />
              <TaskOutcomes list={model.links.outcomes} />
            </>
          ) : null}
          <About model={model} goal={folded || title === goal.trim() ? null : goal} />
          {arranged ? null : <Arrange model={model} />}
          {model.knowledge ? (
            <TaskKnowledge k={model.knowledge} names={model.names} now={now} />
          ) : null}
          <History model={model} shown={shown} />
          <Details model={model} />
        </div>
      </PageBody>
    </SitePage>
  )
}
