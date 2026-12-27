import { fail, ok, type Result, sameModel } from '@raindown/core'
import { writeWorkspace } from '../../core/test/helpers.ts'
import type { FlowService, RunView } from '../src/flows/types.ts'
import type { ModelsRefused } from '../src/principals/service.ts'
import { DO } from '../src/ui/flow-form.ts'
import type { FormFields } from './browser-form.ts'
import { FLOW_FAKE, type FlowFake } from './flow-fake.ts'
import { type Filled, shown } from './flow-form-dom.ts'
import type { UiPage } from './ui-pages.ts'

/** 工作流各页的演示内容（add-flows 5.1–5.5，检查 5、6 用）：`flow-fake.ts` 的每种状态各一页，和各处没存成、没开跑的样子。 */

const id = (workspace: string) => workspace.slice('ws/'.length)
const APP = `/ui/projects/${id(FLOW_FAKE.workspace)}`
const NEW = `${APP}/new-flow`
const flow = (name: string) => `${APP}/flows/${name}`
const runUrl = (run: string) => `/ui/runs/${run}`

/** 项目文件：假服务里有哪几个项目，这里就建哪几个。 */
export function flowProjects(home: string): void {
  const names = {
    [FLOW_FAKE.workspace]: '示例应用',
    [FLOW_FAKE.empty]: '空项目',
    [FLOW_FAKE.full]: '忙项目',
  }
  for (const [ref, name] of Object.entries(names))
    writeWorkspace(home, id(ref), {
      id: id(ref),
      kind: 'product',
      name,
      description: '示例',
      repos: [],
    })
}

/** 只有一步的：能再加一步复核、加一步“我来看”。 */
const PLAIN = 'one-draft'
export async function plainFlow(service: FlowService): Promise<void> {
  const saved = await service.save(
    FLOW_FAKE.workspace,
    {
      id: PLAIN,
      name: '先写一稿',
      use_when: '小事，先看看样子',
      places: { writer: { who: ['aa'] } },
      limits: { hours: 24, parallel: 4 },
      steps: [{ id: 'draft', by: 'writer', goal: '写一稿', gives: { plan: 'doc' } }],
    },
    null,
  )
  if (!saved.ok) throw new Error(`演示环境没有存成工作流：${saved.error.message}`)
}

/** 全部时刻往前或往后挪，和演示环境的"现在"对上。 */
function shifted<T>(value: T, by: number): T {
  if (typeof value === 'string')
    return (
      /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value)
        ? new Date(Date.parse(value) + by).toISOString()
        : value
    ) as T
  if (Array.isArray(value)) return value.map((v) => shifted(v, by)) as T
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shifted(v, by)])) as T
  return value
}

/** 两条并行的分支各有一步他来看：假服务里没有这样的运行，照“轮到你看”的那次改出来。 */
export const TWO_TURNS = 'r-two-turns'
const twoTurns = (run: RunView): RunView => ({
  ...run,
  run_id: TWO_TURNS,
  turns: run.turns.flatMap((t) => [
    t,
    {
      ...t,
      step: 'read-2',
      doc: { ...t.doc, step: 'merge-2', text: '# 第二份稿子\n\n换一条思路：先问清楚再动手。' },
    },
  ]),
})

/** 网页要的那两样。填模型在真的里写进角色文件：已经有了的不覆盖，太长、像密钥的都会被它拦下。 */
export function flowDeps(fake: FlowFake, now = fake.now) {
  const by = now - fake.now
  const service: FlowService = {
    ...fake.service,
    // 演示环境里别的项目没有工作流。
    list: async (ws) => {
      const r = await fake.service.list(ws)
      return !r.ok && r.error.code === 'unknown_workspace' ? ok([]) : r
    },
    runs: (ws, limit) => shifted(fake.service.runs(ws, limit), by),
    run: (id) => {
      const r = fake.service.run(id === TWO_TURNS ? FLOW_FAKE.runs.your_turn : id)
      return shifted(r.ok && id === TWO_TURNS ? ok(twoTurns(r.data)) : r, by)
    },
  }
  const fillModels = async (models: Readonly<Record<string, string>>): Promise<Result<unknown>> => {
    const people = await fake.service.people(FLOW_FAKE.workspace)
    const refused: ModelsRefused = {}
    for (const [id, model] of Object.entries(models)) {
      const now = people.ok ? people.data.people.find((p) => p.id === id)?.model : null
      if (now && !sameModel(now, model)) refused[id] = { now, message: '' }
      if ([...model].length > 60) refused[id] = { message: '模型要写 1–60 个字' }
    }
    if (Object.keys(refused).length > 0) return fail('failure', 'models_refused', '', refused)
    for (const [id, model] of Object.entries(models)) fake.setModel(id, model.trim())
    return ok(null)
  }
  return { flows: service, fillModels }
}

