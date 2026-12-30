import {
  CHAT_EXTERNAL_HIDDEN,
  type EntryRunShown,
  type EventOf,
  FLOW_RUN_ID_RE,
  type FlowMissedReason,
  type KnowledgeSnapshot,
  type KnowledgeSnapshots,
  MISSED_ID_RE,
  missedId,
  type Principal,
  playbookOf,
  type RoleTaskListData,
  readWorkspaceItemsSync,
} from '@raindown/core'
import type { EntryService } from '../chat/types.ts'
import type { DeliveryService } from '../delivery/service.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { sharedRun } from './basis.ts'
import type { FlowRuntime } from './service.ts'
import type { RunSeatView, RunStepView, RunSummary, RunView } from './types.ts'

/**
 * 总入口读得到的运行和做法（add-playbook-flows F7）。每次读都按此刻有效的总入口判断；不给它的一律返回 null，由路由
 * 走"没有这个编号"的同一个出口。总入口读不了外部内容，每一处引到的都换成同一句。
 */

export const ENTRY_LIST_MAX = { runs: 5, playbooks: 10, chars: 600 } as const
/** 按编号读一次最多多少字节，留 100 给外面那一层。 */
export const ENTRY_READ_MAX = 5900
const DAY = 24 * 3_600_000
const GOAL_MAX = 40
const ASK_MAX = 200

export type EntryLists = Pick<RoleTaskListData, 'runs' | 'playbooks'>

export interface EntryView {
  /** 它此刻是哪几个项目的总入口；`workspace` 是只看这一个。 */
  projects(role: Principal, workspace?: string): string[]
  /** 这几个项目里写着让它用的做法，连同要等着读的那几样；读完由调用方再核一次权限。 */
  playbooks(workspaces: readonly string[]): Promise<Playbook[]>
  /** 列表里另加的两段，没有的不写。同步：做法能不能用，全按返回这一刻核，和真去开工用同一套。 */
  lists(role: Principal, workspace: string | undefined, books: readonly Playbook[]): EntryLists
  /** 按编号读一次运行，或者一次没开成的；不给它读的是 null。 */
  read(role: Principal, id: string): EntryRunShown | null
}
interface Playbook {
  workspace: string
  page: string
  snapshot: Extract<KnowledgeSnapshot, { state: 'ok' }>
  /** 这一页最近一次从没有到有的时刻。 */
  added: number | null
}

/** 编号是一次运行，或者一次没开成的。 */
export const isRunRead = (id: string): boolean => FLOW_RUN_ID_RE.test(id) || MISSED_ID_RE.test(id)

/** 没开成时写下的细节只给使用者看，总入口拿到的是固定的几句。 */
const MISSED: Record<FlowMissedReason, string> = {
  still_running: '上一次还没走完',
  not_on_time: '那个时刻没赶上，当时电脑或 Raindown 没开',
  kb_unavailable: '当时读不到知识库',
  page_or_post: '做法页或岗位有问题，请使用者到那一页看',
  limit: '到了次数或人数的上限',
}
const VERDICT: Record<NonNullable<RunSummary['verdict']>, string> = {
  as_expected: '走完了，符合预期',
  differs: '走完了，和预期不同',
  no_expectation: '走完了，没写预期',
  no_result: '走完了，没有结果',
}
const SEAT: Record<RunSeatView['state'], string> = {
  waiting: '还没开始',
  open: '等它来领',
  working: '在做',
  asking: '提了问题，等使用者回答',
  answered: '使用者答了，等它接着做',
  expired: '到时间没交',
  submitted: '交了',
  failed: '没做成',
  absent: '缺席',
}

