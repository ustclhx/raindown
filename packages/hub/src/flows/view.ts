import {
  decisionProblem,
  docWords,
  FLOW_UNREADABLE,
  type FlowDecision,
  type FlowPause,
  type FlowStartedBy,
  type FlowStep,
  finalResult,
  flowPersonName,
  formatEvidenceRef,
  isOwnerStep,
  mustRead,
  type NormalizedField,
  type RunFacts,
  type RunState,
  readRun,
  runVerdict,
  type SeatState,
  type StepState,
  seatUnfit,
} from '@raindown/core'
import { blockedText } from '../inbox/blocked.ts'
import type { LedgerRunFacts } from '../ledger/flow.ts'
import { knowledgeIn, pageRead } from '../ledger/page-reads.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { contentOf, noteBetween, opinionIn, roundOf, type Sheet, sheetsOf, shown } from './doc.ts'
import { inOrder, rowsOf } from './order.ts'
import type {
  RunDocView,
  RunFinalView,
  RunOffer,
  RunPauseView,
  RunPerson,
  RunSeatView,
  RunStepView,
  RunSummary,
  RunTurnView,
  RunView,
} from './types.ts'

/** 运行页和列表的样子（add-flows D12）：都从此刻的事实现算，句子在这里写好。 */

export interface ViewInput {
  ledger: Pick<LedgerStore, 'taskSubmissions' | 'taskClaims' | 'latestTaskEvent' | 'taskEvents'>
  facts: RunFacts & Pick<LedgerRunFacts, 'pinned'>
  ask: string
  by: FlowStartedBy
  ended_at: string | null
  now: number
}

const iso = (ms: number) => new Date(ms).toISOString()
export const OWNER_GOAL = '你来看'
const goalOf = (step: FlowStep) => (isOwnerStep(step) ? OWNER_GOAL : step.goal)

/** 页面格子里的一项：长文只写多少字。 */
const plain = (f: NormalizedField): string => {
  switch (f.type) {
    case 'doc':
      return docWords(f.doc)
    case 'choice':
      return f.choice
    case 'number':
      return String(f.number)
    case 'evidence':
      return f.refs.map(formatEvidenceRef).join('、')
    case 'text':
      return f.text
  }
}

