import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { createFlowRuntime, type FlowRuntime } from '../src/flows/service.ts'
import type { EveryStateOf } from '../src/ui/playbook-use.ts'
import { WS } from './delivery-fixtures.ts'
import { commitBrain, doc, KB_ROLES, put } from './kb-diff-fixtures.ts'
import { type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 做法页、项目页、新建任务页用真的工作流服务和同一个知识库（add-playbook-flows 5.3–5.5）。 */

export const TERMS = 'internal/report-terms'
/** 接得了步骤的四个人，模型各不相同。 */
const PEOPLE = Object.fromEntries(
  ['aa', 'bb', 'cc', 'dd'].map((id, i) => [
    id,
    {
      file: {
        name: `写手${id}`,
        kind: 'automated' as const,
        workspaces: [WS, 'ws/global'],
        can: [],
        claim_minutes: 60,
        model: `model-${i + 1}`,
      },
      creds: [40 + i],
    },
  ]),
)
export async function playbookEnv(everyState: EveryStateOf = () => null) {
  let runtime: FlowRuntime | null = null
  const ready = () => {
    if (runtime === null) throw new Error('工作流服务还没建好')
    return runtime
  }
  const e = await uiEnv({
    roles: true,
    extraRoles: { ...KB_ROLES, ...PEOPLE },
    service: {
      runs: {
        startRun: (input) => ready().service.startRun(input),
        startedWith: (ws, key) => ready().startedWith(ws, key),
      },
    },
    // 交付服务先建好，才轮到它。
    ui: (x) => {
      runtime = createFlowRuntime({ ledger: x.store, home: x.home })
      return {
        flows: { flows: runtime.service, everyState },
        sources: {
          createProject: () => Promise.reject(new Error('这里不新建项目')),
          sources: { readable: () => false },
          store: { read: () => [], latestReports: () => new Map() },
          stopping: () => false,
          prepareWrite: async () => {},
        } as never,
      }
    },
  })
  put(
    e.e,
    `${TERMS}.md`,
    doc(
      internalHeaderOf('note', { title: '周报用词', summary: '几个词怎么算' }),
      '活跃七天内登录过\n',
    ),
  )
  await commitBrain(e.e)
  return e
}

/** 项目文件里的岗位和开关；像本人手改的那样接在后面。 */
const fileOf = (e: UiEnv, ws: string) =>
  join(e.home, 'config', 'workspaces', `${ws.slice('ws/'.length)}.yaml`)
export const setItems = (e: UiEnv, items: Record<string, unknown>, ws = WS) =>
  appendFileSync(fileOf(e, ws), stringify(items))
/** 岗位里的一个人换成另一个。 */
export const swapPerson = (e: UiEnv, from: string, to: string, ws = WS) =>
  writeFileSync(fileOf(e, ws), readFileSync(fileOf(e, ws), 'utf8').replace(from, to))
export const STAFFED = { posts: { writer: ['aa', 'bb'], lead: ['cc'], reviewer: ['dd'] } }

export async function open(e: UiEnv, path: string) {
  const r = await e.get(path)
  if (r.status !== 200) throw new Error(`${path} 返回 ${r.status}`)
  const words = webWordingProblems(r.html).map((p) => p.word)
  if (words.length > 0) throw new Error(`${path} 上有不该给使用者看的词：${words.join('、')}`)
  return { ...r, text: text(r.html) }
}
export const text = (html: string) => visibleText(unescapeHtml(html))
/** 从带着某个标记的标签到它的结尾。 */
export const block = (html: string, mark: string, end = '</section>') => {
  const at = html.indexOf(mark)
  return at < 0 ? '' : text(html.slice(html.lastIndexOf('<', at), html.indexOf(end, at)))
}
