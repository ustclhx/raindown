import { afterEach, describe, expect, test } from 'bun:test'
import { type InboxItemView, inboxListData, inboxListOp } from '@raindown/core'
import { toOutbound } from '../src/channels/render.ts'
import { listOpenItems } from '../src/channels/telegram/commands.ts'
import { readInboxItem } from '../src/inbox/read.ts'
import {
  createHubApp,
  createInboxReactor,
  createInboxRoutes,
  createTaskService,
  renderMessage,
  renderTelegramMessage,
} from '../src/index.ts'
import { createDelivery, deliveryDrafts, must, startTask, tempLedger } from './ledger-helpers.ts'
import { authHeaders, FakeClock, testToken } from './server-fixtures.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
})

async function setup() {
  const clock = new FakeClock(Date.parse('2026-10-25T08:00:00Z'))
  const { store, dir, cleanup } = await tempLedger({ now: clock.now })
  const tasks = createTaskService({ ledger: store, home: dir })
  const reactor = createInboxReactor({ ledger: store })
  reactor.start()
  const routes = createInboxRoutes({ ledger: store, home: dir, tasks })
  const app = createHubApp({ token: testToken, mount: [{ path: '/', app: routes }] })
  cleanups.push(() => {
    reactor.stop()
    cleanup()
  })
  const act = (id: string, body: unknown, actor = 'user') =>
    app.request(`/v1/inbox/${id}/act`, {
      method: 'POST',
      headers: { ...authHeaders, 'X-Raindown-Actor': actor, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const createBlocked = async () => {
    createDelivery(store, 't-ask')
    const d = startTask(store, 't-ask')
    const blocked = must(store.append(d['task.blocked:question'], { actor: 'user' }))
    const task = { id: 't-ask' }
    await reactor.idle()
    const item = store.listInboxItems({ task_id: task.id })[0]
    if (!item) throw new Error('没有条目')
    return { task, item, seq: blocked.seq }
  }
  return { app, store, reactor, act, createBlocked }
}

describe('收件箱操作与查询（3.2）', () => {
  test('阶段在读取与渲染时算出，推送卡片里不显示，也不保存在条目投影与正文里', async () => {
    const ctx = await setup()
    const { task, item } = await ctx.createBlocked()
    const list = async () => {
      const response = await ctx.app.request('/v1/inbox', { headers: authHeaders })
      expect(response.status).toBe(200)
      const body = (await response.json()) as { data: unknown }
      return inboxListData.parse(body.data)
    }
    const first = await list()
    expect(first.items[0]?.task_stage).toBe('waiting-human-answer')
    expect(inboxListOp.human?.(first)).toContain('等人回答')
    // 推送卡片发出后不会随阶段变化而更新，因此卡片里不显示阶段（避免过期）；查询结果照常显示。
    const card = renderMessage('item', [item], { ledger: ctx.store })
    expect(card.kind === 'item' ? card.item : null).not.toHaveProperty('task_stage')
    expect(renderTelegramMessage(card, (text) => text).text).not.toContain('阶段')
    expect(listOpenItems(ctx.store)).toContain('等人回答')
    const batch = renderMessage('batch', [item], { ledger: ctx.store })
    expect(renderTelegramMessage(batch, (text) => text).text).not.toContain('阶段')
    const created = ctx.store
      .taskEvents(task.id)
      .find((event) => event.type === 'inbox.item_created')
    expect(created?.payload).not.toHaveProperty('task_stage')
    expect(ctx.store.getInboxItem(item.id)).not.toHaveProperty('task_stage')
    expect(created?.payload).toHaveProperty('body', item.body)
  })

  test('reply 答复提问：任务回到进行中，由反应器关闭且保留渠道，重建后仍一致', async () => {
    const ctx = await setup()
    const { task, item } = await ctx.createBlocked()
    const r = await ctx.act(item.short_id, { action: 'reply', text: '三家', via: 'telegram' })
    expect(r.status).toBe(200)
    await ctx.reactor.idle()
    expect(ctx.store.getTask(task.id)?.status).toBe('running')
    expect(ctx.store.taskReplies(task.id)[0]).toMatchObject({
      text: '三家',
      by: 'user',
    })
    const closed = { reason: 'task_running', via: 'telegram', cause_actor: 'user' }
    expect(ctx.store.getInboxItem(item.id)?.closed).toMatchObject(closed)
    must(ctx.store.rebuild())
    expect(ctx.store.getInboxItem(item.id)?.closed).toMatchObject(closed)
  })

  test('dismiss 关闭条目且不影响任务和回复；已关闭条目返回 item_closed', async () => {
    const ctx = await setup()
    const { task, item } = await ctx.createBlocked()
    const before = ctx.store.getTask(task.id)
    expect((await ctx.act(item.id, { action: 'dismiss' })).status).toBe(200)
    expect(ctx.store.getTask(task.id)).toEqual(before)
    expect(ctx.store.taskReplies(task.id)).toEqual([])
    expect(ctx.store.getInboxItem(item.id)?.closed).toMatchObject({
      reason: 'dismissed',
      via: 'cli',
      cause_actor: 'user',
    })
    const seq = ctx.store.seq()
    const again = await ctx.act(item.id, { action: 'reply', text: '继续' })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ error: { code: 'item_closed' } })
    expect(ctx.store.seq()).toBe(seq)
  })

  test('AI 处理其他人的条目被拒绝；只允许 dismiss 自己 created_by 的条目', async () => {
    const ctx = await setup()
    const { task, item } = await ctx.createBlocked()
    const seq = ctx.store.seq()
    for (const action of ['reply', 'dismiss']) {
      const response = await ctx.act(item.id, { action, text: '继续' }, 'codex')
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ error: { code: 'user_only' } })
    }
    expect(ctx.store.seq()).toBe(seq)
    expect(ctx.store.getTask(task.id)?.status).toBe('blocked')
    must(
      ctx.store.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: 'ask.own',
            source: 'task',
            source_ref: 'own',
            level: 'decide',
            title: '自己发起的条目',
            body: '',
            actions: [],
          },
        },
        { actor: 'codex' },
      ),
    )
    const beforeOwn = ctx.store.seq()
    const ownReply = await ctx.act('ask.own', { action: 'reply', text: '好' }, 'codex')
    expect(ownReply.status).toBe(403)
    expect(await ownReply.json()).toMatchObject({ error: { code: 'user_only' } })
    expect(ctx.store.seq()).toBe(beforeOwn)
    expect((await ctx.act('ask.own', { action: 'dismiss', via: 'web' }, 'codex')).status).toBe(200)
    expect(ctx.store.getInboxItem('ask.own')?.closed).toMatchObject({
      cause_actor: 'codex',
      via: 'web',
    })
  })

  test('不可用操作、缺少回复、无效渠道、未知操作及条目均不写入账本', async () => {
    const ctx = await setup()
    const { item } = await ctx.createBlocked()
    const seq = ctx.store.seq()
    for (const [body, status, code] of [
      [{ action: 'approve' }, 400, 'invalid_arguments'],
      [{ action: 'accept' }, 400, 'invalid_arguments'],
      [{ action: 'reply' }, 400, 'invalid_arguments'],
      [{ action: 'dismiss', via: 'mcp' }, 400, 'invalid_arguments'],
      [{ action: 'delete' }, 400, 'invalid_arguments'],
    ] as const) {
      const response = await ctx.act(item.id, body)
      expect(response.status).toBe(status)
      expect(await response.json()).toMatchObject({ error: { code } })
    }
    expect((await ctx.act('blk.missing', { action: 'dismiss' })).status).toBe(404)
    expect(ctx.store.seq()).toBe(seq)
  })

  test('查询默认 open，按级别与时间排序，并支持状态、级别和 workspace 过滤，超过 200 条仍完整返回', async () => {
    const ctx = await setup()
    for (const [id, level, workspace] of [
      ['digest', 'digest', 'ws/a'],
      ['decide', 'decide', 'ws/a'],
      ['interrupt1', 'interrupt', 'ws/b'],
      ['interrupt2', 'interrupt', 'ws/a'],
    ] as const) {
      must(
        ctx.store.append(
          {
            type: 'inbox.item_created',
            workspace,
            payload: {
              item_id: `ask.${id}`,
              source: 'task',
              source_ref: id,
              level,
              title: id,
              body: '',
              actions: [],
            },
          },
          { actor: 'user' },
        ),
      )
    }
    must(
      ctx.store.append(
        {
          type: 'inbox.item_closed',
          workspace: 'ws/a',
          payload: { item_id: 'ask.digest', reason: 'dismissed' },
        },
        { actor: 'user' },
      ),
    )
    const list = async (query = '') => {
      const response = await ctx.app.request(`/v1/inbox${query}`, { headers: authHeaders })
      expect(response.status).toBe(200)
      const body = (await response.json()) as { data: { items: InboxItemView[] } }
      return body.data.items
    }
    expect((await list()).map((i) => i.source_ref)).toEqual(['interrupt1', 'interrupt2', 'decide'])
    expect((await list('?level=interrupt&workspace=ws/a')).map((i) => i.source_ref)).toEqual([
      'interrupt2',
    ])
    expect((await list('?state=closed')).map((i) => i.source_ref)).toEqual(['digest'])
    expect((await ctx.app.request('/v1/inbox?state=all', { headers: authHeaders })).status).toBe(
      400,
    )
    for (let n = 0; n < 201; n++) {
      must(
        ctx.store.append(
          {
            type: 'inbox.item_created',
            payload: {
              item_id: `ask.extra${n}`,
              source: 'task',
              source_ref: String(n),
              level: 'digest',
              title: '摘要',
              body: '',
              actions: [],
            },
          },
          { actor: 'user' },
        ),
      )
    }
    expect(await list()).toHaveLength(204)
  })

  test('旧账本（旧提案条目、旧决策路径、旧条目编号）：重建后投影不变；不能回复，忽略照常', async () => {
    const ctx = await setup()
    // 升级前的提案扫描器写下的条目（add-reviewed-knowledge 1B.6：来源 proposal 只为重放保留）。
    must(
      ctx.store.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: 'prop.p-old',
            level: 'decide',
            source: 'proposal',
            source_ref: 'p-old',
            title: '修改提案：notes/mobile',
            body: '从手机确认\n\n提议者：codex',
            actions: [],
          },
        },
        { actor: 'hub' },
      ),
    )
    // 早先执行节点自检写下的提醒（来源 isolation 只为重放保留）。
    must(
      ctx.store.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: 'iso.12',
            level: 'digest',
            source: 'isolation',
            source_ref: '12',
            reason: 'probe_failed',
            title: '执行节点的安全限制没有生效',
            actions: [],
          },
        },
        { actor: 'hub' },
      ),
    )
    // 一条已被接受的旧提案条目。
    for (const [type, payload] of [
      [
        'inbox.item_created',
        {
          item_id: 'prop.p-done',
          level: 'decide',
          source: 'proposal',
          source_ref: 'p-done',
          title: '修改提案：products/east',
          actions: [],
        },
      ],
      ['inbox.item_closed', { item_id: 'prop.p-done', reason: 'proposal_accepted' }],
    ] as const) {
      must(ctx.store.append({ type, payload } as never, { actor: 'user' }))
    }
    // 一张引用旧条目编号与旧决策路径的任务。
    const created = deliveryDrafts('t-legacy')['task.created']
    created.payload.contract.context = ['products/east', 'decisions/2026-01-01-old.md']
    must(ctx.store.append(created, { actor: 'user' }))
    const projection = () =>
      JSON.stringify({
        inbox: ctx.store.listInboxItems({ limit: -1 }),
        tasks: ctx.store.listTasks({ limit: -1 }),
        task: ctx.store.getTask('t-legacy'),
      })
    const whole = projection()
    expect(whole.includes('decisions/2026-01-01-old.md')).toBe(true)
    expect(whole.includes('prop.p-done')).toBe(true)
    must(ctx.store.rebuild())
    expect(projection()).toBe(whole)
    const after = ctx.store.getInboxItem('prop.p-old')
    expect(after).toMatchObject({ source: 'proposal', title: '修改提案：notes/mobile' })
    if (!after) throw Error('旧提案丢失')
    expect(readInboxItem(ctx.store, after).actions).toEqual([])
    expect(toOutbound(after, { ledger: ctx.store }).actions).toEqual([])
    expect(projection()).toBe(whole)
    const r = await ctx.act('prop.p-old', { action: 'reply', text: '好' })
    expect(await r.json()).toMatchObject({ error: { code: 'action_not_available' } })
    expect(ctx.store.getInboxItem('prop.p-old')?.closed).toBeNull()
    const dismissed = await ctx.act('prop.p-old', { action: 'dismiss' })
    expect(dismissed.status).toBe(200)
    expect(ctx.store.getInboxItem('prop.p-old')?.closed).toMatchObject({ reason: 'dismissed' })
  })
})
