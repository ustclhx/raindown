import { expect, test } from 'bun:test'
import { taskView } from '@raindown/core'
import type { ChatView } from '../src/chat/types.ts'
import { CHAT_FAKE, createChatFake } from './chat-fake.ts'

/** 假实现里的现成数据：design D15 表的每一行各有一份（add-conversation 1.5），页面照着它做。 */

const fake = await createChatFake().ready
const C = CHAT_FAKE.chats
const view = (chat_id: string): ChatView => {
  const r = fake.chat.view(chat_id)
  if (!r.ok) throw new Error(r.error.message)
  return r.data
}
const compose = async (workspace: string, chat_id?: string) => {
  const r = await fake.chat.compose({ workspace, ...(chat_id === undefined ? {} : { chat_id }) })
  if (!r.ok) throw new Error(r.error.message)
  return r.data
}
const last = (chat_id: string) => view(chat_id).turns.at(-1)

/** D15 表的每一行 → 从哪份数据看得出来。 */
const ROWS: Record<string, () => unknown | Promise<unknown>> = {
  一句话也没有: async () =>
    expect(await compose(CHAT_FAKE.workspaces.entry)).toMatchObject({ default_to: 'demo-bot' }),
  没设总入口: async () =>
    expect(await compose(CHAT_FAKE.workspaces.plain)).toMatchObject({
      default_to: null,
      entry: null,
    }),
  发出去了: () =>
    expect(last(C.waiting)).toMatchObject({
      state: 'waiting',
      waited: 'ok',
      notice: { state: 'sent' },
    }),
  不能通知: async () => {
    expect(last(C.pull)).toMatchObject({ state: 'waiting', notice: { state: 'none' } })
    const { recipients } = await compose(CHAT_FAKE.workspaces.plain, C.pull)
    expect(recipients.find((r) => r.id === 'cc')?.notifiable).toBe(false)
  },
  通知没发出去: () =>
    expect(last(C.notice_failed)?.notice).toEqual({
      state: 'failed',
      result: 'http_404',
      reason: '对方返回 404',
    }),
  '通知过，不知道成没成': () =>
    expect(last(C.notice_tried)).toMatchObject({ state: 'waiting', notice: { state: 'tried' } }),
  取走了: () => expect(last(C.claimed)).toMatchObject({ state: 'claimed' }),
  '90 秒没来取': () => expect(last(C.slow)).toMatchObject({ state: 'waiting', waited: 'slow' }),
  '15 分钟没来取': () =>
    expect(last(C.overdue)).toMatchObject({ state: 'waiting', waited: 'overdue' }),
  没回成: () => {
    expect(last(C.failed)).toMatchObject({ how: 'failed', reason: '订单系统登录不上' })
    expect(last(C.expired)?.how).toBe('expired')
    expect(last(C.expired)?.reason).toContain('10 分钟')
  },
  停止等待: () => expect(last(C.stopped)?.how).toBe('stopped'),
  总入口没接的话: () =>
    expect(view(C.routed).messages.map((m) => m.ignored)).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]),
  改发或转成任务后剩下的话: () => {
    expect(last(C.moved)).toMatchObject({ to: 'aa', from: [{ why: 'moved', msgs: [1] }] })
    expect(last(C.rest)).toMatchObject({
      to: 'aa',
      msgs: [2],
      from: [{ why: 'rest', msgs: [2] }],
    })
    expect(view(C.rest).cards).toHaveLength(1)
  },
  派出去了: () => {
    const { cards } = view(C.dispatched)
    expect(cards.map((c) => c.task.status)).toEqual(['running', 'queued', 'done'])
    expect(cards[0]?.notes).toMatchObject([{ seen: false, from: 'owner' }])
    for (const c of cards) expect(c.task.contract).toHaveProperty('title')
  },
  等点头: () =>
    expect(view(C.approval).cards).toMatchObject([
      { approvals: [{ state: 'waiting', action: 'publish', detail: '构建号 128' }] },
    ]),
  等点头时断开了: () =>
    expect(view(C.disconnected).cards).toMatchObject([
      {
        block_seq: null,
        stage_note: '它已经断开，这一次不用点了。可以换人或停',
        approvals: [{ state: 'void', why: 'disconnected' }],
      },
    ]),
  '等你看，因为重要动作': () => {
    const { cards } = view(C.concerns)
    expect(cards.map((c) => c.concerns[0]?.why)).toEqual([
      'unasked',
      'declined',
      'void',
      'unreported',
      'empty',
    ])
    expect(cards.map((c) => c.stage)).toEqual(cards.map(() => 'waiting-human-review'))
    expect(cards.map((c) => c.approvals[0]?.state)).toEqual([
      undefined,
      'declined',
      'void',
      'agreed',
      undefined,
    ])
  },
  已经交了还想补话: () => {
    const [card] = view(C.submitted).cards
    expect(card).toMatchObject({ task: { status: 'verifying' }, concerns: [] })
    expect(card?.note_refusal).toBe('已经交了。要改请退回并写一句，或另派一张')
  },
  有卡片在等点头: () =>
    expect(view(C.approval).cards.some((c) => c.approvals.some((a) => a.state === 'waiting'))).toBe(
      true,
    ),
  口头交代来的: () => expect(fake.relayed?.basis).toEqual({ kind: 'relayed', entry: 'demo-bot' }),
}

for (const [row, check] of Object.entries(ROWS)) test(row, async () => void (await check()))

test('现成的卡片都是真的任务格式', () => {
  const cards = Object.values(C).flatMap((id) => view(id).cards)
  expect(cards.length).toBeGreaterThan(10)
  for (const c of cards)
    expect([c.task.id, taskView.safeParse(c.task).success]).toEqual([c.task.id, true])
})

test('项目页的总入口：正常、不够格、暂停各一份', async () => {
  const W = CHAT_FAKE.workspaces
  expect(await fake.entry.setting(W.entry)).toMatchObject({ problem: null, today: { relayed: 1 } })
  expect((await fake.entry.setting(W.broken))?.problem?.code).toBe('no_task_create')
  expect(await fake.entry.setting(W.paused)).toMatchObject({ paused: true, problem: null })
  expect(await fake.entry.setting(W.leftover)).toBeNull()
  expect(await fake.entry.leftover(W.leftover)).toBe('index.ts')
})
