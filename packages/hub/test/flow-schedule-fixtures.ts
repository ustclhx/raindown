import { join } from 'node:path'
import {
  type EventOf,
  editWorkspaceItem,
  type FlowMissedReason,
  type KnowledgeSnapshots,
  raindownPaths,
  readWorkspaceItemsSync,
} from '@raindown/core'
import { writeText } from '../../core/test/helpers.ts'
import { createFlowSchedule, type FlowSchedule } from '../src/flows/schedule.ts'
import { createScheduler, type Scheduler } from '../src/scheduler/index.ts'
import {
  type FlowHub,
  type FlowHubOptions,
  type FlowPage,
  flowBench,
  flowPage,
  pageStep,
} from './flow-hub-fixtures.ts'
import { pageKnowledge, pageText, setPosts } from './flow-page-fixtures.ts'
import { commitAll } from './playbook-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'

/** 做法页自己开始的测试夹具（add-playbook-flows 第 2 组）：真实的工作流中枢，加上真实的调度器和定时。 */

export const APP = 'ws/demo-app'
export const OTHER = 'ws/demo-other'
export const MIN = 60_000

/** 每天检查一次：选项里只有"正常"符合预期。 */
export const daily = (every: unknown = { daily_at: '09:00' }, id = 'daily-check'): FlowPage =>
  flowPage(
    id,
    { checker: ['aa'] },
    [
      pageStep(
        'look',
        '看一遍有没有异常',
        { state: ['正常', '有异常', '没读到数据'] },
        { post: 'checker' },
      ),
    ],
    { top: { every, expect: { state: '正常' } } },
  )

/** 本地时间落到毫秒，按测试此刻的时区。 */
export const local = (time: string): number => new Date(time).getTime()

/** 存一页，提交时间就是给的这一刻：定时按提交时间判断这一页是不是后来改过。 */
export async function savePageAt(home: string, id: string, text: string, at: number) {
  const old = process.env.GIT_COMMITTER_DATE
  process.env.GIT_COMMITTER_DATE = new Date(at).toISOString()
  try {
    writeText(join(raindownPaths(home).brain, 'skills', id, 'SKILL.md'), text)
    await commitAll(home)
  } finally {
    if (old === undefined) delete process.env.GIT_COMMITTER_DATE
    else process.env.GIT_COMMITTER_DATE = old
  }
}

/** 写坏的一页：有一个不认识的键。 */
export const broken = (page: FlowPage): string =>
  pageText({ ...page, top: { ...page.top, evry: 1 } })

export function turn(home: string, page: string, at: number | null, workspace = APP) {
  const read = readWorkspaceItemsSync(home, workspace)
  if (read === null) throw new Error('项目文件读不出来')
  const next = at === null ? null : { auto: new Date(at).toISOString() }
  const text = editWorkspaceItem(read.text, { section: 'playbooks', item: page, next })
  writeText(join(raindownPaths(home).workspaces, read.name), text as string)
}

