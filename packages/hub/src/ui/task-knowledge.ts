import {
  isTerminalStatus,
  type KnowledgeSnapshot,
  type LedgerEvent,
  type PinnedPage,
  sanitizeExternal,
  type TaskKnowledge,
  type TaskView,
} from '@raindown/core'
import { knowledgeIn, pageRead } from '../ledger/page-reads.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { normWords } from './kb-words.ts'
import { NORM_CHECK_CHOICES } from './knowledge-form.ts'
import { webWording } from './wording.tsx'

/** 任务页"按哪几页做"的取值（add-playbook-pages P5、P7、P10）：都从事件和知识库的当前提交现算，不另存。 */

/** 固定的内容和当前提交比：`unknown` 是现在读不到知识库，或那一页现在写坏了。 */
export type PinNow = 'same' | 'newer' | 'gone' | 'unknown'

/** 现在这次领取读了没有；`waiting` 是还没人领，`own` 是本人自己做的，不核对。 */
export type PageReadState = { state: 'read'; at: string } | { state: 'unread' | 'waiting' | 'own' }

export interface TaskPageView {
  id: string
  title: string | null
  version: number | null
  now: PinNow
  read: PageReadState
}

/**
 * 一条规范核得怎么样。`why` 是角色写的（复核的理由、没做成的说明），清洗过，外部来的任务里要折起来；
 * `note` 是 Raindown 自己写的原因。
 */
export type NormOutcome =
  | { kind: 'remind' }
  | { kind: 'program'; done: boolean }
  /** `none`：交了却没有安排谁核。 */
  | { kind: 'review'; role: string; state: 'before' | 'waiting' | 'none' }
  | ({ kind: 'review'; role: string } & Verdict)
  /** 升级前的任务，照它当时固定的标注：由哪项程序检查，或需要人核对（null）。 */
  | { kind: 'old'; label: string | null }

interface Verdict {
  state: 'met' | 'unmet' | 'unable' | 'missed'
  why: string | null
  note?: string
}

/** 以前的一份结果，当时各条规范核得怎么样。 */
export interface EarlierNorms {
  submission_id: string
  norms: Pick<TaskNormView, 'id' | 'title' | 'outcome' | 'now'>[]
}

export interface TaskNormView {
  id: string
  title: string | null
  version: number
  effective_on: string
  text: string
  /** 这张任务自己就是来核这几条的：不写核得怎么样。 */
  outcome: NormOutcome | null
  now: PinNow
}

export interface TaskSkillView {
  id: string
  version: string | number | null
  description: string
  now: PinNow
}

/** 三种来路说法不同，不能把"不知道"写成"没有"。 */
export type TaskKnowledgeView =
  | { state: 'missing' }
  | { state: 'unavailable' }
  | {
      state: 'ok'
      playbook: TaskPageView | null
      reads: TaskPageView[]
      norms: TaskNormView[]
      /** 放不下没带上的条数。 */
      omitted: number
      /** 写坏了没带上的。 */
      broken: { id: string; title: string | null; problem: string }[]
      skills: TaskSkillView[]
      /** 已经不算数的几份结果各自的复核结论；没核过的不列。 */
      earlier: EarlierNorms[]
    }

const skillName = (id: string) => id.slice('skills/'.length)

/** 一页现在的内容编号；没有这一页为 null，读不到或写坏了为 undefined。 */
function contentNow(know: KnowledgeSnapshot, id: string): string | null | undefined {
  if (know.state !== 'ok') return undefined
  if (!id.startsWith('skills/')) return know.notes.get(id)?.content ?? null
  const skill = know.skills.get(skillName(id))
  return skill === undefined ? null : skill.pin?.tree
}
/** 按内容比，不按第几版：改过又改回去的还是同一版。 */
const compare = (pinned: string, current: string | null | undefined): PinNow =>
  current === undefined
    ? 'unknown'
    : current === null
      ? 'gone'
      : current === pinned
        ? 'same'
        : 'newer'

type Claim = { claim_id: string; claimant: string }

/** 读取看哪一次领取：正在做的这一次；已经结束的任务看最后一次。 */
export const claimToShow = (task: TaskView, claims: readonly Claim[]): Claim | null =>
  task.claim ?? (isTerminalStatus(task.status) ? (claims.at(-1) ?? null) : null)

function readState(
  task: TaskView,
  events: readonly LedgerEvent[],
  claim: Claim | null,
  page: PinnedPage,
): PageReadState {
  if (claim === null) return { state: task.status === 'queued' ? 'waiting' : 'unread' }
  if (claim.claimant === 'user') return { state: 'own' }
  const read = pageRead(events, claim.claim_id, page.id)
  return read === undefined ? { state: 'unread' } : { state: 'read', at: read.ts }
}

