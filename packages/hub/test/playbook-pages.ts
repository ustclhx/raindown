import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { skillHeaderOf, writeWorkspace } from '../../core/test/helpers.ts'
import type { FlowSchedule } from '../src/flows/schedule.ts'
import { createFlowRuntime, type FlowRuntime } from '../src/flows/service.ts'
import type { FlowService } from '../src/flows/types.ts'
import { createInboxReactor } from '../src/inbox/reactor.ts'
import type { LedgerStore } from '../src/index.ts'
import { PLAYBOOK_SAMPLES } from '../src/ui/playbook-samples.ts'
import { doc, proposedKb, put } from './kb-diff-fixtures.ts'
import { at } from './outcomes-fixtures.ts'
import { formFields } from './ui-fixtures.ts'
import type { PageWorld, UiPage } from './ui-pages.ts'

/** 会开成运行的做法页、项目页的“做法”、选它建任务的演示内容（add-playbook-flows 5.3–5.5）。 */

export const TEAM = 'ws/demo-team'
const URL_OF_TEAM = `/ui/projects/${TEAM.slice('ws/'.length)}`
const bot = (name: string, n: number, more = {}) => ({
  file: {
    name,
    kind: 'automated' as const,
    workspaces: [TEAM, 'ws/global'],
    can: [],
    claim_minutes: 60,
    model: `model-${n}`,
    ...more,
  },
  creds: [60 + n],
})
/** 升级前写的“到点就开”。 */
export const oldRule = (workspace: string) => ({
  id: 'daily-look',
  when: { on: 'schedule', daily_at: '09:00', workspace },
  if: { check: 'always' },
  // biome-ignore lint/suspicious/noThenProperty: 角色文件里的字段名就叫 then
  then: { open: 'task', goal: '看一眼首页能不能打开' },
  per_day: 1,
})
export const TEAM_ROLES = {
  'team-write-a': bot('写手甲', 1),
  'team-write-b': bot('写手乙', 2),
  'team-lead': bot('主笔', 3, { can: ['kb_propose'] }),
  'team-check': bot('检查员', 4, {
    automation: [oldRule(TEAM)],
  }),
}
const iso = (day: number, hour: number) => new Date(at(day, hour)).toISOString()
const ON = '2099-01-01T00:00:00+08:00'

export function writeTeam(home: string) {
  const id = TEAM.slice('ws/'.length)
  writeWorkspace(home, id, {
    id,
    kind: 'product',
    name: '示例团队',
    description: '示例',
    repos: [],
    posts: {
      writer: ['team-write-a', 'team-write-b'],
      lead: ['team-lead'],
      checker: ['team-check'],
    },
    playbooks: { 'daily-check': { auto: ON }, 'evening-check': { auto: ON, entry: ON } },
  } as never)
}

/** 真的工作流服务；交付服务先建好，才轮到它，所以先给出去、后接上。 */
export function lateFlows() {
  let real: FlowRuntime | null = null
  const ready = () => {
    if (real === null) throw new Error('工作流服务还没建好')
    return real
  }
  return {
    /** 接着登记定时、接收件箱用。 */
    runtime: ready,
    runs: {
      startRun: (input) => ready().service.startRun(input),
      startedWith: (ws, key) => ready().startedWith(ws, key),
    } satisfies Pick<FlowRuntime, 'startRun' | 'startedWith'>,
    open(o: { home: string; store: LedgerStore; now?: () => number }): FlowService {
      real = createFlowRuntime({
        ledger: o.store,
        home: o.home,
        ...(o.now ? { now: o.now } : {}),
      })
      return real.service
    },
  }
}
/** 运行页的演示账本不管这个项目：这里接真的服务，算得出谁做、还缺什么。 */
export const withTeam = (demo: FlowService, real: FlowService): FlowService => ({
  ...demo,
  preview: real.preview,
  startRun: real.startRun,
  run: (id) => {
    const r = demo.run(id)
    return r.ok ? r : real.run(id)
  },
  runs: (ws, ...rest) => (ws === TEAM ? real : demo).runs(ws, ...rest),
})
const MISSED = {
  ...{ planned: '2026-12-22T09:00', state: 'missed' as const, id: 'miss-1' },
  why: '那时 Raindown 没在运行',
}
type State = NonNullable<ReturnType<FlowSchedule['everyState']>>
const usual: Record<string, State> = {
  'daily-check': { next: iso(23, 9), unregistered: null, last: MISSED },
  'evening-check': { next: iso(22, 20), unregistered: null, last: null },
}
/** 走查里临时换上的另一种样子。 */
let instead: Record<string, State> = {}
export const teamState: FlowSchedule['everyState'] = (ws, page) =>
  ws === TEAM ? ({ ...usual, ...instead }[page] ?? null) : null

