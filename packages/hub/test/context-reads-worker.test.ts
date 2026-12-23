import { afterEach, describe, expect, test } from 'bun:test'
import {
  eventGetData,
  HubClient,
  listTasksData,
  okBody,
  readOperation,
  renderPrEventInput,
  taskSectionData,
} from '@raindown/core'
import {
  createHubApp,
  createTaskRoutes,
  createTaskService,
  createTaskTokenAuthority,
  type EventInput,
} from '../src/index.ts'
import {
  anyRole,
  contract,
  drafts,
  must,
  result,
  startTask,
  sys,
  tempLedger,
  WS,
} from './ledger-helpers.ts'
import { authHeaders, testToken } from './server-fixtures.ts'

/**
 * worker 用真实签发的派工凭证读上下文：任务详情分段分页、按序号读事件、读直通给本任务的评论原文；
 * 别的任务、别的项目与不存在的编号返回完全相同的结果。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

const PR = 'https://github.com/acme/demo/pull/7'
const OWN = 't-own'

async function setup() {
  let time = Date.parse('2026-10-24T00:00:00.000Z')
  const now = () => {
    time += 10
    return time
  }
  const l = await tempLedger({ now })
  cleanups.push(l.cleanup)
  const store = l.store
  must(store.append(drafts(OWN)['task.created'], sys))
  const d = startTask(store, OWN)
  const taskTokens = createTaskTokenAuthority({ ledger: () => store, now: () => time })
  const token = taskTokens.issue({ task_id: OWN, lease_id: `l-${OWN}-1` })
  if (!token) throw new Error('没有签发派工凭证')
  const tasks = createTaskService({ ledger: store, workspaceExists: () => true, roles: anyRole })
  const app = createHubApp({
    token: testToken,
    taskTokens,
    ledger: store,
    mount: [{ path: '/', app: createTaskRoutes({ ledger: store, tasks }) }],
  })
  const worker = { Authorization: `Bearer ${token}` }
  const get = (path: string, headers: Record<string, string> = worker) =>
    app.request(path, { headers })
  const page = async (section: string, offset: number, limit: number) => {
    const res = await get(`/v1/tasks/${OWN}?section=${section}&offset=${offset}&limit=${limit}`)
    expect(res.status).toBe(200)
    return okBody(taskSectionData).parse(await res.json()).data
  }
  const append = (event: Record<string, unknown>, actor = 'hub') =>
    must(store.append(event as unknown as EventInput, { actor }))
  /** 一条合并请求评论；`to` 给出时直通给该任务。 */
  const comment = (text: string, n: number, to?: string, ws = WS) => {
    const event = append({
      type: 'pr.event',
      workspace: ws,
      payload: {
        pr: PR,
        kind: 'issue_comment',
        actor: 'acme',
        actor_kind: 'human',
        allowed: true,
        text,
        url: `${PR}#issuecomment-${n}`,
        cursor: `2026-10-24T00:00:00.000Z|${n}`,
      },
    })
    if (to)
      append({
        type: 'task.input_added',
        task_id: to,
        workspace: ws,
        payload: { source: 'pr', pr_event_seq: event.seq },
      })
    return event
  }
  /** 卡住但仍持有租约：派工凭证继续有效。 */
  const blocked = (over: Record<string, unknown> = {}) => ({
    ...d['task.blocked'],
    payload: { ...d['task.blocked'].payload, lease_held: true, ...over },
  })
  const subscribe = (task_id: string) =>
    append({
      type: 'pr.subscribed',
      task_id,
      workspace: WS,
      payload: { pr: PR, role: 'author' },
    })
  const client = new HubClient({
    home: l.dir,
    actor: 'developer',
    token,
    fetch: async (request) => {
      const url = new URL(request.url)
      return app.request(`${url.pathname}${url.search}`, request)
    },
  })
  return { store, d, blocked, app, get, page, append, comment, subscribe, client }
}

