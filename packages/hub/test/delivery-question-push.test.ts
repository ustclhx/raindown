import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actOnInbox, type EventInput, type LedgerStore, startInbox } from '../src/index.ts'
import { MemoryChannel, specOf } from './channel-fixtures.ts'
import { deliveryEnv, WS } from './delivery-fixtures.ts'
import { must, stepClock } from './ledger-helpers.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * 任务卡住后直接找本人：提问与卡住都真的推送出去；回复只认本人；本人忽略之后不再推送。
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
    flows: null,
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
        text: '标题用哪个？\nA（推荐）：简短\nB：详细',
        options: ['A', 'B'],
        recommended: 'A',
        actions: ['reply'],
      },
    })
    expect(env.store.taskReplies(task.id)).toEqual([])
    expect(env.store.listTasks({ limit: 10 }).map((t) => t.id)).toEqual([task.id])
    // 卡住之后账本里只多了开条目与推送，没有任何人替本人处理。
    const after = env.store.eventsAfter(blockSeqOf(env.store, task.id), {}, 100).map((e) => e.type)
    expect(after.every((t) => t.startsWith('inbox.'))).toBe(true)

    const answered = await env.post(`/v1/tasks/${task.id}/reply`, {
      block_seq: blockSeqOf(env.store, task.id),
      text: 'A',
    })
    expect(answered.status).toBe(200)
    await settle()
    expect(env.store.getTask(task.id)?.status).toBe('running')
    expect(env.store.getInboxItem(item)?.closed).toMatchObject({ cause_actor: 'user' })
    expect(env.store.getTask(task.id)?.workspace).toBe(WS)
  })
})

/** 停在提问的交付任务，接上真实的收件箱与推送。 */
async function askedTask() {
  const env = await deliveryEnv({ clock: stepClock(T0, 0) })
  cleanups.push(env.cleanup)
  const inbox = await withInbox(env.store, new FakeClock(T0))
  const task = await env.create()
  const claim_id = await env.claim(task.id)
  const asked = await env.report(task.id, {
    claim_id,
    status: 'question',
    summary: '要选一个',
    question: '用 A 还是 B？',
    options: [
      { label: 'A', description: '甲' },
      { label: 'B', description: '乙' },
    ],
    recommended: 'A',
  })
  expect(asked.status).toBe(200)
  return { ...env, ...inbox, id: task.id, item: `blk.${blockSeqOf(env.store, task.id)}` }
}

test('回复只认本人：账本只接受本人写的 task.replied；别的身份写不进去，任务仍卡着', async () => {
  const s = await askedTask()
  const block_seq = blockSeqOf(s.store, s.id)
  const reply = (actor: string) =>
    s.store.append(
      {
        task_id: s.id,
        workspace: WS,
        type: 'task.replied',
        payload: { reply_id: 'r-1', kind: 'text', text: 'A', via: 'cli' },
      } as EventInput,
      { actor },
    )
  const before = s.store.seq()
  for (const actor of ['hub', 'codex', 'claude', 'node:n1', 'role:triage']) {
    expect([actor, code(reply(actor))]).toEqual([actor, 'actor_mismatch'])
    const viaService = s.tasks.replyTask(s.id, { block_seq, text: 'A' }, { actor })
    expect([actor, code(viaService)]).toEqual([actor, 'user_only'])
  }
  expect(s.store.seq()).toBe(before)
  expect(s.store.getTask(s.id)?.status).toBe('blocked')
  must(s.tasks.replyTask(s.id, { block_seq, text: 'A' }, { actor: 'user' }))
  expect(s.store.getTask(s.id)?.status).toBe('running')
})

test('本人忽略条目：条目关闭，任务仍卡着，不再推送', async () => {
  const s = await askedTask()
  await s.settle()
  const deps = { ledger: s.store, tasks: s.tasks, home: s.home }
  must(await actOnInbox(deps, s.item, { action: 'dismiss', via: 'cli' }, 'user'))
  await s.settle()
  expect(s.store.getInboxItem(s.item)?.closed?.reason).toBe('dismissed')
  expect(s.store.getTask(s.id)?.status).toBe('blocked')
  expect(s.pushed()).toEqual([s.item])
})
