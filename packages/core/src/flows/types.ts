import { z } from 'zod'
import type { PinnedDeliverable } from '../deliverables/types.ts'
import type { FlowInput, FlowMissing } from '../ledger/basis.ts'
import type { NormalizedField, SubmissionModel } from '../ledger/delivery.ts'
import type { Principal } from '../principals/types.ts'
import type { FlowDecision, FlowPause } from './decision.ts'
import type { FlowDefinition, FlowProblem, FlowWorkStep } from './schema.ts'

/**
 * 工作流算法的签名（add-flows D1、D3、D9）：全是纯函数，实现在第 2 块，写成
 * `export const nextMoves: NextMoves = …`，类型对不上就编译不过。
 * 都不读文件、账本和时钟；要的事实由调用方从账本取好。
 */

/** 没核过的一条规范：要由哪个角色核，或为什么没带上（读不到知识库时说不出是哪条，`id` 为 null）。 */
export type UncheckedNorm = { id: string; role: string } | { id: string | null; problem: string }

/** 核对人选时看的几项，取自此刻的角色文件。 */
export type FlowRole = Pick<
  Principal,
  'id' | 'name' | 'workspaces' | 'can' | 'reads_external' | 'model'
>

/**
 * 保存、开跑时核整份定义（D1 的表），一次列出全部问题；没有问题是空数组。
 *
 * `shows`：轮到使用者看时稿子一定要在。指的那一步只能有一个位置、那一项必填；这一步可能被跳过、而使用者
 * 这一步仍会轮到的，不收。判法：假定使用者这一步轮到了、而要看的那一步跳过了，按跑了就一定满足的条件两头推：
 *
 * - 跑了的步骤，它的 `when` 成立，被它看的那一步跑了；只有一个上游的，那个上游也跑了；
 * - 会退回的一步，后面有步骤跑了就是它通过了：那一项不是要退回的值，必填而且只有两个可选值时就是另一个；
 * - 第一批一定跑；条件成立（没写 `when` 的算成立）、而且有上游跑了的，就会跑。
 *
 * 推出矛盾就放行，推不出就拒。要通过、要拒绝的例子在 `core/test/fixtures/flow-check-cases.ts`。
 */
export type CheckFlow = (
  def: FlowDefinition,
  ctx: { workspace: string; roles: readonly FlowRole[] },
) => FlowProblem[]

// ---------- 一次运行的事实 ----------

/** 每条事实都带账本序号和时刻；这次上报还没写下的，序号接着最大的往后排。 */
interface FactAt {
  seq: number
  /** 毫秒。 */
  at: number
}
type TaskFact<K extends string, F = unknown> = FactAt & { kind: K; task_id: string } & F

/**
 * 这次运行发生过的事：它的任务的事件和 `flow.*`，按序号从旧到新，由调用方逐条转成这几种。
 * 事件类型对应的写在后面；别的事件（检查结果、自动完成、观察）不用转，但算在 `RunFacts.seq` 里。
 */
export type FlowFact =
  /** `task.created`。 */
  | TaskFact<
      'created',
      {
        step: string
        seat: number
        round: number
        inputs: FlowInput[]
        missing: FlowMissing[]
        to: string
      }
    >
  /** `task.claimed`、`task.reclaimed`：新领、换会话、回答后接着做都是它。 */
  | TaskFact<'claimed', { role: string; claim_id: string }>
  /**
   * `task.submitted`；`choices` 只有可选值字段，`model` 是交的时候记下的。`external` 是交的那一刻这张任务累计的
   * 标记，不只是这条事件带的：提问时、重做的上游带来的都在内。给下游用；核这张任务自己换给谁，看
   * `RunFacts.external`。`unchecked` 是这张任务的规范里没有核过的，给使用者看；没有时不写。
   */
  | TaskFact<
      'submitted',
      {
        unchecked?: readonly UncheckedNorm[]
        role: string
        submission_id: string
        choices: Record<string, string>
        model: SubmissionModel | null
        external: boolean
      }
    >
  /** `task.failed`。 */
  | TaskFact<'failed', { role: string; reason: string }>
  /** `task.blocked` 的提问。 */
  | TaskFact<'asked'>
  /** `task.replied`。 */
  | TaskFact<'answered'>
  /** `task.unblocked` 且 `resumed`：没等到回答就接着做了。 */
  | TaskFact<'resumed'>
  /** `task.claim_expired`。 */
  | TaskFact<'expired'>
  /** `task.handed_off`：没报失败的换人。 */
  | TaskFact<'handed_off', { to: string }>
  /** `task.requeued` 的 `flow_rework`。 */
  | TaskFact<'reworked', { to: string; round: number; inputs: FlowInput[]; missing: FlowMissing[] }>
  /** `task.requeued` 的 `flow_backup`。 */
  | TaskFact<'backup', { to: string }>
  /** `task.cancelled`。 */
  | TaskFact<'cancelled'>
  | (FactAt & { kind: 'decided'; decision: FlowDecision })
  | (FactAt & { kind: 'paused'; pause: FlowPause })
  /** `flow.pause_cleared`。 */
  | (FactAt & { kind: 'pause_cleared'; pause: FlowPause })
  | (FactAt & { kind: 'ended'; how: 'done' | 'stopped' })

