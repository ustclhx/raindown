import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  actOnInbox,
  createNodeProtocol,
  createTaskService,
  type EventInput,
  type LedgerStore,
  startInbox,
} from '../src/index.ts'
import { MemoryChannel, specOf } from './channel-fixtures.ts'
import { WS as DELIVERY_WS, deliveryEnv } from './delivery-fixtures.ts'
import { anyRole, contractInput, must, stepClock, tempLedger, WS } from './ledger-helpers.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * 任务卡住后直接找本人：交付任务的提问与托管任务的卡住都真的推送出去；回复只认本人；
 * 一次回复只结束一次派工，被节点拒收后本人能再答。
 */

/** 白天 10 点，不在静默时段。 */
const T0 = new Date(2026, 9, 26, 10, 0).getTime()

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code)

/** 接上真实的收件箱反应器与推送，渠道换成内存渠道。 */
async function withInbox(store: LedgerStore, clock: FakeClock) {
  const home = mkdtempSync(join(tmpdir(), 'raindown-question-push-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const channel = new MemoryChannel()
  const inbox = await startInbox({
    ledger: store,
    home,
    clock,
    watch: false,
    channels: [specOf(channel)],
    logger: { warn() {} },
  })
  cleanups.push(() => inbox.stop())
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await inbox.idle()
      await inbox.pusher.tick()
      await clock.advance(0)
    }
  }
  return { home, settle, channel, pushed: () => channel.sentIds().flat() }
}

const blockSeqOf = (store: LedgerStore, id: string) =>
  store.taskEvents(id).findLast((e) => e.type === 'task.blocked')?.seq ?? 0

describe('交付任务提问直接推送给本人', () => {
  test('领取人提问：条目推送出去，没有别人代答，也不另开任务；本人回答后继续，条目关闭', async () => {
    const env = await deliveryEnv({ clock: stepClock(T0, 0) })
    cleanups.push(env.cleanup)
    const { settle, pushed, channel } = await withInbox(env.store, new FakeClock(T0))
    const task = await env.create()
    const claim_id = await env.claim(task.id)
    const asked = await env.report(task.id, {
      claim_id,
      status: 'question',
      summary: '需要选定标题',
      question: '标题用哪个？',
      options: [
        { label: 'A', description: '简短' },
        { label: 'B', description: '详细' },
      ],
      recommended: 'A',
    })
    expect(asked.status).toBe(200)
    const item = `blk.${blockSeqOf(env.store, task.id)}`
    await settle()
    expect(pushed()).toEqual([item])
    expect(env.store.getInboxItem(item)?.level).toBe('interrupt')
    expect(channel.sent[0]?.message).toMatchObject({
      kind: 'item',
      item: {
        level: 'interrupt',
        text: '来源：领取人上报\n标题用哪个？\nA（推荐）：简短\nB：详细',
        options: ['A', 'B'],
        recommended: 'A',
        actions: ['reply'],
      },
    })
    expect(env.store.pendingReply(task.id)).toBeNull()
    expect(env.store.listTasks({ limit: 10 }).map((t) => t.id)).toEqual([task.id])
    // 卡住之后账本里只多了开条目与推送，没有任何人替本人处理。
    const after = env.store.eventsAfter(blockSeqOf(env.store, task.id), {}, 100).map((e) => e.type)
    expect(after.every((t) => t.startsWith('inbox.'))).toBe(true)

    const answered = await env.post(`/v1/tasks/${task.id}/reply`, {
      block_seq: blockSeqOf(env.store, task.id),
      kind: 'text',
      text: 'A',
    })
    expect(answered.status).toBe(200)
    await settle()
    expect(env.store.getTask(task.id)?.status).toBe('running')
    expect(env.store.getInboxItem(item)?.closed).toMatchObject({ cause_actor: 'user' })
    expect(env.store.getTask(task.id)?.workspace).toBe(DELIVERY_WS)
  })
})

/** 托管任务：真实的节点协议加任务服务。 */
async function managed() {
  const clock = new FakeClock(T0)
  const l = await tempLedger({ now: clock.now })
  cleanups.push(l.cleanup)
  const store = l.store
  const tasks = createTaskService({
    ledger: store,
    workspaceExists: () => true,
    roles: anyRole,
    now: clock.now,
  })
  const protocol = createNodeProtocol({ ledger: store, clock, leaseTtlS: 3600, leaseWaitMaxS: 0 })
  cleanups.push(() => protocol.stop())
  const capabilities = ['executor:fake']
  must(
    protocol.service.registerNode(
      { node_id: 'n1', hostname: 'h', version: '0.0.0', capabilities },
      'unknown',
    ),
  )
  /** 建一张任务并由节点领取。 */
  const running = async () => {
    const { task } = must(await tasks.createTask(contractInput(), { actor: 'user' }))
    const { lease } = must(
      await protocol.service.acquire({ node_id: 'n1', capabilities }, { actor: 'node:n1' }),
    )
    if (lease?.task_id !== task.id) throw new Error('没有领到刚建的任务')
    return { id: task.id, lease, auth: { lease_token: lease.lease_token } }
  }
  const inbox = await withInbox(store, clock)
  return { store, tasks, service: protocol.service, running, ...inbox }
}

const question = { reason: 'question', basis: 'reported', message: '用 A 还是 B？' } as const