describe('本任务详情的分段分页', () => {
  test('事件逐页拼起来就是全部事件；尝试与回复各自分页', async () => {
    const s = await setup()
    for (let i = 1; i <= 3; i++) {
      s.append(s.blocked(), 'node:n1')
      s.append(
        {
          type: 'task.replied',
          task_id: OWN,
          workspace: WS,
          payload: { reply_id: `r-${i}`, kind: 'text', text: `第 ${i} 次回答` },
        },
        'user',
      )
      s.append(s.d['task.unblocked'])
    }
    const detail = await s.get(`/v1/tasks/${OWN}`)
    expect(await detail.json()).toMatchObject({
      data: { replies: [1, 2, 3].map((i) => ({ text: `第 ${i} 次回答` })) },
    })
    const seqs: number[] = []
    for (let offset = 0; ; ) {
      const data = await s.page('events', offset, 2)
      if (data.section !== 'events') throw new Error('不是事件分页')
      expect(data).toMatchObject({ offset, limit: 2 })
      expect(data.events.length).toBeLessThanOrEqual(2)
      seqs.push(...data.events.map((e) => e.seq))
      if (!data.has_more) break
      offset = data.next_offset as number
    }
    expect(seqs).toEqual(s.store.taskEvents(OWN).map((e) => e.seq))
    expect(await s.page('attempts', 1, 1)).toMatchObject({
      section: 'attempts',
      total: 1,
      has_more: false,
      attempts: [],
    })
    const replies = await s.page('replies', 1, 1)
    expect(replies).toMatchObject({
      section: 'replies',
      total: 3,
      has_more: true,
      next_offset: 2,
      replies: [{ text: '第 2 次回答' }],
    })
    expect(await s.page('attempts', 0, 10)).toMatchObject({
      section: 'attempts',
      total: 1,
      has_more: false,
      attempts: [{ attempt: 1 }],
    })
  })

  test('终端末尾按字符分页，拼回来是遮蔽密钥后的全文；页码越界返回空页，参数不合法报用法错误', async () => {
    const s = await setup()
    const secret = 'a'.repeat(30)
    const tail = [`开头 Bearer ${secret} 结尾`, '输出'.repeat(400)]
    s.append(s.blocked({ tail }), 'node:n1')
    let text = ''
    for (let offset = 0; ; ) {
      const data = await s.page('tail', offset, 100)
      if (data.section !== 'tail') throw new Error('不是终端分页')
      text += data.tail
      if (!data.has_more) break
      offset = data.next_offset as number
    }
    expect(text).toBe(tail.join('\n').replace(secret, '[REDACTED:bearer]'))
    expect(await s.page('tail', 99_999, 100)).toMatchObject({ tail: '', has_more: false })
    for (const query of ['offset=-1', 'limit=0', 'limit=1001'])
      expect((await s.get(`/v1/tasks/${OWN}?section=tail&${query}`)).status).toBe(400)
  })

  test('别的任务、别的项目的任务与不存在的任务：返回同一个拒绝', async () => {
    const s = await setup()
    must(s.store.append(drafts('t-same')['task.created'], sys))
    must(s.store.append(drafts('t-other', { ws: 'ws/other' })['task.created'], sys))
    const absent = await s.get('/v1/tasks/t-missing?section=events')
    const body = await absent.text()
    expect(absent.status).toBe(403)
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'forbidden' } })
    for (const id of ['t-same', 't-other']) {
      const denied = await s.get(`/v1/tasks/${id}?section=events`)
      expect([id, denied.status, await denied.text()]).toEqual([id, 403, body])
    }
  })
})

