import { afterEach, describe, expect, test } from 'bun:test'
import { copyFileSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type ChatDone, type LedgerEvent, openDatabase } from '@raindown/core'
import { type EventInput, type LedgerStore, openLedger, PROJECTION_TABLES } from '../src/index.ts'
import { CHAT_DDL, type ChatTextInput, createChatTexts } from '../src/ledger/chat.ts'
import {
  at,
  cancelled,
  chatTask,
  claimed,
  deleted,
  ended,
  H,
  keyOf,
  noted,
  ok,
  Q,
  refused,
  say,
  sent,
  text,
} from './chat-ledger-fixtures.ts'
import { WS as DELIVERY_WS, deliveryEnv } from './delivery-fixtures.ts'
import { must, tempLedger } from './ledger-helpers.ts'
import { sseReader, testToken } from './server-fixtures.ts'
import { createdDraft, roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'

/** 对话的账本（add-conversation 2.1、2.2、2.4；task-ledger 增量规格）。总入口用 `cc`。 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})
async function ledger() {
  const l = await tempLedger({ now: () => T0 })
  cleanups.push(l.cleanup)
  return l
}
const turn = (s: LedgerStore, n: number) => {
  const t = s.chats.turn(Q(n))
  return t && { state: t.state, msgs: t.msgs, claim: t.claim_id, wait: t.wait_seq, how: t.how }
}
/** 重建两次，投影和正文都不变。 */
const rebuilt = (s: LedgerStore, chats: number[]) => {
  const all = () => [
    s.snapshot(),
    chats.map((c) => [s.chats.texts(H(c)), ['aa', 'bb', 'cc'].map((r) => s.chats.held(H(c), r))]),
  ]
  const before = all()
  for (let i = 0; i < 2; i++) must(s.rebuild())
  expect(all()).toEqual(before)
}
/** `cc` 领走第 1 轮的那一包，60 分钟到期。 */
const entryTurn = (s: LedgerStore, words = 2) => {
  for (let i = 0; i < words; i++) say(s, 0, 1, 1, 'cc')
  ok(s, 1, [['role:cc', claimed(1, 1, 1, 'cc', 60, true)]])
}

describe('一轮', () => {
  test('连着说五句是一轮；取走以后再说另起一轮，前一轮不变', async () => {
    const { store } = await ledger()
    const first = say(store, 0, 1, 1, 'aa')
    for (let i = 0; i < 4; i++) say(store, 0, 1, 1, 'aa')
    expect(turn(store, 1)).toMatchObject({ state: 'waiting', msgs: [1, 2, 3, 4, 5], wait: first })
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    say(store, 2, 1, 2, 'aa')
    expect(turn(store, 1)).toMatchObject({ state: 'claimed', msgs: [1, 2, 3, 4, 5] })
    expect(turn(store, 2)).toMatchObject({ state: 'waiting', msgs: [6] })
    ok(
      store,
      3,
      [['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 7 })]],
      [text(1, 7, '好了')],
    )
    expect(store.chats.texts(H(1), 5)).toEqual([
      { ...text(1, 6), from: 'user', to: 'aa', at: new Date(T0 + 2 * 60_000).toISOString() },
      {
        ...text(1, 7, '好了'),
        from: 'role:aa',
        to: null,
        at: new Date(T0 + 180_000).toISOString(),
      },
    ])
    rebuilt(store, [1])
  })

  test('总入口那一轮又来一句：领取作废，并回同一轮重新等，换编号；旧领取交不上', async () => {
    const { store } = await ledger()
    entryTurn(store)
    const again = say(store, 2, 1, 1, 'cc')
    expect(turn(store, 1)).toEqual({
      state: 'waiting',
      msgs: [1, 2, 3],
      claim: null,
      wait: again,
      how: null,
    })
    const late = ended(1, 1, 'replied', { claim: 1, reply: 4 })
    expect(refused(store, 3, [['role:cc', late]], [text(1, 4)])).toStartWith('claim_inactive')
    ok(store, 3, [['role:cc', claimed(1, 1, 2, 'cc', 60, true)]])
    expect(turn(store, 1)?.wait).toBe(again)
    rebuilt(store, [1])
  })

  test('普通 bot 取走以后不能并进同一轮', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    expect(refused(store, 2, [['user', sent(1, 1, 'aa', [2])]], [text(1, 2)])).toContain('另起一轮')
  })

  test('接手：同一轮换领取编号，旧的失效；到期要先记到期', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    ok(store, 2, [['role:aa', claimed(1, 1, 2, 'aa', 12)]])
    const reply = (claim: number) => ended(1, 1, 'replied', { claim, reply: 2 })
    expect(refused(store, 3, [['role:aa', reply(1)]], [text(1, 2)])).toStartWith('claim_inactive')
    expect(refused(store, 12, [['role:aa', reply(2)]], [text(1, 2)])).toStartWith('claim_inactive')
    expect(refused(store, 12, [['role:aa', claimed(1, 1, 3, 'aa', 30)]])).toContain('先记到期')
    expect(refused(store, 11, [['hub', ended(1, 1, 'expired')]])).toContain('还没到期')
    ok(store, 12, [['hub', ended(1, 1, 'expired')]])
    expect(turn(store, 1)).toMatchObject({ state: 'ended', how: 'expired' })
    rebuilt(store, [1])
  })
})

test('到期前到的、备料时跨过了到期：事件写请求到达的时刻就收；清扫先记了到期的不挽回', async () => {
  for (const swept of [false, true]) {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    // 别处先写了一条更晚的。
    say(store, 11, 2, 2, 'bb')
    if (swept) ok(store, 11, [['hub', ended(1, 1, 'expired')]])
    const batch = [['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 2 })]] as const
    if (swept) expect(refused(store, 9, batch, [text(1, 2)])).toContain('已经结束')
    else ok(store, 9, batch, [text(1, 2)])
    rebuilt(store, [1, 2])
  }
})

/** 请求第 `m` 分钟就到了，比写下早。 */
const arrived = (m: number) => ({ arrived_at: at(m) })
const withArrival = (d: EventInput, m: number) =>
  ({ ...d, payload: { ...d.payload, ...arrived(m) } }) as EventInput

describe('到达的时刻另记在事件里：到没到期看它，事件时间是写下的时刻', () => {
  test('回话：到期前到、到期后写，收；到期后到的不收；到达不能在写下之后；重建一样', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    const reply = (m: number) =>
      [['role:aa', withArrival(ended(1, 1, 'replied', { claim: 1, reply: 2 }), m)]] as const
    expect(refused(store, 11, reply(10), [text(1, 2)])).toStartWith('claim_inactive')
    expect(refused(store, 8, reply(9), [text(1, 2)])).toContain('到达')
    ok(store, 11, reply(9), [text(1, 2)])
    rebuilt(store, [1])
  })

  test('领取：接手按到达的时刻判上一次到没到期，新的到期也从那时算', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    const again = (m: number) =>
      [['role:aa', withArrival(claimed(1, 1, 2, 'aa', m + 10), m)]] as const
    expect(refused(store, 21, again(10))).toContain('先记到期')
    ok(store, 21, again(9))
    rebuilt(store, [1])
  })
})

describe('一个 bot 同时只回一轮；回完一轮，最早还在等的换编号', () => {
  /** `aa` 在三个对话里都有话，正在回第 1 个；`bb` 也有一轮在等。 */
  async function three() {
    const l = await ledger()
    const s = l.store
    say(s, 0, 1, 1, 'aa')
    ok(s, 1, [['role:aa', claimed(1, 1, 1, 'aa', 60)]])
    const waits = [say(s, 2, 2, 2, 'aa'), say(s, 3, 3, 3, 'aa'), say(s, 4, 3, 4, 'bb')]
    return { ...l, s, waits }
  }
  const waitsOf = (s: LedgerStore) => [2, 3, 4].map((n) => turn(s, n)?.wait as number)

  test('按编号领另一轮也不行，别的 bot 不受影响', async () => {
    const { s } = await three()
    expect(refused(s, 5, [['role:aa', claimed(2, 2, 2, 'aa', 60)]])).toContain('同时只回一轮')
    ok(s, 5, [['role:bb', claimed(3, 4, 2, 'bb', 60)]])
  })

  test('跨对话：只换它自己最早在等的那一轮；换过之后仍然最先轮到', async () => {
    const { s, waits } = await three()
    const end = ok(
      s,
      5,
      [['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 2 })]],
      [text(1, 2)],
    )
    expect(waitsOf(s)).toEqual([end, waits[1] as number, waits[2] as number])
    expect(s.chats.turns({ role: 'aa', state: 'waiting' }).map((t) => t.turn_id)).toEqual([
      Q(2),
      Q(3),
    ])
    rebuilt(s, [1, 2, 3])
  })

  test('换过编号的那一轮仍算等得最久：先回了后面的，再换的还是它', async () => {
    const { s } = await three()
    say(s, 5, 1, 5, 'aa')
    ok(s, 6, [['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 3 })]], [text(1, 3)])
    ok(s, 7, [['role:aa', claimed(3, 3, 2, 'aa', 60)]])
    const later = turn(s, 5)?.wait
    const end = ok(
      s,
      8,
      [['role:aa', ended(3, 3, 'replied', { claim: 2, reply: 3 })]],
      [text(3, 3)],
    )
    expect([turn(s, 2)?.wait, turn(s, 5)?.wait]).toEqual([end, later])
    rebuilt(s, [1, 2, 3])
  })

  test('已经取走的不换：唯一在等的那一轮取走以后，编号停在那里', async () => {
    const { s } = await three()
    ok(s, 5, [['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 2 })]], [text(1, 2)])
    ok(s, 6, [['role:aa', claimed(2, 2, 2, 'aa', 60)]])
    const held = turn(s, 2)?.wait
    const end = ok(s, 7, [['role:aa', ended(2, 2, 'failed', { claim: 2, reply: 2 })]], [text(2, 2)])
    expect(turn(s, 2)?.wait).toBe(held)
    expect(turn(s, 3)?.wait).toBe(end)
  })

  test.each([
    ['停止等待', 'user', ended(1, 1, 'stopped'), 5],
    ['到期', 'hub', ended(1, 1, 'expired'), 60],
  ] as const)('不是它回完的不换：%s', async (_name, actor, draft, m) => {
    const { s, waits } = await three()
    ok(s, m, [[actor, draft]])
    expect(waitsOf(s)).toEqual(waits)
  })

  test('重启、删掉别的对话之后重建，次序和编号都一样', async () => {
    const { s, path } = await three()
    ok(s, 5, [['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 2 })]], [text(1, 2)])
    ok(s, 6, [['user', deleted(1)]])
    const now = () => s.chats.turns({ role: 'aa' }).map((t) => [t.turn_id, t.wait_seq, t.since_seq])
    const before = now()
    rebuilt(s, [1, 2, 3])
    expect(now()).toEqual(before)
    s.close()
    const again = await openLedger(path, { now: () => T0 })
    cleanups.push(() => again.close())
    expect(
      again.chats.turns({ role: 'aa' }).map((t) => [t.turn_id, t.wait_seq, t.since_seq]),
    ).toEqual(before)
    must(again.rebuild())
    expect(
      again.chats.turns({ role: 'aa' }).map((t) => [t.turn_id, t.wait_seq, t.since_seq]),
    ).toEqual(before)
  })
})

describe('重新排队', () => {
  test('改发：几句和编号原样过去；另一轮已经在等就并进去，去重、从小到大', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    say(store, 0, 1, 2, 'bb')
    say(store, 0, 1, 1, 'aa')
    const move = (turnTo: number, msgs: number[]) =>
      [
        ['user', ended(1, 1, 'moved')],
        ['user', sent(1, turnTo, 'bb', msgs, { from: { turn_id: Q(1), why: 'moved' } })],
      ] as const
    expect(refused(store, 1, [move(2, [1, 3])[0]])).toContain('重新排队')
    expect(refused(store, 1, move(3, [1, 3]))).toContain('并进那一轮')
    expect(refused(store, 1, move(2, [1]))).toContain('对不上')
    ok(store, 1, move(2, [1, 3]))
    expect(turn(store, 2)?.msgs).toEqual([1, 2, 3])
    expect(refused(store, 2, [move(2, [1, 3])[1]])).toContain('重新排过了')
    rebuilt(store, [1])
  })

  test('转成任务：选中的写进依据，剩下的同一批重新排给原来的 bot', async () => {
    const { store } = await ledger()
    for (let i = 0; i < 3; i++) say(store, 0, 1, 1, 'aa')
    const batch = (rest: number[], picked = [2], task = 't-1') =>
      [
        ['user', chatTask('t-1', 1, [2], 'owner', 'bb')],
        ['user', ended(1, 1, 'tasked', { done: [{ op: 'task', msgs: picked, task }] })],
        ['user', sent(1, 2, 'aa', rest, { from: { turn_id: Q(1), why: 'rest' } })],
      ] as const
    expect(refused(store, 1, batch([1, 3]).slice(0, 2))).toContain('不能丢下')
    expect(refused(store, 1, batch([1]))).toContain('对不上')
    expect(refused(store, 1, batch([1, 3], [3]))).toContain('对不上')
    expect(refused(store, 1, batch([1, 3], [2], 't-9'))).toContain('对不上')
    ok(store, 1, batch([1, 3]))
    expect(turn(store, 2)).toMatchObject({ state: 'waiting', msgs: [1, 3] })
    // 拿以前那张任务来冒充这一次转的。
    say(store, 2, 1, 2, 'aa')
    expect(
      refused(store, 3, [
        ['user', ended(1, 2, 'tasked', { done: [{ op: 'task', msgs: [2], task: 't-1' }] })],
      ]),
    ).toContain('不在这一轮里')
    rebuilt(store, [1])
  })

  test('转成任务的依据：只能是使用者自己说过的句子；bot 说的、还没有的都不收', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    say(store, 0, 1, 1, 'aa')
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    ok(store, 2, [['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 3 })]], [text(1, 3)])
    for (const msgs of [[3], [2, 3], [2, 99]])
      expect(refused(store, 3, [['user', chatTask('t-1', 1, msgs, 'owner', 'bb')]])).toContain(
        '使用者自己说过的',
      )
    ok(store, 3, [['user', chatTask('t-1', 1, [1, 2], 'owner', 'bb')]])
    rebuilt(store, [1])
  })

  test('转成任务：选中的落在几轮里，没结束的都要一起结束，剩下的各排各的', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    say(store, 0, 1, 1, 'aa')
    say(store, 0, 1, 2, 'bb')
    const make = ['user', chatTask('t-1', 1, [1, 3], 'owner', 'bb')] as const
    const end = (n: number, msgs: number[]) =>
      ['user', ended(1, n, 'tasked', { done: [{ op: 'task', msgs, task: 't-1' }] })] as const
    const rest = ['user', sent(1, 3, 'aa', [2], { from: { turn_id: Q(1), why: 'rest' } })] as const
    expect(refused(store, 1, [make])).toContain('都要一起结束')
    expect(refused(store, 1, [make, end(1, [1]), rest])).toContain('都要一起结束')
    expect(refused(store, 1, [make, end(2, [3])])).toContain('都要一起结束')
    expect(
      refused(store, 1, [make, end(1, [1]), rest, ['user', ended(1, 2, 'stopped')]]),
    ).toContain('都要一起结束')
    ok(store, 1, [make, end(1, [1]), end(2, [3]), rest])
    expect(turn(store, 3)).toMatchObject({ state: 'waiting', msgs: [2] })
    rebuilt(store, [1])
  })

  test('转成任务的同一批里就删掉对话，说清不收', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    expect(
      refused(store, 1, [
        ['user', chatTask('t-1', 1, [1], 'owner', 'bb')],
        ['user', ended(1, 1, 'tasked', { done: [{ op: 'task', msgs: [1], task: 't-1' }] })],
        ['user', deleted(1)],
      ]),
    ).toContain('删对话要单独写')
  })

  test('再问一次：只有没回成和到期的，全部几句，只排一次，发给原来的 bot', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    say(store, 0, 1, 1, 'aa')
    const again = (msgs: number[], to = 'aa') =>
      [['user', sent(1, 2, to, msgs, { from: { turn_id: Q(1), why: 'again' } })]] as const
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    ok(store, 2, [['role:aa', ended(1, 1, 'failed', { claim: 1, reply: 3 })]], [text(1, 3)])
    expect(refused(store, 3, again([1]))).toContain('对不上')
    expect(refused(store, 3, again([1, 2], 'bb'))).toContain('只能发给原来的 bot')
    const seq = ok(store, 3, again([1, 2]))
    expect(turn(store, 2)).toMatchObject({ state: 'waiting', msgs: [1, 2], wait: seq })
    ok(store, 4, [['user', ended(1, 2, 'stopped')]])
    // 自己停下的不能再问一次。
    expect(
      refused(store, 5, [
        ['user', sent(1, 3, 'aa', [1, 2], { from: { turn_id: Q(2), why: 'again' } })],
      ]),
    ).toContain('不是这样结束的')
    expect(
      refused(store, 5, [
        ['user', sent(1, 3, 'aa', [1, 2], { from: { turn_id: Q(1), why: 'again' } })],
      ]),
    ).toContain('重新排过了')
  })

  test('来源在别的对话、编号没有过，都不收', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    ok(store, 0, [
      ['user', ended(1, 1, 'moved')],
      ['user', sent(1, 2, 'bb', [1], { from: { turn_id: Q(1), why: 'moved' } })],
    ])
    say(store, 0, 2, 3, 'aa')
    for (const [chat, src] of [
      [2, 1],
      [1, 9],
      [9, 1],
    ] as const)
      expect(
        refused(store, 1, [
          ['user', sent(chat, 5, 'demo-bot', [1], { from: { turn_id: Q(src), why: 'moved' } })],
        ]),
      ).toContain('不在这个对话里')
  })
})

describe('总入口的一次决定', () => {
  const route = (done: ChatDone[]) => ended(1, 1, 'routed', { claim: 1, done })

  test('先写任务再写结束；每句都要有去向', async () => {
    const { store } = await ledger()
    entryTurn(store)
    const make = ['role:cc', chatTask('t-1', 1, [1], 'entry', 'aa')] as const
    const first: ChatDone = { op: 'dispatch', msgs: [1], task: 't-1' }
    expect(refused(store, 2, [make, ['role:cc', route([first])]])).toContain('第 2 句没有去向')
    const full = route([first, { op: 'ignore', msgs: [2] }])
    expect(refused(store, 2, [['role:cc', full], make])).toContain('对不上')
    expect(
      refused(store, 2, [
        make,
        [
          'role:cc',
          route([
            { ...first, msgs: [2] },
            { op: 'ignore', msgs: [1] },
          ]),
        ],
      ]),
    ).toContain('对不上')
    expect(
      refused(store, 2, [make, ['role:cc', route([first, first, { op: 'ignore', msgs: [2] }])]]),
    ).toContain('一次派活只对应一张任务')
    ok(store, 2, [make, ['role:cc', full]])
    expect(turn(store, 1)).toMatchObject({ state: 'ended', how: 'routed' })
    rebuilt(store, [1])
  })

  test('不是总入口的那一包，不能这样回', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    expect(refused(store, 2, [['role:aa', route([{ op: 'ignore', msgs: [1] }])]])).toContain(
      '只有总入口',
    )
  })

  test('问回来的挂着，下一句全带上；最多挂十句；转成任务以后不再挂', async () => {
    const { store } = await ledger()
    entryTurn(store, 11)
    const all = Array.from({ length: 11 }, (_, i) => i + 1)
    const ask = (msgs: number[], rest: number[]) => [
      [
        'role:cc',
        route([
          { op: 'ask', msgs, reply: 12 },
          ...(rest.length > 0 ? [{ op: 'ignore' as const, msgs: rest }] : []),
        ]),
      ] as const,
    ]
    expect(refused(store, 2, ask(all, []), [text(1, 12)])).toContain('最多 10 句')
    ok(store, 2, ask([2, 3], [1, ...all.slice(3)]), [text(1, 12, '哪一个？')])
    expect(store.chats.held(H(1), 'cc')).toEqual([2, 3])
    const next = (msgs: number[]) => [['user', sent(1, 2, 'cc', msgs)] as const]
    expect(refused(store, 3, next([3, 13]), [text(1, 13)])).toContain('全带上')
    expect(refused(store, 3, next([1, 2, 3, 13]), [text(1, 13)])).toContain('全带上')
    ok(store, 3, [['user', chatTask('t-1', 1, [3], 'owner', 'aa')]])
    expect(store.chats.held(H(1), 'cc')).toEqual([2])
    ok(store, 4, next([2, 13]), [text(1, 13)])
    expect(store.chats.held(H(1), 'cc')).toEqual([])
    rebuilt(store, [1])
  })

  test('问回来的只归问的那一位：换了总入口不带给新的，各挂各的，删掉就清空', async () => {
    const { store } = await ledger()
    entryTurn(store)
    ok(
      store,
      2,
      [
        [
          'role:cc',
          route([
            { op: 'ask', msgs: [1], reply: 3 },
            { op: 'ignore', msgs: [2] },
          ]),
        ],
      ],
      [text(1, 3)],
    )
    const held = () => ['cc', 'bb'].map((r) => store.chats.held(H(1), r))
    expect(held()).toEqual([[1], []])
    const next = (to: string, turn: number, msgs: number[]) =>
      [store, 3, [['user', sent(1, turn, to, msgs)]], [text(1, msgs.at(-1) as number)]] as const
    expect(refused(...next('bb', 2, [1, 4]))).toContain('全带上')
    ok(...next('bb', 2, [4]))
    expect(held()).toEqual([[1], []])
    ok(store, 4, [['role:bb', claimed(1, 2, 2, 'bb', 60, true)]])
    ok(
      store,
      5,
      [
        [
          'role:bb',
          ended(1, 2, 'routed', { claim: 2, done: [{ op: 'ask', msgs: [4], reply: 5 }] }),
        ],
      ],
      [text(1, 5)],
    )
    expect(held()).toEqual([[1], [4]])
    expect(refused(...next('cc', 3, [1, 4, 6]))).toContain('全带上')
    ok(...next('cc', 3, [1, 6]))
    expect(held()).toEqual([[], [4]])
    rebuilt(store, [1])
    ok(store, 6, [['user', deleted(1)]])
    expect(held()).toEqual([[], []])
    rebuilt(store, [1])
  })

  test('那一轮正在回时，给它的新话只能并进去：说的、改发来的，另起一轮都不收', async () => {
    const { store } = await ledger()
    entryTurn(store)
    expect(refused(store, 2, [['user', sent(1, 2, 'cc', [3])]], [text(1, 3)])).toContain(
      '并进那一轮',
    )
    say(store, 2, 1, 2, 'aa')
    const move = (to: number) =>
      [
        ['user', ended(1, 2, 'moved')],
        ['user', sent(1, to, 'cc', [3], { from: { turn_id: Q(2), why: 'moved' } })],
      ] as const
    expect(refused(store, 3, move(3))).toContain('并进那一轮')
    ok(store, 3, move(1))
    expect(turn(store, 1)).toMatchObject({ state: 'waiting', msgs: [1, 2, 3] })
    rebuilt(store, [1])
  })

  test('接手普通的一轮不能换成总入口的那一包，反过来可以', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'cc')
    ok(store, 1, [['role:cc', claimed(1, 1, 1, 'cc', 60)]])
    say(store, 2, 1, 2, 'cc')
    expect(refused(store, 3, [['role:cc', claimed(1, 1, 2, 'cc', 60, true)]])).toContain(
      '不能换成总入口',
    )
    ok(store, 3, [['role:cc', claimed(1, 1, 2, 'cc', 60)]])
    ok(store, 4, [['user', ended(1, 1, 'stopped')]])
    ok(store, 5, [['role:cc', claimed(1, 2, 3, 'cc', 60, true)]])
    // 接手时已经不是总入口了，照普通的一轮；这以后的话另起一轮。
    ok(store, 6, [['role:cc', claimed(1, 2, 4, 'cc', 60)]])
    say(store, 7, 1, 3, 'cc')
    rebuilt(store, [1])
  })

  test('做的和报的逐条对上：多派一张、补的句子对不上、单独建单，都不收', async () => {
    const { store } = await ledger()
    entryTurn(store)
    const make = (id: string, msgs: number[]) =>
      ['role:cc', chatTask(id, 1, msgs, 'entry', 'aa')] as const
    const only = [
      'role:cc',
      route([
        { op: 'dispatch', msgs: [1], task: 't-1' },
        { op: 'ignore', msgs: [2] },
      ]),
    ] as const
    expect(refused(store, 2, [make('t-1', [1]), make('t-2', [2]), only])).toContain('逐条对上')
    expect(refused(store, 2, [make('t-1', [1])])).toContain('逐条对上')
    ok(store, 2, [make('t-1', [1]), only])
    say(store, 3, 1, 2, 'cc')
    say(store, 3, 1, 2, 'cc')
    ok(store, 4, [['role:cc', claimed(1, 2, 2, 'cc', 60, true)]])
    const add = (n: number, msgs: number[]) =>
      ['role:cc', noted('t-1', n, '补', [1, msgs])] as const
    const done = (...list: ChatDone[]) =>
      ['role:cc', ended(1, 2, 'routed', { claim: 2, done: list })] as const
    const one: ChatDone = { op: 'attach', msgs: [3], task: 't-1' }
    const two: ChatDone = { op: 'attach', msgs: [4], task: 't-1' }
    expect(
      refused(
        store,
        5,
        [add(1, [3]), add(2, [4]), done(one, { op: 'ask', msgs: [4], reply: 5 })],
        [text(1, 5)],
      ),
    ).toContain('逐条对上')
    // 只补了一次，写成两次。
    expect(refused(store, 5, [add(1, [3]), done(one, one, { op: 'ignore', msgs: [4] })])).toContain(
      '逐条对上',
    )
    ok(store, 5, [add(1, [3]), add(2, [4]), done(one, two)])
    rebuilt(store, [1])
  })

  test('不跨项目：对话在甲，建单、停掉、补话都只能是甲的任务', async () => {
    const { store } = await ledger()
    const other = 'ws/demo-app'
    // 编号对不上任何对话时，账本不知道它属于哪个项目。
    ok(store, 0, [['role:cc', chatTask('t-1', 1, [1], 'entry', 'aa', other)]])
    entryTurn(store, 1)
    for (const [actor, via] of [
      ['role:cc', 'entry'],
      ['user', 'owner'],
    ] as const)
      expect(refused(store, 2, [[actor, chatTask('t-2', 1, [1], via, 'aa', other)]])).toContain(
        '另一个项目',
      )
    for (const [op, draft] of [
      ['stop', cancelled('t-1', [1, [1]], other)],
      ['attach', noted('t-1', 1, '补', [1, [1]], other)],
    ] as const)
      expect(
        refused(store, 2, [
          ['role:cc', draft],
          ['role:cc', route([{ op, msgs: [1], task: 't-1' }])],
        ]),
      ).toContain('只能动自己在这个对话里派出去的')
  })

  /** 第 1 轮派出 `t-1` 给 aa，第 2 轮 `cc` 又领走，手上是第 2 句。 */
  async function dispatched() {
    const { store } = await ledger()
    entryTurn(store, 1)
    ok(store, 2, [
      ['role:cc', chatTask('t-1', 1, [1], 'entry', 'aa')],
      ['role:cc', route([{ op: 'dispatch', msgs: [1], task: 't-1' }])],
    ])
    say(store, 3, 1, 2, 'cc')
    ok(store, 4, [['role:cc', claimed(1, 2, 2, 'cc', 60, true)]])
    return store
  }
  const act = (op: 'attach' | 'stop', msgs = [2], task = 't-1') =>
    ['role:cc', ended(1, 2, 'routed', { claim: 2, done: [{ op, msgs, task }] })] as const
  const note = (basis?: [number, number[]], task = 't-1') =>
    ['role:cc', noted(task, 1, '改成周五', basis)] as const

  test('补进和停掉：带依据、和结束一起写才收', async () => {
    const store = await dispatched()
    expect(refused(store, 5, [note([1, [2]])])).toContain('一起写')
    expect(refused(store, 5, [act('attach')])).toContain('对不上')
    expect(refused(store, 5, [note(), act('attach')])).toContain('依据哪几句')
    expect(refused(store, 5, [note([1, [1]]), act('attach')])).toContain('不在这一轮里')
    expect(refused(store, 5, [['user', cancelled('t-1', [1, [2]])], act('stop')])).toContain(
      '只有总入口写',
    )
    expect(refused(store, 5, [['role:cc', cancelled('t-1')], act('stop')])).toStartWith(
      'actor_mismatch',
    )
    ok(store, 5, [['role:cc', cancelled('t-1', [1, [2]])], act('stop')])
    expect(store.getTask('t-1')?.status).toBe('cancelled')
    rebuilt(store, [1])
  })

  test('旧轮次、旧领取里补的，不能算到新的一次里；同一次里真补了两次的照收', async () => {
    const add = (n: number) => ['role:cc', noted('t-1', n, '补', [1, [2]])] as const
    const one: ChatDone = { op: 'attach', msgs: [2], task: 't-1' }
    const end = (turnNo: number, claim: number, done: ChatDone[]) =>
      ['role:cc', ended(1, turnNo, 'routed', { claim, done })] as const
    const move = (from: number, to: number, role: string) =>
      [
        ['user', ended(1, from, 'moved')],
        ['user', sent(1, to, role, [2], { from: { turn_id: Q(from), why: 'moved' } })],
      ] as const
    const store = await dispatched()
    expect(
      refused(store, 5, [
        add(1),
        ...move(2, 3, 'bb'),
        ...move(3, 4, 'cc'),
        ['role:cc', claimed(1, 4, 4, 'cc', 60, true)],
        add(2),
        end(4, 4, [one, one]),
      ]),
    ).toContain('逐条对上')
    expect(
      refused(store, 5, [
        add(1),
        ['role:cc', claimed(1, 2, 4, 'cc', 60, true)],
        add(2),
        end(2, 4, [one, one]),
      ]),
    ).toContain('逐条对上')
    ok(store, 5, [add(1), add(2), end(2, 2, [one, one])])
    rebuilt(store, [1])
  })

  test('同一张任务上，报的先后要和做的一样；不同任务之间不管', async () => {
    const store = await dispatched()
    say(store, 5, 1, 2, 'cc')
    ok(store, 5, [['role:cc', claimed(1, 2, 3, 'cc', 60, true)]])
    const did = [
      ['role:cc', noted('t-1', 1, '补', [1, [2]])],
      ['role:cc', chatTask('t-2', 1, [3], 'entry', 'aa')],
      ['role:cc', cancelled('t-1', [1, [2]])],
    ] as const
    const add: ChatDone = { op: 'attach', msgs: [2], task: 't-1' }
    const stop: ChatDone = { op: 'stop', msgs: [2], task: 't-1' }
    const make: ChatDone = { op: 'dispatch', msgs: [3], task: 't-2' }
    const end = (...done: ChatDone[]) =>
      ['role:cc', ended(1, 2, 'routed', { claim: 3, done })] as const
    expect(refused(store, 6, [...did, end(stop, add, make)])).toContain('逐条对上')
    ok(store, 6, [...did, end(make, add, stop)])
    rebuilt(store, [1])
  })

  test('到期前到、到期后才写下的照样收；到期后到的不收', async () => {
    const store = await dispatched()
    const batch = (m: number) => {
      const add = noted('t-1', 1, '补', [1, [2]])
      const { basis } = add.payload as { basis: object }
      return [
        ['role:cc', { ...add, payload: { ...add.payload, basis: { ...basis, ...arrived(m) } } }],
        ['role:cc', withArrival(act('attach')[1], m)],
      ] as [string, EventInput][]
    }
    expect(refused(store, 61, batch(60))).toContain('此刻没有在回这个对话')
    ok(store, 61, batch(59))
    rebuilt(store, [1])
  })

  test('别人领了还能补，换了人就不能；到期以后也不能', async () => {
    const store = await dispatched()
    ok(store, 5, [['role:aa', roleClaimDraft('t-1', 'aa', 7, T0 + 3_600_000)]])
    expect(refused(store, 60, [note([1, [2]]), act('attach')])).toContain('此刻没有在回这个对话')
    const moved = {
      type: 'task.handed_off',
      task_id: 't-1',
      workspace: 'ws/demo',
      payload: {
        mode: 'release',
        from_claim_id: 'c-0000000000000007',
        previous_claim_id: 'c-0000000000000007',
        previous_claimant: 'role:aa',
        stop_confirmed_claim_id: 'c-0000000000000007',
        to_claim: null,
      },
    } as never
    ok(store, 6, [note([1, [2]]), act('attach')])
    say(store, 7, 1, 3, 'cc')
    ok(store, 8, [['role:cc', claimed(1, 3, 3, 'cc', 60, true)]])
    ok(store, 9, [['user', moved]])
    expect(
      refused(store, 10, [
        ['role:cc', cancelled('t-1', [1, [3]])],
        [
          'role:cc',
          ended(1, 3, 'routed', { claim: 3, done: [{ op: 'stop', msgs: [3], task: 't-1' }] }),
        ],
      ]),
    ).toContain('刚才变了')
  })

  test('使用者自己建的、别的总入口派的，都动不了', async () => {
    const store = await dispatched()
    ok(store, 5, [['user', chatTask('t-2', 1, [1], 'owner', 'aa')]])
    // 换过总入口：`bb` 在它自己的一轮里派的。
    say(store, 5, 1, 3, 'bb')
    ok(store, 5, [['role:bb', claimed(1, 3, 3, 'bb', 60, true)]])
    ok(store, 5, [
      ['role:bb', chatTask('t-3', 1, [3], 'entry', 'aa')],
      [
        'role:bb',
        ended(1, 3, 'routed', { claim: 3, done: [{ op: 'dispatch', msgs: [3], task: 't-3' }] }),
      ],
    ])
    for (const t of ['t-2', 't-3'])
      expect(refused(store, 6, [note([1, [2]], t), act('attach', [2], t)])).toContain(
        '只能动自己在这个对话里派出去的',
      )
  })
})

test('bot 自己起的：任务先写，依据这一轮每一句', async () => {
  const { store } = await ledger()
  say(store, 0, 1, 1, 'aa')
  say(store, 0, 1, 1, 'aa')
  ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
  const start = (msgs: number[]) =>
    [
      ['role:aa', chatTask('t-1', 1, msgs, 'self', 'aa')],
      ['role:aa', ended(1, 1, 'started', { claim: 1, done: [{ op: 'start', msgs, task: 't-1' }] })],
    ] as const
  expect(refused(store, 2, start([1]))).toContain('每一句')
  // 建单和结束必须同一批：先单独建好，以后再拿来报，不收。
  expect(refused(store, 2, start([1, 2]).slice(0, 1))).toContain('逐条对上')
  ok(store, 2, start([1, 2]))
  rebuilt(store, [1])
})

test('伪造的写入逐种被拒，账本和投影都不变', async () => {
  const { store } = await ledger()
  const key = keyOf(0xabc)
  ok(store, 0, [['user', sent(1, 1, 'aa', [1], { key })]], [text(1, 1)])
  say(store, 0, 2, 2, 'bb')
  const wake_plan = { role: 'bb', pickup_minutes: 5 }
  const cases: [string, string, Parameters<typeof refused>[2], Parameters<typeof refused>[3]?][] = [
    ['角色替使用者说话', 'actor_mismatch', [['role:aa', sent(1, 1, 'aa', [2])]], [text(1, 2)]],
    ['中枢替使用者说话', 'actor_mismatch', [['hub', sent(1, 1, 'aa', [2])]], [text(1, 2)]],
    ['跳号', '接着编号', [['user', sent(1, 1, 'aa', [3])]], [text(1, 3)]],
    ['改写说过的', '接着编号', [['user', sent(1, 1, 'aa', [1])]], [text(1, 1)]],
    ['新对话不从 1 开始', '接着编号', [['user', sent(3, 3, 'aa', [2])]], [text(3, 2)]],
    ['夹带没挂着的旧话', '全带上', [['user', sent(1, 1, 'aa', [1, 2])]], [text(1, 2)]],
    ['转一句还没有的', '转的话', [['user', sent(1, 1, 'aa', [2], { refs: [2] })]], [text(1, 2)]],
    ['叫醒别人', '收件的 bot', [['user', sent(1, 1, 'aa', [2], { wake_plan })]], [text(1, 2)]],
    ['重复送达', '已经用过', [['user', sent(1, 1, 'aa', [2], { key })]], [text(1, 2)]],
    ['占用别的对话的轮次', '另起一轮', [['user', sent(3, 2, 'bb', [1])]], [text(3, 1)]],
    [
      '写到另一个项目',
      '另一个项目',
      [['user', sent(1, 1, 'aa', [2], {}, 'ws/demo-app')]],
      [text(1, 2)],
    ],
    ['没带正文', '都要带正文', [['user', sent(1, 1, 'aa', [2])]]],
    ['多带一份正文', '对不上', [['user', sent(1, 1, 'aa', [2])]], [text(1, 2), text(1, 3)]],
    ['同一句两份正文', '只能带一份', [['user', sent(1, 1, 'aa', [2])]], [text(1, 2), text(1, 2)]],
    ['替别人领', 'actor_mismatch', [['role:bb', claimed(1, 1, 1, 'aa', 10)]]],
    ['领别人的一轮', '不在等这个角色', [['role:bb', claimed(1, 1, 1, 'bb', 10)]]],
    ['拿错对话', '不在等这个角色', [['role:aa', claimed(2, 1, 1, 'aa', 10)]]],
    ['领取一开始就到期', '领取之后', [['role:aa', claimed(1, 1, 1, 'aa', 1)]]],
    [
      '没领就回',
      'claim_inactive',
      [['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 2 })]],
      [text(1, 2)],
    ],
    ['没有的对话', 'not_found', [['role:aa', claimed(9, 1, 1, 'aa', 10)]]],
    ['bot 停止等待', 'actor_mismatch', [['role:aa', ended(1, 1, 'stopped')]]],
    ['使用者写到期', 'actor_mismatch', [['user', ended(1, 1, 'expired')]]],
    ['bot 删对话', 'actor_mismatch', [['role:aa', deleted(1)]]],
    ['中枢删对话', 'actor_mismatch', [['hub', deleted(1)]]],
  ]
  for (const [name, why, batch, texts] of cases)
    expect([name, refused(store, 1, batch, texts)]).toEqual([name, expect.stringContaining(why)])
  // 正向对照：同样写法，写对了就收。
  ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
  for (const [name, why, draft] of [
    ['别人来回', 'actor_mismatch', ['role:bb', ended(1, 1, 'replied', { claim: 1, reply: 2 })]],
    ['领取编号不对', 'claim_inactive', ['role:aa', ended(1, 1, 'replied', { claim: 2, reply: 2 })]],
    ['跳号', '接着编号', ['role:aa', ended(1, 1, 'replied', { claim: 1, reply: 3 })]],
  ] as const)
    expect([name, refused(store, 2, [draft], [text(1, 2), text(1, 3)])]).toEqual([
      name,
      expect.stringContaining(why),
    ])
  // 用过的领取编号不能再用。
  ok(store, 2, [['role:aa', claimed(1, 1, 2, 'aa', 20)]])
  expect(refused(store, 3, [['role:aa', claimed(1, 1, 1, 'aa', 20)]])).toContain('用过了')
})

test('重发号按同一批认：同一毫秒里又送来一次也不收，同一批里的几条能共用', async () => {
  const { store } = await ledger()
  const key = keyOf(0xabd)
  ok(store, 0, [['user', sent(1, 1, 'aa', [1], { key })]], [text(1, 1)])
  expect(refused(store, 0, [['user', sent(1, 1, 'aa', [2], { key })]], [text(1, 2)])).toContain(
    '已经用过',
  )
  ok(
    store,
    0,
    [
      ['user', sent(1, 1, 'aa', [2], { key: keyOf(0xabe) })],
      ['user', sent(1, 2, 'bb', [3], { key: keyOf(0xabe) })],
    ],
    [text(1, 2), text(1, 3)],
  )
  rebuilt(store, [1])
})

test('重放完再查一遍：账本里有改发、转成任务却没重新排的，重建失败，原来的投影留着', async () => {
  for (const [how, done] of [
    ['moved', undefined],
    ['tasked', [{ op: 'task', msgs: [1], task: 't-1' }]],
  ] as const) {
    const { store, path } = await ledger()
    say(store, 0, 1, 1, 'aa')
    say(store, 0, 1, 1, 'aa')
    const db = await openDatabase(path)
    const insert = (type: string, task_id: string | null, payload: object) =>
      db
        .prepare(
          'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          new Date(T0 + 60_000).toISOString(),
          type,
          'ws/demo',
          task_id,
          'user',
          JSON.stringify(payload),
        )
    if (how === 'tasked')
      insert(
        'task.created',
        't-1',
        chatTask('t-1', 1, [1], 'owner', 'bb').payload as unknown as object,
      )
    insert(
      'chat.ended',
      null,
      ended(1, 1, how, done === undefined ? {} : { done: done as unknown as ChatDone[] })
        .payload as unknown as object,
    )
    db.close()
    const before = store.snapshot()
    const r = store.rebuild()
    expect([how, r.ok ? '' : r.error.code]).toEqual([how, 'ledger_inconsistent'])
    expect(store.snapshot()).toEqual(before)
  }
})

test('重放时再核：账本里混进一条越权的领取，重建失败，原来的投影留着', async () => {
  const { store, path } = await ledger()
  say(store, 0, 1, 1, 'aa')
  const bad = claimed(1, 1, 1, 'aa', 10)
  const db = await openDatabase(path)
  db.prepare(
    'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, NULL, ?, ?)',
  ).run(
    new Date(T0 + 60_000).toISOString(),
    bad.type,
    'ws/demo',
    'role:bb',
    JSON.stringify(bad.payload),
  )
  db.close()
  const before = store.snapshot()
  expect(store.rebuild().ok).toBe(false)
  expect(store.snapshot()).toEqual(before)
})

test('一轮最多二十句，并进来的也算', async () => {
  const { store } = await ledger()
  for (let i = 0; i < 20; i++) say(store, 0, 1, 1, 'aa')
  expect(refused(store, 1, [['user', sent(1, 1, 'aa', [21])]], [text(1, 21)])).toContain('20 句')
  ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
  expect(refused(store, 1, [['user', sent(1, 2, 'aa', [21])]], [text(1, 21)])).toContain('20 句')
})

describe('正文', () => {
  test('事件里没有正文；密钥、空的、太长的不收，说明里不带原文', async () => {
    const { store } = await ledger()
    const secret = ['ghp', 'A1b2'.repeat(9)].join('_')
    const write = (words: string) =>
      refused(store, 0, [['user', sent(1, 1, 'aa', [1])]], [text(1, 1, words)])
    const why = write(`用这个 ${secret}`)
    expect(why).toStartWith('secret_detected')
    expect(why).not.toContain(secret)
    expect(write(' ')).toStartWith('invalid_event')
    expect(write('长'.repeat(20_001))).not.toContain('长长')
    ok(store, 0, [['user', sent(1, 1, 'aa', [1])]], [text(1, 1, '只在正文里')])
    expect(JSON.stringify([store.chats.events(H(1)), store.snapshot()])).not.toContain('只在正文里')
  })

  test('存的是校验以后的话：两头的空白不算字数，也不存', async () => {
    const { store } = await ledger()
    ok(store, 0, [['user', sent(1, 1, 'aa', [1])]], [text(1, 1, `${' '.repeat(2500)}好\n`)])
    expect(store.chats.texts(H(1))[0]?.text).toBe('好')
  })

  test('从这个对话起的任务：按先后给，别的对话的不算，删掉以后是空的', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    say(store, 0, 2, 2, 'bb')
    for (const c of [1, 2]) ok(store, 1, [['user', ended(c, c, 'stopped')]])
    ok(store, 2, [['user', chatTask('t-2', 1, [1], 'owner', 'aa')]])
    ok(store, 2, [['user', chatTask('t-3', 2, [1], 'owner', 'aa')]])
    ok(store, 2, [['user', chatTask('t-1', 1, [1], 'owner', 'aa')]])
    const of = (c: number) => store.chats.tasks(H(c)).map((e) => [e.type, e.task_id])
    expect(of(1)).toEqual([
      ['task.created', 't-2'],
      ['task.created', 't-1'],
    ])
    ok(store, 3, [['user', deleted(1)]])
    expect([of(1), of(2)]).toEqual([[], [['task.created', 't-3']]])
  })

  /** 目录里哪些文件还找得到这段原文。 */
  const filesWith = (dir: string, words: string) =>
    readdirSync(dir).filter((f) => readFileSync(join(dir, f)).includes(Buffer.from(words)))

  test('删的时候别的连接正占着：照样删成、马上返回、通知照发；记着没清完，放开以后再试就没了', async () => {
    const { store, dir, path } = await ledger()
    const mark = '占着也要删'
    ok(store, 0, [['user', sent(1, 1, 'aa', [1])]], [text(1, 1, mark)])
    const other = await openDatabase(path)
    other.exec('BEGIN')
    other.prepare('SELECT COUNT(*) FROM events').get()
    const heard: string[] = []
    store.subscribe((e) => heard.push(e.type))
    const from = performance.now()
    ok(store, 1, [['user', deleted(1)]])
    expect(store.chats.retryCleanup()).toBe(false)
    expect(performance.now() - from).toBeLessThan(1500)
    expect([heard, store.chats.texts(H(1)), store.chats.pendingCleanup()]).toEqual([
      ['chat.deleted'],
      [],
      true,
    ])
    expect(filesWith(dir, mark).length).toBeGreaterThan(0)
    other.exec('ROLLBACK')
    // 只有删对话的那一批才当场清；别的写入不碰，不会每次都跟着等。
    say(store, 2, 2, 2, 'aa')
    expect(store.chats.pendingCleanup()).toBe(true)
    expect([store.chats.retryCleanup(), store.chats.pendingCleanup()]).toEqual([true, false])
    expect(filesWith(dir, mark)).toEqual([])
    expect(store.chats.retryCleanup()).toBe(true)
    other.close()
  }, 20_000)

  test('删到一半退出、清理报错：没提交的原样都在；提交了的再打开就清干净；报错不算删除失败', async () => {
    const mark = '中途退出也要删'
    for (const point of ['commit', 'clean', 'error']) {
      const { store, dir, path } = await ledger()
      ok(store, 0, [['user', sent(1, 1, 'aa', [1])]], [text(1, 1, mark)])
      const before = [store.seq(), store.snapshot(), store.chats.texts(H(1))]
      store.close()
      const child = Bun.spawn([process.execPath, join(import.meta.dir, 'chat-delete-crash.ts')], {
        env: { ...process.env, LEDGER: path, POINT: point, CHAT: H(1), WORDS: mark },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      await child.exited
      const said = [
        await new Response(child.stdout).text(),
        await new Response(child.stderr).text(),
      ]
      if (point === 'error') {
        expect(said).toEqual([
          JSON.stringify({
            ok: true,
            heard: ['chat.deleted'],
            first: [true, true],
            again: [false, true, true],
            fixed: [true, false, false],
          }),
          '',
        ])
        continue
      }
      expect([point, child.signalCode, ...said]).toEqual([point, 'SIGKILL', '', ''])
      const left = filesWith(dir, mark)
      expect(left.length).toBeGreaterThan(0)
      const again = await openLedger(path, { now: () => T0 })
      cleanups.push(() => again.close())
      if (point === 'commit')
        expect([again.seq(), again.snapshot(), again.chats.texts(H(1))]).toEqual(before)
      else
        expect([
          filesWith(dir, mark),
          again.chats.texts(H(1)),
          again.chats.pendingCleanup(),
        ]).toEqual([[], [], false])
    }
  }, 30_000)

  test('删对话：正文、轮次都没了，别的对话不动；库文件、预写日志、之后的备份里按原文找不到', async () => {
    const { store, dir, path } = await ledger()
    const mark = '这句要真的没了'
    const words = (c: number, n: number) =>
      `${c === 1 ? mark : '留着的'}${n}${'字'.repeat((n * 137) % 900)}`
    for (let n = 1; n <= 120; n++)
      for (const c of [1, 2]) {
        ok(store, n, [['user', sent(c, c * 1000 + n, 'aa', [n])]], [text(c, n, words(c, n))])
        ok(store, n, [['user', ended(c, c * 1000 + n, 'stopped')]])
      }
    const found = (words: string) =>
      readdirSync(dir).filter((f) => readFileSync(join(dir, f)).includes(Buffer.from(words)))
    // 正向对照：删之前真的找得到，说明找法没错。
    expect(found(mark).length).toBeGreaterThan(0)
    const kept = store.chats.texts(H(2))
    ok(store, 200, [['user', deleted(1)]])
    expect(found(mark)).toEqual([])
    store.backupTo(join(dir, 'after.db'))
    copyFileSync(path, join(dir, 'copy.db'))
    expect(found(mark)).toEqual([])
    expect([store.chats.texts(H(1)), store.chats.turns({ chat_id: H(1) })]).toEqual([[], []])
    expect(store.chats.texts(H(2))).toEqual(kept)
    expect(kept).toHaveLength(120)
    rebuilt(store, [1, 2])
    expect(found(mark)).toEqual([])
    expect(store.chats.texts(H(1))).toEqual([])
    // 删了的对话不再收任何东西，包括再删一次。
    for (const draft of [sent(1, 1, 'aa', [121]), deleted(1)])
      expect(
        refused(store, 201, [['user', draft]], draft.type === 'chat.sent' ? [text(1, 121)] : []),
      ).toStartWith('not_found')
  }, 20_000)

  test('页拆过、合过很多次也不留：几个对话交错着写，长短不一，中间还删过别的', async () => {
    const { dir } = await ledger()
    for (let seed = 0; seed < 24; seed++) {
      const path = join(dir, `mixed-${seed}.db`)
      const db = await openDatabase(path)
      db.exec('PRAGMA journal_mode = WAL')
      // 两万多次提交，每次都等落盘在云端要半分钟；这里看的是文件里写了什么，和落没落盘无关。
      db.exec('PRAGMA synchronous = OFF')
      db.exec('PRAGMA secure_delete = ON')
      db.exec(CHAT_DDL.slice(CHAT_DDL.indexOf('CREATE TABLE IF NOT EXISTS chat_texts')))
      db.exec('CREATE TABLE other (n INTEGER PRIMARY KEY, words TEXT)')
      const texts = createChatTexts(db, () => false)
      let a = seed * 7919 + 1
      const rnd = () => {
        a = (a * 1103515245 + 12345) & 0x7fffffff
        return a / 0x7fffffff
      }
      const commit = (type: string, payload: object, words: ChatTextInput[] = []) => {
        const events = [{ type, payload, actor: 'user', ts: '' }] as unknown as LedgerEvent[]
        db.transaction(() => expect(texts.write(events, words)).toBeNull())
        texts.committed(events)
        expect(texts.retry()).toBe(true)
      }
      const next: number[] = []
      for (let i = 0; i < 900; i++) {
        const c = Math.floor(rnd() * 20)
        const n = (next[c] ?? 0) + 1
        next[c] = n
        const long = rnd() < 0.5 ? 60 : rnd() < 0.8 ? 900 : 1900
        commit('chat.sent', { chat_id: H(c), msgs: [n], to: 'aa' }, [
          text(c, n, `对话${c}的话`.repeat(1 + Math.floor((rnd() * long) / 6))),
        ])
        db.prepare('INSERT INTO other (words) VALUES (?)').run('x'.repeat(rnd() * 3000))
        const gone = Math.floor(rnd() * 20)
        if (rnd() < 0.01 && gone !== 3) commit('chat.deleted', { chat_id: H(gone) })
      }
      const has = () =>
        ['', '-wal'].some((f) => readFileSync(path + f).includes(Buffer.from('对话3的话')))
      expect(has()).toBe(true)
      commit('chat.deleted', { chat_id: H(3) })
      expect([seed, has()]).toEqual([seed, false])
      // 清日志时等得短，平时写账本等别人的时间不变。
      expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })
      db.close()
    }
  }, 30_000)

  test('同一批里后面的写不进，正文也不删', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    expect(
      refused(store, 1, [
        ['user', deleted(1)],
        ['user', deleted(2)],
      ]),
    ).toStartWith('not_found')
    expect(store.chats.texts(H(1))).toHaveLength(1)
  })

  test('删对话不影响已经起的任务：要求和依据都还在', async () => {
    const { store } = await ledger()
    say(store, 0, 1, 1, 'aa')
    ok(store, 1, [['role:aa', claimed(1, 1, 1, 'aa', 10)]])
    ok(store, 2, [
      ['role:aa', chatTask('t-1', 1, [1], 'self', 'aa')],
      [
        'role:aa',
        ended(1, 1, 'started', { claim: 1, done: [{ op: 'start', msgs: [1], task: 't-1' }] }),
      ],
    ])
    const before = store.getTask('t-1')
    ok(store, 3, [['user', deleted(1)]])
    expect(store.getTask('t-1')).toEqual(before)
    rebuilt(store, [1])
  })
})

test('事件流：没有绑定角色的会话读不到对话的任何事件，补发和实时都一样；使用者读得到，也没有正文', async () => {
  const e = await deliveryEnv({ roles: true })
  cleanups.push(() => void e.cleanup())
  const put = (last: string) => {
    const n = e.store.chats.nextNo(H(1))
    must(
      e.store.append(sent(1, 1, 'aa', [n], {}, DELIVERY_WS), {
        actor: 'user',
        texts: [text(1, n, '只在正文里')],
      }),
    )
    must(e.store.append(createdDraft(last, { ws: DELIVERY_WS }), { actor: 'user' }))
  }
  const open = async (actor: string) =>
    sseReader(
      await e.app.request('/v1/events?after=0', {
        headers: { Authorization: `Bearer ${testToken}`, 'X-Raindown-Actor': actor },
      }),
    )
  put('t-early')
  const streams = [await open('claude'), await open('user')]
  try {
    const seen = ['', '']
    for (const last of ['t-early', 't-late']) {
      if (last === 't-late') put(last)
      for (const [i, s] of streams.entries())
        while (!seen[i]?.includes(`"task_id":"${last}"`)) seen[i] += `${await s.next()}\n`
    }
    expect(seen.map((x) => x.includes(H(1)) || x.includes('chat.'))).toEqual([false, true])
    expect(seen.join('')).not.toContain('只在正文里')
  } finally {
    for (const s of streams) await s.cancel()
  }
})

test('旧版账本升级：对话的表是空的，旧事件和旧投影一行不变；重建也一样', async () => {
  for (const from of ['claims-v2', 'suggestions-v1']) {
    const { dir } = await ledger()
    const path = join(dir, 'old.db')
    copyFileSync(join(import.meta.dir, 'fixtures', from, 'ledger.db'), path)
    type Row = Record<string, unknown>
    const raw = async () => {
      const db = await openDatabase(path)
      try {
        const all = (sql: string) => db.prepare(sql).all() as Row[]
        const has = new Set(
          all("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name),
        )
        return Object.fromEntries(
          ['events', ...PROJECTION_TABLES, 'chat_texts']
            .filter((t) => has.has(t))
            .map((t) => [t, all(`SELECT * FROM ${t} ORDER BY 1`)]),
        )
      } finally {
        db.close()
      }
    }
    const before = await raw()
    expect([from, before.events?.length, before.chat_turns]).toEqual([
      from,
      expect.any(Number),
      undefined,
    ])
    const same = async () => {
      const after = await raw()
      expect([after.chat_turns, after.chat_texts]).toEqual([[], []])
      for (const [table, rows] of Object.entries(before)) {
        // 只比两版都有的列。
        const cut = (r: Row, like: Row) =>
          Object.fromEntries(Object.entries(r).filter(([k]) => k in like))
        const now = after[table] ?? []
        const kept = now.slice(0, rows.length)
        expect(kept.map((r, i) => cut(r, rows[i] ?? {}))).toEqual(
          rows.map((r, i) => cut(r, kept[i] ?? {})),
        )
        if (table !== 'events') expect([table, now.length]).toEqual([table, rows.length])
      }
    }
    const store = await openLedger(path, { now: () => T0 })
    await same()
    must(store.rebuild())
    await same()
    store.close()
  }
})