const get =
  (url: string): UiPage['open'] =>
  async (w) => ({ ...(await w.u.get(url)), url })
const send =
  (path: string, fields: FormFields, handmade = false): UiPage['open'] =>
  async (w) => {
    if (!handmade) await w.u.get(path.replace(/\/(start|remove|decide.*)$/, ''))
    const { status, html, location } = await w.u.post(path, fields, { handmade })
    if (location !== null) throw new Error(`${path} 应当留在页面上，实际跳到了 ${location}`)
    return { status, html, url: null }
  }

const GET_NEW = 'GET /ui/projects/:id/new-flow'
const POST_NEW = 'POST /ui/projects/:id/new-flow'
const GET_FLOW = 'GET /ui/projects/:id/flows/:flow'
const POST_FLOW = 'POST /ui/projects/:id/flows/:flow'
const GET_RUN = 'GET /ui/runs/:run'
const three = `${NEW}?template=three-drafts`
const ready = flow(FLOW_FAKE.flows.ready)
const picked = {
  do: DO.save,
  'who.writer.1': 'aa',
  'who.writer.2': 'bb',
  'who.lead.1': 'demo-bot',
}
const full = { ...picked, 'who.writer.3': 'cc', 'who.reviewer.1': 'bb' }

/** 打开选人表单，照页面上的整张交，只改 `over` 里的几栏。 */
const fill =
  (path: string, over: FormFields & Filled, form = 'flow-new'): UiPage['open'] =>
  async (w) =>
    send(path, { ...shown((await w.u.get(path)).html, form), ...over }, true)(w)
/** 交的是 `shown` 取下来的那张，不去找最近打开的那一页。 */
const HAND = { handmade: true }