const cut = (text: string, max: number): string => {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

function statusOf(run: RunSummary): string {
  const at = run.at === null ? '' : `「${cut(run.at, GOAL_MAX)}」`
  switch (run.status) {
    case 'running':
      return `在走${at}`
    case 'paused':
      return `停在${at}，等使用者处理`
    case 'your_turn':
      return '等使用者看稿'
    case 'stopped':
      return '使用者停掉了'
    case 'done':
      return VERDICT[run.verdict ?? 'no_expectation']
  }
}

/** 放得下几条就列几条；一共 `total` 条，没列的写还有几条。 */
function fitted(lines: readonly string[], total: number, more: (n: number) => string): string[] {
  for (let n = lines.length; n > 0; n--) {
    const out = [...lines.slice(0, n), ...(n < total ? [more(total - n)] : [])]
    if (JSON.stringify(out).length <= ENTRY_LIST_MAX.chars) return out
  }
  return total === 0 ? [] : [more(total)]
}

function stepLine(run: RunView, step: RunStepView): string {
  const goal = `「${cut(step.goal, GOAL_MAX)}」`
  if (step.owner)
    return `${goal}：${step.state === 'done' ? '使用者看过了' : step.state === 'owner_turn' ? '等使用者看' : '还没轮到'}`
  const seats = step.seats.map((s) => {
    const state = run.status === 'stopped' && s.state === 'waiting' ? '没做' : SEAT[s.state]
    return `${s.who.id} ${s.round > 1 ? `第 ${s.round} 轮` : ''}${state}`
  })
  return `${goal}：${seats.join('；')}`
}

export function createEntryView(o: {
  ledger: Pick<LedgerStore, 'eventsAfter' | 'eventsBetween' | 'flowRun' | 'flowRuns' | 'flowFacts'>
  home: string
  flows: Pick<FlowRuntime, 'service' | 'entryCanStart'>
  tasks: Pick<DeliveryService, 'entryCanCreate'>
  entry: Pick<EntryService, 'usable' | 'pageAdded' | 'mayOpen' | 'mayGive' | 'quotaLeft'>
  knowledge: KnowledgeSnapshots
  now: () => number
}): EntryView {
  const { ledger, flows, entry } = o

  const isEntry = (role: Principal, workspace: string) =>
    role.workspaces.includes(workspace) && entry.usable(workspace)?.role === role.id
  const projects: EntryView['projects'] = (role, workspace) =>
    role.workspaces.filter((ws) => (workspace ?? ws) === ws && isEntry(role, ws))

  const eventAt = (seq: number) => ledger.eventsAfter(seq - 1, {}, 1)[0]
  const shared = (run: Parameters<typeof sharedRun>[1]) => sharedRun(ledger, run)

  /** 正在跑的，和最近 24 小时结束、没开成的；新的在前。 */
  function recent(workspaces: readonly string[]): string[] {
    const at = o.now()
    const [from, to] = [at - DAY, at + 1].map((ms) => new Date(ms).toISOString()) as [
      string,
      string,
    ]
    const since = (type: 'flow.ended' | 'flow.missed') =>
      ledger
        .eventsBetween(type, from, to, Number.MAX_SAFE_INTEGER)
        .filter((e) => workspaces.includes(e.workspace ?? ''))
    const ended = since('flow.ended').flatMap((e) => {
      const run = e.type === 'flow.ended' ? ledger.flowRun(e.payload.run_id) : null
      return run !== null && shared(run) ? [{ seq: e.seq, id: run.run_id }] : []
    })
    const running = workspaces.flatMap((workspace) =>
      ledger
        .flowRuns({ workspace, state: 'running' })
        .filter(shared)
        .map((run) => ({ seq: run.started_seq, id: run.run_id })),
    )
    const missed = since('flow.missed').map((e) => ({ seq: e.seq, id: missedId(e.seq) }))
    return [...ended, ...running, ...missed].toSorted((a, b) => b.seq - a.seq).map((x) => x.id)
  }

  function runShown(id: string): RunView {
    const run = flows.service.run(id)
    if (!run.ok || run.data.legacy) throw new Error(`运行 ${id} 读不出来`)
    return run.data
  }
  const missedShown = (id: string): EventOf<'flow.missed'> | null => {
    const e = MISSED_ID_RE.test(id) ? eventAt(Number(id.slice('miss-'.length))) : undefined
    return e?.type === 'flow.missed' && missedId(e.seq) === id ? e : null
  }

  function line(id: string, many: boolean): string {
    const written = (workspace: string, page: string, status: string) =>
      `${id} ${many ? `${workspace} ` : ''}${page}：${status}`
    const missed = missedShown(id)
    if (missed !== null)
      return written(
        missed.workspace as string,
        missed.payload.page,
        `没开成，${MISSED[missed.payload.reason]}`,
      )
    const run = runShown(id)
    return written(run.workspace, run.flow_id, statusOf(run))
  }

  /** 为什么停、谁为什么没做成。引了 bot 写的话的，那一份来自外部内容就不给，别的照给。 */
  function whyOf(run: RunView): string[] {
    const external = ledger.flowFacts(run.run_id)?.external ?? []
    const outside = (s: RunSeatView) => s.task_id !== null && external.includes(s.task_id)
    const steps = run.rows.flat()
    const seatsOf = (id: string) => steps.find((s) => s.id === id)?.seats ?? []
    const pauses = run.pauses.map(({ pause, message, offers }) => {
      const quoted =
        pause.reason === 'back_exhausted'
          ? seatsOf(pause.step)
          : pause.reason === 'not_enough'
            ? offers.flatMap((at) => seatsOf(at.step ?? '').filter((s) => s.seat === at.seat))
            : []
      return quoted.some(outside) ? CHAT_EXTERNAL_HIDDEN : message
    })
    const seats = steps
      .flatMap((step) => step.seats)
      .flatMap((s) =>
        s.why === null ? [] : [`${s.who.id}：${outside(s) ? CHAT_EXTERNAL_HIDDEN : s.why}`],
      )
    return [...pauses, ...seats]
  }

  function resultOf(run: RunView): EntryRunShown['result'] {
    const { final } = run
    if (final === null) return undefined
    const external = ledger.flowFacts(run.run_id)?.external.includes(final.task_id) === true
    return {
      who: final.who.id,
      summary: external ? CHAT_EXTERNAL_HIDDEN : final.summary,
      fields: final.fields.map(({ name, text }) => ({
        name,
        text: external ? CHAT_EXTERNAL_HIDDEN : text,
      })),
    }
  }

  /** 放不下时先截摘要，再截最长的那几项，写明还有多少字。 */
  function fit(shown: EntryRunShown): EntryRunShown {
    const { result, why } = shown
    type Part = [string, (text: string) => void]
    const parts: Part[] = (result?.fields ?? [])
      .map((f): Part => [f.text, (text) => Object.assign(f, { text })])
      .toSorted(([a], [b]) => b.length - a.length)
    if (result !== undefined)
      parts.unshift([result.summary, (summary) => Object.assign(result, { summary })])
    for (const [i, text] of (why ?? []).entries()) parts.push([text, (t) => why?.splice(i, 1, t)])
    for (const [text, put] of parts) {
      if (bytes(shown) <= ENTRY_READ_MAX) break
      const chars = [...text]
      const keep = (n: number) =>
        put(`${chars.slice(0, n).join('')}…（还有 ${chars.length - n} 字）`)
      let [low, high] = [0, chars.length - 1]
      while (low < high) {
        const n = Math.ceil((low + high) / 2)
        keep(n)
        if (bytes(shown) <= ENTRY_READ_MAX) low = n
        else high = n - 1
      }
      keep(low)
    }
    return shown
  }

  /** 此刻真去开工会不会成：开关、岗位、名单、今天的次数、同时在跑的上限。 */
  function canOpen(role: Principal, { workspace, page, snapshot, added }: Playbook): boolean {
    if (!entry.mayOpen(workspace, page, added).ok || !entry.quotaLeft(workspace, o.now()).ok)
      return false
    const book = playbookOf(snapshot, page, workspace)
    if (!book.ok) return false
    return book.data.opens === 'run'
      ? flows.entryCanStart({
          ...{ snap: snapshot, added, workspace, page },
          allow: (people) => entry.mayGive(role.id, workspace, people),
        })
      : o.tasks.entryCanCreate({ role, snapshot, workspace, page })
  }

  return {
    projects,

    async playbooks(workspaces) {
      const snapshot = await o.knowledge.take()
      if (snapshot.state !== 'ok') return []
      const found: Playbook[] = []
      for (const workspace of workspaces)
        for (const page of Object.keys(
          readWorkspaceItemsSync(o.home, workspace)?.playbooks ?? {},
        )) {
          const added = await entry.pageAdded(snapshot, page)
          if (added.ok) found.push({ workspace, page, snapshot, added: added.data })
        }
      return found
    },

    lists(role, workspace, books) {
      const mine = projects(role, workspace)
      const ids = recent(mine)
      const runs = fitted(
        ids.slice(0, ENTRY_LIST_MAX.runs).map((id) => line(id, mine.length > 1)),
        ids.length,
        (n) => `还有 ${n} 次没列`,
      )
      const pages = books
        .filter((b) => mine.includes(b.workspace) && canOpen(role, b))
        .map(({ workspace: ws, page, snapshot }) => {
          const what = snapshot.skills.get(page)?.pin?.description ?? ''
          return `${mine.length > 1 ? `${ws} ` : ''}${page}：${cut(what, GOAL_MAX)}`
        })
      const playbooks = fitted(
        pages.slice(0, ENTRY_LIST_MAX.playbooks),
        pages.length,
        (n) => `还有 ${n} 页没列，用 kb_search 找`,
      )
      return {
        ...(runs.length === 0 ? {} : { runs }),
        ...(playbooks.length === 0 ? {} : { playbooks }),
      }
    },

    read(role, id) {
      const missed = missedShown(id)
      if (missed !== null) {
        const { page, planned, reason } = missed.payload
        const workspace = missed.workspace as string
        if (!isEntry(role, workspace)) return null
        const status = `没开成，${MISSED[reason]}`
        return { id, workspace, page, status, planned }
      }
      const row = FLOW_RUN_ID_RE.test(id) ? ledger.flowRun(id) : null
      if (row === null || !shared(row) || !isEntry(role, row.workspace)) return null
      const run = runShown(id)
      const why = whyOf(run)
      const result = resultOf(run)
      return fit({
        id,
        workspace: run.workspace,
        page: run.flow_id,
        status: statusOf(run),
        started_at: run.started_at,
        ...(run.ended_at === null ? {} : { ended_at: run.ended_at }),
        ask: cut(run.ask, ASK_MAX),
        steps: run.rows.flat().map((step) => stepLine(run, step)),
        ...(why.length === 0 ? {} : { why }),
        ...(result === undefined ? {} : { result }),
      })
    },
  }
}
