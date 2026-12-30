import type {
  FlowDecision,
  FlowDefinition,
  FlowDocPage,
  FlowMissedReason,
  FlowOp,
  FlowPause,
  FlowProblem,
  FlowSeatState,
  FlowStartedBy,
  FlowStepState,
  PinnedPage,
  Result,
  RunPinned,
  RunVerdict,
  StepGraph,
  SubmissionModel,
  TaskView,
} from '@raindown/core'
import type { RoleCaller } from '../delivery/hooks.ts'

/**
 * 运行的服务与页面之间唯一的接口（add-flows"接口"、add-playbook-flows"接口"）。
 *
 * 除 `readDoc` 外都只给使用者本人。读的都是现算的。给人看的句子由服务写好，页面不自己拼原因。出错用这几个码：
 *
 * | 码 | 什么时候 |
 * |---|---|
 * | `unknown_workspace` | 没有这个项目 |
 * | `flow_run_not_found` | 没有这次运行 |
 * | `invalid_arguments` | 这一页不能用来开始；开始时的话、重发号是空的或太长；决定的写法不对，例如退回时没写话 |
 * | `invalid_flow` | 岗位、人选有要先处理的，或者放不下，什么都没写；`details.problems` 是全部问题（`FlowProblem[]`） |
 * | `norms_unclear` | 规范说不清，或者有要由角色核的；写明是哪一步、哪一条 |
 * | `flow_changed` | 看过以后做法、必读页、规范或岗位变了；没有打开自己开始、没有让总入口用，也是它 |
 * | `flow_running` | 自己开始时，这一页在这个项目的上一次还没走完 |
 * | `flow_limit` | 同时跑的次数或今天的位置数到了上限 |
 * | `hub_busy` | 此刻读不到知识库或角色的设置，过一会儿原样再来 |
 * | `secret_detected` | 开始时、退回时写的话里有密钥；什么都没写，`details.field` 是哪一栏 |
 * | `idempotency_conflict` | 重发号已经用过一次，这次的内容不一样；什么都没写，`details.run_id` 是原来那次 |
 * | `flow_run_changed` | 决定带的序号不是这次运行最新的一条；什么都没写，页面重新取一次给他看，写好的字留着 |
 * | `flow_not_allowed` | 序号是新的，但这个决定此刻不成立，例如少了这一份就不够了、换上的人不合适 |
 * | `stop_unconfirmed` | 换人时没确认原来那位停手，或者确认的不是他现在的那条领取 |
 */
export interface FlowService {
  /** 这一页在这个项目此刻能不能开始、会是谁做；不写任何东西。会开成普通任务的页、不能用的页返回失败。 */
  preview(workspace: string, page: string): Promise<Result<StartPreview>>
  /** 三种开始都走它；每一种要核的不一样，见 `RunStart`。 */
  startRun(input: RunStart): Promise<Result<{ run_id: string; created: boolean }>>
  /** 新开的在前；`page` 只要这一页做法开的。 */
  runs(workspace: string, limit: number, page?: string): RunSummary[]
  run(run_id: string): Result<RunView | LegacyRunView>
  /** 开始时那一版里，这次运行叫什么、这一步做什么；没有这次运行或这一步时是 null。不读结果单。 */
  stepOf(run_id: string, step: string): { name: string; goal: string } | null
  /** 等使用者的是哪几次运行，一次运行一条；只要数目的（导航、日报、项目列表）用它，不读结果单。 */
  waitingRuns(workspace: string | null): RunWaits[]
  /**
   * 同样这几次，加上要写在页面上的话，新的在前；`workspace` 为 null 时全部项目。停下和轮到他看的和收件箱用同一份判断。
   */
  waitingForYou(workspace: string | null): RunWaiting[]
  /** `seen` 是页面上 `RunView.seq`。返回写完之后的样子。升级前开始的只收停掉。 */
  decide(
    run_id: string,
    decision: FlowDecision,
    seen: number,
  ): Promise<Result<RunView | LegacyRunView>>
  /**
   * bot 按页读：一份结果单的全部字段，长文在前。只给这一轮该看的那几份和它自己交的上一版，领取要此刻有效；其余一律 `not_found`，
   * 和任务不存在时相同。`part` 从 1 数。
   */
  readDoc(
    caller: RoleCaller,
    task_id: string,
    claim_id: string,
    submission_id: string,
    part: number,
  ): Result<FlowDocPage>
}

// ---------- 开始 ----------

