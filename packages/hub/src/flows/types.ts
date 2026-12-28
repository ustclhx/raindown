import type {
  FlowDecision,
  FlowDefinition,
  FlowDocPage,
  FlowOp,
  FlowPause,
  FlowProblem,
  FlowSeatState,
  FlowStepState,
  FlowTemplate,
  Result,
  SubmissionModel,
} from '@raindown/core'
import type { RoleCaller } from '../delivery/hooks.ts'

/**
 * 工作流的服务与页面之间唯一的接口（add-flows"接口"一节）。页面先对着 `hub/test/flow-fake.ts` 做，
 * 真的服务要过同一组约定测试（`hub/test/flow-contract.ts`）。
 *
 * 除 `readDoc` 外都只给使用者本人。读的都是现算的，不缓存。给人看的句子由服务写好，页面不自己拼原因。
 * 出错用这几个码：
 *
 * | 码 | 什么时候 |
 * |---|---|
 * | `unknown_workspace` | 没有这个项目 |
 * | `flow_not_found`、`flow_run_not_found` | `get` 时没有这个工作流；没有这次运行 |
 * | `invalid_flow` | 存或开跑时核对不过，什么都没写；`details.problems` 是全部问题（`FlowProblem[]`） |
 * | `flow_changed` | 存、删、开跑带的版本不是现在的：别处改过，或者新建时已经有同名的；带了版本而文件不在的，一律当看过之后被删了。只凭文件分不出"删了"和"从来没有过"，不为它另存记录 |
 * | `secret_detected` | 开跑时、退回时写的话里有密钥；什么都没写，`details.field` 是哪一栏 |
 * | `flow_limit` | 同时跑的次数或今天的位置数到了上限 |
 * | `idempotency_conflict` | 开跑用的重发号已经开过一次，这次的内容不一样；什么都没写，`details.run_id` 是原来那次 |
 * | `flow_run_changed` | 决定带的序号不是这次运行最新的一条；什么都没写，页面重新取一次给他看，写好的字留着 |
 * | `flow_not_allowed` | 序号是新的，但这个决定此刻不成立，例如少了这一份就不够了、换上的人不合适 |
 * | `stop_unconfirmed` | 换人时没确认原来那位停手，或者确认的不是他现在的那条领取 |
 * | `invalid_arguments` | 开跑时的话、重发号是空的或太长；决定的写法不对，例如退回时没写话 |
 */
export interface FlowService {
  /** 按名字排；文件写坏了的也在，`broken` 为真。 */
  list(workspace: string): Promise<Result<FlowSummary[]>>
  /** 含此刻的问题：存过之后角色可能变了。 */
  get(workspace: string, id: string): Promise<Result<FlowView>>
  /**
   * 新建给 `seen_version: null`；改给看到的那一版。有问题就不存，一次列出全部。`def.id` 就是文件名，不能改名。
   */
  save(workspace: string, def: unknown, seen_version: string | null): Promise<Result<FlowView>>
  /**
   * 没存之前先核一遍，给选人页用；不写任何东西。写法不对也从 `problems` 给。`models` 是假定几个还没填的人填了什么：
   * 先核过能存，才真的写进角色文件；已经登记了的不看它。
   */
  check(
    workspace: string,
    def: unknown,
    models?: Readonly<Record<string, string>>,
  ): Promise<Result<{ problems: FlowProblem[]; seats: number }>>
  /** 只影响之后的运行，正在跑的照原来的走完。 */
  remove(workspace: string, id: string, seen_version: string): Promise<Result<null>>
  /** 随代码带的模板；加的时候复制进项目，以后互不影响。 */
  templates(): FlowTemplate[]
  /** 能放进位置的人，和已经用过的模型写法。填模型走改角色的那个入口，不在这里。 */
  people(workspace: string): Promise<Result<FlowPeople>>
  /**
   * 按整个请求认 `key`：要求（去掉首尾空白）、工作流、版本都和原来那次一样的，返回原来那次的编号，不再开；有一样
   * 不同就不开，返回 `idempotency_conflict`，`details.run_id` 是原来那次。先认重发，再核版本、问题和上限。
   */
  start(input: {
    workspace: string
    flow: string
    version: string
    ask: string
    key: string
  }): Promise<Result<{ run_id: string }>>
  /** 新开的在前。 */
  runs(workspace: string, limit: number): RunSummary[]
  run(run_id: string): Result<RunView>
  /** 开跑时那一版里，这次运行叫什么、这一步做什么；没有这次运行或这一步时是 null。不读结果单。 */
  stepOf(run_id: string, step: string): { name: string; goal: string } | null
  /** 等使用者的是哪几次运行，一次运行一条；只要数目的（导航、日报、项目列表）用它，不读结果单。 */
  waitingRuns(workspace: string | null): RunWaits[]
  /**
   * 同样这几次，加上要写在页面上的话，新的在前；`workspace` 为 null 时全部项目。停下和轮到他看的和收件箱用同一份判断。
   */
  waitingForYou(workspace: string | null): RunWaiting[]
  /** `seen` 是页面上 `RunView.seq`。返回写完之后的样子。 */
  decide(run_id: string, decision: FlowDecision, seen: number): Promise<Result<RunView>>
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

// ---------- 定义 ----------

export interface FlowSummary {
  id: string
  /** 文件写坏了读不出名字时，和 `id` 一样。 */
  name: string
  use_when: string
  version: string
  /** 一次有几份活。 */
  seats: number
  /** 此刻有没有要先处理的问题；有就不能开跑。 */
  problems: number
  broken: boolean
}

export interface FlowView extends Omit<FlowSummary, 'problems'> {
  workspace: string
  /** 文件写坏了是 null，`problems` 里写着哪里坏；页面只给删，和告诉他文件在哪。 */
  definition: FlowDefinition | null
  /** 相对数据目录的路径。 */
  file: string
  problems: FlowProblem[]
}

export interface FlowPerson {
  id: string
  name: string
  model: string | null
  /** 不能放进位置的原因，例如它能派活；能放是 null。提到 bot 写 `flowPersonName` 给的名字。 */
  blocked: string | null
}
export interface FlowPeople {
  people: FlowPerson[]
  /** 全部角色已经用过的模型写法，去掉重复，填的时候给他挑。 */
  models: string[]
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
  /** 为什么跳过；没跳过是 null。 */
  skipped: string | null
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

export interface RunView extends RunSummary {
  workspace: string
  /** 这次运行和它全部任务最新一条事件的序号，由账本给（`RunFacts.seq`），决定要原样带回来。 */
  seq: number
  deadline_at: string
  /** 停因，有几个写几个；没停是空的。 */
  pauses: RunPauseView[]
  /** 轮到使用者看的；停下时也在，但先处理停因。 */
  turns: RunTurnView[]
  /** 从上到下一行一行，同一行里的同时做。 */
  rows: RunStepView[][]
  /** 走完了：最后一份长文；中途停掉、或者没有长文的是 null。 */
  final: RunDocView | null
  /** 对整次运行的：只有"停"；结束了是空的。 */
  offers: RunOffer[]
}

// ---------- 投影 ----------

/**
 * 账本投影 `flow_runs` 的一行，只由 `flow.*` 五种事件得出（add-flows 3.2）。走到哪了、停没停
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
  /** 记过、还没清掉的停因：在这里的不能再记，不在的不能清。运行结束时清空。 */
  pauses: FlowPause[]
  ended_seq: number | null
}