/** 晚上那页昨天自己开始过，早上那页今天没开成，收件箱里有一条提醒。 */
export async function demoEvery(ledger: LedgerStore, flows: FlowRuntime) {
  // 打开的时刻写在很久以后，真的到点开不了；这里替它开一次。
  const r = await flows.startRun({
    ...{ workspace: TEAM, page: 'evening-check', by: { kind: 'user' } },
    ...{ ask: '晚上再看一遍', key: 'demo-evening' },
  })
  if (!r.ok) throw new Error(`演示的一次没开始：${r.error.message}`)
  usual['evening-check'] = {
    ...{ next: iso(22, 20), unregistered: null },
    last: { planned: '2026-12-21T20:00', state: 'started', run_id: r.data.run_id },
  }
  // 真的定时先读一遍做法页才记没开成，提醒里才写得出标题。
  await flows.titles.fresh()
  const missed = flows.recordMissed({
    ...{ workspace: TEAM, page: 'daily-check', planned: MISSED.planned, reason: 'not_on_time' },
    detail: MISSED.why,
  })
  if (!missed.ok) throw new Error(`演示的没开成没记下：${missed.error.message}`)
  const reactor = createInboxReactor({ ledger, flows })
  reactor.start()
  await reactor.idle()
  reactor.stop()
}

const samplePage = (name: string, description: string, body: string) =>
  doc(skillHeaderOf(name, { description, metadata: { workspace: TEAM } }), body)

type Env = Parameters<typeof put>[0]
export async function demoTeam(o: Env & { commit: () => Promise<unknown>; u: PageWorld['u'] }) {
  for (const key of ['one', 'daily', 'several'] as const) {
    const { name, description, body } = PLAYBOOK_SAMPLES[key]
    put(o, `skills/${name}/SKILL.md`, samplePage(name, description, body))
  }
  const { body } = PLAYBOOK_SAMPLES.daily
  const evening = (time: string) =>
    samplePage(
      'evening-check',
      '晚上再看一遍',
      body.replace('daily_at: 09:00', `daily_at: "${time}"`),
    )
  put(o, 'skills/evening-check/SKILL.md', evening('21:00'))
  await o.commit()
  const daily = PLAYBOOK_SAMPLES.daily
  const kbImpact = await proposedKb(
    o,
    63,
    `skills/${daily.name}`,
    samplePage(daily.name, daily.description, body.replace('daily_at: 09:00', 'daily_at: 07:30')),
  )
  // 批准过的一条，建议页上看退回会影响哪里。
  const kbRevert = await proposedKb(o, 63, 'skills/evening-check', evening('20:00'))
  const at = `/ui/suggestions/${kbRevert}`
  await o.u.get(at)
  const approved = await o.u.post(`${at}/approve`, {})
  if (approved.status !== 303) throw new Error(`演示的知识修改没批准：${approved.status}`)
  return { kbImpact, kbRevert }
}

type Open = UiPage['open']
type Row = [name: string, route: string, open: Open, anchor?: string]
const get =
  (path: string | ((w: PageWorld) => string)): Open =>
  async (w) => {
    const url = typeof path === 'string' ? path : path(w)
    const { status, html } = await w.u.get(url)
    return { status, html, url }
  }
/** 打开表单，改几项交上去，留在页面上。 */
const send =
  (from: string, to: string, change: (fields: Record<string, unknown>) => object): Open =>
  async (w) => {
    const fields = formFields((await w.u.get(from)).html) as Record<string, unknown>
    const { status, html, location } = await w.u.post(to, change(fields) as never, {
      handmade: true,
    })
    if (location) throw new Error(`${to} 应当留在页面上，实际去了 ${location}`)
    return { status, html, url: null }
  }
const entry = (page: string) => `/ui/knowledge/entry/skills/${page}`
const several = PLAYBOOK_SAMPLES.several.name
const NEW_RUN = `/ui/tasks/new?workspace=${encodeURIComponent(TEAM)}&playbook=${several}`