export interface RunFacts {
  run_id: string
  workspace: string
  definition: FlowDefinition
  /**
   * 这次运行和它全部任务最新一条事件的序号，含同一批里还没写下的。由账本给，不能从 `facts` 里取最大的：
   * 检查结果、自动完成这些不在里面。
   */
  seq: number
  /**
   * 此刻带外部标记的任务的编号，由账本从投影取，含同一批里还没写下的。标记只增不减，提问时带来、还没交的也在内：
   * 换人、换候补、接着做都要核接手的人能不能读，等交了再看就晚了。
   */
  external: readonly string[]
  /** 开跑的时刻（毫秒）；时限从它算，`more_time` 从点的那一刻重新算。 */
  started_at: number
  facts: readonly FlowFact[]
  /** 此刻的角色，含这次上报之前刚读好的。 */
  roles: readonly FlowRole[]
  /**
   * 这次运行用得到的人里，有的此刻读不出来：不等于不在了，所以这一次不判谁合不合适。停因照记着的，接下来要做的只剩
   * 停掉、结束和到时限停下（这几件不靠读人）；读得出了再算。写着读不出的是哪几处，给使用者看。
   */
  unreadable?: readonly string[]
}

// ---------- 走到哪了 ----------

/** 一个位置的状态，和 design D3 那张表的列一一对应。 */
export const FLOW_SEAT_STATES = [
  'waiting',
  'open',
  'working',
  'asking',
  'answered',
  'expired',
  'submitted',
  'failed',
  'absent',
] as const
/** 依次是：未轮到、待领、在做、等回答、待取、到期、已交、没成、缺席。 */
export type FlowSeatState = (typeof FLOW_SEAT_STATES)[number]

export interface SeatState {
  seat: number
  state: FlowSeatState
  /**
   * 现在是谁。使用者选好的人（`swap`）一直算数，直到再换一次或换成候补；只算选好，不算经手。
   * 没建过任务的是选好的那位，没选过是定义里写的那位。上游重做以后：领过的仍是最后经手的那位，没领过的仍是选好的
   * 那位。
   */
  who: string
  /** 先后经手过这个位置的人，含候补和被换掉的，从先到后；只有领过的才算经手。 */
  handled: string[]
  /** 最近一次换人是谁接替谁；没换过是 null。 */
  instead_of: string | null
  /** 算数的那张任务；未轮到时是 null。 */
  task_id: string | null
  /** 第几轮；还没建过是 0，作废后仍是上次的轮次。 */
  round: number
  /** 现在的领取；没人领过是 null。换人时要确认停手的就是它。 */
  claim_id: string | null
  /** 算数的那份结果；没有是 null。 */
  submission_id: string | null
  /** 没成、缺席的原因。 */
  why: string | null
}

export type FlowStepState =
  /** 上游还没有结论。 */
  | 'waiting'
  /** 有位置在做，或者停在这里。 */
  | 'running'
  /** 每个位置都有结论，或者使用者看过了。 */
  | 'done'
  | 'skipped'
  /** 轮到使用者看。 */
  | 'owner_turn'

export interface StepState {
  id: string
  state: FlowStepState
  /** 这一步看的是上游此刻的哪几份、缺哪几份；还没轮到的是空的。 */
  inputs: FlowInput[]
  missing: FlowMissing[]
  /** 使用者来看的一步是空的。 */
  seats: SeatState[]
  /** 由这一步引起的退回有几次。 */
  backs: number
  /** 退回用完、使用者说就用这一版：这份结论按通过算，条件里要退回的那个值不成立。新的一稿出来就作废。 */
  as_is: boolean
}

