import { afterEach, expect, test } from 'bun:test'
import { HubClient, type LedgerEvent, okBody, showTaskData, taskSectionData } from '@raindown/core'
import { createHubApp, createTaskRoutes, createTaskService, type EventInput } from '../src/index.ts'
import { createDelivery, must, startTask, sys, tempLedger, WS } from './ledger-helpers.ts'
import { authHeaders, testToken } from './server-fixtures.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function setup() {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  const tasks = createTaskService({ ledger: l.store, home: l.dir })
  const global = must(
    l.store.append({ type: 'hub.rebuilt', payload: { events_replayed: 0, duration_ms: 0 } }, sys),
  )
  const ledger = { ...l.store }
  const app = createHubApp({
    token: testToken,
    mount: [{ path: '/', app: createTaskRoutes({ runs: null, ledger, tasks, chat: null }) }],
  })
  const read = (path: string) => app.request(path, { headers: authHeaders })
  return { ...l, ledger, tasks, app, read, global }
}

test('event_get 按精确seq读取：user可跨workspace，降级身份一律不能按编号读', async () => {
  const s = await setup()
  const own = createDelivery(s.store, 'own')
  const other = createDelivery(s.store, 'other', 'ws/other')
  for (const seq of [own.seq, other.seq, s.global.seq]) {
    expect((await s.read(`/v1/events/${seq}`)).status).toBe(200)
    const ai = await s.app.request(`/v1/events/${seq}`, {
      headers: { ...authHeaders, 'X-Raindown-Actor': 'reviewer' },
    })
    expect(ai.status).toBe(403)
    expect(await ai.json()).toMatchObject({ error: { code: 'forbidden' } })
  }
  expect(await (await s.read('/v1/events/9999')).json()).toMatchObject({
    error: { code: 'not_found' },
  })
  expect((await s.read('/v1/events/0')).status).toBe(400)
})

test('event_get 保留未知事件，遮蔽历史内容中的疑似密钥；读取指针可经HubClient直接执行', async () => {
  const s = await setup()
  const unknown = {
    seq: 100,
    ts: '2026-10-24T00:00:00.000Z',
    type: 'future.context',
    actor: 'hub',
    workspace: WS,
    payload: { nested: { text: `旧记录 Bearer ${'a'.repeat(30)}` } },
  } as unknown as LedgerEvent
  s.ledger.eventsAfter = () => [unknown]
  const client = new HubClient({
    home: s.dir,
    actor: 'user',
    token: testToken,
    fetch: async (request) => s.app.request(new URL(request.url).pathname, request),
  })
  const result = must(await client.getEvent(100))
  expect(result.event.type).toBe('future.context')
  expect(result.event.payload).toEqual({ nested: { text: '旧记录 Bearer [REDACTED:bearer]' } })
})

test('task_show 默认保持完整；分段分页列出事件与回复，每段都是说好的那一段', async () => {
  const s = await setup()
  createDelivery(s.store, 'task-1')
  const d = startTask(s.store, 'task-1')
  must(s.store.append(d['task.blocked:question'], { actor: 'user' }))
  const full = okBody(showTaskData).parse(await (await s.read('/v1/tasks/task-1')).json())
  expect(full.data.events.length).toBe(3)
  const page = okBody(taskSectionData).parse(
    await (await s.read('/v1/tasks/task-1?section=events&offset=1&limit=1')).json(),
  )
  if (page.data.section !== 'events') throw new Error('应返回事件分页')
  expect(page.data.events.map((event) => event.type)).toEqual(['task.claimed'])
  expect(page.data).toMatchObject({ total: 3, has_more: true, next_offset: 2 })
  for (const section of ['summary', 'replies'] as const) {
    expect(
      okBody(taskSectionData).parse(
        await (await s.read(`/v1/tasks/task-1?section=${section}`)).json(),
      ).data.section,
    ).toBe(section)
  }
  expect((await s.read('/v1/tasks/task-1?section=events&offset=-1')).status).toBe(400)
  // 早先给执行过程用的两段已经没有。
  for (const section of ['tail', 'attempts'])
    expect((await s.read(`/v1/tasks/task-1?section=${section}`)).status).toBe(400)
})

test('这张任务名下的收件箱事件对降级身份不出现，总数与分页也不算；本人照常看到', async () => {
  const s = await setup()
  createDelivery(s.store, 'task-1')
  const add = (event: Record<string, unknown>) =>
    must(s.store.append(event as unknown as EventInput, { actor: 'hub' }))
  add({
    type: 'inbox.item_created',
    task_id: 'task-1',
    workspace: WS,
    payload: {
      item_id: 'blk.1',
      source: 'task',
      source_ref: 'task-1',
      level: 'decide',
      title: '只给本人看的条目',
      body: '',
      actions: ['reply'],
    },
  })
  add({
    type: 'inbox.item_updated',
    task_id: 'task-1',
    workspace: WS,
    payload: { item_id: 'blk.1', body: '只给本人看的更新' },
  })
  // 排在收件箱事件后面的一条，分页时不能因为滤掉前面的而漏掉或错位。
  startTask(s.store, 'task-1')
  const read = async (query: string, actor?: string) => {
    const res = await s.app.request(`/v1/tasks/task-1${query}`, {
      headers: { ...authHeaders, ...(actor ? { 'X-Raindown-Actor': actor } : {}) },
    })
    expect(res.status).toBe(200)
    return (await res.json()) as {
      data: { events: { type: string }[]; total?: number; has_more?: boolean }
    }
  }
  const types = (r: Awaited<ReturnType<typeof read>>) => r.data.events.map((e) => e.type)
  for (const query of ['', '?section=events&limit=500']) {
    const ai = await read(query, 'claude')
    expect(types(ai)).toEqual(['task.created', 'task.claimed'])
    expect(JSON.stringify(ai)).not.toContain('只给本人看的')
    const own = await read(query)
    expect(types(own)).toEqual([
      'task.created',
      'inbox.item_created',
      'inbox.item_updated',
      'task.claimed',
    ])
    expect(JSON.stringify(own)).toContain('只给本人看的更新')
  }
  const last = await read('?section=events&offset=1&limit=1', 'claude')
  expect([types(last), last.data.total, last.data.has_more]).toEqual([['task.claimed'], 2, false])
})

test('event_get 读收件箱事件：降级身份与读不存在的编号回复相同，本人读得到', async () => {
  const s = await setup()
  const item = must(
    s.store.append(
      {
        type: 'inbox.item_created',
        workspace: WS,
        payload: {
          item_id: 'blk.1',
          source: 'task',
          source_ref: 'task-1',
          level: 'decide',
          title: '只给本人看的条目',
          body: '',
          actions: ['reply'],
        },
      } as unknown as EventInput,
      { actor: 'hub' },
    ),
  )
  const ai = async (seq: number) => {
    const res = await s.app.request(`/v1/events/${seq}`, {
      headers: { ...authHeaders, 'X-Raindown-Actor': 'claude' },
    })
    return [res.status, await res.text()]
  }
  expect(await ai(item.seq)).toEqual(await ai(9999))
  expect(await (await s.read(`/v1/events/${item.seq}`)).json()).toMatchObject({
    data: { event: { seq: item.seq, type: 'inbox.item_created' } },
  })
})
