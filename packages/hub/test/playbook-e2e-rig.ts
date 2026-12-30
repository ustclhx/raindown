import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type DailyReport,
  editWorkspaceEntry,
  openDatabase,
  raindownPaths,
  reportEveryLines,
} from '@raindown/core'
import { internalHeaderOf, writeText } from '../../core/test/helpers.ts'
import { type RunningHub, runHub } from '../src/index.ts'
import { flowHome, type Json, type Person } from './flow-hub-fixtures.ts'
import { type FlowLive, flowLive } from './flow-live.ts'
import { type FlowPage, setItem, setPosts } from './flow-page-fixtures.ts'
import { local } from './flow-schedule-fixtures.ts'
import { commitAll } from './playbook-fixtures.ts'
import { commitPrincipals } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { startReceiver } from './wake-hub-fixtures.ts'

/**
 * 做法页按天走一遍的夹具（add-playbook-flows 6.2、6.3）：整个中枢都是真的，只有时钟是假的。bot 只用网络入口上的工具，
 * 本人只用接口和网页；看到的都从这些出口取，账本只拿来数开了几次。
 */

export const APP = 'ws/demo-app'
export const ENTRY = 'entry-bot'
const MIN = 60_000

export type Event = {
  seq: number
  type: string
  task_id: string | null
  workspace: string | null
  payload: Json
}
export type E2eHub = Awaited<ReturnType<typeof e2eHub>>

/** 一页必读页的全文。 */
export const readText = (title: string, body: string): string =>
  `---\n${Object.entries(
    internalHeaderOf('project', { title, summary: title, workspace: 'ws/global' }),
  )
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`)
    .join('')}---\n${body}\n`

/** 这段时间里 git 记的提交时间是这一刻：定时按提交时间判断一页是不是后来改过。 */
export async function committedAt<T>(at: number, run: () => Promise<T>): Promise<T> {
  const old = process.env.GIT_COMMITTER_DATE
  process.env.GIT_COMMITTER_DATE = new Date(at).toISOString()
  try {
    return await run()
  } finally {
    if (old === undefined) delete process.env.GIT_COMMITTER_DATE
    else process.env.GIT_COMMITTER_DATE = old
  }
}

export async function e2eHub(o: {
  start: string
  people: Record<string, Person>
  /** 岗位照页里写的填；`auto`、`entry` 是在开始那一刻打开的开关。 */
  pages: (Pick<FlowPage, 'id' | 'posts'> & { text: string; auto?: boolean; entry?: boolean })[]
  /** 必读页：标识和全文。 */
  reads: Record<string, string>
}) {
  const rx = startReceiver()
  const people = structuredClone(o.people)
  people[ENTRY] = {
    ...{ name: '示例总入口', can: ['task_create'] },
    wake: { url: rx.url(ENTRY), pickup_minutes: 60 },
  }
  const { home } = await flowHome([APP], people, [])
  const paths = raindownPaths(home)
  const clock = new FakeClock(local(o.start))
  for (const [id, text] of Object.entries(o.reads)) writeText(join(paths.brain, `${id}.md`), text)
  for (const p of o.pages) writeText(join(paths.brain, 'skills', p.id, 'SKILL.md'), p.text)
  await committedAt(clock.time - MIN, () => commitAll(home))
  const opened = new Date(clock.time).toISOString()
  for (const { id, posts, auto, entry } of o.pages) {
    setPosts(home, APP, posts)
    const next = { ...(auto ? { auto: opened } : {}), ...(entry ? { entry: opened } : {}) }
    if (auto || entry) setItem(home, APP, { section: 'playbooks', item: id, next })
  }
  const project = join(paths.workspaces, `${APP.slice('ws/'.length)}.yaml`)
  const set = editWorkspaceEntry(readFileSync(project, 'utf8'), { role: ENTRY })
  writeFileSync(project, set as string)
  const project_at_start = set as string
  commitPrincipals(home)

  let hub: RunningHub
  let live: FlowLive
  async function boot() {
    const quiet = { info() {}, warn() {} }
    const started = await runHub({
      ...{ home, port: 0, logger: quiet, clock },
      ...{ secrets: { watch: false }, inbox: { watch: false } },
    })
    if (!started.ok) throw new Error(started.error.message)
    hub = started.data
    const userToken = readFileSync(paths.hubToken, 'utf8').trim()
    live = await flowLive({ url: hub.url, home, userToken, people })
  }
  await boot()

  const good = (r: { status: number; text: string; body: Json }): Json => {
    if (r.body.ok !== true) throw new Error(`${r.status} ${r.text}`)
    return r.body.data
  }
  async function events(): Promise<Event[]> {
    const db = await openDatabase(paths.ledgerDb)
    try {
      const rows = db
        .prepare('SELECT seq, type, task_id, workspace, payload_json FROM events ORDER BY seq')
        .all() as (Omit<Event, 'payload'> & { payload_json: string })[]
      return rows.map(({ payload_json, ...e }) => ({ ...e, payload: JSON.parse(payload_json) }))
    } finally {
      db.close()
    }
  }
  /** 等到有一条：读文件、起 git 和假时钟的推进不同步。 */
  async function until<T>(what: string, find: () => Promise<T | undefined>): Promise<T> {
    const deadline = Date.now() + 20_000
    for (;;) {
      const got = await find()
      if (got !== undefined) return got
      if (Date.now() > deadline) throw new Error(`一直没等到${what}`)
      await Bun.sleep(5)
    }
  }

  return {
    home,
    people,
    clock,
    rx,
    events,
    until,
    /** 项目的设置文件，和中枢启动前的全文。 */
    project,
    project_at_start,
    get live() {
      return live
    },
    user: async (method: 'GET' | 'POST', path: string, body?: unknown) =>
      good(await live.user(method, path, body)),
    /** 收件箱里有过的全部，关掉的也算：出现过又自动关掉，也是打扰过。 */
    async inbox(): Promise<Json[]> {
      const of = async (state: string) =>
        good(await live.user('GET', `/v1/inbox?state=${state}`)).items as Json[]
      return [...(await of('open')), ...(await of('closed'))]
    },
    /** 像中枢开着那样走到这一刻。 */
    async to(time: string) {
      while (clock.now() < local(time))
        await clock.advance(Math.min(30_000, local(time) - clock.now()))
    },
    /** 停下，到这一刻再启动。 */
    async restartAt(time: string) {
      await hub.stop()
      clock.time = local(time)
      await boot()
    },
    /** 走到计划时刻，等账本里有这一次：开始了，或者没开成。 */
    async due(page: string, planned: string): Promise<Event> {
      await this.to(planned)
      return until(`${page} ${planned} 那一次`, async () =>
        (await events()).find((e) => e.payload.key === `every:${page}:${planned}`),
      )
    },
    /** 这一天的日报。 */
    report: (date: string): Promise<DailyReport> =>
      until(`${date} 的日报`, async () => {
        const r = await live.user('GET', `/v1/reports/daily?date=${date}`)
        return (r.body.data?.report ?? undefined) as DailyReport | undefined
      }),
    async stop() {
      await hub.stop()
      rx.stop()
      rmSync(dirname(home), { recursive: true, force: true })
    },
  }
}

/** 日报里写到这一页的几行。 */
export const reportLines = (r: DailyReport, page: string): string[] =>
  reportEveryLines(r).filter((line) => line.includes(` ${page}：`))
