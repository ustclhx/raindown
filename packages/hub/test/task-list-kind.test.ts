import { afterEach, expect, test } from 'bun:test'
import { listTasksData, okBody } from '@raindown/core'
import { createHubApp, createTaskRoutes, createTaskService } from '../src/index.ts'
import { anyRole, contractInput, tempLedger, WS } from './ledger-helpers.ts'
import { authHeaders, testToken } from './server-fixtures.ts'

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
})

// 任务列表的种类筛选在排序、分页之前生效（add-delivery-tasks 1C.3，由 2.4 提前）。
// 混合两种任务的列表由第 2 节再验。
test('只有托管任务时：按 delivery 筛选为零条，按 managed 与不筛选各一条（带阶段与不带阶段）', async () => {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  const tasks = createTaskService({
    ledger: l.store,
    workspaceExists: (ref) => ref === WS,
    roles: anyRole,
    newTaskId: () => 't-kind-1',
  })
  const app = createHubApp({
    token: testToken,
    mount: [{ path: '/', app: createTaskRoutes({ ledger: l.store, tasks }) }],
  })
  const created = await app.request('/v1/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify(contractInput()),
  })
  expect(created.status).toBe(201)

  const list = async (query: string) => {
    const res = await app.request(`/v1/tasks${query}`, { headers: authHeaders })
    expect(res.status).toBe(200)
    return okBody(listTasksData)
      .parse(await res.json())
      .data.tasks.map((t) => t.id)
  }
  // 不带阶段：走 SQL 排序与分页的分支。
  expect(await list('?kind=delivery')).toEqual([])
  expect(await list('?kind=managed')).toEqual(['t-kind-1'])
  expect(await list('')).toEqual(['t-kind-1'])
  // 带阶段：走先取未结束候选、再按阶段过滤的分支。
  expect(await list('?kind=delivery&stage=queued')).toEqual([])
  expect(await list('?kind=managed&stage=queued')).toEqual(['t-kind-1'])
  expect(await list('?stage=queued')).toEqual(['t-kind-1'])
  // 不合法的种类仍是用法错误。
  const bad = await app.request('/v1/tasks?kind=other', { headers: authHeaders })
  expect(bad.status).toBe(400)
})