export const TEAM_TASK_PAGES: Row[] = [
  ['task-new-run', 'GET /ui/tasks/new', get(NEW_RUN)],
  [
    'task-new-run-rejected',
    'POST /ui/tasks',
    send(NEW_RUN, '/ui/tasks', (f) => ({
      ...f,
      goal: '给导入功能出个方案',
      deliverable: `playbook:${several}`,
      assignee: 'team-lead',
      context: 'https://example.test/import',
      sign_off: 'yes',
    })),
  ],
]
export const TEAM_PROJECT_PAGES: Row[] = [
  [
    'project-every-problems',
    'GET /ui/projects/:id',
    async (w) => {
      const base = { next: null, unregistered: null }
      instead = {
        'daily-check': { ...base, last: null, unregistered: '定时没能排上，重启 Raindown 再看' },
        'evening-check': { ...base, last: { planned: '2026-12-21T20:00', state: 'unknown' } },
      }
      const { status, html } = await w.u.get(URL_OF_TEAM)
      instead = {}
      return { status, html, url: null }
    },
    '#playbooks',
  ],
  ['project-playbooks', 'GET /ui/projects/:id', get(URL_OF_TEAM)],
  [
    'project-stray-playbooks',
    'GET /ui/projects/:id',
    async (w) => {
      const path = join(w.o.home, 'config', 'workspaces', `${TEAM.slice('ws/'.length)}.yaml`)
      const now = readFileSync(path, 'utf8')
      const gone = `playbooks:\n  old-check: { auto: ${ON}, entry: ${ON} }\n`
      writeFileSync(path, now.replace(/^playbooks:\n/m, gone))
      const { status, html } = await w.u.get(URL_OF_TEAM)
      writeFileSync(path, now)
      return { status, html, url: null }
    },
    '#playbook-old-check',
  ],
  [
    'run-of-page',
    'GET /ui/runs/:run',
    get(() => {
      const last = usual['evening-check']?.last
      return `/ui/runs/${last?.state === 'started' ? last.run_id : ''}`
    }),
  ],
  [
    'project-old-flows',
    'GET /ui/projects/:id',
    async (w) => {
      const dir = join(w.o.home, 'config', 'flows')
      // 旧文件一个项目一个文件夹。
      const own = join(dir, URL_OF_TEAM.split('/').at(-1) as string)
      mkdirSync(own, { recursive: true })
      writeFileSync(join(own, 'weekly.yaml'), 'steps: []\n')
      const { status, html } = await w.u.get(URL_OF_TEAM)
      rmSync(dir, { recursive: true })
      if (!html.includes('data-retired-flows')) throw new Error('项目页没有写旧工作流没有生效')
      return { status, html, url: null }
    },
    '#playbooks',
  ],
  ['project-posts', 'GET /ui/projects/:id', get(`${URL_OF_TEAM}#posts`)],
  [
    'project-posts-rejected',
    'POST /ui/projects/:id/playbooks/post',
    async (w) => {
      const { html } = await w.u.get(URL_OF_TEAM)
      const version = /name="version" value="([^"]*)"/.exec(html)?.[1] ?? ''
      const { status, html: back } = await w.u.post(
        `${URL_OF_TEAM}/playbooks/post`,
        {
          ...{ version, 'who.writer.1': 'team-lead', 'who.writer.2': 'team-lead' },
          ...{ 'who.checker.1': '', 'who.lead.1': 'team-write-a' },
        },
        { handmade: true },
      )
      return { status, html: back, url: null }
    },
    '#posts',
  ],
  [
    'project-switch-rejected',
    'POST /ui/projects/:id/playbooks/switch',
    async (w) => {
      const { status, html } = await w.u.post(
        `${URL_OF_TEAM}/playbooks/switch`,
        { version: 'old', page: 'daily-check', what: 'auto', to: 'off' },
        { handmade: true },
      )
      return { status, html, url: null }
    },
    '#playbooks',
  ],
]
export const TEAM_ROLE_PAGES: Row[] = [
  ['role-old-rule', 'GET /ui/roles/:id', get('/ui/roles/team-check#automation')],
]
const NEW = '/ui/knowledge/new'
export const TEAM_KB_PAGES: Row[] = [
  ['knowledge-playbook-steps', 'GET /ui/knowledge/entry/*', get(entry(several))],
  ['knowledge-playbook-cards', 'GET /ui/knowledge/entry/*', get(`${entry(several)}#step-draft`)],
  ['knowledge-playbook-daily', 'GET /ui/knowledge/entry/*', get(entry('daily-check'))],
  ['knowledge-playbook-edit', 'GET /ui/knowledge/entry/*', get(`${entry('daily-check')}/edit`)],
  [
    'knowledge-playbook-impact-rejected',
    'POST /ui/knowledge/entry/*',
    send(`${entry('daily-check')}/edit`, `${entry('daily-check')}/edit`, (f) => ({
      ...f,
      body: String(f.body).replace('daily_at: 09:00', 'daily_at: 07:30'),
    })),
  ],
  [
    'knowledge-playbook-sample',
    'GET /ui/knowledge/new',
    get(`${NEW}?tier=skills&kind=playbook&sample=several`),
  ],
  [
    'knowledge-playbook-preview',
    'POST /ui/knowledge/new',
    send(`${NEW}?tier=skills&kind=playbook&sample=several`, NEW, (f) => ({
      ...f,
      name: 'another-plan',
      _preview: '1',
    })),
    '#preview',
  ],
  [
    'knowledge-playbook-rejected',
    'POST /ui/knowledge/new',
    send(`${NEW}?tier=skills&kind=playbook&sample=several`, NEW, (f) => ({
      ...f,
      name: 'another-plan',
      body: String(f.body).replace('type: text }', 'type: note }'),
    })),
  ],
  [
    'knowledge-playbook-suggestion',
    'GET /ui/suggestions/:id',
    get((w) => `/ui/suggestions/${w.ids.kbImpact}#impact`),
  ],
  [
    'knowledge-playbook-revert',
    'GET /ui/suggestions/:id',
    get((w) => `/ui/suggestions/${w.ids.kbRevert}#impact`),
  ],
]