export function scheduleBench(workspaces: readonly string[] = [APP, OTHER]) {
  const fresh = flowBench(workspaces, undefined, [])
  return async (start: string, o: FlowHubOptions = {}) => {
    const clock = new FakeClock(local(start))
    /** 知识库此刻读不读得到；有闸门时取快照的都停在那里。 */
    const kb = { down: false, gate: null as Promise<void> | null, taken: 0 }
    const knowledge: KnowledgeSnapshots = {
      async take() {
        kb.taken++
        await kb.gate
        return kb.down ? { state: 'unavailable' } : pageKnowledge(bench.home).take()
      },
    }
    const bench = await fresh({ inbox: true, clock, knowledge, ...o })
    let h: FlowHub = bench
    let scheduler: Scheduler
    let schedule: FlowSchedule
    const warned: string[] = []
    /** 正在开始的几次；突然停掉以后换一份，旧的不再等。 */
    let starting = { n: 0 }
    const counted =
      ({ runtime }: FlowHub): FlowHub['runtime']['startRun'] =>
      async (request) => {
        const mine = starting
        mine.n++
        try {
          return await runtime.startRun(request)
        } finally {
          mine.n--
        }
      }

    async function boot(lastRunAt?: number) {
      scheduler = createScheduler({
        ledger: h.store,
        clock,
        logger: { warn: (m) => warned.push(m) },
        ...(lastRunAt === undefined ? {} : { lastRunAt }),
      })
      schedule = createFlowSchedule({
        ledger: h.store,
        runtime: {
          recordMissed: h.runtime.recordMissed,
          startRun: counted(h),
          titles: h.runtime.titles,
        },
        scheduler,
        knowledge,
        home: h.home,
        now: clock.now,
        startedAt: clock.now(),
        lastRunAt,
        logger: { warn: (m) => warned.push(m) },
      })
      h.wake?.review()
      await schedule.sync()
    }

    const b = {
      clock,
      kb,
      warned,
      home: bench.home,
      get h() {
        return h
      },
      get schedule() {
        return schedule
      },
      get scheduler() {
        return scheduler
      },
      boot,
      /** 存好页、填好岗位、打开自己开始，都在 `at` 那一刻；还没有核对。 */
      async open(page: FlowPage, at: string, workspace = APP) {
        await savePageAt(h.home, page.id, pageText(page), local(at) - MIN)
        setPosts(h.home, workspace, page.posts)
        turn(h.home, page.id, local(at), workspace)
      },
      /** 走到这一刻：像中枢一样每 30 秒核对一次，到点的都做完。 */
      async until(time: string) {
        while (clock.now() < local(time)) {
          await clock.advance(Math.min(30_000, local(time) - clock.now()))
          await schedule.sync()
          h.wake?.refreshSlots()
          await b.quiet()
        }
      },
      /** 到点的都写完了，收件箱也跟上了。 */
      async quiet() {
        do await new Promise((r) => setTimeout(r, 1))
        while (starting.n > 0)
        await h.reactor?.idle()
      },
      /** 停下，过到这一刻再启动；`while_down` 是停着的时候做的事。 */
      async down(time: string, while_down?: () => unknown, more?: FlowHubOptions) {
        scheduler.stop()
        await schedule.stop()
        const last = Date.parse(h.store.latestEvent()?.ts ?? '')
        clock.time = local(time)
        await while_down?.()
        h = await bench.restart(more)
        await boot(last)
        await b.quiet()
      },
      /** 突然停掉：正在做的不等它，这一刻账本里有什么就是什么。 */
      async crash(time: string, more?: FlowHubOptions) {
        const dead = schedule
        starting = { n: 0 }
        scheduler.stop()
        const last = Date.parse(h.store.latestEvent()?.ts ?? '')
        h = await bench.restart(more)
        kb.gate = null
        clock.time = local(time)
        void dead.stop()
        await boot(last)
        await b.quiet()
      },
      state: (page = 'daily-check', workspace = APP) => schedule.everyState(workspace, page),
      /** 账本里这一页留下的每一条：哪个时刻，开始了还是为什么没开成。 */
      records(page = 'daily-check', workspace = APP): [string, 'started' | FlowMissedReason][] {
        const all: [string, 'started' | FlowMissedReason][] = []
        for (const e of h.store.eventsAfter(0, {}, 10_000)) {
          if (e.workspace !== workspace) continue
          if (e.type === 'flow.missed') {
            const { payload } = e as EventOf<'flow.missed'>
            if (payload.page === page) all.push([payload.planned, payload.reason])
          } else if (e.type === 'flow.started') {
            const { payload } = e as EventOf<'flow.started'>
            if (payload.flow_id === page && 'by' in payload && payload.by.kind === 'every')
              all.push([payload.by.planned, 'started'])
          }
        }
        return all
      },
      runs: () => h.store.flowRuns({ limit: 1000 }),
      async items() {
        await h.reactor?.idle()
        return h.store.listInboxItems({ source: 'flow', limit: -1 })
      },
      async stop() {
        scheduler.stop()
        await schedule.stop()
      },
    }
    return b
  }
}
export type ScheduleBench = Awaited<ReturnType<ReturnType<typeof scheduleBench>>>
