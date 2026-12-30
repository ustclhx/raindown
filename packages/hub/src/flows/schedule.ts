import {
  brokenWorkspaceFile,
  FLOW_UNREADABLE,
  type FlowMissedReason,
  type KnowledgeSnapshot,
  type KnowledgeSnapshots,
  localIsoTime,
  type PlaybookEvery,
  playbookOf,
  type Result,
  raindownPaths,
  readAddedAt,
  readChangedAt,
  readWorkspaceItemsSync,
  switchedOn,
  workspaceRefsSync,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'
import type { Scheduler } from '../scheduler/index.ts'
import { SLEEP_THRESHOLD_MS } from '../scheduler/sleep.ts'
import { missedWhy } from './missed.ts'
import { everyCron, lastPlannedTime, nextPlannedTime, type Planned, plannedAt } from './planned.ts'
import type { FlowRuntime } from './service.ts'

/**
 * 做法页自己开始（add-playbook-flows F5）：把打开了的页登记进调度器，到点开始，没开成的记下来。
 *
 * 漏没漏开只看账本，不看中枢上次什么时候停的：每次核对都对每一页算出最近一个计划时刻，过了半分钟还没有记录就是没开成。
 * 启动、睡醒、到点写账本失败，走的都是这一处。
 */

/** 自己开始的一页此刻怎样。都是现算的，只给使用者本人的页面。 */
export interface EveryState {
  /** 下次的计划时刻；没登记上为 null。 */
  next: string | null
  /** 没登记上的原因，给人看的一句。 */
  unregistered: string | null
  /** 最近一次计划时刻怎样了；`planned` 是这台电脑的本地时间，到分钟。还没到过第一次是 null。 */
  last:
    | null
    | { planned: string; state: 'started'; run_id: string }
    /** `id` 是 `miss-<事件序号>`，和总入口按编号读的是同一个。 */
    | { planned: string; state: 'missed'; why: string; id: string }
    /** 时刻过了却没有记录：开没开说不准，不能写成正常。 */
    | { planned: string; state: 'unknown' }
}

export interface FlowSchedule {
  /** 项目没打开这一页、或者这一页没写什么时候开始的，是 null。同步返回，用的是最近一次核对的结果。 */
  everyState(workspace: string, page: string): EveryState | null
  /**
   * 立即核对一次：网页上改了岗位、开关或做法页以后由写入的一方调用并等它，之后 `everyState` 就是新的。批准建议改了页的，
   * 自己会核；手改的由 30 秒清扫核对。
   */
  sync(): Promise<void>
  /** 不再开始新的，等在途的写完；之后才能关账本。 */
  stop(): Promise<void>
}

export interface FlowScheduleOptions {
  ledger: Pick<LedgerStore, 'lastPlanned' | 'subscribe'>
  runtime: Pick<FlowRuntime, 'startRun' | 'recordMissed' | 'titles'>
  scheduler: Pick<Scheduler, 'setInternalRules'>
  knowledge: KnowledgeSnapshots
  home: string
  now: () => number
  /** 这个中枢什么时候启动的，和上一个在账本里最后留下记录的时刻；只用来写没赶上的原因。 */
  startedAt: number
  lastRunAt?: number | undefined
  logger?: { warn(message: string, detail?: unknown): void }
}

interface Page {
  workspace: string
  page: string
  /** 写的是几点；从来没读出来过的为 null。 */
  every: PlaybookEvery | null
  /** 本人打开它的时刻。 */
  opened: number
  /** 这一页最近一次改动的时刻。 */
  changed: number | null
  /** 此刻读不出来或者写坏了；原来登记的留着，到点再核。 */
  problem: string | null
}

const PREFIX = 'every:'
/** 中枢自己改了知识库的几种：改的可能就是做法页。 */
const PAGE_CHANGED: ReadonlySet<string> = new Set([
  'suggestion.approved',
  'suggestion.auto_approved',
  'suggestion.reverted',
  'suggestion.restored',
])
const KB_UNREADABLE = '现在读不到知识库'
const keyOf = (workspace: string, page: string) => `${workspace}:${page}`

export function createFlowSchedule(o: FlowScheduleOptions): FlowSchedule {
  const { ledger, runtime, home, now } = o
  let pages = new Map<string, Page>()
  let registered = ''
  let refused: string | null = null
  let stopping = false
  /** 正在开始的，按页和计划时刻逐个记：前一个卡住时下一个照样来。 */
  const starting = new Map<string, Promise<void>>()
  /** 最近一次登记是什么时候：在它之前的计划时刻，定时不会再来。 */
  let armed_at = 0

  // ---------- 登记 ----------

  /** 这一页的两个时刻随提交定，同一个提交只读一次。 */
  let times = { commit: '', read: new Map<string, Promise<Result<(number | null)[]>>>() }
  function timesOf(commit: string, page: string): Promise<Result<(number | null)[]>> {
    if (times.commit !== commit) times = { commit, read: new Map() }
    const { read } = times
    const known = read.get(page)
    if (known !== undefined) return known
    const from = [raindownPaths(home).brain, commit, `skills/${page}/SKILL.md`] as const
    const reading = Promise.all([readAddedAt(...from), readChangedAt(...from)]).then(
      ([added, changed]): Result<(number | null)[]> => {
        const failed = [added, changed].find((r) => !r.ok)
        if (failed !== undefined && !failed.ok) {
          read.delete(page)
          return failed
        }
        return { ok: true, data: [added, changed].map((r) => (r.ok ? r.data : null)) }
      },
    )
    read.set(page, reading)
    return reading
  }

  async function readPage(
    snap: KnowledgeSnapshot,
    workspace: string,
    page: string,
    auto: string,
  ): Promise<Page | null> {
    const before = pages.get(keyOf(workspace, page))
    const at = { workspace, page, opened: Date.parse(auto) }
    const kept = (problem: string): Page => ({
      ...at,
      every: before?.every ?? null,
      changed: before?.changed ?? null,
      problem,
    })
    if (snap.state !== 'ok') return kept(KB_UNREADABLE)
    const found = playbookOf(snap, page, workspace)
    const skill = snap.skills.get(page)
    if (!found.ok && (snap.commit === null || skill === undefined))
      return { ...at, every: null, changed: null, problem: found.error.message }
    const read = await timesOf(snap.commit as string, page)
    if (!read.ok) return kept(KB_UNREADABLE)
    const [added = null, changed = null] = read.data
    // 打开以后删了又重建的，不算打开。
    if (!switchedOn(auto, added)) return null
    if (!found.ok) {
      const old = kept(found.error.message)
      return { ...old, every: skill?.run?.graph?.every ?? old.every, changed }
    }
    const every = found.data.opens === 'run' ? found.data.graph.every : null
    return every === null ? null : { ...at, every, changed, problem: null }
  }

  async function readAll(): Promise<Map<string, Page>> {
    const all = new Map<string, Page>()
    const refs = workspaceRefsSync(home)
    const open = refs.flatMap((workspace) =>
      Object.entries(readWorkspaceItemsSync(home, workspace)?.playbooks ?? {}).flatMap(
        ([page, { auto }]) => (auto === undefined ? [] : [{ workspace, page, auto }]),
      ),
    )
    if (open.length > 0) {
      const snap = await o.knowledge.take()
      runtime.titles.see(snap)
      for (const { workspace, page, auto } of open) {
        const one = await readPage(snap, workspace, page, auto)
        if (one !== null) all.set(keyOf(workspace, page), one)
      }
    }
    // 项目文件写坏了：不知道关没关，原来登记的留着，到点再核。
    for (const [key, one] of pages)
      if (!refs.includes(one.workspace) && brokenWorkspaceFile(home, one.workspace) !== null)
        all.set(key, { ...one, problem: '项目的设置文件写坏了，先把它改好' })
    return all
  }

  function register() {
    const rules = [...pages].flatMap(([key, { every }]) =>
      every === null
        ? []
        : [
            {
              id: `${PREFIX}${key}`,
              cron: everyCron(every),
              onFire: (date: Date, missed: boolean) =>
                missed ? sync() : begin(key, plannedAt(every, date)),
            },
          ],
    )
    // 换了时区，同样的钟点是另一个时刻，要重新排。
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const next = JSON.stringify([zone, rules.map((r) => [r.id, r.cron]).toSorted()])
    if (next === registered) return
    const set = o.scheduler.setInternalRules(PREFIX, rules)
    refused = set.ok ? null : '定时没能排上，重启 Raindown 再看'
    if (set.ok) {
      registered = next
      armed_at = now()
    } else o.logger?.warn('做法页的定时没有登记上', set.error)
  }

  // ---------- 到点 ----------

  function miss(at: Page, planned: string, reason: FlowMissedReason, detail?: string) {
    const { workspace, page } = at
    const written = runtime.recordMissed({ workspace, page, planned, reason, detail })
    if (!written.ok && written.error.code !== 'idempotency_conflict')
      o.logger?.warn('没开成的没能记下来', { workspace, page, planned, code: written.error.code })
  }

  async function start(at: Page, due: Planned, opened: string) {
    const { planned, skipped } = due
    if (skipped) return miss(at, planned, 'not_on_time', skippedText(planned))
    const { workspace, page } = at
    const by = { kind: 'every' as const, planned }
    const r = await runtime.startRun({ workspace, page, by, at: due.at, opened })
    if (r.ok) return
    const { code, kind, message } = r.error
    if (code === 'flow_running') return miss(at, planned, 'still_running')
    if (code === 'flow_limit') return miss(at, planned, 'limit', message)
    if (code === 'hub_busy' && !message.startsWith(FLOW_UNREADABLE))
      return miss(at, planned, 'kb_unavailable')
    // 账本没写成，这时多半也记不下没开成：留给下一次核对。
    if (kind === 'retryable' && code !== 'hub_busy') throw new Error(message)
    miss(at, planned, 'page_or_post', message)
  }

  const flightOf = (key: string, planned: string) => `${key}:${planned}`
  function begin(key: string, due: Planned): Promise<void> {
    const at = pages.get(key)
    if (stopping || at === undefined) return Promise.resolve()
    // 开关按这一刻文件里的算：上次核对以后可能刚动过。项目文件读不出来的，开始时会写明。
    const items = readWorkspaceItemsSync(home, at.workspace)
    const opened = items?.playbooks[at.page]?.auto ?? new Date(at.opened).toISOString()
    if (Date.parse(opened) >= due.at) return Promise.resolve()
    const flight = flightOf(key, due.planned)
    const run = start(at, due, opened)
      .catch((err: unknown) =>
        o.logger?.warn('做法页到点没能开始', { page: key, error: String(err) }),
      )
      .finally(() => starting.delete(flight))
    starting.set(flight, run)
    return run
  }

  // ---------- 漏开 ----------

  const skippedText = (planned: string) => `那天的时钟跳过了 ${planned.slice(11)}`
  function lateText({ at, planned, skipped }: Planned): string {
    if (skipped) return skippedText(planned)
    if (at >= o.startedAt) return '那时电脑睡着了，或者到点没能记下来'
    return o.lastRunAt !== undefined && o.lastRunAt >= at
      ? '到点没能记下来，之后 Raindown 重启过'
      : '那时 Raindown 没在运行'
  }

  /** 打开以后过去的最近一个计划时刻；还没有为 null。 */
  function due({ every, opened }: Page): Planned | null {
    const last = every === null ? null : lastPlannedTime(every, now())
    return last !== null && last.at > opened ? last : null
  }

  /** 最近一个计划时刻留下的那一条。往西换过时区的，账本里可能有比此刻还晚的钟点，不算。 */
  const recordOf = (at: Page) =>
    ledger.lastPlanned(at.workspace, at.page, localIsoTime(new Date(now())).slice(0, 16))

  function audit(key: string, at: Page) {
    const last = due(at)
    // 正在开始的不算漏；页读不出来时说不准那时写的是几点。
    if (last === null || at.problem !== null || starting.has(flightOf(key, last.planned))) return
    // 登记以后才到点的，定时可能这就来。
    if (last.at > armed_at && now() - last.at <= SLEEP_THRESHOLD_MS) return
    // 提交时间只到秒：同一秒里改的说不准先后。
    if (at.changed !== null && at.changed >= last.at) return
    const done = recordOf(at)
    if (done === null || done.planned < last.planned)
      miss(at, last.planned, 'not_on_time', lateText(last))
  }

  // ---------- 核对 ----------

  let again = false
  let running: Promise<void> | null = null
  async function rounds() {
    try {
      while (again && !stopping) {
        again = false
        const read = await readAll()
        if (stopping) return
        pages = read
        register()
        for (const [key, at] of pages) audit(key, at)
      }
    } catch (err) {
      o.logger?.warn('做法页的定时核对失败', String(err))
    } finally {
      running = null
    }
  }
  /** 正在核的时候又有改动，核完再核一遍，等的人拿到的总是新的。 */
  function sync(): Promise<void> {
    again = true
    running ??= rounds()
    return running
  }

  const unsubscribe = ledger.subscribe((e) => {
    if (PAGE_CHANGED.has(e.type)) void sync()
  })

  return {
    sync,
    everyState(workspace, page) {
      const at = pages.get(keyOf(workspace, page))
      if (at === undefined) return null
      const unregistered = at.problem ?? refused
      const next =
        unregistered !== null || at.every === null ? null : nextPlannedTime(at.every, now())
      return {
        next: next === null ? null : new Date(next.at).toISOString(),
        unregistered,
        last: lastOf(at),
      }
    },
    async stop() {
      stopping = true
      unsubscribe()
      await running
      await Promise.all(starting.values())
    },
  }

  function lastOf(at: Page): EveryState['last'] {
    const last = due(at)
    const done = recordOf(at)
    if (last !== null && (done === null || done.planned < last.planned))
      return { planned: last.planned, state: 'unknown' }
    if (done === null) return null
    const { planned, event } = done
    return event.type === 'flow.started'
      ? { planned, state: 'started', run_id: event.payload.run_id }
      : { planned, state: 'missed', why: missedWhy(event.payload), id: `miss-${event.seq}` }
  }
}
