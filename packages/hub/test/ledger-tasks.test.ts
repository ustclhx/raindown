import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cancelTaskData,
  errorBody,
  LEDGER_ID_RE,
  listTasksData,
  okBody,
  rebuildData,
  showTaskData,
} from '@raindown/core'
import {
  createHubApp,
  createTaskRoutes,
  createTaskService,
  generateTaskId,
  type LedgerStore,
  workspaceCheckFromHome,
} from '../src/index.ts'
import { USER_CALLER } from '../src/principals/caller.ts'
import {
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  must,
  startTask,
  sys,
  tempLedger,
} from './ledger-helpers.ts'
import { authHeaders, testToken } from './server-fixtures.ts'

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
})

const user = { actor: 'user' }
const byUser = { actor: 'user', caller: USER_CALLER }

async function setup() {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  const tasks = createTaskService({ ledger: l.store, home: l.dir })
  // 经过真实的鉴权中间件：身份由 user token 决定，X-Raindown-Actor 只能降级。
  const app = createHubApp({
    token: testToken,
    mount: [
      { path: '/', app: createTaskRoutes({ runs: null, ledger: l.store, tasks, chat: null }) },
    ],
  })
  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method,
      headers: { 'content-type': 'application/json', ...authHeaders, ...headers },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
  return { store: l.store, tasks, app, call }
}

/** 交单、检查、签收。 */
function finish(store: LedgerStore, id: string) {
  const d = startTask(store, id)
  must(store.append(d['task.submitted'], user))
  must(store.append(d['task.checked'], sys))
  must(store.append(d['task.accepted'], user))
}

describe('generateTaskId', () => {
  test('形如 t-yyyymmdd-hhmmss-xxxxxx，满足账本 id 正则', () => {
    const id = generateTaskId(Date.parse('2026-10-24T08:30:15.123Z'), () => '3fa9c2')
    expect(id).toBe('t-20261024-083015-3fa9c2')
    expect(LEDGER_ID_RE.test(id)).toBe(true)
    const real = generateTaskId(Date.now())
    expect(real).toMatch(/^t-\d{8}-\d{6}-[0-9a-f]{6}$/)
  })
})