/** 从事实算出来的现在，推进、运行页、能不能点都看它。 */
export interface RunState {
  /** 原样是 `RunFacts.seq`；使用者的决定要带着它。 */
  seq: number
  ended: 'done' | 'stopped' | null
  steps: StepState[]
  /** 此刻成立的停因；一个没有就是在跑。 */
  pauses: FlowPause[]
  /** 时限（毫秒）。 */
  deadline: number
  /** 正在做的份数，和 `limits.parallel` 比。 */
  working: number
}
export type ReadRun = (run: RunFacts, now: number) => RunState

// ---------- 接下来做什么 ----------

export interface NewStep {
  step: string
  seat: number
  round: number
  /** 指给谁：此刻的人，已经核过能接。 */
  to: string
  inputs: FlowInput[]
  missing: FlowMissing[]
  /** 上游有外部标记，这张也要带；缺席的那几份也算，它们的原因会写进说明。 */
  external: boolean
}

export interface Moves {
  /** 建新任务。 */
  create: NewStep[]
  /**
   * 重做已经完成的那张：还是最后经手的那位；他已经不合适的，停下请使用者选人，选好的那位来重做。
   * `inputs` 里另加提意见的那一份。上游的外部标记由账本按 `inputs`、`missing` 回查并进来，这里不用给；
   * 核这个人行不行时要算上，缺席的那几份也算。
   */
  rework: {
    task_id: string
    to: string
    round: number
    inputs: FlowInput[]
    missing: FlowMissing[]
  }[]
  /** 报失败的那张换候补。 */
  backup: { task_id: string; to: string }[]
  /** 上游重做，没做完的下游停掉；停掉整次运行时是全部没结束的。 */
  cancel: string[]
  /** 记过、此刻已经不成立的停因，写 `flow.pause_cleared`；先写它，再写 `pause`。运行结束时不用给。 */
  clear: FlowPause[]
  /** 新出现的停因：记过、还没清掉的不再给；清掉以后再出现，就是新的一次。 */
  pause: FlowPause[]
  /** 走完了或被停掉，写 `flow.ended`。 */
  finish: 'done' | 'stopped' | null
}
/** 没有事可做时各项都是空的；同样的事实再算一次，写下之后一定是空的。 */
export type NextMoves = (run: RunFacts, now: number) => Moves

// ---------- 谁能做、能不能点 ----------

export interface FlowUnfit {
  code: 'flow_person_unfit' | 'model_mismatch' | 'flow_paused' | 'flow_full'
  /**
   * `act` 是 `assign` 时给使用者看，写详细原因，提到 bot 写 `flowPersonName` 给的名字；另几种给 bot 看，写标识，
   * 只说它自己哪里不符合、请使用者处理，不提别的步骤、别的稿子、别人的模型和同时在做的另一份。
   */
  message: string
}

/**
 * 这个人此刻能不能做这个位置：不是同一个、不同模型、没经手过独立的另一份、能进项目、能接只读；这张任务带外部标记
 * （`RunFacts.external`），或者要看的几份里有带的，还要能读外部内容。
 * 指派、换人、候补、领取、上报都用它。`act`：
 *
 * - `assign`：指派、换人；
 * - `start`：第一次取这一张，另查停下和名额；
 * - `continue`：换会话、回答后接着做、交结果；
 * - `ask`：提问、报失败。和 `continue` 一样核，只是不要求登记了模型：没登记的要靠提问请使用者补填。
 *
 * 和"不同模型"有关的位置（自己写了要求，或者后面有步骤要求和它不同）没登记模型就不行。
 * `reported` 是交结果时自报的模型。能就返回 null。
 */
export type SeatUnfit = (
  run: RunFacts,
  now: number,
  ask: {
    step: string
    seat: number
    role: FlowRole
    act: 'assign' | 'start' | 'continue' | 'ask'
    reported?: string
  },
) => FlowUnfit | null

/** 使用者的这个决定此刻行不行；不行的返回给他看的原因，提到 bot 写 `flowPersonName` 给的名字。页面上的按钮和中枢收下之前都问它。 */
export type DecisionProblem = (run: RunFacts, now: number, decision: FlowDecision) => string | null

// ---------- 约定和说明 ----------

