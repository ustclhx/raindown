import { randomBytes } from 'node:crypto'
import {
  boardColumn,
  type ClaimView,
  checkFlow,
  decisionProblem,
  type EventOf,
  FLOW_EVENT_PAYLOADS,
  FLOW_RUNS_PER_WORKSPACE,
  FLOW_SEATS_PER_DAY,
  FLOW_UNREADABLE,
  type FlowDecision,
  type FlowDefinition,
  type FlowPause,
  type FlowProblem,
  fail,
  flowDecision,
  flowPersonName,
  flowPersonTag,
  flowSeats,
  flowTemplates,
  hasActCapability,
  isOwnerStep,
  type KnowledgeSnapshots,
  knowledgeSnapshots,
  localDate,
  type Moves,
  nextMoves,
  ok,
  type Principal,
  type Provenance,
  parseFlow,
  parseRoleActor,
  peopleNeeded,
  policiesAtCreate,
  type Result,
  type RunFacts,
  raindownPaths,
  readPrincipalsNow,
  readRun,
  roleActor,
  type SeatState,
  samePause,
  seatUnfit,
  stepDeliverable,
  type TaskView,
  taskKnowledgeOf,
  USER_ACTOR,
} from '@raindown/core'
import { z } from 'zod'
import { isClaimDue } from '../delivery/expiry.ts'
import type { DeliveryHooks, HookRefusal, SettleFn } from '../delivery/hooks.ts'
import { startOfLocalDay } from '../inbox/cadence.ts'
import type { FlowPending } from '../ledger/flow.ts'
import { roleNorms } from '../ledger/norm-reviews.ts'
import { spokenSecret } from '../ledger/scrub.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { readTaskStage } from '../ledger/task-stage.ts'
import { type FlowMaterials, flowDrafts, swapDraft } from './apply-moves.ts'
import { flowBasisOf } from './basis.ts'
import { askProblems, flowExtra, noteProblem, readFlowDoc, shownFact } from './doc.ts'
import {
  createFlowFiles,
  FLOW_CHANGED,
  FLOW_GONE,
  type FlowFile,
  flowFilePath,
  LATER,
  noProject,
  tooLarge,
} from './files.ts'
import { inOrder } from './order.ts'
import { secretProblems } from './secrets.ts'
import type { FlowRunRow, FlowService, FlowView, RunView, RunWaiting, RunWaits } from './types.ts'
import { goalOf, runReader } from './view.ts'

/**
 * 工作流的真服务（add-flows 第 4 块）。走到哪了、下一步是什么、谁能做、能不能点，全部问 core 的算法；这里只管取事实、
 * 把算出来的写进账本。凡是要写的，角色文件和账本都在写之前的同一段同步代码里读：交结果、点决定和它带出来的下一步
 * 是同一次写入，有一条写不进去就一条也不写。
 */