describe('托管任务卡住照常推送', () => {
  test('提问（含从终端推断的）与等待授权，都推送给本人', async () => {
    const s = await managed()
    const items: string[] = []
    for (const blocked of [
      question,
      { ...question, basis: 'inferred' as const },
      {
        reason: 'awaiting_approval' as const,
        message: '等待授权：pnpm check',
      },
    ]) {
      const t = await s.running()
      must(s.service.renew(t.lease.lease_id, { ...t.auth, blocked }))
      items.push(`blk.${blockSeqOf(s.store, t.id)}`)
    }
    await s.settle()
    expect(s.pushed().sort()).toEqual(items.sort())
  })

  test('已请求取消的任务仍卡着时，条目照常在、照常推送', async () => {
    const s = await managed()
    const t = await s.running()
    must(s.service.renew(t.lease.lease_id, { ...t.auth, blocked: question }))
    must(s.tasks.cancelTask(t.id, { actor: 'user' }))
    await s.settle()
    expect(s.pushed()).toEqual([`blk.${blockSeqOf(s.store, t.id)}`])
  })
})

describe('回复只认本人', () => {
  test('账本只接受本人写的 task.replied；别的身份写不进去，任务仍卡着', async () => {
    const s = await managed()
    const t = await s.running()
    must(s.service.renew(t.lease.lease_id, { ...t.auth, blocked: question }))
    const reply = (actor: string) =>
      s.store.append(
        {
          task_id: t.id,
          workspace: WS,
          type: 'task.replied',
          payload: { reply_id: 'r-1', kind: 'text', text: 'A', via: 'cli' },
        } as EventInput,
        { actor },
      )
    const before = s.store.seq()
    for (const actor of ['hub', 'codex', 'claude', 'node:n1', 'role:triage']) {
      expect([actor, code(reply(actor))]).toEqual([actor, 'actor_mismatch'])
      expect([
        actor,
        code(
          s.tasks.replyTask(
            t.id,
            { block_seq: blockSeqOf(s.store, t.id), kind: 'text', text: 'A' },
            { actor },
          ),
        ),
      ]).toEqual([actor, 'user_only'])
    }
    expect(s.store.seq()).toBe(before)
    must(reply('user'))
    expect(s.store.pendingReply(t.id)?.by).toBe('user')
  })
})

describe('回复的收发', () => {
  test.each([true, false])('带回复重排只结束一次派工（已记结束事件 %s）', async (ended) => {
    const s = await managed()
    const t = await s.running()
    if (!ended) {
      must(
        s.store.append(
          {
            task_id: t.id,
            workspace: WS,
            type: 'task.blocked',
            payload: { ...question, lease_held: false },
          },
          { actor: 'node:n1' },
        ),
      )
    } else {
      must(
        s.service.complete(t.lease.lease_id, {
          ...t.auth,
          outcome: 'blocked',
          blocked_reason: 'question',
          basis: 'reported',
          message: question.message,
        }),
      )
    }
    must(
      s.tasks.replyTask(
        t.id,
        { block_seq: blockSeqOf(s.store, t.id), kind: 'text', text: 'A' },
        { actor: 'user' },
      ),
    )
    expect(s.store.getTask(t.id)?.status).toBe('queued')
    expect(s.store.taskResume(t.id)?.reply).toMatchObject({ by: 'user', text: 'A' })
    expect(s.store.taskEvents(t.id).filter((e) => e.type === 'task.attempt_ended')).toMatchObject([
      { payload: { attempt: 1, reason: 'blocked' } },
    ])
  })

  test('回复被节点拒收后：条目还开着，本人能再答，送达后任务继续', async () => {
    const s = await managed()
    const t = await s.running()
    must(s.service.renew(t.lease.lease_id, { ...t.auth, blocked: question }))
    const item = `blk.${blockSeqOf(s.store, t.id)}`
    const answer = (text: string) =>
      must(
        s.tasks.replyTask(
          t.id,
          { block_seq: blockSeqOf(s.store, t.id), kind: 'text', text },
          { actor: 'user' },
        ),
      ).reply.id
    const first = answer('A')
    must(
      s.service.ackReply(t.lease.lease_id, {
        ...t.auth,
        reply_id: first,
        outcome: 'dropped',
        reason: 'round_closed',
      }),
    )
    await s.settle()
    expect(s.store.getInboxItem(item)?.state).toBe('open')
    expect(s.store.getTask(t.id)?.status).toBe('blocked')
    const second = answer('B')
    const renewed = must(s.service.renew(t.lease.lease_id, t.auth))
    expect(renewed.reply).toMatchObject({ reply_id: second, text: 'B', by: 'user' })
    must(s.service.ackReply(t.lease.lease_id, { ...t.auth, reply_id: second }))
    await s.settle()
    expect(s.store.getTask(t.id)?.status).toBe('running')
    expect(s.store.getInboxItem(item)?.closed).toMatchObject({
      reason: 'task_running',
      cause_actor: 'user',
    })
  })

  test('本人忽略条目：条目关闭，任务仍卡着，不再推送', async () => {
    const s = await managed()
    const t = await s.running()
    must(s.service.renew(t.lease.lease_id, { ...t.auth, blocked: question }))
    await s.settle()
    const item = `blk.${blockSeqOf(s.store, t.id)}`
    const deps = { ledger: s.store, tasks: s.tasks, home: s.home }
    must(await actOnInbox(deps, item, { action: 'dismiss', via: 'cli' }, 'user'))
    await s.settle()
    expect(s.store.getInboxItem(item)?.closed?.reason).toBe('dismissed')
    expect(s.store.getTask(t.id)?.status).toBe('blocked')
    expect(s.pushed()).toEqual([item])
  })
})