/**
 * 开始一次运行。`page` 是做法页的技能名。
 *
 * - 本人：`seen` 是他看到的那一版（`StartPreview.seen`），变了就不开；没看过页面的（命令行）不带。
 * - 总入口：`key` 是它自己给的原号，存的时候加上它的角色标识；这一页要让它用。`allow` 在写入的同一段里问一次：
 *   它此刻还是不是总入口、用到的人（含候补）在不在名单里、今天到没到数；不许就照它的原因返回，什么都没写。
 * - 自己开始：这一页要打开了自己开始，上一次要走完了；要求和号都由这里写。
 *
 * 同一个号的内容一样，返回原来那次、`created` 为假；先认重发，再核别的。
 */
export type RunStart = { workspace: string; page: string } & (
  | { by: { kind: 'user' }; ask: string; key: string; seen?: string | undefined }
  | {
      by: { kind: 'entry'; role: string }
      ask: string
      key: string
      /** 此刻还是不是总入口：每次等待以后、认重发号以前都问。 */
      still: () => Result<null>
      /** 真要新开了才问：名单和今天的次数。 */
      allow: (people: readonly string[]) => Result<null>
    }
  | {
      by: { kind: 'every'; planned: string }
      /** 计划时刻是哪一刻（毫秒），和到点时看到的打开时刻：写之前再核一遍，动过就不开。 */
      at: number
      opened: string
    }
)
/** 该自己开始而没开成的一次；`planned` 是计划时刻，`detail` 写具体哪里有问题。 */
export interface RunMissed {
  workspace: string
  page: string
  planned: string
  reason: FlowMissedReason
  detail?: string | undefined
}

export interface StartPreview {
  graph: StepGraph
  /** 用到的岗位此刻由谁担任；没人的是空的。和 `seen` 是同一次读到的。 */
  posts: { post: string; who: string[] }[]
  playbook: PinnedPage
  reads: PinnedPage[]
  /** 每步是谁；岗位没人时为 null。 */
  definition: FlowDefinition | null
  /** 有一条就不能开始。 */
  problems: FlowProblem[]
  /** 不合适的候补：不挡开始。 */
  notes: FlowProblem[]
  /** 这一版的编号，开始时原样带回来。 */
  seen: string
  /** 岗位都对，此刻仍然开不了的原因，例如规范说不清；能开是 null。 */
  blocked: string | null
}

// ---------- 运行 ----------

/** 页面上写的状态：有停因就是 `paused`，没停而轮到使用者看是 `your_turn`。 */
export type RunStatus = 'running' | 'paused' | 'your_turn' | 'done' | 'stopped'

export interface RunSummary {
  run_id: string
  flow_id: string
  /** 开跑那一版的名字。 */
  name: string
  ask: string
  status: RunStatus
  /** 走到哪了，一句话，例如"合成一稿"；结束了是 null。 */
  at: string | null
  started_at: string
  ended_at: string | null
  /** 谁开始的；升级前的都是本人。 */
  by: FlowStartedBy
  /** 走完了，按最后结果比出来的；没走完、停掉、升级前的是 null。 */
  verdict: RunVerdict | null
  /** 升级前开始的：只看、只能停掉。 */
  legacy: boolean
}

/** 一个人：标识加 `flowPersonName` 给的名字：此刻的显示名，重名的带标识，角色已经删了的就是标识。 */
export interface RunPerson {
  id: string
  name: string
}

/**
 * 一个能点的决定。`blocked` 不是 null 就不给点，写着为什么。这里和停因里的句子，提到 bot 都写 `flowPersonName`
 * 给的名字，页面原样显示。
 */
export interface RunOffer {
  op: FlowOp
  /** 换人：能换成谁，名字同 `RunPerson`；不能换的也在，写着为什么。别的决定没有这一项。 */
  people?: { id: string; name: string; blocked: string | null }[]
  /**
   * 换人时要不要先确认原来那位停手：有就要他勾"aa 已经停手了"，并把 `claim_id` 填进
   * `stopped_claim`。没人领过、已经报失败的没有这一项。
   */
  confirm_stopped?: { claim_id: string; who: RunPerson }
  blocked: string | null
}

export interface RunPauseView {
  pause: FlowPause
  /** 为什么停，给使用者看的一句话。 */
  message: string
  /** 能解除它的动作，不含"停"；对着哪一步哪一格写在里面。 */
  offers: (RunOffer & { step?: string; seat?: number })[]
}

/** 轮到使用者看的一步。 */
export interface RunTurnView {
  step: string
  doc: RunDocView
  /** 退回写到 `doc.step`、`doc.seat` 那一份。 */
  offers: RunOffer[]
}

/** 一份长文：全文，使用者在页面上直接看。 */
export interface RunDocView {
  step: string
  seat: number
  who: RunPerson
  round: number
  submission_id: string
  /** 要看的那一项的名字和内容。 */
  field: string
  text: string
}