export interface FlowServiceOptions {
  ledger: LedgerStore
  /** 数据目录：定义、角色、策略每次现读。 */
  home: string
  /** 知识库快照：每一步建单时固定规范；缺省按数据目录下的 `brain/` 现取。 */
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
const { ask, key } = FLOW_EVENT_PAYLOADS['flow.started'].shape
const startWords = z.object({ ask, key })
const badInput = (error: z.ZodError): Result<never> =>
  fail('usage', 'invalid_arguments', error.issues[0]?.message ?? '')

/** 此刻的人；设置读不出来的在 `unreadable`，全都说不准时 `whole` 写着是哪个目录。 */
interface People extends Omit<ReturnType<typeof readPrincipalsNow>, 'principals'> {
  roles: readonly Principal[]
}
/** 定义里写了的人，含候补。 */
const placed = (def: FlowDefinition): string[] =>
  Object.values(def.places).flatMap((p) => [...p.who, ...(p.backup ?? [])])

const nothing = (m: Moves): boolean =>
  m.finish === null &&
  [m.create, m.rework, m.backup, m.cancel, m.clear, m.pause].every((x) => x.length === 0)

export function createFlowRuntime(o: FlowServiceOptions): FlowRuntime {
  const { ledger, home } = o
  const now = o.now ?? Date.now
  const files = createFlowFiles(home)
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
  const factsOf = (
    run_id: string,
    people: People = peopleNow(),
    pending?: FlowPending,
  ): RunFacts | null => {
    const facts = pending === undefined ? sharedFacts(run_id) : readFacts(run_id, pending)
    if (facts === null) return null
    const unreadable = unreadableOf(people, peopleNeeded(facts))
    return { ...facts, roles: people.roles, ...(unreadable.length > 0 ? { unreadable } : {}) }
  }
  const startedOf = (row: FlowRunRow) =>
    ledger.eventsAfter(row.started_seq - 1, {}, 1)[0] as EventOf<'flow.started'>
  /** 建单要用的，写之前异步读好。 */
  const materials = async (): Promise<FlowMaterials> => ({
    knowledge: await knowledge.take(),
    policyVersion: policiesAtCreate(home).version,
  })
  const runGone = () => fail('failure', 'flow_run_not_found', '没有这次运行')

  // ---------- 定义 ----------

  /** 和补话、点头同一个判断；使用者写的照原样存，所以像密钥的整条不收。 */
  const secret = (text: string) => spokenSecret(text, (t) => ledger.containsKnownSecret(t))
  /** `models` 是假定还没登记模型的人填了什么。 */
  const problemsOf = (
    workspace: string,
    def: FlowDefinition,
    models: Readonly<Record<string, string>> = {},
  ): FlowProblem[] => {
    const found = secretProblems(def, secret)
    if (found.length > 0) return found
    const people = peopleNow()
    if (unreadableOf(people, placed(def)).length > 0)
      return [{ at: '', code: 'person_missing', message: LATER }]
    return checkFlow(def, {
      workspace,
      roles: people.roles.map((r) =>
        r.model === undefined && Object.hasOwn(models, r.id) ? { ...r, model: models[r.id] } : r,
      ),
    })
  }
  /** 要存的这一份：写法、密钥、对不对得上、放不放得下，按次序核，前一样有问题就先说它。 */
  function toSave(
    workspace: string,
    raw: unknown,
    models?: Readonly<Record<string, string>>,
  ): { problems: FlowProblem[]; definition: FlowDefinition | null } {
    const found = secretProblems(raw, secret)
    if (found.length > 0) return { problems: found, definition: null }
    const parsed = parseFlow(raw)
    if (!parsed.ok) return { problems: parsed.problems, definition: null }
    const { definition } = parsed
    const problems = problemsOf(workspace, definition, models)
    const large = problems.length > 0 ? null : tooLarge(definition)
    return { problems: large === null ? problems : [large], definition }
  }
  function viewOf(workspace: string, file: FlowFile): FlowView {
    const { id, version, definition } = file
    const base = { id, workspace, version, file: flowFilePath(workspace, id), definition }
    return definition === null
      ? { ...base, name: id, use_when: '', seats: 0, broken: true, problems: file.problems }
      : {
          ...base,
          name: definition.name,
          use_when: definition.use_when,
          seats: flowSeats(definition),
          broken: false,
          problems: problemsOf(workspace, definition),
        }
  }

  // ---------- 运行 ----------

  const newRunId = (): string => {
    const id = `r-${randomBytes(8).toString('hex')}`
    return ledger.flowRun(id) === null ? id : newRunId()
  }

  /** 这次运行此刻的样子；`rows` 之外的几处也用它算出来的状态。 */
  function reader(run_id: string, people?: People) {
    const row = ledger.flowRun(run_id)
    const facts = row === null ? null : factsOf(run_id, people)
    if (row === null || facts === null) return null
    const ended = row.ended_seq === null ? null : ledger.eventsAfter(row.ended_seq - 1, {}, 1)[0]
    return runReader({
      ledger,
      facts,
      ask: startedOf(row).payload.ask,
      ended_at: ended?.ts ?? null,
      now: now(),
    })
  }
  const viewRun = (run_id: string): Result<RunView> => {
    const r = reader(run_id)
    return r === null ? runGone() : ok(r.view())
  }

  /** 算出接下来该写的；没有可写的是空的。 */
  function draftsNow(
    facts: RunFacts,
    roles: readonly Principal[],
    made: FlowMaterials,
    at: number,
  ): Result<EventInput[]> {
    const moves = nextMoves(facts, at)
    return nothing(moves) ? ok([]) : flowDrafts(facts, moves, made, roles, at)
  }

  /** 说法和账本写入那一处一样。 */
  const hasSecret = (field: string) =>
    fail('failure', 'secret_detected', `「${field}」里有密钥，没有收。请删掉密钥再写`, { field })

  /** 哪一步适用要由角色核的规范，或者规范说不清：步骤之间不能复核，开始前就说（add-playbook-pages P8）。 */
  function normsProblem(
    def: FlowDefinition,
    workspace: string,
    made: FlowMaterials,
    at: number,
  ): Result<never> | null {
    const found: string[] = []
    for (const step of def.steps) {
      if (isOwnerStep(step)) continue
      const fixed = taskKnowledgeOf(made.knowledge, {
        workspace,
        deliverable: stepDeliverable(def.id, step),
        today: localDate(new Date(at)),
        creator: { kind: 'user' },
      })
      if (!fixed.ok) {
        const { error } = fixed
        return error.code === 'norms_unclear'
          ? { ok: false, error: { ...error, message: `「${step.goal}」这一步：${error.message}` } }
          : fixed
      }
      for (const { pin, role } of roleNorms(fixed.data))
        found.push(`「${step.goal}」这一步适用规范 ${pin.id}，要由 ${role} 核`)
    }
    return found.length === 0
      ? null
      : fail(
          'failure',
          'invalid_flow',
          `${found.join('；')}。这一版工作流还不能让角色复核，没有开跑`,
        )
  }

  const start: FlowService['start'] = async (input) => {
    const { workspace, flow, version } = input
    // 照原样存、照原样比：不先遮，不然两段不同的话遮完一样，会当成同一次。
    const words = startWords.safeParse({ ask: input.ask.trim(), key: input.key })
    if (!words.success) return badInput(words.error)
    if (secret(words.data.ask)) return hasSecret('开跑时写的话')
    const none = noProject(home, workspace)
    if (none !== null) return none
    /** 同一个重发号：整个请求都一样才是同一次，不然报错并说出原来是哪一次。 */
    const again = (): Result<{ run_id: string }> | null => {
      const prior = ledger
        .eventsByPayload('flow.started', 'key', words.data.key)
        .find((e): e is EventOf<'flow.started'> => e.workspace === workspace)?.payload
      if (prior === undefined) return null
      const { run_id } = prior
      return prior.flow_id === flow && prior.version === version && prior.ask === words.data.ask
        ? ok({ run_id })
        : fail(
            'failure',
            'idempotency_conflict',
            '这个重发号已经开过一次了，这次的内容不一样，没有开',
            { run_id },
          )
    }
    const early = again()
    if (early !== null) return early
    const made = await materials()
    // 等的时候可能同一个请求又来了一次、文件和角色也可能改了：全部在写之前这一段里核。
    const run_id = newRunId()
    return ledger.withTaskSnapshot<{ run_id: string }>(run_id, (snap, tx) => {
      const late = again()
      if (late !== null) return late
      const file = files.read(workspace, flow)
      if (!file.ok) return file
      if (file.data === null) return fail('failure', 'flow_changed', FLOW_GONE)
      if (file.data.version !== version) return fail('failure', 'flow_changed', FLOW_CHANGED)
      const { definition } = file.data
      const { problems } = viewOf(workspace, file.data)
      if (definition !== null && problems.length === 0)
        problems.push(...askProblems(definition, workspace, words.data.ask))
      if (definition === null || problems.length > 0)
        return fail('failure', 'invalid_flow', '这个工作流有要先处理的地方，没有开跑', { problems })
      if (ledger.flowRuns({ workspace, state: 'running' }).length >= FLOW_RUNS_PER_WORKSPACE)
        return fail(
          'failure',
          'flow_limit',
          `这个项目已经有 ${FLOW_RUNS_PER_WORKSPACE} 次在跑，等一次结束再开`,
        )
      const at = snap.now
      const unready = normsProblem(definition, workspace, made, at)
      if (unready !== null) return unready
      const day = (n: number) => new Date(startOfLocalDay(at, n)).toISOString()
      const used = ledger.flowSeatsBetween(workspace, day(0), day(1))
      const seats = flowSeats(definition)
      if (used + seats > FLOW_SEATS_PER_DAY)
        return fail(
          'failure',
          'flow_limit',
          `这个项目今天已经开了 ${used} 份活，这次要 ${seats} 份，超过一天 ${FLOW_SEATS_PER_DAY} 份了，明天再开`,
        )
      tx.append(
        [
          {
            type: 'flow.started',
            workspace,
            payload: { run_id, flow_id: flow, version, definition, ...words.data },
          },
        ],
        { actor: USER_ACTOR, at },
      )
      const people = peopleNow()
      const next = draftsNow(factsOf(run_id, people) as RunFacts, people.roles, made, at)
      if (!next.ok) return next
      tx.append(next.data, { actor: 'hub', at })
      return ok({ run_id })
    })
  }

  // ---------- 使用者的决定 ----------

  const decide: FlowService['decide'] = async (run_id, raw, seen) => {
    if (ledger.flowRun(run_id) === null) return runGone()
    const parsed = flowDecision.safeParse(raw)
    if (!parsed.success) return badInput(parsed.error)
    const d: FlowDecision = parsed.data
    if (d.op === 'rework' && secret(d.note)) return hasSecret('退回时写的话')
    const made = await materials()
    const written = ledger.withTaskSnapshot<null>(run_id, (snap, tx) => {
      const at = snap.now
      const row = ledger.flowRun(run_id) as FlowRunRow
      const people = peopleNow()
      const { roles } = people
      const facts = factsOf(run_id, people) as RunFacts
      if (seen !== facts.seq)
        return fail('failure', 'flow_run_changed', '刚刚又有了新的进展，请看过现在的样子再点')
      // 换上的这一位可能不在这次运行用得到的人里：读不出来不等于不在了。
      if (d.op === 'swap' && unreadableOf(people, [d.to]).length > 0)
        return fail('failure', 'flow_not_allowed', `${FLOW_UNREADABLE}，过一会儿再点`)
      const problem = decisionProblem(facts, at, d)
      if (problem !== null) return fail('failure', 'flow_not_allowed', problem)
      if (d.op === 'rework') {
        const { definition, workspace } = facts
        const long = noteProblem(definition, workspace, startedOf(row).payload.ask, d.step, d.note)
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
      const next = draftsNow(factsOf(run_id, people) as RunFacts, roles, made, at)
      if (!next.ok) return next
      if (next.data.length > 0) tx.append(next.data, { actor: 'hub', at })
      return ok(null)
    })
    return written.ok ? viewRun(run_id) : written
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
      const made = await materials()
      const { run_id, step, seat } = at
      return (outcome, when) => {
        const people = peopleNow()
        const { roles } = people
        const role = roles.find((r) => roleActor(r.id) === ledger.activeClaim(task.id)?.claimant)
        if (outcome.kind === 'done') {
          if (role === undefined) return fail('failure', 'flow_paused', LATER)
          const reported = outcome.submission.model?.reported
          const unfit = seatUnfit(factsOf(run_id, people) as RunFacts, when, {
            step,
            seat,
            role,
            act: 'continue',
            ...(reported === undefined ? {} : { reported }),
          })
          if (unfit !== null) return fail('failure', unfit.code, unfit.message)
        }
        const pending: FlowPending = { kind: 'report', task_id: task.id, outcome, at: when }
        return draftsNow(factsOf(run_id, people, pending) as RunFacts, roles, made, when)
      }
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

  async function sweep(): Promise<void> {
    const stuck = (run_id: string) => !nothing(nextMoves(factsOf(run_id) as RunFacts, now()))
    for (const { run_id } of ledger.flowRuns({ state: 'running' })) {
      try {
        if (!stuck(run_id)) continue
        const made = await materials()
        const r = ledger.withTaskSnapshot<null>(run_id, (snap, tx) => {
          const people = peopleNow()
          const facts = factsOf(run_id, people) as RunFacts
          const next = draftsNow(facts, people.roles, made, snap.now)
          if (!next.ok) return next
          if (next.data.length > 0) tx.append(next.data, { actor: 'hub', at: snap.now })
          return ok(null)
        })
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
      // 前面任何一份重交过，或者前面那一步又看过一次，就是新的一次看稿。
      const inputs = r.state.steps.find((s) => s.id === step)?.inputs ?? []
      const after = facts.definition.steps.find((s) => s.id === step)?.after ?? []
      const seq = Math.max(
        ...facts.facts.flatMap((f) =>
          (f.kind === 'submitted' && inputs.some((i) => i.submission_id === f.submission_id)) ||
          (f.kind === 'decided' && f.decision.op === 'seen' && after.includes(f.decision.step))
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

  function inbox(run_id: string): FlowInboxItem[] {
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

  const running = (workspace?: string) =>
    ledger.flowRuns({ state: 'running', ...(workspace === undefined ? {} : { workspace }) })

  /** 在等使用者的几次：停下的、轮到他看的，和里面等他回答、安排的任务。 */
  const waits = (workspace: string | null) =>
    running(workspace ?? undefined).flatMap(({ run_id }) => {
      const m = mattersOf(run_id)
      if (m === null) return []
      const tasks = m.r.state.steps
        .flatMap((s) => s.seats)
        .flatMap(({ task_id }) => (task_id === null ? [] : (ledger.getTask(task_id) ?? [])))
        .filter((t) => boardColumn(t, readTaskStage(ledger, t)) === 'waiting_you')
      return m.paused.length + m.turns.length + tasks.length === 0 ? [] : [{ m, tasks }]
    })

  const waitingRuns = (workspace: string | null): RunWaits[] =>
    waits(workspace).map(({ m: { row }, tasks }) => ({
      run_id: row.run_id,
      workspace: row.workspace,
      tasks: tasks.map((t) => t.id),
    }))

  function waitingForYou(workspace: string | null): RunWaiting[] {
    return waits(workspace)
      .map(({ m, tasks }) => {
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
    list: async (workspace) => {
      const all = files.list(workspace)
      if (!all.ok) return all
      return ok(
        all.data
          .map((file) => {
            const { definition: _d, file: _f, workspace: _w, ...view } = viewOf(workspace, file)
            return { ...view, problems: view.problems.length }
          })
          .sort((a, b) => a.name.localeCompare(b.name, 'zh')),
      )
    },
    get: async (workspace, id) => {
      const file = files.read(workspace, id)
      if (!file.ok) return file
      return file.data === null
        ? fail('failure', 'flow_not_found', '没有这个工作流，可能已经删了')
        : ok(viewOf(workspace, file.data))
    },
    check: async (workspace, raw, models) => {
      const known = files.list(workspace)
      if (!known.ok) return known
      const { problems, definition } = toSave(workspace, raw, models)
      return ok({ problems, seats: definition === null ? 0 : flowSeats(definition) })
    },
    save: async (workspace, raw, seen) => {
      const known = files.list(workspace)
      if (!known.ok) return known
      const { problems, definition } = toSave(workspace, raw)
      if (definition === null || problems.length > 0)
        return fail('failure', 'invalid_flow', '这个工作流还有要改的地方，没有保存', { problems })
      const saved = await files.save(workspace, definition, seen)
      return saved.ok ? ok(viewOf(workspace, saved.data)) : saved
    },
    remove: (workspace, id, seen) => files.remove(workspace, id, seen),
    templates: flowTemplates,
    people: async (workspace) => {
      const none = noProject(home, workspace)
      if (none !== null) return none
      const { roles, unreadable, whole } = peopleNow()
      if (whole !== null) return fail('failure', 'flow_not_allowed', LATER)
      const blocked = (r: Principal) => {
        const name = flowPersonName(roles, r.id)
        if (hasActCapability(r.can)) return `${name} 能派活，不能接只读的活`
        return r.workspaces.includes(workspace) ? null : `${name} 不能进这个项目`
      }
      return ok({
        people: [
          ...roles.map((r) => ({
            id: r.id,
            name: r.name,
            model: r.model ?? null,
            blocked: blocked(r),
          })),
          ...[...unreadable.keys()].map((id) => ({ id, name: id, model: null, blocked: LATER })),
        ],
        models: [...new Set(roles.flatMap((r) => r.model ?? []))].sort(),
      })
    },
    start,
    runs: (workspace, limit) => {
      const people = peopleNow()
      return ledger.flowRuns({ workspace, limit }).flatMap((r) => {
        const read = reader(r.run_id, people)
        return read === null ? [] : [read.summary()]
      })
    },
    run: viewRun,
    stepOf: (run_id, step) => {
      const row = ledger.flowRun(run_id)
      if (row === null) return null
      const { definition } = startedOf(row).payload
      const at = definition.steps.find((s) => s.id === step)
      return at === undefined ? null : { name: definition.name, goal: goalOf(at) }
    },
    waitingRuns,
    waitingForYou,
    decide,
    readDoc: (caller, ...rest) => readDoc(caller.principal, ...rest),
  }

  return {
    service,
    hooks,
    readDoc,
    sweep,
    inbox,
    running: () => running().map((r) => r.run_id),
    waiting,
  }
}
