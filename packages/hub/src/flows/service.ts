import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  boardColumn,
  brokenWorkspaceFile,
  type ClaimView,
  canonicalJson,
  clipText,
  decisionProblem,
  EVERY_KEY_PREFIX,
  type EventOf,
  everyKey,
  FLOW_MISSED_DETAIL_MAX,
  FLOW_OWNER,
  FLOW_RUNS_PER_WORKSPACE,
  FLOW_SEATS_PER_DAY,
  FLOW_UNREADABLE,
  type FlowDecision,
  type FlowDefinition,
  type FlowPause,
  type FlowStartedBy,
  fail,
  flowAsk,
  flowDecision,
  flowPersonName,
  flowPersonTag,
  flowSeats,
  flowVersionOf,
  gonePinnedPages,
  graphPeople,
  isTerminalStatus,
  type KnowledgeCreator,
  type KnowledgeSnapshot,
  type KnowledgeSnapshots,
  knowledgeSnapshots,
  loadWorkspacesSync,
  localDate,
  type Moves,
  nextMoves,
  ok,
  PLAYBOOK_UNAVAILABLE_MESSAGE,
  type PlaybookSwitch,
  type Posts,
  type Principal,
  type Provenance,
  parseRoleActor,
  peopleNeeded,
  pinRun,
  playbookOf,
  policiesAtCreate,
  type ReportEveryEntry,
  type Result,
  type RunFacts,
  type RunPinned,
  raindownPaths,
  readAddedAt,
  readPrincipalsNow,
  readRun,
  readWorkspaceItemsSync,
  roleActor,
  runPages,
  type SeatState,
  SUBMISSION_IDEMPOTENCY_KEY_MAX,
  samePause,
  seatUnfit,
  staff,
  stepPages,
  switchedOn,
  type TaskView,
  USER_ACTOR,
} from '@raindown/core'
import { z } from 'zod'
import { isClaimDue } from '../delivery/expiry.ts'
import type { DeliveryHooks, HookRefusal, SettleFn } from '../delivery/hooks.ts'
import { startOfLocalDay } from '../inbox/cadence.ts'
import type { FlowPending, LedgerRunFacts } from '../ledger/flow.ts'
import { spokenSecret } from '../ledger/scrub.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { isReservedIdempotencyKey, taskKeyPrefix } from '../ledger/task-rules.ts'
import { readTaskStage } from '../ledger/task-stage.ts'
import { type PriorStart, sameStart } from './again.ts'
import { flowDrafts, swapDraft } from './apply-moves.ts'
import { flowBasisOf } from './basis.ts'
import { askProblems, flowExtra, noteProblem, readFlowDoc, shownFact } from './doc.ts'
import { type FlowMissedItem, missedItem, missedWhy } from './missed.ts'
import { inOrder } from './order.ts'
import { stillPlanned } from './planned.ts'
import type {
  FlowRunRow,
  FlowService,
  LegacyRunView,
  RunMissed,
  RunSummary,
  RunView,
  RunWaiting,
  RunWaits,
  StartPreview,
} from './types.ts'
import { OWNER_GOAL, runReader } from './view.ts'

/**
 * 工作流的真服务（add-flows 第 4 块）。走到哪了、下一步是什么、谁能做、能不能点，全部问 core 的算法；这里只管取事实、
 * 把算出来的写进账本。凡是要写的，角色文件和账本都在写之前的同一段同步代码里读：交结果、点决定和它带出来的下一步
 * 是同一次写入，有一条写不进去就一条也不写。
 */

export interface FlowServiceOptions {
  ledger: LedgerStore
  /** 数据目录：定义、角色、策略每次现读。 */
  home: string
  /** 知识库快照：开始时固定做法、必读页和规范；缺省按数据目录下的 `brain/` 现取。 */
  knowledge?: KnowledgeSnapshots
  now?: () => number
  logger?: { warn(message: string, detail?: unknown): void }
}

/** 收件箱里现在该有的一条：停下了，或者轮到使用者看。 */
export interface FlowInboxItem {
  item_id: string
  /** 引起它的那条事件。 */
  source_seq: number
  title: string
  body: string
  /** 有的人的设置这一刻读不出来，说不准：已经有这一条的不改它。 */
  keep?: true
  provenance?: Provenance
}

/** 除了页面用的服务，中枢别处要接上的几样。 */
export interface FlowRuntime {
  service: FlowService
  startRun: FlowService['startRun']
  /** 这个项目里这个号（存下来的样子）开过的那一次，项目为 null 是所有项目里；没有是 null。 */
  startedWith(workspace: string | null, key: string): PriorStart | null
  /** 总入口此刻真能用这一页开工：和 `startRun` 新开时核的是同一套。同步。 */
  entryCanStart(i: {
    snap: KnowledgeSnapshot
    added: number | null
    workspace: string
    page: string
    allow: (people: readonly string[]) => Result<null>
  }): boolean
  /** 该自己开始而没开成的记一条；同一个计划时刻已经记过没开成的，返回原来那条。 */
  recordMissed(missed: RunMissed): Result<{ seq: number }>
  /** 这一页在这个项目用到的全部人，含候补；开成普通任务的页是它写的那个岗位。 */
  runPeople(workspace: string, page: string): Promise<Result<string[]>>
  hooks: DeliveryHooks
  /** 角色按页读长文；`service.readDoc` 就是它。 */
  readDoc(
    principal: Principal,
    task_id: string,
    claim_id: string,
    submission_id: string,
    part: number,
  ): ReturnType<FlowService['readDoc']>
  /** 启动时和定时清扫时补一次：到了时限的、角色改过之后能接着走的。 */
  sweep(): Promise<void>
  /** 这次运行此刻该有的收件箱条目；结束了是空的。 */
  inbox(run_id: string): FlowInboxItem[]
  /** 自己开始的走完了，和预期不同、或者写了预期却没有结果，收件箱里写一条；别的都是 null。 */
  unexpected(run_id: string): FlowInboxItem | null
  /** 日报那一天自己开始的里不正常的几次，只看账本：收件箱里收起了也算。 */
  everyTrouble(day: { date: string; from: number; to: number; now: number }): ReportEveryEntry[]
  /** 没开成、之后也没开始过的，每个项目的每一页一条。 */
  missed(): FlowMissedItem[]
  /** 正在跑的几次。 */
  running(): string[]
  /** 这次运行里在等人来的几份，叫谁由通知那边定；结束了是空的。 */
  waiting(run_id: string): FlowWaiting
}

