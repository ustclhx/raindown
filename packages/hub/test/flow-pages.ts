import { writeWorkspace } from '../../core/test/helpers.ts'
import type { FlowService } from '../src/flows/types.ts'
import { knownSecretRedactor } from '../src/ledger/scrub.ts'
import { runFacts } from '../src/ui/run-facts.ts'
import type { FormFields } from './browser-form.ts'
import {
  APP,
  dropStates,
  EMPTY,
  type FlowStates,
  FULL,
  flowStates,
  homeOf,
  LEGACY_RUNS,
  LEGACY_WS,
  openStates,
  RUN_STATES,
  type RunState,
  shiftedFlows,
} from './flow-states.ts'
import type { PageWorld, UiPage } from './ui-pages.ts'

/** 运行页的演示内容（add-flows 5.3，检查 5、6 用）：`flow-states.ts` 的每种样子各一页，和没做成的样子。 */

const projectUrl = (workspace: string) => `/ui/projects/${workspace.slice('ws/'.length)}`

/** 每种样子本来各在自己的项目里；演示里都归一个项目，项目列表不多出十几个。 */
const SHOWN = new Map([...RUN_STATES.map(homeOf), LEGACY_WS].map((ws) => [ws, APP]))
const shownIn = <T extends { workspace: string }>(run: T): T => ({
  ...run,
  workspace: SHOWN.get(run.workspace) ?? run.workspace,
})
const realOf = (ws: string) => (ws === APP ? [...new Set(SHOWN.keys())] : [ws])

export async function demoFlows(home: string, now: number, made?: FlowStates) {
  for (const [ref, name] of [
    [APP, '示例应用'],
    [EMPTY, '空项目'],
    [FULL, '忙项目'],
  ] as const) {
    const id = ref.slice('ws/'.length)
    writeWorkspace(home, id, { id, kind: 'product', name, description: '示例', repos: [] })
  }
  const states = made ?? (await flowStates())
  const h = await openStates(states)
  const real = shiftedFlows(h.service, now)
  const flows: FlowService = {
    ...real,
    runs: (ws, limit, page) =>
      realOf(ws)
        .flatMap((w) => real.runs(w, limit, page))
        .slice(0, limit),
    run: (id) => {
      const r = real.run(id)
      return r.ok ? { ...r, data: shownIn(r.data) } : r
    },
    waitingForYou: (ws) =>
      (ws === null ? [null] : realOf(ws)).flatMap((w) => real.waitingForYou(w)).map(shownIn),
  }
  return {
    flows,
    facts: runFacts({
      home: h.home,
      ledger: h.store,
      registeredSecrets: knownSecretRedactor((t) => t),
    }),
    runs: states.runs,
    reviewStep: h.stepOf(states.runs.running, 'review'),
    drop: async () => {
      await h.drop()
      dropStates(states)
    },
  }
}

const runUrl = (run: string) => `/ui/runs/${run}`
const at =
  (path: string | ((w: PageWorld) => string)): UiPage['open'] =>
  async (w) => {
    const url = typeof path === 'string' ? path : path(w)
    const { status, html } = await w.u.get(url)
    return { status, html, url }
  }
/** 退回重做没做成：留在页面上，写着为什么。 */
const rework =
  (fields: (html: string, w: PageWorld) => FormFields): UiPage['open'] =>
  async (w) => {
    const url = runUrl(w.runs.your_turn)
    const { status, html, location } = await w.u.post(
      `${url}/decide?op=rework&step=merge&seat=1`,
      fields((await w.u.get(url)).html, w),
      { handmade: true },
    )
    if (location !== null) throw new Error(`应当留在页面上，实际跳到了 ${location}`)
    return { status, html, url: null }
  }

const GET_RUN = 'GET /ui/runs/:run'
const DECIDE = 'POST /ui/runs/:run/decide'
const runPage = (
  name: string,
  id: (w: PageWorld) => string,
): [name: string, route: string, open: UiPage['open']] => [
  `run-${name.replaceAll('_', '-')}`,
  GET_RUN,
  at((w) => runUrl(id(w))),
]

export const FLOW_PAGES: [name: string, route: string, open: UiPage['open']][] = [
  ['project-runs', 'GET /ui/projects/:id', at(projectUrl(APP))],
  ['project-no-runs', 'GET /ui/projects/:id', at(projectUrl(EMPTY))],
  ...RUN_STATES.map((name: RunState) => runPage(name, (w) => w.runs[name])),
  // 图在下面，另拍几张。
  ...(['your_turn', 'done', 'two_pauses', 'swapped'] as const).map(
    (name): (typeof FLOW_PAGES)[number] => [
      `canvas-${name.replaceAll('_', '-')}`,
      GET_RUN,
      at((w) => `${runUrl(w.runs[name])}#canvas`),
    ],
  ),
  ['canvas-no-pages', GET_RUN, at((w) => `${runUrl(w.runs.done)}?pages=off#canvas`)],
  ...Object.entries(LEGACY_RUNS).map(([name, id]) => runPage(`legacy_${name}`, () => id)),
  ['run-unknown-missing', GET_RUN, at(runUrl('r-0000000000000000'))],
  [
    'flow-old-new-missing',
    'GET /ui/projects/:id/new-flow',
    at('/ui/projects/product-app/new-flow'),
  ],
  [
    'flow-old-missing',
    'GET /ui/projects/:id/flows/:flow',
    at('/ui/projects/product-app/flows/plan'),
  ],
  [
    'run-decide-rejected',
    DECIDE,
    rework(() => ({ seen: '1', _note: '第三节的花费少算了一项，补上再给我。' })),
  ],
  [
    'run-note-rejected',
    DECIDE,
    rework((html, w) => ({ seen: w.u.hidden(html, 'seen'), _note: '' })),
  ],
]