/** 一次运行此刻的样子，`pauses` 给收件箱用，`view` 给页面用。 */
export function runReader(v: ViewInput) {
  const { ledger, facts: run, now } = v
  const { definition: def, roles } = run
  const state: RunState = readRun(run, now)
  const sheets = sheetsOf(run.facts)

  const called = (id: string) => flowPersonName(roles, id)
  const person = (id: string): RunPerson => ({ id, name: called(id) })
  const problemOf = (d: FlowDecision) => decisionProblem(run, now, d)
  const stepOf = (id: string) => def.steps.find((s) => s.id === id) as FlowStep
  const stateAt = (id: string) => state.steps.find((s) => s.id === id) as StepState
  const seatOf = (id: string, n: number) => stateAt(id).seats[n - 1]
  const sheetOf = (id: string | null) => sheets.find((s) => s.submission_id === id)
  const content = (sheet: Sheet) => contentOf(ledger, sheet)

  /** 复核写的要改什么。 */
  const wordsOf = (sheet: Sheet | undefined): string => {
    if (sheet === undefined) return ''
    const { summary, fields } = content(sheet)
    return fields.flatMap((f) => (f.type === 'text' ? [f.text] : [])).join('\n') || summary
  }

  /** 让这一格重做的意见：还在等着重做的，是使用者刚写的那句；做着、交了的，是让这一轮重做的那份。 */
  function backOf(step: string, seat: SeatState): RunSeatView['back'] {
    const at = { step, seat: seat.seat }
    const task = run.facts.findLast(
      (f) => f.kind === 'created' && f.step === step && f.seat === seat.seat,
    )
    const r = task?.kind === 'created' ? roundOf(run.facts, task.task_id) : null
    if (r === null) return null
    if (seat.state === 'waiting') {
      const text = noteBetween(run.facts, at, r.seq)
      return text === null ? null : { by: 'user', text }
    }
    const opinion = sheetOf(opinionIn(def, r))
    if (opinion !== undefined) return { by: person(opinion.who), text: wordsOf(opinion) }
    const text = noteBetween(run.facts, at, r.previous, r.seq)
    return text === null ? null : { by: 'user', text }
  }

  function questionOf(seat: SeatState): string | null {
    if (seat.state !== 'asking' || seat.task_id === null) return null
    const e = ledger.latestTaskEvent(seat.task_id, 'task.blocked')
    return e?.type === 'task.blocked' ? shown(true)(blockedText(e.payload)) : null
  }

  /** 整次停掉时还在手上的一格，停掉以后就不挂着任务了：按停掉前的记录找回是哪张、哪次领取。 */
  function heldAtStop(
    step: string,
    n: number,
  ): { task_id: string; claim_id: string | null } | null {
    const stop = run.facts.findLastIndex((f) => f.kind === 'decided' && f.decision.op === 'stop')
    const task = run.facts.findLast((f) => f.kind === 'created' && f.step === step && f.seat === n)
    if (stop < 0 || task?.kind !== 'created') return null
    const { task_id } = task
    if (!run.facts.slice(stop).some((f) => f.kind === 'cancelled' && f.task_id === task_id))
      return null
    // 重做、换人以后还没人领的，不算上一轮、上一个人读过的。
    const last = run.facts.findLast(
      (f) =>
        (f.kind === 'claimed' ||
          f.kind === 'reworked' ||
          f.kind === 'backup' ||
          f.kind === 'handed_off') &&
        f.task_id === task_id,
    )
    return { task_id, claim_id: last?.kind === 'claimed' ? last.claim_id : null }
  }

  function readOf(step: string, seat: SeatState): string[] | null {
    const held = seat.task_id === null ? heldAtStop(step, seat.seat) : null
    const task = seat.task_id ?? held?.task_id
    if (task === undefined) return null
    const claim =
      held?.claim_id ??
      seat.claim_id ??
      ledger.taskSubmissions(task).find((s) => s.submission_id === seat.submission_id)?.claim_id ??
      // 报了失败的：领过、可能也读过，不能写成还没开始。
      (seat.state === 'failed' ? ledger.taskClaims(task).at(-1)?.claim_id : undefined)
    if (claim === undefined) return null
    const events = ledger.taskEvents(task)
    return mustRead(knowledgeIn(events)).flatMap(({ id }) =>
      pageRead(events, claim, id) === undefined ? [] : [id],
    )
  }

  function swapOffer(step: string, seat: SeatState): RunOffer {
    const people = roles.map(({ id }) => ({
      ...person(id),
      blocked: problemOf({ op: 'swap', step, seat: seat.seat, to: id }),
    }))
    return {
      op: 'swap',
      people,
      ...(seat.claim_id === null
        ? {}
        : { confirm_stopped: { claim_id: seat.claim_id, who: person(seat.who) } }),
      blocked: people.some((p) => p.blocked === null)
        ? null
        : run.unreadable
          ? `${FLOW_UNREADABLE}，过一会儿再点`
          : '这个项目里没有别的 bot 能接，先去接一个',
    }
  }

  function seatOffers(step: string, seat: SeatState): RunOffer[] {
    if (state.ended !== null) return []
    const at = { step, seat: seat.seat }
    switch (seat.state) {
      case 'open':
      case 'working':
      case 'asking':
      case 'answered':
      case 'expired':
        return [swapOffer(step, seat), { op: 'drop', blocked: problemOf({ op: 'drop', ...at }) }]
      case 'failed':
        return [swapOffer(step, seat)]
      case 'submitted':
        return [{ op: 'rework', blocked: problemOf({ op: 'rework', ...at, note: '改' }) }]
      case 'waiting':
        return state.pauses.some(
          (p) => p.reason === 'person_unfit' && p.step === step && p.seat === seat.seat,
        )
          ? [swapOffer(step, seat)]
          : []
      case 'absent':
        return []
    }
  }

  function seatView(step: string, seat: SeatState): RunSeatView {
    const sheet = sheetOf(seat.submission_id)
    const given = sheet === undefined ? null : content(sheet)
    return {
      seat: seat.seat,
      state: seat.state,
      who: person(seat.who),
      instead_of: seat.instead_of === null ? null : person(seat.instead_of),
      round: seat.round,
      task_id: seat.task_id,
      model: sheet?.model ?? null,
      result:
        sheet === undefined || given === null
          ? null
          : {
              submission_id: sheet.submission_id,
              summary: given.summary,
              fields: given.fields.map((f) => ({ name: f.name, text: plain(f) })),
            },
      back: backOf(step, seat),
      why: seat.why,
      question: questionOf(seat),
      read: readOf(step, seat),
      offers: seatOffers(step, seat),
    }
  }

  function stepView(step: FlowStep): RunStepView {
    const at = stateAt(step.id)
    return {
      id: step.id,
      goal: goalOf(step),
      owner: isOwnerStep(step),
      state: at.state,
      as_is: at.as_is,
      missing: at.missing.map((m) => ({
        who: person(seatOf(m.step, m.seat)?.who ?? ''),
        why: m.why,
      })),
      seats: at.seats.map((s) => seatView(step.id, s)),
    }
  }

  function docView(shows: string): RunDocView | null {
    const [step = '', field = ''] = shows.split('.')
    const sheet = sheetShown(shows)
    if (sheet === undefined) return null
    const f = content(sheet).fields.find((x) => x.name === field)
    return {
      step,
      seat: sheet.seat,
      who: person(sheet.who),
      round: sheet.round,
      submission_id: sheet.submission_id,
      field,
      text: f === undefined ? '' : f.type === 'doc' ? f.doc : plain(f),
    }
  }

  /** 第几步、开头十几个字，够认出是哪一步。 */
  const goalAt = (id: string) => {
    const goal = [...goalOf(stepOf(id))]
    const short = goal.length > 16 ? `${goal.slice(0, 15).join('')}……` : goal.join('')
    return `第 ${def.steps.findIndex((s) => s.id === id) + 1} 步“${short}”`
  }

  /** 份数不够停在哪几格：少的是前面的，还是最后一步自己的。 */
  function shortOf(id: string) {
    const step = stepOf(id)
    const ups = step.after ?? []
    const lostIn = (at: string) =>
      stateAt(at)
        .seats.filter((s) => s.state === 'failed')
        .map((seat) => ({ step: at, seat }))
    const before = ups.flatMap(lostIn)
    const seats = (before.length > 0 ? ups : [id]).flatMap((at) => stateAt(at).seats)
    const least = before.length > 0 && !isOwnerStep(step) ? step.at_least : undefined
    return {
      lost: before.length > 0 ? before : lostIn(id),
      need: least ?? seats.length,
      most: seats.filter((s) => s.state !== 'failed' && s.state !== 'absent').length,
    }
  }

  function pauseMessage(pause: FlowPause): string {
    switch (pause.reason) {
      case 'not_enough': {
        const { lost, need, most } = shortOf(pause.step)
        const why = lost.map(({ seat }) => `${called(seat.who)} ${seat.why}`).join('；')
        return `${goalAt(pause.step)}至少要 ${need} 份，现在最多只能凑齐 ${most} 份${why && `（${why}）`}`
      }
      case 'back_exhausted': {
        const { backs, seats } = stateAt(pause.step)
        const sheet = sheetOf(seats[0]?.submission_id ?? null)
        return `已经退回改过 ${backs} 次，${called(sheet?.who ?? '')} 还是说要改：${wordsOf(sheet)}`
      }
      case 'deadline': {
        const left = state.steps
          .flatMap((s) => s.seats)
          .filter((s) => ['open', 'working', 'asking', 'answered', 'expired'].includes(s.state))
        // 延长过的，从点的那一刻起算，不再等于定义里写的几小时。
        const { hours } = def.limits
        const limit =
          state.deadline === run.started_at + hours * 3_600_000 ? ` ${hours} 小时` : '延长后的时间'
        const said =
          left.length === 0
            ? `已超过${limit}，先不往下走`
            : `已超过${limit}，还有 ${left.length} 份没做完（在做的交了仍会收，但先不往下走）`
        return run.unreadable
          ? `${said}。${FLOW_UNREADABLE}：${run.unreadable.join('、')}，修好了才能接着走`
          : said
      }
      case 'person_unfit': {
        if (run.unreadable) return `${FLOW_UNREADABLE}，过一会儿再看`
        const { step, seat: n } = pause
        const who = seatOf(step, n)?.who ?? ''
        const role = roles.find((r) => r.id === who)
        const why =
          role === undefined
            ? `${called(who)} 不在了`
            : (seatUnfit(run, now, { step, seat: n, role, act: 'assign' })?.message ?? '')
        return `${goalAt(step)}没有合适的人：${why}`
      }
    }
  }

  function pauseOffers(pause: FlowPause): RunPauseView['offers'] {
    const swap = (step: string, seat: SeatState) => ({
      ...swapOffer(step, seat),
      step,
      seat: seat.seat,
    })
    switch (pause.reason) {
      case 'not_enough':
        return shortOf(pause.step).lost.map((l) => swap(l.step, l.seat))
      case 'back_exhausted': {
        const { step } = pause
        return (['once_more', 'use_as_is'] as const).map((op) => ({
          op,
          step,
          blocked: problemOf({ op, step }),
        }))
      }
      case 'deadline':
        return [{ op: 'more_time', blocked: problemOf({ op: 'more_time', hours: 1 }) }]
      case 'person_unfit':
        return [swap(pause.step, seatOf(pause.step, pause.seat) as SeatState)]
    }
  }

  /** 使用者来看的一步，看的是哪一份。 */
  const sheetShown = (shows: string) =>
    sheetOf(seatOf(shows.split('.')[0] ?? '', 1)?.submission_id ?? null)

  /** 轮到使用者看的几步；只看状态，不读稿子。 */
  const turns = () =>
    inOrder(def.steps).filter(
      (step) =>
        isOwnerStep(step) &&
        stateAt(step.id).state === 'owner_turn' &&
        sheetShown(step.shows) !== undefined,
    )

  function turnView(at: FlowStep): RunTurnView[] {
    const doc = isOwnerStep(at) ? docView(at.shows) : null
    if (doc === null) return []
    const step = at.id
    const rework = { op: 'rework', step: doc.step, seat: doc.seat, note: '改' } as const
    return [
      {
        step,
        doc,
        offers: [
          { op: 'seen', blocked: problemOf({ op: 'seen', step }) },
          { op: 'rework', blocked: problemOf(rework) },
        ],
      },
    ]
  }

  function summary(): RunSummary {
    const { ended, pauses } = state
    const current = inOrder(def.steps).find((s) => stateAt(s.id).state !== 'done')
    return {
      run_id: run.run_id,
      flow_id: def.id,
      name: def.name,
      ask: v.ask,
      status:
        ended ?? (pauses.length > 0 ? 'paused' : turns().length > 0 ? 'your_turn' : 'running'),
      at: ended === null && current !== undefined ? goalOf(current) : null,
      started_at: iso(run.started_at),
      ended_at: v.ended_at,
      by: v.by,
      verdict: ended === 'done' ? runVerdict(def, finalResult(run, state)) : null,
      legacy: false,
    }
  }

  function final(): RunFinalView | null {
    const result = state.ended === 'done' ? finalResult(run, state) : null
    const sheet = result === null ? undefined : sheetOf(result.submission_id)
    if (sheet === undefined) return null
    const { summary, fields } = content(sheet)
    const doc = fields.find((f) => f.type === 'doc')
    return {
      step: sheet.step,
      seat: sheet.seat,
      who: person(sheet.who),
      round: sheet.round,
      task_id: sheet.task_id,
      submission_id: sheet.submission_id,
      summary,
      fields: fields.map((f) => ({ name: f.name, text: plain(f) })),
      doc: doc?.type === 'doc' ? { field: doc.name, text: doc.doc } : null,
    }
  }

  return {
    state,
    summary,
    turns,
    pauseMessage,
    view: (): RunView => ({
      ...summary(),
      legacy: false,
      definition: def,
      pinned: run.pinned,
      workspace: run.workspace,
      seq: state.seq,
      deadline_at: iso(state.deadline),
      pauses: state.pauses.map((pause) => ({
        pause,
        message: pauseMessage(pause),
        offers: pauseOffers(pause),
      })),
      turns: turns().flatMap(turnView),
      rows: rowsOf(def.steps).map((row) => row.map(stepView)),
      final: final(),
      offers: state.ended === null ? [{ op: 'stop', blocked: null }] : [],
    }),
  }
}