// ---------- 规范核得怎么样 ----------

export type NormReviewLedger = Pick<LedgerStore, 'eventsBetween' | 'taskEvents'>

/** 复核一条规范的三种结论。 */
const VERDICTS = { 做到了: 'met', 没做到: 'unmet', 核不了: 'unable' } as const

/** 核这份结果的复核任务：和结果单同一批写进账本，时刻相同，只读那一刻的。 */
function reviewsOf(ledger: NormReviewLedger, task: string, submission: LedgerEvent) {
  if (submission.type !== 'task.submitted') return []
  return ledger
    .eventsBetween('task.created', submission.ts, `${submission.ts}~`, 1000, submission.seq)
    .flatMap((e) => {
      const basis = e.type === 'task.created' ? e.payload.basis : undefined
      return basis?.kind === 'norm_review' &&
        basis.task === task &&
        basis.submission_id === submission.payload.submission_id &&
        e.task_id !== undefined
        ? [ledger.taskEvents(e.task_id)]
        : []
    })
}

/** 角色写的字，和结果正文走同一处清洗；空的当没写。 */
const cleaner =
  (hide: Hide) =>
  (text: string): string | null =>
    hide(sanitizeExternal(text)).trim() || null
type Hide = (text: string) => string

/** 一张复核任务对这一条的结论；这张不核它为 null。每条规范两项，先结论后理由，次序和它固定的规范相同。 */
function verdictIn(
  events: readonly LedgerEvent[],
  norm: string,
  hide: Hide,
): Verdict | 'waiting' | null {
  const written = cleaner(hide)
  const k = knowledgeIn(events)
  const at = k?.state === 'ok' ? k.norms.findIndex((n) => n.id === norm) : -1
  if (at === -1) return null
  const last = events.findLast((e) =>
    ['task.submitted', 'task.failed', 'task.cancelled'].includes(e.type),
  )
  if (last?.type === 'task.failed') return { state: 'missed', why: written(last.payload.message) }
  if (last?.type === 'task.cancelled')
    return { state: 'missed', why: null, note: last.payload.reason ?? '复核取消了' }
  if (last?.type !== 'task.submitted') return 'waiting'
  const verdicts = last.payload.fields.filter((f) => f.type === 'choice')
  const reasons = last.payload.fields.filter((f) => f.type === 'text')
  const word = verdicts[at]?.choice ?? ''
  const why = written(reasons[at]?.text ?? '')
  return Object.hasOwn(VERDICTS, word)
    ? { state: VERDICTS[word as keyof typeof VERDICTS], why }
    : { state: 'missed', why, note: '复核没有写结论' }
}

type PinnedNorm = Extract<TaskKnowledge, { state: 'ok' }>['norms'][number]

type Submitted = Extract<LedgerEvent, { type: 'task.submitted' }>

/** 交过的几份，新的在后；`live` 是现在还算数的那一份：退回、重新排队、换手之后就没有了。 */
function submissionsIn(events: readonly LedgerEvent[]): { all: Submitted[]; live?: Submitted } {
  const all: Submitted[] = []
  let live: Submitted | undefined
  for (const e of events) {
    if (e.type === 'task.submitted') {
      all.push(e)
      live = e
    } else if (['task.returned', 'task.requeued', 'task.handed_off'].includes(e.type))
      live = undefined
  }
  return live === undefined ? { all } : { all, live }
}

function outcomesOf(
  ledger: NormReviewLedger,
  task: TaskView,
  submission: Submitted | undefined,
  norms: readonly PinnedNorm[],
  hide: Hide,
): NormOutcome[] {
  const reviews =
    submission !== undefined && norms.some((n) => n.check.kind === 'reviewer')
      ? reviewsOf(ledger, task.id, submission)
      : []
  return norms.map(({ id, check }): NormOutcome => {
    switch (check.kind) {
      case 'fields':
        return { kind: 'program', done: submission !== undefined }
      case 'human':
        return { kind: 'old', label: null }
      case 'checker':
        return { kind: 'old', label: webWording(check.label) }
      case 'reviewer': {
        const { role } = check
        if (submission === undefined) return { kind: 'review', role, state: 'before' }
        const verdict = reviews.map((r) => verdictIn(r, id, hide)).find((v) => v !== null)
        if (verdict === 'waiting') return { kind: 'review', role, state: 'waiting' }
        return { kind: 'review', role, ...(verdict ?? { state: 'none' }) }
      }
      default:
        return { kind: 'remind' }
    }
  })
}