/** 由 `gives` 生成约定（D2）：名字 `flow-<工作流>-<步骤>`，只有必填一条检查。 */
export type StepDeliverable = (flowId: string, step: FlowWorkStep) => PinnedDeliverable

/** 别人交的一份，写进说明用。`who` 是标识：bot 要拿去对编号。 */
export interface FlowBriefReport {
  who: string
  submission_id: string
  summary: string
  fields: readonly NormalizedField[]
  /** 交它的那一步在这次运行的定义里写的 `gives`：一行一条的按它截，不靠内容猜。 */
  gives: FlowWorkStep['gives']
}
export interface FlowBriefInput {
  step: string
  round: number
  /** 使用者开跑时写的话，一字不缩。 */
  ask: string
  from: FlowBriefReport[]
  missing: { who: string; why: string }[]
  /** 上次的意见：复核交的那一份，或者使用者写的一句（一字不缩）。没退回过是 null。 */
  back: { by: 'user'; note: string } | ({ by: 'role' } & FlowBriefReport) | null
  /** 本人自己交的上一版；前一个人的不给。 */
  mine: string | null
}

/** 说明里 `flow` 一段的写法（D9）；空的几项整项不写。 */
export const flowBrief = z.strictObject({
  step: z.string(),
  round: z.number().int().min(1),
  owner: z.string().meta({ description: '使用者开跑时写的话' }),
  from: z.array(z.string()).optional().meta({
    description: '看的是哪几份，每份一行：谁、编号、摘要和截短的字段',
  }),
  missing: z.array(z.string()).optional().meta({ description: '缺谁和原因' }),
  back: z.string().optional().meta({ description: '上次的意见' }),
  mine: z.string().optional().meta({ description: '你自己的上一版的编号' }),
})
export type FlowBrief = z.infer<typeof flowBrief>

/**
 * 只有必填的几样：使用者的话、各份的作者和编号、缺谁和原因、退回时使用者写的话、自己上一版的编号；
 * 摘要和字段内容一个字不放。
 *
 * 建单之前拿它去试排：放得下多少取决于那张任务带着的规范、技能和置顶记录，没有通用的数，所以不定常量，
 * 用共用规矩第 3 块的 `briefExtraLeft`（`principals/brief-layout.ts`）按实际内容试排：剩下的不到
 * `BRIEF_READ_FIRST_BYTES`（给"还有几条没列全"那句话预留的，见 `principals/brief-trim.ts`）就是放不下。
 * 放不下时这样报：
 *
 * - 开跑：每一步都按最坏的情形先试一遍（上游全到、原因写到最长、规范照此刻的），放不下就不开，
 *   返回 `invalid_flow`，问题的 `code` 是 `too_long`：缩短开跑时的话就行的 `at` 写 `ask`，否则写那一步；
 * - 使用者退回时写的话放不下：返回 `flow_not_allowed`，写好的字留着，请他写短一点；
 * - 推进时（开跑之后规范变长了）：照样建单，固定进任务的规范和技能一条不少，领取时在说明里按
 *   `BRIEF_TRIM_ORDER` 省，省了就带上那句话。不退掉 bot 交的结果，也不停下。
 */
export type FlowBriefRequired = (input: FlowBriefInput) => FlowBrief
/** `room` 是整包还剩多少字节：先缩摘要和字段内容，必填的几样一定在。 */
export type FlowBriefSection = (input: FlowBriefInput, room: number) => FlowBrief

// ---------- 长文 ----------

/**
 * 一份结果单能按页读的全文：全部字段，长文在前，其余按定义里的次序，各以字段名开头。和说明里实际截了哪些无关，
 * 所以什么时候翻页都一样。
 */
export type FlowDocText = (fields: readonly NormalizedField[]) => string
/** 第几页（从 1 数）；不切断一个字。没有这一页返回 null。 */
export type FlowDocPart = (
  text: string,
  part: number,
) => { text: string; next: number | null } | null

// ---------- 模板 ----------

export interface FlowTemplate {
  /** 也是加进项目时先给的标识，重名时页面请他改。 */
  id: string
  name: string
  use_when: string
  /** Raindown 管不到什么，选模板和开跑之前给使用者看。 */
  note: string
  /** 每个位置给人看的叫法，和至少几个人。 */
  places: Record<string, { label: string; need: number }>
  /** 位置上的 `who` 是空的，填好人才能存。 */
  definition: FlowDefinition
}
export type FlowTemplates = () => FlowTemplate[]