test('workspaceCheckFromHome：读取临时 raindown-home 的 config/workspaces', async () => {
  const home = mkdtempSync(join(tmpdir(), 'raindown-home-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    'id: demo\nname: Demo\ndescription: 测试\nkind: product\nrepos: []\n',
  )
  const check = workspaceCheckFromHome(home)
  expect(await check('ws/demo')).toBe(true)
  expect(await check('ws/global')).toBe(true)
  expect(await check('ws/unknown')).toBe(false)
})

describe('列表与详情', () => {
  test('GET /v1/tasks：按创建时间倒序，支持 workspace / status / parent / limit 过滤', async () => {
    const { call, store } = await setup()
    createDelivery(store, 't-1')
    createDelivery(store, 't-2', 'ws/global')
    const child = deliveryDrafts('t-3')['task.created']
    must(
      store.append(
        {
          ...child,
          payload: { ...child.payload, contract: deliveryContractOf({ parent: 't-1' }) },
        },
        user,
      ),
    )
    startTask(store, 't-1')
    const list = async (q: string) =>
      okBody(listTasksData)
        .parse(await (await call('GET', `/v1/tasks${q}`)).json())
        .data.tasks.map((t) => t.id)
    expect(await list('')).toEqual(['t-3', 't-2', 't-1'])
    expect(await list('?workspace=ws/global')).toEqual(['t-2'])
    expect(await list('?status=running')).toEqual(['t-1'])
    expect(await list('?parent=t-1')).toEqual(['t-3'])
    expect(await list('?limit=1')).toEqual(['t-3'])
    for (const q of ['?status=nope', '?x=1', '?kind=delivery'])
      expect((await call('GET', `/v1/tasks${q}`)).status).toBe(400)
  })

  test('GET /v1/tasks/:id：任务与全部事件；不存在时 404', async () => {
    const { call, store } = await setup()
    createDelivery(store, 't-1')
    startTask(store, 't-1')
    const res = await call('GET', '/v1/tasks/t-1')
    const { data } = okBody(showTaskData).parse(await res.json())
    expect(data.task.status).toBe('running')
    expect(data.events.map((e) => e.type)).toEqual(['task.created', 'task.claimed'])
    const missing = await call('GET', '/v1/tasks/nope')
    expect(missing.status).toBe(404)
    expect(errorBody.parse(await missing.json()).error.code).toBe('not_found')
  })
})

describe('取消（POST /v1/tasks/:id/cancel）', () => {
  test('还没结束的任务都直接变成已取消，请求体可以为空', async () => {
    const { call, store } = await setup()
    for (const id of ['queued', 'running', 'blocked', 'verifying']) createDelivery(store, id)
    startTask(store, 'running', { claim: 'c-0000000000000001' })
    const blocked = startTask(store, 'blocked', { claim: 'c-0000000000000002' })
    must(store.append(blocked['task.blocked:question'], user))
    const verifying = startTask(store, 'verifying', { claim: 'c-0000000000000003' })
    must(store.append(verifying['task.submitted'], user))
    must(store.append(verifying['task.checked'], sys))
    for (const id of ['queued', 'running', 'blocked', 'verifying']) {
      expect(store.getTask(id)?.status).toBe(id as never)
      const res = await call(
        'POST',
        `/v1/tasks/${id}/cancel`,
        id === 'queued' ? { reason: '不要了' } : undefined,
      )
      expect(res.status).toBe(200)
      const { data } = okBody(cancelTaskData).parse(await res.json())
      expect(data.task).toMatchObject({ status: 'cancelled', claim: null })
      expect(data.task.finished_at).not.toBeNull()
    }
  })

  test('终态任务：409 invalid_transition，不写事件；不存在：404；请求体不合法：400', async () => {
    const { call, store } = await setup()
    createDelivery(store, 't-1')
    must(store.append(deliveryDrafts('t-1')['task.cancelled'], user))
    const seq = store.seq()
    const res = await call('POST', '/v1/tasks/t-1/cancel')
    expect(res.status).toBe(409)
    expect(errorBody.parse(await res.json()).error.code).toBe('invalid_transition')
    expect(store.seq()).toBe(seq)
    expect((await call('POST', '/v1/tasks/nope/cancel')).status).toBe(404)
    expect((await call('POST', '/v1/tasks/t-1/cancel', { reason: 1 })).status).toBe(400)
  })
})

describe('POST /v1/hub/rebuild（投影可重建）', () => {
  test('重建后每个任务不变；返回 events_replayed 与 ledger_seq', async () => {
    const { call, tasks, store } = await setup()
    for (const id of ['t-1', 't-2', 't-3']) createDelivery(store, id)
    finish(store, 't-1')
    must(tasks.cancelTask('t-2', byUser))
    const before = must(tasks.listTasks()).tasks
    const seq = store.seq()
    const res = await call('POST', '/v1/hub/rebuild', undefined, { 'X-Raindown-Actor': 'user' })
    expect(res.status).toBe(200)
    const { data } = okBody(rebuildData).parse(await res.json())
    expect(data).toMatchObject({ events_replayed: seq, ledger_seq: seq + 1 })
    expect(must(tasks.listTasks()).tasks).toEqual(before)
    expect(store.eventsAfter(seq)).toMatchObject([{ type: 'hub.rebuilt', actor: 'user' }])
  })
})

describe('任务列表的阶段派生与等人优先（PR #83 审查）', () => {
  /** 最早建的任务卡住等人回答，之后两个待领任务，再之后 60 个已取消任务。 */
  async function spied() {
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    const reads: string[] = []
    const ledger: LedgerStore = {
      ...l.store,
      taskEvents: (id) => {
        reads.push(id)
        return l.store.taskEvents(id)
      },
    }
    const tasks = createTaskService({ ledger, home: l.dir })
    const id = (n: number) => `t-test-${String(n).padStart(3, '0')}`
    const open = [1, 2, 3].map(id)
    for (const t of open) createDelivery(l.store, t)
    const waiting = open[0] ?? ''
    must(l.store.append(startTask(l.store, waiting)['task.blocked:question'], user))
    const closed = Array.from({ length: 60 }, (_, i) => id(i + 4))
    for (const t of closed) {
      createDelivery(l.store, t)
      must(l.store.append(deliveryDrafts(t)['task.cancelled'], user))
    }
    reads.length = 0
    return { tasks, reads, open, closed, waiting }
  }

  test('较早的等人任务在 60 个较新的已取消任务之后仍排在默认列表第一位；终态任务不读事件', async () => {
    const { tasks, reads, open, closed, waiting } = await spied()
    const page = must(tasks.listTasks({})).tasks
    expect(page).toHaveLength(50)
    expect(page[0]).toMatchObject({ id: waiting, stage: 'waiting-human-answer' })
    expect(page.slice(1).map((t) => t.id)).toEqual([...closed].reverse().slice(0, 49))
    expect(page.slice(1).every((t) => t.stage === null)).toBe(true)
    // 只为未结束的任务读事件，且每个只读一次。
    expect([...reads].sort()).toEqual([...open].sort())
    expect(must(tasks.listTasks({ limit: 1 })).tasks.map((t) => t.id)).toEqual([waiting])
  })

  test('分页覆盖“等人在前、其余按创建倒序”的整体顺序，不重不漏', async () => {
    const { tasks, open, closed, waiting } = await spied()
    const expected = [waiting, ...[...closed].reverse(), open[2] ?? '', open[1] ?? '']
    const seen: string[] = []
    for (let offset = 0; ; offset += 7) {
      const page = must(tasks.listTasks({ limit: 7, offset })).tasks
      seen.push(...page.map((t) => t.id))
      if (page.length < 7) break
    }
    expect(seen).toEqual(expected)
  })

  test('按阶段过滤只取未结束的候选，offset 作用于过滤之后', async () => {
    const { tasks, reads, open, waiting } = await spied()
    const ids = (filter: unknown) => must(tasks.listTasks(filter)).tasks.map((t) => t.id)
    expect(ids({ stage: 'unclaimed' })).toEqual([open[2] ?? '', open[1] ?? ''])
    expect([...reads].sort()).toEqual([...open].sort())
    expect(ids({ stage: 'unclaimed', offset: 1 })).toEqual([open[1] ?? ''])
    expect(ids({ stage: 'waiting-human' })).toEqual([waiting])
    expect(ids({ stage: 'unclaimed', status: 'cancelled' })).toEqual([])
  })

  test('任务详情只读一次事件，同时给出阶段', async () => {
    const { tasks, reads, open } = await spied()
    const id = open[1] ?? ''
    expect(must(tasks.getTask(id)).task.stage).toBe('unclaimed')
    expect(reads).toEqual([id])
  })
})