export interface FlowWaiting {
  /** 有的人的设置这一刻读不出来，谁行不行说不准：不叫也不催，下次再看。 */
  unreadable: boolean
  /** 停下了（到了时限、别的停因）：只看账本和时刻，设置读不出来时也说得准。 */
  stopped: boolean
  /** 同时在做的还空几个位置。 */
  free: number
  /** 按步骤的先后，同一步里按位置。 */
  seats: {
    task_id: string
    who: string
    /** 手上接着做的，停下时也照常做；不是的都是新领。 */
    held: boolean
    /** 他此刻来：`slot` 要占一个空位；`go_on` 手上的接着做，不占；`no` 停着或者人不合适，来了也领不到。 */
    may: 'slot' | 'go_on' | 'no'
  }[]
}

/** 和 `flow.started` 核的一样。 */
const startWords = z.object({
  ask: flowAsk,
  key: z.string().min(1).max(SUBMISSION_IDEMPOTENCY_KEY_MAX),
})
const LATER = `${FLOW_UNREADABLE}，过一会儿再试`
const RESERVED_KEY = `重发号不能用 role: 和 ${EVERY_KEY_PREFIX} 开头，这两个留给系统`
const LEGACY_CLAIM = '这次运行是升级前开始的，新版接不着做，领不了。等使用者处理，不用再试'
const LEGACY = '这一次是升级前开始的，新版接不着做。可以停掉；还需要的话，按做法页重新开一次'

/** 没有这个项目；项目的设置这一刻读不出来的，不说没有。 */
function noProject(home: string, workspace: string): Result<never> | null {
  const loaded = existsSync(raindownPaths(home).workspaces) ? loadWorkspacesSync(home) : null
  if (loaded?.ok && loaded.data.workspaces.some((w) => w.ref === workspace)) return null
  return !loaded?.ok || brokenWorkspaceFile(home, workspace) !== null
    ? fail('retryable', 'hub_busy', LATER)
    : fail('failure', 'unknown_workspace', `没有项目 ${workspace}`)
}

/** 此刻开始会是什么样。 */
interface Plan extends Omit<StartPreview, 'blocked'> {
  pinned: Result<RunPinned>
  switches: Partial<PlaybookSwitch>
  /** 用到的全部人，含候补。 */
  people: readonly string[]
}

type RunStartedNow = Extract<EventOf<'flow.started'>['payload'], { pinned: unknown }>

/** 自己开始的没有人写话，由中枢照固定的句式写。 */
const everyAsk = (page: string, planned: string): string =>
  `按时自己开始，没有另外的要求：做法是 ${page}，计划时刻 ${planned.replace('T', ' ')}。照做法页做。`

const badInput = (error: z.ZodError): Result<never> =>
  fail('usage', 'invalid_arguments', error.issues[0]?.message ?? '')

/** 此刻的人；设置读不出来的在 `unreadable`，全都说不准时 `whole` 写着是哪个目录。 */
interface People extends Omit<ReturnType<typeof readPrincipalsNow>, 'principals'> {
  roles: readonly Principal[]
}
type StartedPayload = Extract<EventOf<'flow.started'>['payload'], { pinned: unknown }>
const nothing = (m: Moves): boolean =>
  m.finish === null &&
  [m.create, m.rework, m.backup, m.cancel, m.clear, m.pause].every((x) => x.length === 0)