export const FLOW_PAGES: [name: string, route: string, open: UiPage['open']][] = [
  ['project-flows', 'GET /ui/projects/:id', get(APP)],
  ['project-no-flows', 'GET /ui/projects/:id', get(`/ui/projects/${id(FLOW_FAKE.empty)}`)],
  ['flow-choose', GET_NEW, get(NEW)],
  ['flow-new', GET_NEW, get(three)],
  ['flow-new-small', GET_NEW, get(`${NEW}?template=make-and-check`)],
  ['flow-new-more', POST_NEW, fill(three, { ...picked, do: 'add:writer' })],
  ['flow-new-empty-rejected', POST_NEW, fill(three, { do: 'save' })],
  [
    'flow-new-model-rejected',
    POST_NEW,
    fill(three, { ...picked, 'who.writer.3': 'dd', 'who.reviewer.1': 'bb' }),
  ],
  [
    'flow-new-same-rejected',
    POST_NEW,
    fill(three, { ...picked, 'who.writer.3': 'aa', 'who.reviewer.1': 'demo-bot' }),
  ],
  [
    'flow-new-model-taken-rejected',
    POST_NEW,
    async (w) => {
      // 打开时还缺，他填的时候别处先登记了。
      const { fields } = shown((await w.u.get(three)).html, 'flow-new')
      return fill(three, { ...full, fields: `model.aa,${fields}`, 'model.aa': 'model-z' })(w)
    },
  ],
  ['flow', GET_FLOW, get(ready)],
  ['flow-saved', GET_FLOW, get(`${flow(FLOW_FAKE.flows.ready_small)}?saved=1`)],
  ['flow-stale', GET_FLOW, get(flow(FLOW_FAKE.flows.stale))],
  ['flow-broken', GET_FLOW, get(flow(FLOW_FAKE.flows.broken))],
  ['flow-missing', GET_FLOW, get(flow('nope'))],
  ['flow-changed-rejected', POST_FLOW, fill(ready, { ...full, version: 'old' }, 'flow-edit')],
  ['flow-plain', GET_FLOW, get(flow(PLAIN))],
  ['flow-plain-more', POST_FLOW, fill(flow(PLAIN), { do: DO.addReview }, 'flow-edit')],
  ['flow-start-empty-rejected', `${POST_FLOW}/start`, send(`${ready}/start`, { ask: ' ' })],
  [
    'flow-start-changed-rejected',
    `${POST_FLOW}/start`,
    send(`${ready}/start`, { ask: '给首页写三种改版的思路，各说清楚代价。', version: 'old' }),
  ],
  [
    'flow-start-full-rejected',
    `${POST_FLOW}/start`,
    send(`/ui/projects/${id(FLOW_FAKE.full)}/flows/${FLOW_FAKE.flows.ready}/start`, {
      ask: '给首页写三种改版的思路，各说清楚代价。',
    }),
  ],
  [
    'flow-start-missing',
    `${POST_FLOW}/start`,
    send(`${flow('nope')}/start`, { ask: '给首页写三种改版的思路。' }, true),
  ],
  [
    'flow-start-broken-rejected',
    `${POST_FLOW}/start`,
    send(
      `${flow(FLOW_FAKE.flows.broken)}/start`,
      { ask: '给首页写三种改版的思路，各说清楚代价。' },
      true,
    ),
  ],
  ['flow-remove-rejected', `${POST_FLOW}/remove`, send(`${ready}/remove`, { version: 'old' })],
  ...Object.entries(FLOW_FAKE.runs).map(([name, run]): [string, string, UiPage['open']] => [
    `run-${name.replaceAll('_', '-')}`,
    GET_RUN,
    get(runUrl(run)),
  ]),
  ['run-two-turns', GET_RUN, get(runUrl(TWO_TURNS))],
  ['run-unknown-missing', GET_RUN, get(runUrl('r-0000000000000000'))],
  [
    'run-decide-rejected',
    'POST /ui/runs/:run/decide',
    send(
      `${runUrl(FLOW_FAKE.runs.your_turn)}/decide?op=rework&step=merge&seat=1`,
      {
        seen: '1',
        _note: '第三节的花费少算了一项，补上再给我。',
      },
      true,
    ),
  ],
  [
    'run-note-rejected',
    'POST /ui/runs/:run/decide',
    async (w) => {
      const seen = w.u.hidden((await w.u.get(runUrl(FLOW_FAKE.runs.your_turn))).html, 'seen')
      return send(
        `${runUrl(FLOW_FAKE.runs.your_turn)}/decide?op=rework&step=merge&seat=1`,
        { seen, _note: '' },
        true,
      )(w)
    },
  ],
  // 这两页会多出一个工作流、一次运行，排在最后，不影响前面几页。
  [
    'flow-new-again-rejected',
    POST_NEW,
    async (w) => {
      const url = `/ui/projects/${id(FLOW_FAKE.full)}/new-flow?template=make-and-check`
      const pair = {
        ...shown((await w.u.get(url)).html, 'flow-new'),
        do: DO.save,
        'who.maker.1': 'aa',
        'who.checker.1': 'bb',
      }
      await w.u.post(url, pair, HAND)
      return send(url, { ...pair, 'who.checker.1': 'cc' }, true)(w)
    },
  ],
  [
    'flow-changed-short-rejected',
    POST_FLOW,
    async (w) => {
      // 四个人写，他去掉两个、别处去掉另外两个。
      const pick = { ...full, 'who.writer.4': 'demo-bot', 'who.lead.1': 'aa' }
      const blank = shown((await w.u.get(three)).html, 'flow-new')
      const more = await w.u.post(three, { ...blank, do: DO.add('writer') }, HAND)
      const made = await w.u.post(three, { ...shown(more.html, 'flow-new'), ...pick }, HAND)
      const url = (made.location ?? '').replace(/\?.*$/, '')
      const less = async (html: string, n: number) => {
        const form = shown(html, 'flow-edit')
        return (await w.u.post(url, { ...form, do: DO.drop('writer', n) }, HAND)).html
      }
      const { html } = await w.u.get(url)
      const mine = shown(await less(await less(html, 1), 1), 'flow-edit')
      const theirs = shown(await less(await less(html, 4), 3), 'flow-edit')
      await w.u.post(url, { ...theirs, do: DO.save }, HAND)
      return send(url, { ...mine, do: DO.save }, true)(w)
    },
  ],
  [
    'flow-start-again-rejected',
    `${POST_FLOW}/start`,
    async (w) => {
      const _key = w.u.hidden((await w.u.get(ready)).html, '_key')
      await w.u.post(`${ready}/start`, { ask: '给首页写三种改版的思路。', _key })
      return send(`${ready}/start`, {
        ask: '给首页写三种改版的思路，各说清楚代价。',
        _key,
      })(w)
    },
  ],
]
