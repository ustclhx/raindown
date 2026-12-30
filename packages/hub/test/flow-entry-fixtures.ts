import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { editWorkspaceEntry, raindownPaths, type WorkspaceEntryNext } from '@raindown/core'
import { pageGives } from '../../core/test/flow-def.ts'
import {
  type FlowHubOptions,
  type FlowPage,
  flowBench,
  flowPage,
  makeAndCheck,
  type Person,
  pageStep,
  type Reply,
} from './flow-hub-fixtures.ts'
import { must } from './ledger-helpers.ts'

/** 设好总入口的真实中枢（add-playbook-flows F7）：开工、读、通知三处的测试都用它。 */

export const APP = 'ws/demo-app'
export const MORE = 'ws/demo-site'
export const ENTRY = 'entry-bot'
/** 打开开关的时刻：比每一页写下的都晚。 */
export const OPEN = '2099-01-01T00:00:00+08:00'
/** 开出来是一次运行：aa 做、bb 核、本人看一眼。 */
export const runs = makeAndCheck('aa', 'bb')
/** 每日检查：一步做完，结果是正常还是有异常。 */
export const daily: FlowPage = flowPage(
  'daily-check',
  { keeper: ['aa'] },
  [
    pageStep(
      'look',
      '看一遍昨天的数据',
      { state: ['正常', '有异常'], note: 'line' },
      { post: 'keeper' },
    ),
  ],
  {
    description: '每天看一遍数据有没有异常',
    top: { result: 'look', every: { daily_at: '09:00' }, expect: { state: '正常' } },
  },
)
/** 只有一步的页：开出来是一张普通任务。 */
export const single = (top: Record<string, unknown> = { post: 'writer' }): FlowPage => ({
  ...flowPage('one-step', { writer: ['bb', 'aa'] }, []),
  top: { steps: undefined, gives: pageGives({ text: 'doc' }), ...top },
})

export function entryBench(people?: Record<string, Person>) {
  const bench = flowBench([APP, MORE], people)
  let keys = 0
  return async (entry: Partial<WorkspaceEntryNext> = {}, o: FlowHubOptions = {}) => {
    const h = await bench(o)
    const set = (next: Partial<WorkspaceEntryNext> | null, workspace = APP) => {
      const path = join(raindownPaths(h.home).workspaces, `${workspace.slice(3)}.yaml`)
      const text = editWorkspaceEntry(
        readFileSync(path, 'utf8'),
        next && { role: ENTRY, ...next },
      ) as string
      writeFileSync(path, text)
    }
    set(entry)
    const allow = async (page: FlowPage, at: string | null = OPEN, workspace = APP) => {
      await h.prepare(workspace, page)
      const next = at === null ? null : { entry: at }
      h.change(workspace, { section: 'playbooks', item: page.id, next })
    }
    return {
      ...h,
      set,
      /** 存好这一页、填好岗位，让总入口能用。 */
      allow,
      ask: (more: object = {}, who = ENTRY): Promise<Reply> =>
        h.as(who, 'POST', '/v1/delivery-tasks', {
          ...{ workspace: APP, goal: '做一份', idempotency_key: `e-${keys++}` },
          ...more,
        }),
      /** 做这件事，账本里一条都没多。 */
      async nothing(run: () => Promise<Reply>): Promise<Reply> {
        const seq = h.store.seq()
        const r = await run()
        if (h.store.seq() !== seq) throw new Error(`账本里多了 ${h.store.seq() - seq} 条`)
        return r
      },
      /** 例行的一次自己开始；`day` 是哪一天，要晚于 `OPEN`。 */
      async every(day: string) {
        await h.prepare(APP, daily)
        h.change(APP, { section: 'playbooks', item: daily.id, next: { auto: OPEN } })
        const planned = `${day}T09:00`
        const due = { at: new Date(planned).getTime(), opened: OPEN }
        const by = { kind: 'every' as const, planned }
        return must(await h.runtime.startRun({ workspace: APP, page: daily.id, by, ...due })).run_id
      },
      /** 本该自己开始的一次没开成，返回编号。 */
      miss(day: string, detail?: string) {
        const at = { workspace: APP, page: daily.id, planned: `${day}T09:00` }
        const why = { reason: 'page_or_post' as const, ...(detail ? { detail } : {}) }
        return `miss-${must(h.runtime.recordMissed({ ...at, ...why })).seq}`
      },
    }
  }
}