export interface RunSeatView {
  seat: number
  state: FlowSeatState
  who: RunPerson
  /** 换过人：现在这位接替的是谁。 */
  instead_of: RunPerson | null
  /** 第几轮；还没建过是 0，2 以上页面写"第 2 轮"。 */
  round: number
  task_id: string | null
  /** 交的时候登记的和自报的；没交过是 null。页面上自报的写明"自报"。 */
  model: SubmissionModel | null
  /** 算数的那份结果；没有是 null。 */
  result: {
    submission_id: string
    summary: string
    /** 长文只写多少字。 */
    fields: { name: string; text: string }[]
  } | null
  /** 让它重做的意见：谁写的、写了什么；第一轮是 null。 */
  back: { by: RunPerson | 'user'; text: string } | null
  /** 没成、缺席的原因。 */
  why: string | null
  /** 等回答时问的是什么；在任务页回答。 */
  question: string | null
  /** 固定的几页里读过哪几页：在做的按这次领取，交了的按算数的那次提交所属的领取；没有人领过是 null。 */
  read: string[] | null
  /** 这一格上能点的，不能点的也列出来写着为什么；没有可点的是空的。 */
  offers: RunOffer[]
}

export interface RunStepView {
  id: string
  /** 做什么；使用者来看的一步是"你来看"。 */
  goal: string
  /** 使用者来看的一步。 */
  owner: boolean
  state: FlowStepState
  /**
   * 复核说要改、使用者决定就用这一版：格子里仍如实写复核选了什么，页面在旁边注明这个决定。新的一稿出来就作废。
   */
  as_is: boolean
  /** 做的时候少了谁的。 */
  missing: { who: RunPerson; why: string }[]
  seats: RunSeatView[]
}

/** 一次在等使用者的运行：只够数数。 */
export interface RunWaits {
  run_id: string
  workspace: string
  /** 这次运行里等他回答、安排的任务：已经算在这一条里，不另外算。 */
  tasks: string[]
}

/** 一次在等使用者的运行，连同要写给他看的。 */
export interface RunWaiting extends RunSummary, RunWaits {
  /** 停下了的在前，然后是轮到他看的；只有 bot 在等他的是空的。 */
  matters: ({ kind: 'paused'; message: string } | { kind: 'your_turn' })[]
  /** 最近一件是什么时候的。 */
  since: string
  /** 停因的话里可能引了外部内容。 */
  external: boolean
}

/** 最后结果：`result` 那一步此刻有效的那一份。 */
export interface RunFinalView extends Pick<RunDocView, 'step' | 'seat' | 'who' | 'round'> {
  task_id: string
  submission_id: string
  summary: string
  /** 长文只写多少字。 */
  fields: { name: string; text: string }[]
  /** 第一份长文的全文；没有长文是 null。 */
  doc: { field: string; text: string } | null
}

export interface RunView extends RunSummary {
  legacy: false
  workspace: string
  /** 这次运行和它全部任务最新一条事件的序号，由账本给（`RunFacts.seq`），决定要原样带回来。 */
  seq: number
  /** 开始时固定的那一份；画流程、写版本都从它来。 */
  definition: FlowDefinition
  pinned: RunPinned
  deadline_at: string
  /** 停因，有几个写几个；没停是空的。 */
  pauses: RunPauseView[]
  /** 轮到使用者看的；停下时也在，但先处理停因。 */
  turns: RunTurnView[]
  /** 从上到下一行一行，同一行里的同时做。 */
  rows: RunStepView[][]
  /** 走完了的最后结果；没走完、停掉，或者没有结果的是 null。 */
  final: RunFinalView | null
  /** 对整次运行的：只有"停"；结束了是空的。 */
  offers: RunOffer[]
}

/** 升级前开始的一次：都从账本直接读，引擎不认它。 */
export interface LegacyRunView extends RunSummary {
  legacy: true
  workspace: string
  seq: number
  /** 它建过的任务，旧的在前。 */
  tasks: { id: string; goal: string; who: RunPerson | null; status: TaskView['status'] }[]
  /** 没走完的只有"停"。 */
  offers: RunOffer[]
}

// ---------- 投影 ----------

/**
 * 账本投影 `flow_runs` 的一行，只由 `flow.*` 事件得出（add-flows 3.2）。走到哪了、停没停
 * 从任务的事件现算，不存在这里。
 */
export interface FlowRunRow {
  run_id: string
  workspace: string
  flow_id: string
  /** 停下不是一种状态：有没有停因看 `pauses`。 */
  state: 'running' | 'done' | 'stopped'
  started_seq: number
  /** 占了几个位置，算当天的合计用。 */
  seats: number
  /** 升级前开始的：没有固定知识，引擎不认。 */
  legacy: boolean
  /** 记过、还没清掉的停因：在这里的不能再记，不在的不能清。运行结束时清空。 */
  pauses: FlowPause[]
  ended_seq: number | null
}