/** 签收区要再列一次的：没核过的，和核了但没做到的。 */
export const needsLook = ({ outcome }: Pick<TaskNormView, 'outcome'>): boolean =>
  outcome !== null &&
  !(outcome.kind === 'program' && outcome.done) &&
  !(outcome.kind === 'review' && outcome.state === 'met') &&
  !(outcome.kind === 'old' && outcome.label !== null)

/** 本来就只作提醒的。 */
export const onlyReminds = ({ outcome }: Pick<TaskNormView, 'outcome'>): boolean =>
  outcome?.kind === 'remind'
/** 该核却没核出结果的。 */
export const notChecked = (n: Pick<TaskNormView, 'outcome'>): boolean =>
  needsLook(n) && !onlyReminds(n) && !(n.outcome?.kind === 'review' && n.outcome.state === 'unmet')

export const outcomeKey = (o: NormOutcome): string =>
  o.kind === 'review' ? o.state : o.kind === 'program' && !o.done ? 'before' : o.kind

/** 角色写的理由，显示时和结论分开；没有为 null。 */
export const outcomeWhy = (o: NormOutcome | null): string | null =>
  o !== null && 'why' in o ? o.why : null

export function outcomeText(o: NormOutcome, nameOf: (role: string) => string): string {
  if (o.kind === 'remind') return NORM_CHECK_CHOICES.remind
  if (o.kind === 'program') return o.done ? '由程序核过，已通过' : '交的时候由程序核'
  if (o.kind === 'old') return o.label === null ? '需要人核对' : `由程序核：${o.label}`
  const who = nameOf(o.role)
  switch (o.state) {
    case 'before':
      return `交了以后由 ${who} 核`
    case 'waiting':
      return `等 ${who} 核`
    case 'met':
      return `由 ${who} 核过，做到了`
    case 'unmet':
      return `由 ${who} 核过，没做到`
    case 'unable':
      return `${who} 核不了`
    case 'missed':
      return o.note === undefined ? `${who} 没核成` : `${who} 没核成：${o.note}`
    case 'none':
      return `没有安排 ${who} 核`
  }
}

// ---------- 整节 ----------

export function taskKnowledgeView(o: {
  task: TaskView
  events: readonly LedgerEvent[]
  claims: readonly Claim[]
  ledger: NormReviewLedger
  know: KnowledgeSnapshot
  titleOf: (id: string) => string | null
  hide: Hide
}): TaskKnowledgeView {
  const { task, events, know } = o
  const fixed = knowledgeIn(events)
  if (fixed === undefined) return { state: 'missing' }
  if (fixed.state === 'unavailable') return { state: 'unavailable' }
  const claim = claimToShow(task, o.claims)
  const page = (p: PinnedPage): TaskPageView => ({
    id: p.id,
    title: o.titleOf(p.id),
    version: p.version,
    now: compare(p.content, contentNow(know, p.id)),
    read: readState(task, events, claim, p),
  })
  const reviewing = task.basis?.kind === 'norm_review'
  const { all, live } = submissionsIn(events)
  const outcomes = reviewing ? [] : outcomesOf(o.ledger, task, live, fixed.norms, o.hide)
  const pinNow = (n: PinnedNorm): PinNow =>
    compare(
      n.digest,
      know.state === 'ok' ? (know.norms.find((x) => x.id === n.id)?.digest ?? null) : undefined,
    )
  return {
    state: 'ok',
    playbook: fixed.playbook === undefined ? null : page(fixed.playbook),
    reads: (fixed.reads ?? []).map(page),
    norms: fixed.norms.map((n, i) => ({
      id: n.id,
      title: o.titleOf(n.id),
      version: n.version,
      effective_on: n.effective_on,
      text: n.text,
      outcome: outcomes[i] ?? null,
      now: pinNow(n),
    })),
    omitted: fixed.norms_omitted,
    broken: (fixed.norms_broken ?? []).map((b) => ({
      id: b.id,
      title: o.titleOf(b.id),
      problem: normWords(b.problem),
    })),
    skills: fixed.skills.map((s) => ({
      id: s.id,
      version: s.version,
      description: s.description,
      now: compare(s.tree, contentNow(know, s.id)),
    })),
    earlier: reviewing
      ? []
      : all
          .filter((e) => e !== live)
          .map((e) => ({
            submission_id: e.payload.submission_id,
            norms: outcomesOf(o.ledger, task, e, fixed.norms, o.hide).flatMap((outcome, i) => {
              const n = fixed.norms[i] as PinnedNorm
              return outcome.kind === 'review' && 'why' in outcome
                ? [{ id: n.id, title: o.titleOf(n.id), outcome, now: pinNow(n) }]
                : []
            }),
          }))
          .filter((e) => e.norms.length > 0),
  }
}
