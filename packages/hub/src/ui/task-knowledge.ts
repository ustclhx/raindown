import {
  isTerminalStatus,
  type KnowledgeSnapshot,
  type LedgerEvent,
  type NormVerdict,
  type PinnedPage,
  sanitizeExternal,
  type TaskKnowledge,
  type TaskView,
  unwrapFenced,
} from '@raindown/core'
import { reviewedNorms } from '../ledger/norm-reviews.ts'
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
 * 一条规范核得怎么样；由角色核的，结论和原因都取账本给的那一份（`CheckedNorm`），这里只多几种还没有结论的：
 * `before` 还没交，`flow`、`skip` 是工作流的步骤和审查任务，不开复核。
 */
export type NormOutcome =
  | { kind: 'remind' }
  | { kind: 'program'; done: boolean }
  | {
      kind: 'review'
      role: string
      state: NormVerdict | 'before' | 'flow' | 'skip'
      /** 角色写的理由，或为什么没核成；都清洗过。 */
      why: string | null
      /** 理由来自能读外部内容的角色，要折起来。 */
      external: boolean
      /** 复核任务的编号；没开出来为 null。 */
      review: string | null
    }
  /** 升级前的任务，照它当时固定的标注：由哪项程序检查，或需要人核对（null）。 */
  | { kind: 'old'; label: string | null }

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

/** 固定的一页或一个技能和当前提交比。 */
export const pinNow = (know: KnowledgeSnapshot, id: string, pinned: string): PinNow =>
  compare(pinned, contentNow(know, id))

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

export type NormReviewLedger = Pick<LedgerStore, 'submissionSettlement'>
type Hide = (text: string) => string

type PinnedNorm = Extract<TaskKnowledge, { state: 'ok' }>['norms'][number]

type Submitted = Extract<LedgerEvent, { type: 'task.submitted' }>
type Created = Extract<LedgerEvent, { type: 'task.created' }>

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
  task: string,
  created: Created,
  submission: Submitted | undefined,
  norms: readonly PinnedNorm[],
  hide: Hide,
): NormOutcome[] {
  const reviewed = new Set(reviewedNorms(created.payload).map((n) => n.pin.id))
  const checked = new Map(
    submission === undefined || reviewed.size === 0
      ? []
      : ledger
          .submissionSettlement(task, submission.payload.submission_id)
          ?.norms?.map((n) => [n.id, n] as const),
  )
  return norms.map(({ id, check }): NormOutcome => {
    switch (check.kind) {
      case 'fields':
        return { kind: 'program', done: submission !== undefined }
      case 'human':
        return { kind: 'old', label: null }
      case 'checker':
        return { kind: 'old', label: webWording(check.label) }
      case 'reviewer': {
        const n = checked.get(id)
        const none = { why: null, external: false, review: null }
        const { role } = check
        if (n === undefined) {
          const flow = created.payload.basis?.kind === 'flow'
          const state = reviewed.has(id) ? 'before' : flow ? 'flow' : 'skip'
          return { kind: 'review', role, state, ...none }
        }
        const { verdict: state, external, review } = n
        // 整段都按外部内容折起来，里面的标记就不用露出来了；不是外部的，碰巧有同样的符号也原样显示。
        const said = external ? unwrapFenced(n.why ?? '') : (n.why ?? '')
        const why = hide(sanitizeExternal(said)).trim() || null
        return { kind: 'review', role, state, why, external, review }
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

export function outcomeText(o: NormOutcome, nameOf: (role: string) => string): string {
  if (o.kind === 'remind') return NORM_CHECK_CHOICES.remind
  if (o.kind === 'program') return o.done ? '由程序核过，已通过' : '交的时候由程序核'
  if (o.kind === 'old') return o.label === null ? '需要人核对' : `由程序核：${o.label}`
  const who = nameOf(o.role)
  switch (o.state) {
    case 'before':
      return `交了以后由 ${who} 核`
    case 'pending':
      return `等 ${who} 核`
    case 'met':
      return `由 ${who} 核过，做到了`
    case 'unmet':
      return `由 ${who} 核过，没做到`
    case 'unknown':
      return o.review === null ? `没有安排 ${who} 核` : `${who} 没核成`
    case 'flow':
      return `要由 ${who} 核，运行里的步骤还不能复核`
    case 'skip':
      return `要由 ${who} 核，审查任务不再另外复核`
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
  const created = events.find((e) => e.type === 'task.created')
  if (fixed === undefined || created === undefined) return { state: 'missing' }
  if (fixed.state === 'unavailable') return { state: 'unavailable' }
  const claim = claimToShow(task, o.claims)
  const page = (p: PinnedPage): TaskPageView => ({
    id: p.id,
    title: o.titleOf(p.id),
    version: p.version,
    now: pinNow(know, p.id, p.content),
    read: readState(task, events, claim, p),
  })
  const reviewing = task.basis?.kind === 'norm_review'
  const { all, live } = submissionsIn(events)
  const outcomes = reviewing
    ? []
    : outcomesOf(o.ledger, task.id, created, live, fixed.norms, o.hide)
  const normNow = (n: PinnedNorm): PinNow =>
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
      now: normNow(n),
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
      now: pinNow(know, s.id, s.tree),
    })),
    earlier: reviewing
      ? []
      : all
          .filter((e) => e !== live)
          .map((e) => ({
            submission_id: e.payload.submission_id,
            norms: outcomesOf(o.ledger, task.id, created, e, fixed.norms, o.hide).flatMap(
              (outcome, i) => {
                const n = fixed.norms[i] as PinnedNorm
                return outcome.kind === 'review' &&
                  !['before', 'flow', 'skip'].includes(outcome.state)
                  ? [{ id: n.id, title: o.titleOf(n.id), outcome, now: normNow(n) }]
                  : []
              },
            ),
          }))
          .filter((e) => e.norms.length > 0),
  }
}