describe('按序号读事件', () => {
  test('本任务的事件能读；别的任务、别的项目、没有项目的事件与不存在的序号返回同样的 not_found', async () => {
    const s = await setup()
    const own = s.store.taskEvents(OWN)[0]
    const same = must(s.store.append(drafts('t-same')['task.created'], sys))
    const other = must(s.store.append(drafts('t-o', { ws: 'ws/other' })['task.created'], sys))
    const global = s.append({
      type: 'hub.rebuilt',
      payload: { events_replayed: 0, duration_ms: 0 },
    })
    expect(must(await s.client.getEvent(own?.seq ?? 0)).event).toMatchObject({
      seq: own?.seq,
      task_id: OWN,
      type: 'task.created',
    })
    const owner = await s.get(`/v1/events/${other.seq}`, authHeaders)
    expect(okBody(eventGetData).parse(await owner.json()).data.event.seq).toBe(other.seq)
    const missing = await s.get('/v1/events/9999')
    const absent = await missing.text()
    expect(missing.status).toBe(404)
    expect(JSON.parse(absent)).toMatchObject({ error: { code: 'not_found' } })
    for (const event of [same, other, global]) {
      const denied = await s.get(`/v1/events/${event.seq}`)
      expect([event.type, denied.status, await denied.text()]).toEqual([event.type, 404, absent])
    }
    expect((await s.get('/v1/events/0')).status).toBe(400)
  })

  test('直通给本任务的评论能按送达时给的指针读到原文；没直通的、直通给别的任务的读不到', async () => {
    const s = await setup()
    must(s.store.append(drafts('t-same')['task.created'], sys))
    startTask(s.store, 't-same')
    s.subscribe(OWN)
    s.subscribe('t-same')
    const text = `请补上导出功能。${'细节'.repeat(3000)}`
    const mine = s.comment(text, 1, OWN)
    const theirs = s.comment('给另一个任务的评论', 2, 't-same')
    const nobody = s.comment('没有送给任何任务的评论', 3)
    const source = s.store.prEvent(mine.seq)
    if (!source) throw new Error('缺少评论事件')
    const input = renderPrEventInput(source)
    const facts = JSON.parse(
      input.split('<untrusted-pr-event>')[1]?.split('</untrusted-pr-event>')[0] ?? '{}',
    )
    expect(facts.chars).toBe(text.length)
    expect(facts.text.length).toBeLessThan(text.length)
    const pointer = readOperation.parse(facts.read)
    if (pointer.op !== 'event_get') throw new Error('不是事件指针')
    expect(must(await s.client.getEvent(pointer.args.seq)).event).toMatchObject({
      type: 'pr.event',
      payload: { text, actor: 'acme' },
    })
    const absent = await (await s.get('/v1/events/9999')).text()
    for (const event of [theirs, nobody]) {
      const denied = await s.get(`/v1/events/${event.seq}`)
      expect([event.seq, denied.status, await denied.text()]).toEqual([event.seq, 404, absent])
    }
  })

  test('本任务名下的收件箱事件对 worker 与降级身份不出现，按序号也读不到；本人照常看到', async () => {
    const s = await setup()
    const item = s.append({
      type: 'inbox.item_created',
      task_id: OWN,
      workspace: WS,
      payload: {
        item_id: 'blk.1',
        source: 'task',
        source_ref: OWN,
        level: 'decide',
        title: '只给本人看的条目',
        body: '',
        actions: ['reply'],
      },
    })
    const update = s.append({
      type: 'inbox.item_updated',
      task_id: OWN,
      workspace: WS,
      payload: { item_id: 'blk.1', body: '只给本人看的更新' },
    })
    const ai = { ...authHeaders, 'X-Raindown-Actor': 'reviewer' }
    for (const headers of [undefined, ai]) {
      for (const query of ['', '?section=events&limit=500']) {
        const res = await s.get(`/v1/tasks/${OWN}${query}`, headers)
        expect(res.status).toBe(200)
        const text = await res.text()
        expect(text).toContain('"task.created"')
        expect(text).not.toContain('inbox.')
        expect(text).not.toContain('只给本人看的条目')
      }
    }
    const absent = await (await s.get('/v1/events/9999')).text()
    for (const event of [item, update]) {
      const denied = await s.get(`/v1/events/${event.seq}`)
      expect([denied.status, await denied.text()]).toEqual([404, absent])
    }
    expect((await s.get(`/v1/events/${item.seq}`, ai)).status).toBe(403)
    const mine = await s.get(`/v1/events/${item.seq}`, authHeaders)
    expect(okBody(eventGetData).parse(await mine.json()).data.event.type).toBe('inbox.item_created')
    const shown = await s.get(`/v1/tasks/${OWN}?section=events&limit=500`, authHeaders)
    const visible = await shown.text()
    expect(visible).toContain('只给本人看的条目')
    expect(visible).toContain('只给本人看的更新')
  })
})

test('按合并请求列任务：只列同一个合并请求的，链接写法不同也认得，按页取全', async () => {
  const s = await setup()
  const create = (id: string, pr: string, ws = WS) =>
    s.append({
      type: 'task.created',
      task_id: id,
      workspace: ws,
      payload: { contract: contract({ workspace: ws, inputs: { review: { pr } } }) },
    })
  must(s.store.append(drafts('t-pr-4')['task.created'], sys))
  startTask(s.store, 't-pr-4')
  s.append({
    type: 'task.done',
    task_id: 't-pr-4',
    workspace: WS,
    payload: { result: { ...result(), artifacts: [{ kind: 'pr', ref: PR }] } },
  })
  for (let i = 0; i < 4; i++) create(`t-pr-${i}`, PR)
  const review = startTask(s.store, 't-pr-0')
  s.append(review['task.blocked'], 'node:n1')
  create('t-prefix', `${PR}0`)
  create('t-foreign', PR, 'ws/other')
  const list = async (offset: number) => {
    const query = new URLSearchParams({
      workspace: WS,
      pr: 'https://www.github.com/ACME/demo/pull/7',
      offset: String(offset),
      limit: '2',
    })
    const res = await s.get(`/v1/tasks?${query}`, authHeaders)
    return okBody(listTasksData).parse(await res.json()).data.tasks
  }
  const tasks = [...(await list(0)), ...(await list(2)), ...(await list(4))]
  expect(tasks).toContainEqual(expect.objectContaining({ id: 't-pr-0', status: 'blocked' }))
  const ids = tasks.map((t) => t.id)
  expect(ids.sort()).toEqual(['t-pr-0', 't-pr-1', 't-pr-2', 't-pr-3', 't-pr-4'])
  expect(await list(6)).toEqual([])
})