export function createFlowRuntime(o: FlowServiceOptions): FlowRuntime {
  const { ledger, home } = o
  const now = o.now ?? Date.now
  const knowledge = o.knowledge ?? knowledgeSnapshots(raindownPaths(home).brain)

  // ---------- 此刻的事实 ----------

  /** 此刻读得出的角色，和读不出的是哪几个；同步读，之后到写入没有等待。 */
  const peopleNow = (): People => {
    const { principals, ...rest } = readPrincipalsNow(home)
    return { roles: principals, ...rest }
  }
  /** 这几个人里读不出来的，要修哪几处；都读得出是空的。 */
  const unreadableOf = ({ unreadable, whole }: People, ids: readonly string[]): string[] =>
    whole !== null ? [whole] : [...new Set(ids.flatMap((id) => unreadable.get(id) ?? []))]
  const readFacts = (run_id: string, pending?: FlowPending) => {
    const facts = ledger.flowFacts(run_id, pending)
    return facts === null ? null : { ...facts, facts: facts.facts.map(shownFact) }
  }
  /** 账本写到第几条时读的；同一刻的页面、收件箱、通知、排队共用一份。 */
  let same = { seq: -1, runs: new Map<string, ReturnType<typeof readFacts>>() }
  const sharedFacts = (run_id: string) => {
    if (ledger.writing()) return readFacts(run_id)
    const seq = ledger.seq()
    if (same.seq !== seq) same = { seq, runs: new Map() }
    const known = same.runs.get(run_id)
    if (known !== undefined) return known
    const facts = readFacts(run_id)
    same.runs.set(run_id, facts)
    return facts
  }
  /** `lost`：刚核过、历史里已经没有的页；没有核的按停因里记着的。 */
  const factsOf = (
    run_id: string,
    people: People = peopleNow(),
    { pending, lost }: { pending?: FlowPending; lost?: readonly string[] } = {},
  ): (RunFacts & LedgerRunFacts) | null => {
    const facts = pending === undefined ? sharedFacts(run_id) : readFacts(run_id, pending)
    if (facts === null) return null
    const unreadable = unreadableOf(people, peopleNeeded(facts))
    return {
      ...facts,
      roles: people.roles,
      pages: stepPages(home, facts.pinned),
      lost:
        lost ??
        (ledger.flowRun(run_id)?.pauses ?? []).flatMap((p) =>
          p.reason === 'person_unfit' && p.lost_page !== undefined ? [p.lost_page] : [],
        ),
      ...(unreadable.length > 0 ? { unreadable } : {}),
    }
  }
  const startedOf = (row: FlowRunRow) =>
    ledger.eventsAfter(row.started_seq - 1, {}, 1)[0] as EventOf<'flow.started'>
  /**
   * 推进要用的，写之前异步读好：此刻的策略版本，和固定的页里历史中已经没有的。暂时读不出来的，这一次不推进（F4）：
   * 不能当成丢了，也不能当成还在。
   */
  const prepare = async (run_id: string): Promise<Result<{ policy: string; lost: string[] }>> => {
    const facts = sharedFacts(run_id)
    const gone = facts === null ? ok([]) : await gonePinnedPages(home, runPages(facts.pinned))
    return gone.ok ? ok({ policy: policiesAtCreate(home).version, lost: gone.data }) : gone
  }
  const runGone = () => fail('failure', 'flow_run_not_found', '没有这次运行')

  /** 和补话、点头同一个判断；使用者写的照原样存，所以像密钥的整条不收。 */
  const secret = (text: string) => spokenSecret(text, (t) => ledger.containsKnownSecret(t))

  // ---------- 运行 ----------

  const newRunId = (): string => {
    const id = `r-${randomBytes(8).toString('hex')}`
    return ledger.flowRun(id) === null ? id : newRunId()
  }

  /** 升级前开始的一次（F10）：从账本直接读，不经过引擎。 */
  function legacySummary(row: FlowRunRow): RunSummary {
    const started = startedOf(row)
    const { definition, ask } = started.payload
    const ended = row.ended_seq === null ? null : ledger.eventsAfter(row.ended_seq - 1, {}, 1)[0]
    return {
      run_id: row.run_id,
      flow_id: row.flow_id,
      name: definition.name,
      ask,
      status: row.state === 'running' ? 'paused' : row.state,
      at: null,
      started_at: started.ts,
      ended_at: ended?.ts ?? null,
      by: { kind: 'user' },
      verdict: null,
      legacy: true,
    }
  }
  function legacyView(row: FlowRunRow): LegacyRunView {
    const { roles } = peopleNow()
    const person = (id: string) => ({ id, name: flowPersonName(roles, id) })
    return {
      ...legacySummary(row),
      legacy: true,
      workspace: row.workspace,
      seq: ledger.flowRunSeq(row.run_id),
      tasks: ledger.flowTasks(row.run_id).flatMap((id) => {
        const task = ledger.getTask(id)
        if (task === null) return []
        const who =
          parseRoleActor(ledger.taskClaims(id).at(-1)?.claimant ?? '') ??
          task.contract.assignee ??
          null
        const { goal } = task.contract
        return [{ id, goal, who: who === null ? null : person(who), status: task.status }]
      }),
      offers: row.state === 'running' ? [{ op: 'stop', blocked: null }] : [],
    }
  }

  /** 这次运行此刻的样子；`rows` 之外的几处也用它算出来的状态。 */
  function reader(run_id: string, people?: People) {
    const row = ledger.flowRun(run_id)
    const facts = row === null ? null : factsOf(run_id, people)
    if (row === null || facts === null) return null
    const ended = row.ended_seq === null ? null : ledger.eventsAfter(row.ended_seq - 1, {}, 1)[0]
    // 旧运行没有事实，到不了这里。
    const { ask, by } = startedOf(row).payload as StartedPayload
    return runReader({
      ledger,
      facts,
      ask,
      by,
      ended_at: ended?.ts ?? null,
      now: now(),
    })
  }
  const viewRun = (run_id: string): Result<RunView | LegacyRunView> => {
    const row = ledger.flowRun(run_id)
    if (row?.legacy) return ok(legacyView(row))
    const r = reader(run_id)
    return r === null ? runGone() : ok(r.view())
  }

  /** 算出接下来该写的；没有可写的是空的。 */
  function draftsNow(
    facts: RunFacts & LedgerRunFacts,
    roles: readonly Principal[],
    policyVersion: string,
    at: number,
  ): EventInput[] {
    const moves = nextMoves(facts, at)
    return nothing(moves) ? [] : flowDrafts(facts, moves, policyVersion, roles, at)
  }

  /** 说法和账本写入那一处一样。 */
  const hasSecret = (field: string) =>
    fail('failure', 'secret_detected', `「${field}」里有密钥，没有收。请删掉密钥再写`, { field })

  // ---------- 开始 ----------

  /** 此刻按这份快照开始会是什么样：同步，之后到写入没有等待。 */
  function planNow(
    snap: KnowledgeSnapshot,
    workspace: string,
    page: string,
    people: People,
    creator: KnowledgeCreator,
    at: number,
  ): Result<Plan> {
    const found = playbookOf(snap, page, workspace)
    if (!found.ok) return found
    if (found.data.opens !== 'run')
      return fail(
        'usage',
        'invalid_arguments',
        `做法 ${page} 开出来的是一张普通任务，不是一次运行；直接用它建任务`,
      )
    const { graph, playbook, reads } = found.data
    const items = readWorkspaceItemsSync(home, workspace)
    if (items === null) return fail('retryable', 'hub_busy', LATER)
    const used = graphPeople(graph, items.posts)
    if (unreadableOf(people, used).length > 0) return fail('retryable', 'hub_busy', LATER)
    const steps = Object.fromEntries(graph.steps.map((s) => [s.id, { reads: s.reads }]))
    const staffed = staff(graph, {
      workspace,
      posts: items.posts,
      broken: items.problems,
      roles: people.roles,
      pages: stepPages(home, { playbook, pages: reads, steps }),
    })
    const posts = [...new Set(graph.steps.map((s) => s.post))].sort()
    const today = localDate(new Date(at))
    const pinned = pinRun(snap, found.data, { workspace, today, creator })
    const seen = createHash('sha256')
      .update(
        canonicalJson([
          [playbook, ...reads].map((p) => [p.id, p.content]),
          posts.map((post) => [post, items.posts[post] ?? null]),
          pinned.ok
            ? Object.entries(pinned.data.steps).map(([step, { norms }]) => [
                step,
                pinned.data.norms.filter((n) => norms.includes(n.id)).map((n) => [n.id, n.digest]),
              ])
            : null,
        ]),
      )
      .digest('hex')
      .slice(0, 16)
    return ok({
      graph,
      playbook,
      reads,
      posts: posts.map((post) => ({ post, who: items.posts[post] ?? [] })),
      seen,
      ...staffed,
      switches: items.playbooks[page] ?? {},
      people: used,
      pinned,
    })
  }

  /** 这一页最近一次从没有到有，是什么时候；删了又用同名重建的，以前打开的不算。 */
  const addedAt = (snap: KnowledgeSnapshot, page: string): Promise<Result<number | null>> =>
    snap.state === 'ok' && snap.commit !== null
      ? readAddedAt(raindownPaths(home).brain, snap.commit, `skills/${page}/SKILL.md`)
      : Promise.resolve(ok(null))

  const preview: FlowService['preview'] = async (workspace, page) => {
    const none = noProject(home, workspace)
    if (none !== null) return none
    const snap = await knowledge.take()
    const plan = planNow(snap, workspace, page, peopleNow(), { kind: 'user' }, now())
    if (!plan.ok) return plan
    const { pinned, switches: _switches, people: _people, ...shown } = plan.data
    return ok({ ...shown, blocked: pinned.ok ? null : pinned.error.message })
  }

  const startedWith: FlowRuntime['startedWith'] = (workspace, key) => {
    const prior = ledger
      .eventsByPayload('flow.started', 'key', key)
      .find((e): e is EventOf<'flow.started'> => workspace === null || e.workspace === workspace)
    return prior === undefined
      ? null
      : {
          ...{ run_id: prior.payload.run_id, workspace: prior.workspace as string },
          ...{ page: prior.payload.flow_id, ask: prior.payload.ask },
          ...('seen' in prior.payload ? { seen: prior.payload.seen } : {}),
        }
  }

  /** 新开一次还差什么：和重发无关的都在这里核，开工和列能用的做法用同一套。同步，之后到写入没有等待。 */
  function openable(i: {
    snap: KnowledgeSnapshot
    /** 这一页最近一次从没有到有的时刻；本人开的用不着。 */
    added: number | null
    workspace: string
    page: string
    by: FlowStartedBy['kind']
    ask: string
    seen?: string | undefined
    allow?: (people: readonly string[]) => Result<null>
    /** 自己开始的：计划时刻是哪一刻，和到点时看到的打开时刻。 */
    due?: { at: number; opened: string }
    people: People
    at: number
  }): Result<{ definition: FlowDefinition; pinned: RunPinned; seen: string }> {
    const { workspace, page, by, at } = i
    const creator: KnowledgeCreator =
      by === 'entry' ? { kind: 'role', workspaces: [] } : { kind: 'user' }
    const planned = planNow(i.snap, workspace, page, i.people, creator, at)
    if (!planned.ok) return planned
    const { graph, definition, problems, pinned, switches, seen } = planned.data
    if (i.seen !== undefined && i.seen !== seen)
      return fail(
        'failure',
        'flow_changed',
        '做法、必读页、规范或岗位刚才变了，请看过现在的样子再开始',
      )
    if (by === 'entry' && !switchedOn(switches.entry, i.added))
      return fail('failure', 'flow_changed', `做法 ${page} 在这个项目没有让总入口用`)
    const allowed = i.allow?.(planned.data.people)
    if (allowed?.ok === false) return allowed
    if (i.due !== undefined) {
      if (graph.every === null || !switchedOn(switches.auto, i.added))
        return fail('failure', 'flow_changed', `做法 ${page} 在这个项目没有打开自己开始`)
      if (switches.auto !== i.due.opened || Date.parse(i.due.opened) >= i.due.at)
        return fail('failure', 'flow_changed', `做法 ${page} 的自己开始刚关过又打开，这一次没有开`)
      if (!stillPlanned(graph.every, i.due.at))
        return fail('failure', 'flow_changed', `做法 ${page} 刚改了时间，已经不是这个时刻开始`)
      if (ledger.flowRuns({ workspace, state: 'running' }).some((r) => r.flow_id === page))
        return fail('failure', 'flow_running', '上一次还没走完，没有再开')
    }
    if (definition !== null && problems.length === 0 && pinned.ok)
      problems.push(...askProblems({ definition, pinned: pinned.data, workspace }, i.ask))
    if (definition === null || problems.length > 0)
      return fail(
        'failure',
        'invalid_flow',
        `有要先处理的地方，没有开始：${problems.map((p) => p.message).join('；')}`,
        { problems },
      )
    if (!pinned.ok) return pinned
    if (ledger.flowRuns({ workspace, state: 'running' }).length >= FLOW_RUNS_PER_WORKSPACE)
      return fail(
        'failure',
        'flow_limit',
        `这个项目已经有 ${FLOW_RUNS_PER_WORKSPACE} 次在跑，等一次结束再开`,
      )
    const day = (n: number) => new Date(startOfLocalDay(at, n)).toISOString()
    const used = ledger.flowSeatsBetween(workspace, day(0), day(1))
    const seats = flowSeats(definition)
    if (used + seats > FLOW_SEATS_PER_DAY)
      return fail(
        'failure',
        'flow_limit',
        `这个项目今天已经开了 ${used} 份活，这次要 ${seats} 份，超过一天 ${FLOW_SEATS_PER_DAY} 份了，明天再开`,
      )
    return ok({ definition, pinned: pinned.data, seen })
  }

  const entryCanStart: FlowRuntime['entryCanStart'] = (i) =>
    openable({ ...i, by: 'entry', ask: '', people: peopleNow(), at: now() }).ok

  const startRun: FlowService['startRun'] = async (input) => {
    const { workspace, page, by } = input
    // 照原样存、照原样比：不先遮，不然两段不同的话遮完一样，会当成同一次。
    const words = startWords.safeParse(
      by.kind === 'every'
        ? { ask: everyAsk(page, by.planned), key: everyKey(page, by.planned) }
        : { ask: 'ask' in input ? input.ask.trim() : '', key: 'key' in input ? input.key : '' },
    )
    if (!words.success) return badInput(words.error)
    const { ask } = words.data
    const seen = 'seen' in input ? input.seen : undefined
    const actor = by.kind === 'user' ? USER_ACTOR : by.kind === 'entry' ? roleActor(by.role) : 'hub'
    const key = `${by.kind === 'entry' ? taskKeyPrefix(actor, 'relayed') : ''}${words.data.key}`
    if (by.kind === 'user' && (isReservedIdempotencyKey(key) || key.startsWith(EVERY_KEY_PREFIX)))
      return fail('failure', 'reserved_idempotency_key', RESERVED_KEY, { field: 'idempotency_key' })
    if (secret(ask)) return hasSecret('开始时写的话')
    const none = noProject(home, workspace)
    if (none !== null) return none
    const again = (): Result<{ run_id: string; created: boolean }> | null => {
      const still = 'still' in input ? input.still() : ok(null)
      if (!still.ok) return still
      // 总入口的号不分项目。
      const prior = startedWith(by.kind === 'entry' ? null : workspace, key)
      if (prior !== null) return sameStart(prior, { workspace, page, ask, seen })
      return ledger.findTaskByIdempotencyKey(key) === null
        ? null
        : fail('failure', 'idempotency_conflict', '这个重发号已经建过一张任务，没有开', {
            field: 'idempotency_key',
          })
    }
    const early = again()
    if (early !== null) return early
    const snap = await knowledge.take()
    const added = by.kind === 'user' ? ok(null) : await addedAt(snap, page)
    if (!added.ok) return again() ?? fail('retryable', 'hub_busy', PLAYBOOK_UNAVAILABLE_MESSAGE)
    // 等的时候可能同一个请求又来了一次、岗位和角色也可能改了：全部在写之前这一段里核。
    const run_id = newRunId()
    return ledger.withTaskSnapshot<{ run_id: string; created: boolean }>(run_id, (task, tx) => {
      const late = again()
      if (late !== null) return late
      const at = task.now
      const people = peopleNow()
      const open = openable({
        ...{ snap, added: added.data, workspace, page, by: by.kind, ask, seen, people, at },
        ...('allow' in input ? { allow: input.allow } : {}),
        ...('opened' in input ? { due: { at: input.at, opened: input.opened } } : {}),
      })
      if (!open.ok) return open
      const { definition, pinned } = open.data
      tx.append(
        [
          {
            type: 'flow.started',
            workspace,
            payload: {
              run_id,
              flow_id: page,
              version: flowVersionOf(definition),
              definition,
              pinned,
              by,
              seen: open.data.seen,
              ask,
              key,
            },
          },
        ],
        { actor, at },
      )
      const facts = factsOf(run_id, people) as RunFacts & LedgerRunFacts
      const next = draftsNow(facts, people.roles, policiesAtCreate(home).version, at)
      tx.append(next, { actor: 'hub', at })
      return ok({ run_id, created: true })
    })
  }

  const recordMissed: FlowRuntime['recordMissed'] = ({
    workspace,
    page,
    planned,
    reason,
    detail,
  }) => {
    const key = everyKey(page, planned)
    const at = (type: 'flow.started' | 'flow.missed') =>
      ledger.eventsByPayload(type, 'key', key).find((e) => e.workspace === workspace)
    const prior = at('flow.missed')
    if (prior !== undefined) return ok({ seq: prior.seq })
    if (at('flow.started') !== undefined)
      return fail('failure', 'idempotency_conflict', '这个计划时刻已经开始过一次')
    const why = detail === undefined ? {} : { detail: clipText(detail, FLOW_MISSED_DETAIL_MAX) }
    const written = ledger.append(
      { type: 'flow.missed', workspace, payload: { page, planned, key, reason, ...why } },
      { actor: 'hub', at: now() },
    )
    return written.ok ? ok({ seq: written.data.seq }) : written
  }

  const runPeople: FlowRuntime['runPeople'] = async (workspace, page) => {
    const found = playbookOf(await knowledge.take(), page, workspace)
    if (!found.ok) return found
    const posts: Posts = readWorkspaceItemsSync(home, workspace)?.posts ?? {}
    const book = found.data
    return ok(
      book.opens === 'run'
        ? graphPeople(book.graph, posts)
        : book.post === null
          ? []
          : [...(posts[book.post] ?? [])],
    )
  }

  // ---------- 使用者的决定 ----------

  const decide: FlowService['decide'] = async (run_id, raw, seen) => {
    const run = ledger.flowRun(run_id)
    if (run === null) return runGone()
    const parsed = flowDecision.safeParse(raw)
    if (!parsed.success) return badInput(parsed.error)
    const d: FlowDecision = parsed.data
    if (d.op === 'rework' && secret(d.note)) return hasSecret('退回时写的话')
    if (run.legacy) return stopLegacy(run, d, seen)
    // 停掉不靠读知识库。
    const made = d.op === 'stop' ? ok(null) : await prepare(run_id)
    if (!made.ok) return made
    const checked = made.data === null ? {} : { lost: made.data.lost }
    const written = ledger.withTaskSnapshot<null>(run_id, (snap, tx) => {
      const at = snap.now
      const row = ledger.flowRun(run_id) as FlowRunRow
      const people = peopleNow()
      const { roles } = people
      const facts = factsOf(run_id, people, checked) as RunFacts & LedgerRunFacts
      if (seen !== facts.seq)
        return fail('failure', 'flow_run_changed', '刚刚又有了新的进展，请看过现在的样子再点')
      // 换上的这一位可能不在这次运行用得到的人里：读不出来不等于不在了。
      if (d.op === 'swap' && unreadableOf(people, [d.to]).length > 0)
        return fail('failure', 'flow_not_allowed', `${FLOW_UNREADABLE}，过一会儿再点`)
      const problem = decisionProblem(facts, at, d)
      if (problem !== null) return fail('failure', 'flow_not_allowed', problem)
      if (d.op === 'rework') {
        const long = noteProblem(facts, startedOf(row).payload.ask, d.step, d.note)
        if (long !== null) return fail('failure', 'flow_not_allowed', long)
      }
      const user: EventInput[] = [
        {
          type: 'flow.decided',
          workspace: facts.workspace,
          payload: { run_id, seen, ...d },
        } as EventInput,
      ]
      if (d.op === 'swap') {
        const seat = readRun(facts, at)
          .steps.find((s) => s.id === d.step)
          ?.seats.at(d.seat - 1) as SeatState
        // 确认的要是他现在的那条领取，没人领着的不用确认。
        if ((seat.claim_id ?? undefined) !== d.stopped_claim)
          return fail('failure', 'stop_unconfirmed', '请先确认原来那位已经停手')
        const to = roles.find((r) => r.id === d.to) as Principal
        if (seat.task_id !== null && seat.state !== 'failed')
          user.push(swapDraft(ledger, facts.workspace, seat.task_id, to, at))
      }
      tx.append(user, { actor: USER_ACTOR, at })
      const after = factsOf(run_id, people, checked) as RunFacts & LedgerRunFacts
      const next = draftsNow(after, roles, made.data?.policy ?? '', at)
      if (next.length > 0) tx.append(next, { actor: 'hub', at })
      return ok(null)
    })
    return written.ok ? viewRun(run_id) : written
  }

  /** 升级前开始的只能停掉：没结束的任务在同一批里取消，再记运行结束（F10）。 */
  function stopLegacy(row: FlowRunRow, d: FlowDecision, seen: number): Result<LegacyRunView> {
    const { run_id, workspace } = row
    const written = ledger.withTaskSnapshot<null>(run_id, (snap, tx) => {
      if (seen !== ledger.flowRunSeq(run_id))
        return fail('failure', 'flow_run_changed', '刚刚又有了新的进展，请看过现在的样子再点')
      if (d.op !== 'stop' || ledger.flowRun(run_id)?.state !== 'running')
        return fail(
          'failure',
          'flow_not_allowed',
          d.op === 'stop' ? '这次运行已经结束了' : `${LEGACY}`,
        )
      tx.append([{ type: 'flow.decided', workspace, payload: { run_id, seen, op: 'stop' } }], {
        actor: USER_ACTOR,
        at: snap.now,
      })
      const left = ledger.flowTasks(run_id).filter((id) => {
        const status = ledger.getTask(id)?.status
        return status !== undefined && !isTerminalStatus(status)
      })
      tx.append(
        [
          ...left.map(
            (task_id): EventInput => ({ type: 'task.cancelled', task_id, workspace, payload: {} }),
          ),
          { type: 'flow.ended', workspace, payload: { run_id, how: 'stopped' } },
        ],
        { actor: 'hub', at: snap.now },
      )
      return ok(null)
    })
    return written.ok ? ok(legacyView(ledger.flowRun(run_id) as FlowRunRow)) : written
  }

  // ---------- 接入点 ----------

  const refusalOf = (u: ReturnType<typeof seatUnfit>): HookRefusal | null =>
    u === null ? null : { code: u.code, message: u.message }

  /** 以这次请求刚认出来的那一份为准，其余的现读。 */
  const peopleWith = (role: Principal): People => {
    const { roles, unreadable, whole } = peopleNow()
    return {
      roles: [...roles.filter((r) => r.id !== role.id), role],
      unreadable: new Map([...unreadable].filter(([id]) => id !== role.id)),
      whole,
    }
  }

  const hooks: DeliveryHooks = {
    beforeTasks: () => null,

    refuse(task, role, act, arrived = now()) {
      const at = flowBasisOf(task)
      if (at === null) return null
      const { claim } = task
      // 升级前开始的谁也领不到，手上的接着做也算；已经领着的交结果照收。
      if (ledger.isLegacyRun(at.run_id))
        return act === 'report' ? null : { code: 'flow_paused', message: LEGACY_CLAIM }
      const mine = claim !== null && parseRoleActor(claim.claimant) === role.id
      // 手上没有领取的来报，照没有工作流时处理：重发给回执，被换掉的说领取已经失效。
      if (act === 'report' && !mine) return null
      // 自己的已经到期、清扫还没写下：由领取和上报那边当场写到期，说领取已经失效。
      if (mine && isClaimDue(claim, arrived)) return null
      const facts = factsOf(at.run_id, peopleWith(role))
      if (facts === null) return null
      const { step, seat } = at
      return refusalOf(
        seatUnfit(facts, now(), {
          step,
          seat,
          role,
          act:
            act === 'assign'
              ? 'assign'
              : act === 'report'
                ? // 模型在结算那里连同自报的一起核：提问、报失败不要求登记过。
                  'ask'
                : actOf(claim, role.id),
        }),
      )
    },

    briefExtra(task: TaskView, claim: ClaimView, room: number) {
      const at = flowBasisOf(task)
      const row = at === null ? null : ledger.flowRun(at.run_id)
      const facts = row === null ? null : factsOf(row.run_id)
      if (row === null || facts === null) return null
      return flowExtra(ledger, facts, startedOf(row).payload.ask, task, claim, room, now())
    },

    async prepareSettle(task): Promise<SettleFn | null> {
      const at = flowBasisOf(task)
      if (at === null) return null
      const { run_id, step, seat } = at
      if (ledger.isLegacyRun(run_id)) return () => ok([])
      const made = await prepare(run_id)
      return (outcome, when) => {
        if (!made.ok) return made
        const { policy, lost } = made.data
        const people = peopleNow()
        const { roles } = people
        const role = roles.find((r) => roleActor(r.id) === ledger.activeClaim(task.id)?.claimant)
        if (outcome.kind === 'done') {
          if (role === undefined) return fail('failure', 'flow_paused', LATER)
          const reported = outcome.submission.model?.reported
          const unfit = seatUnfit(factsOf(run_id, people, { lost }) as RunFacts, when, {
            step,
            seat,
            role,
            act: 'continue',
            ...(reported === undefined ? {} : { reported }),
          })
          if (unfit !== null) return fail('failure', unfit.code, unfit.message)
        }
        const pending: FlowPending = { kind: 'report', task_id: task.id, outcome, at: when }
        const facts = factsOf(run_id, people, { pending, lost }) as RunFacts & LedgerRunFacts
        return ok(draftsNow(facts, roles, policy, when))
      }
    },
    async prepareClaim(role, task) {
      const at = task === null ? null : flowBasisOf(task)
      if (task !== null && at === null) return ok(null)
      const runs =
        at !== null
          ? [at.run_id]
          : running()
              .filter((r) => !r.legacy)
              .map((r) => r.run_id)
              .filter((id) => waiting(id).seats.some((s) => s.who === role.id && !s.held))
      for (const run_id of runs) {
        if (ledger.isLegacyRun(run_id)) continue
        const made = await prepare(run_id)
        if (!made.ok) return made
        const { lost } = made.data
        if (lost.length === 0) continue
        const moved = advance(run_id, made.data)
        if (!moved.ok) return moved
        const facts = factsOf(run_id, peopleWith(role), { lost })
        if (at === null || task === null || facts === null) continue
        const { step, seat } = at
        const act = actOf(task.claim, role.id)
        const stop = seatUnfit(facts, now(), { step, seat, role, act })
        if (stop !== null) return fail('failure', stop.code, stop.message)
      }
      return ok(null)
    },
  }

  const readDoc: FlowRuntime['readDoc'] = (principal, task_id, claim_id, submission_id, part) =>
    readFlowDoc(
      ledger,
      (id) => factsOf(id, peopleWith(principal)),
      principal,
      { task_id, claim_id, submission_id, part },
      now(),
    )

  // ---------- 清扫 ----------

  /** 按刚读好的往下走；没有可写的一条也不写。 */
  const advance = (
    run_id: string,
    { policy, lost }: { policy: string; lost: readonly string[] },
  ): Result<null> =>
    ledger.withTaskSnapshot<null>(run_id, (snap, tx) => {
      const people = peopleNow()
      const facts = factsOf(run_id, people, { lost }) as RunFacts & LedgerRunFacts
      const next = draftsNow(facts, people.roles, policy, snap.now)
      if (next.length > 0) tx.append(next, { actor: 'hub', at: snap.now })
      return ok(null)
    })

  async function sweep(): Promise<void> {
    const stuck = (run_id: string, lost: readonly string[]) =>
      !nothing(nextMoves(factsOf(run_id, peopleNow(), { lost }) as RunFacts, now()))
    for (const { run_id, legacy } of ledger.flowRuns({ state: 'running' })) {
      if (legacy) continue
      try {
        const made = await prepare(run_id)
        if (made.ok && !stuck(run_id, made.data.lost)) continue
        const r = made.ok ? advance(run_id, made.data) : made
        if (!r.ok) o.logger?.warn('工作流没能推进', { run_id, code: r.error.code })
      } catch (err) {
        o.logger?.warn('工作流没能推进', { run_id, error: String(err) })
      }
    }
  }

  // ---------- 收件箱 ----------

  /** 停下了的、轮到使用者看的，各自由哪条事件引起；结束了是 null。收件箱和“等你”都从这里来。不读结果单。 */
  function mattersOf(run_id: string, people = peopleNow()) {
    const row = ledger.flowRun(run_id)
    const facts = row === null ? null : factsOf(run_id, people)
    const r = row?.state === 'running' ? reader(run_id, people) : null
    if (row === null || facts === null || r === null) return null
    // 话里可能引了带外部标记的内容，整条跟着带标记。
    const marked = facts.external[0]
    const mark = marked === undefined ? undefined : ledger.taskObservation(marked)?.external
    const notedAt = (pause: FlowPause) =>
      facts.facts.findLast((f) => f.kind === 'paused' && samePause(f.pause, pause))?.seq as number
    const paused = row.pauses.map((pause) => ({
      // 记下的停因，不是此刻算出来的：点了决定还没清掉的，条目还在。
      pause,
      seq: notedAt(pause),
    }))
    const turns = r.turns().map(({ id: step }) => {
      // 前面任何一份重交过，就是新的一次看稿。
      const inputs = r.state.steps.find((s) => s.id === step)?.inputs ?? []
      const seq = Math.max(
        ...facts.facts.flatMap((f) =>
          f.kind === 'submitted' && inputs.some((i) => i.submission_id === f.submission_id)
            ? [f.seq]
            : [],
        ),
      )
      return { seq, step }
    })
    return {
      row,
      name: facts.definition.name,
      unreadable: facts.unreadable,
      r,
      mark,
      paused,
      turns,
    }
  }

  const legacyItem = (row: FlowRunRow): FlowInboxItem => ({
    item_id: `flow.${row.started_seq}`,
    source_seq: row.started_seq,
    title: `[${row.workspace}] 升级前开始的，接不着做了：${startedOf(row).payload.definition.name}`,
    body: ['来源：工作流', `${LEGACY}。`, `去处理：/ui/runs/${row.run_id}`].join('\n'),
  })

  function inbox(run_id: string): FlowInboxItem[] {
    const old = ledger.flowRun(run_id)
    if (old?.legacy) return old.state === 'running' ? [legacyItem(old)] : []
    const people = peopleNow()
    const roles = people.roles.map((p) => ({ ...p, name: flowPersonTag(p.name, p.id) }))
    const m = mattersOf(run_id, { ...people, roles })
    if (m === null) return []
    const item = (id: string, source_seq: number, what: string, message: string) => ({
      item_id: `flow.${id}`,
      source_seq,
      title: `[${m.row.workspace}] ${what}：${m.name}`,
      body: ['来源：工作流', message, `去处理：/ui/runs/${run_id}`].join('\n'),
      ...(m.mark ? { provenance: m.mark } : {}),
    })
    return [
      ...m.paused.map((p) => ({
        ...item(String(p.seq), p.seq, '工作流停下了', m.r.pauseMessage(p.pause)),
        // 到时限那条不靠读人，照常改，写明读不出的是哪几处。
        ...(m.unreadable && p.pause.reason !== 'deadline' ? { keep: true as const } : {}),
      })),
      ...m.turns.map((t) =>
        item(`${t.seq}.${t.step}`, t.seq, '轮到你看', '稿子好了，看过说可以，或者退回让它再改。'),
      ),
    ]
  }

  /** 自己开始的、写了预期的走完了，交来的不是预期那个。 */
  function offTarget(run_id: string) {
    const row = ledger.flowRun(run_id)
    if (row?.state !== 'done' || row.legacy) return null
    const { by, definition } = startedOf(row).payload as RunStartedNow
    const [expected] = Object.entries(definition.expect ?? {})
    if (by.kind !== 'every' || expected === undefined) return null
    const shown = reader(run_id)?.view()
    if (shown?.verdict !== 'differs' && shown?.verdict !== 'no_result') return null
    const [field, value] = expected
    const given = shown.final?.fields.find((f) => f.name === field)?.text ?? ''
    const why =
      shown.verdict === 'differs'
        ? `交来的选项是“${given}”，预期是“${value}”`
        : `最后没有交来结果，预期是“${value}”`
    return { row, planned: by.planned, name: definition.name, state: shown.verdict, why }
  }

  function unexpected(run_id: string): FlowInboxItem | null {
    const off = offTarget(run_id)
    if (off === null) return null
    const { row, planned, name, state, why } = off
    return {
      item_id: `flow.${row.ended_seq}`,
      source_seq: row.ended_seq as number,
      title: `[${row.workspace}] ${state === 'differs' ? '和预期不同' : '没有结果'}：${name}`,
      body: [
        '来源：工作流',
        `${planned.replace('T', ' ')} 自己开始的这次走完了，${why}。`,
        `去处理：/ui/runs/${run_id}`,
      ].join('\n'),
    }
  }

  /** 计划的那天已经出过日报、那时还没记下的才算还没说过。 */
  const untold = (seq: number, date: string) =>
    ledger.eventsByPayload('report.daily', 'date', date).every((e) => e.seq < seq)

  function everyTrouble({ date, from, to, now }: Parameters<FlowRuntime['everyTrouble']>[0]) {
    const [start, end, until] = [from, Math.min(to, now), now + 1].map((ms) =>
      new Date(ms).toISOString(),
    ) as [string, string, string]
    // 夜里没开成、第二天启动才记下的，算在计划的那一天；那天的日报已经出了，才写进下一份。
    const missed = ledger.eventsBetween('flow.missed', start, until, -1).flatMap((e) => {
      const { payload } = e as EventOf<'flow.missed'>
      const { page, planned } = payload
      const day = planned.slice(0, 10)
      if (day !== date && !(day < date && e.ts < end && untold(e.seq, day))) return []
      const why = missedWhy(payload)
      return [{ state: 'missed' as const, workspace: e.workspace as string, page, planned, why }]
    })
    const ended = ledger.eventsBetween('flow.ended', start, end, -1).flatMap((e) => {
      const off = offTarget((e as EventOf<'flow.ended'>).payload.run_id)
      if (off === null) return []
      const { row, planned, state, why } = off
      return [{ state, workspace: row.workspace, page: row.flow_id, planned, why }]
    })
    return [...missed, ...ended]
  }

  const running = (workspace?: string) =>
    ledger.flowRuns({ state: 'running', ...(workspace === undefined ? {} : { workspace }) })

  /** 在等使用者的几次：停下的、轮到他看的，和里面等他回答、安排的任务。 */
  const waits = (workspace: string | null) =>
    running(workspace ?? undefined).flatMap(({ run_id, legacy }) => {
      if (legacy) return []
      const m = mattersOf(run_id)
      if (m === null) return []
      const tasks = m.r.state.steps
        .flatMap((s) => s.seats)
        .flatMap(({ task_id }) => (task_id === null ? [] : (ledger.getTask(task_id) ?? [])))
        .filter((t) => boardColumn(t, readTaskStage(ledger, t)) === 'waiting_you')
      return m.paused.length + m.turns.length + tasks.length === 0 ? [] : [{ m, tasks }]
    })

  const legacyRuns = (workspace: string | null) =>
    running(workspace ?? undefined).filter((row) => row.legacy)
  /** 升级前开始的整次都在等他停掉，里面的任务不另外算。 */
  const legacyWaits = (row: FlowRunRow): RunWaits => ({
    run_id: row.run_id,
    workspace: row.workspace,
    tasks: ledger.flowTasks(row.run_id),
  })
  const waitingRuns = (workspace: string | null): RunWaits[] => [
    ...waits(workspace).map(({ m: { row }, tasks }) => ({
      run_id: row.run_id,
      workspace: row.workspace,
      tasks: tasks.map((t) => t.id),
    })),
    ...legacyRuns(workspace).map(legacyWaits),
  ]

  function waitingForYou(workspace: string | null): RunWaiting[] {
    const old = legacyRuns(workspace).map(
      (row): RunWaiting => ({
        ...legacySummary(row),
        ...legacyWaits(row),
        matters: [{ kind: 'paused', message: LEGACY }],
        since: startedOf(row).ts,
        external: false,
      }),
    )
    return waits(workspace)
      .map(({ m, tasks }): RunWaiting => {
        const seqs = [...m.paused, ...m.turns].map((x) => x.seq)
        const [last] = seqs.length === 0 ? [] : ledger.eventsAfter(Math.max(...seqs) - 1, {}, 1)
        const times = [...tasks.map((t) => t.updated_at), ...(last ? [last.ts] : [])]
        return {
          ...m.r.summary(),
          workspace: m.row.workspace,
          matters: [
            ...m.paused.map(({ pause }) => ({
              kind: 'paused' as const,
              message: m.r.pauseMessage(pause),
            })),
            ...m.turns.map(() => ({ kind: 'your_turn' as const })),
          ],
          tasks: tasks.map((t) => t.id),
          since: times.sort((a, b) => Date.parse(b) - Date.parse(a))[0] as string,
          external: m.mark !== undefined && m.mark !== null,
        }
      })
      .concat(old)
      .sort((a, b) => Date.parse(b.since) - Date.parse(a.since))
  }

  // ---------- 该叫谁 ----------

  /** 领取上有凭据的是手上接着做，没有的是新领或者别处转来的。 */
  const actOf = (claim: ClaimView | null, who: string) =>
    claim !== null && claim.credential !== null && parseRoleActor(claim.claimant) === who
      ? ('continue' as const)
      : ('start' as const)

  function waiting(run_id: string): FlowWaiting {
    const facts = factsOf(run_id)
    const at = now()
    const state = facts === null ? null : readRun(facts, at)
    const unreadable = facts?.unreadable !== undefined
    if (facts === null || state === null || state.ended !== null)
      return { unreadable, stopped: true, free: 0, seats: [] }
    const { definition, roles } = facts
    const working = state.steps.flatMap((s) => s.seats).filter((x) => x.state === 'working').length
    const seats = inOrder(definition.steps).flatMap(({ id }) =>
      (state.steps.find((s) => s.id === id)?.seats ?? []).flatMap(
        ({ seat, who, task_id }): FlowWaiting['seats'] => {
          if (task_id === null || ledger.taskRound(task_id) === null) return []
          const role = roles.find((r) => r.id === who)
          const act = actOf(ledger.activeClaim(task_id), who)
          const no =
            role === undefined ||
            // 满了的不在这里说，由空几个位置定。
            ![undefined, 'flow_full'].includes(
              seatUnfit(facts, at, { step: id, seat, role, act })?.code,
            )
          const held = act === 'continue'
          return [{ task_id, who, held, may: no ? 'no' : held ? 'go_on' : 'slot' }]
        },
      ),
    )
    const stopped = state.pauses.length > 0
    return { unreadable, stopped, free: definition.limits.parallel - working, seats }
  }

  // ---------- 对外 ----------

  const service: FlowService = {
    preview,
    startRun,
    runs: (workspace, limit, page) => {
      const people = peopleNow()
      return ledger.flowRuns({ workspace, page, limit }).flatMap((r) => {
        if (r.legacy) return [legacySummary(r)]
        const read = reader(r.run_id, people)
        return read === null ? [] : [read.summary()]
      })
    },
    run: viewRun,
    stepOf: (run_id, step) => {
      const row = ledger.flowRun(run_id)
      if (row === null) return null
      const { definition } = startedOf(row).payload
      const at = definition.steps.find((s: { id: string }) => s.id === step)
      if (at === undefined) return null
      const goal = at.by === FLOW_OWNER ? OWNER_GOAL : (at as { goal?: string }).goal
      return { name: definition.name, goal: goal ?? '' }
    },
    waitingRuns,
    waitingForYou,
    decide,
    readDoc: (caller, ...rest) => readDoc(caller.principal, ...rest),
  }

  return {
    service,
    startRun,
    startedWith,
    entryCanStart,
    recordMissed,
    runPeople,
    hooks,
    readDoc,
    sweep,
    inbox,
    unexpected,
    everyTrouble,
    missed: () => ledger.openMissed().map(missedItem),
    running: () => running().map((r) => r.run_id),
    waiting,
  }
}
