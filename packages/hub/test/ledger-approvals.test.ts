import { afterEach, describe, expect, test } from 'bun:test'
import type { EventInput, LedgerStore } from '../src/index.ts'
import { answeredSinceClaim, approvalsOf, unreadNotes } from '../src/ledger/approvals.ts'
import {
  A,
  approvalAsked,
  approvalClosed,
  at,
  cancelled,
  decided,
  handedIn,
  N,
  noted,
  ok,
  put,
  refused,
} from './chat-ledger-fixtures.ts'
import {
  askDraft,
  failDraft,
  reassignDraft,
  reclaimDraft,
  resumedDraft,
  returnDraft,
  stateOf,
  stuckDraft,
} from './connect-ledger-fixtures.ts'
import { ensureRunsOf, STEPS } from './flow-ledger-fixtures.ts'
import { claimIdOf, deliveryDrafts, must, tempLedger } from './ledger-helpers.ts'
import { createdDraft, releaseDraft, roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'

/** 点头和补话的账本（add-conversation 2.3、D11、D13；task-ledger 增量规格）。 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})
const T = 't-1'
const HOUR = 3_600_000
async function ledger() {
  const l = await tempLedger({ now: () => T0 })
  cleanups.push(l.cleanup)
  return l.store
}
/** `aa` 用第 1 个领取做着 `t-1`。 */
async function running(over: { readonly?: true } = {}) {
  const store = await ledger()
  const draft = createdDraft(T, { assignee: 'aa' })
  ok(store, 0, [['user', { ...draft, payload: { ...draft.payload, ...over } } as typeof draft]])
  ok(store, 0, [['role:aa', roleClaimDraft(T, 'aa', 1, T0 + HOUR)]])
  return store
}
const reclaimed = (from: number, to: number, role = 'aa') =>
  [`role:${role}`, reclaimDraft(T, from, to, 600, {}, role)] as const
/** 问第 `n` 件、使用者答、`aa` 用下一个领取接着做；返回新领取的号。 */
const settle = (store: LedgerStore, m: number, n: number, claim: number, d?: 'declined') => {
  ok(store, m, [['role:aa', approvalAsked(T, n)]])
  ok(store, m + 1, [['user', decided(T, n, d)]])
  ok(store, m + 2, [reclaimed(claim, claim + 1)])
  return claim + 1
}
const states = (store: LedgerStore) =>
  approvalsOf(store.taskEvents(T)).map((a) => [
    a.approval_id,
    a.state,
    ...(a.state === 'void' ? [a.why] : []),
  ])
const rebuilt = (store: LedgerStore) => {
  const before = store.snapshot()
  must(store.rebuild())
  expect(store.snapshot()).toEqual(before)
}
const checked = (n: number) =>
  [
    'hub',
    deliveryDrafts(T, { submission: `s-${n.toString(16).padStart(16, '0')}` })['task.checked'],
  ] as const

describe('点头', () => {
  test('等点头时停计时；只有使用者对这一件的决定能解除；答完等它来取', async () => {
    const store = await running()
    ok(store, 1, [['role:aa', approvalAsked(T, 1)]])
    expect(stateOf(store, T)).toMatchObject({ status: 'blocked', claim: claimIdOf(1) })
    expect(stateOf(store, T).paused).not.toBeNull()
    // 是哪一件不在任务视图里，只从事件算。
    expect(JSON.stringify(store.snapshot().tasks)).not.toContain(A(1))
    const d = deliveryDrafts(T)
    for (const [name, why, batch] of [
      ['接着做', 'actor_mismatch', [['role:aa', resumedDraft(T)]]],
      [
        '接着做并交',
        'actor_mismatch',
        [
          ['role:aa', resumedDraft(T)],
          ['role:aa', handedIn(T, 1, 1)],
        ],
      ],
      [
        '普通答复',
        '那张卡片',
        [
          ['user', d['task.replied']],
          ['user', d['task.unblocked']],
        ],
      ],
      ['带回复编号', '那张卡片', [['user', d['task.unblocked']]]],
      ['不带编号', '那张卡片', [['user', decided(T, 1, 'agreed', { approval: undefined })]]],
      ['两种一起', '不能同时', [['user', decided(T, 1, 'agreed', { reply_id: 'r-1' })]]],
      ['换一件', '不是这一件', [['user', decided(T, 2)]]],
      ['角色来点', 'actor_mismatch', [['role:aa', decided(T, 1)]]],
      ['总入口来点', 'actor_mismatch', [['role:cc', decided(T, 1)]]],
      ['中枢来点', 'actor_mismatch', [['hub', decided(T, 1)]]],
      ['再问一件', 'invalid_transition', [['role:aa', approvalAsked(T, 2)]]],
    ] as [string, string, Parameters<typeof refused>[2]][])
      expect([name, refused(store, 2, batch)]).toEqual([name, expect.stringContaining(why)])
    ok(store, 3, [['user', decided(T, 1)]])
    expect(states(store)).toEqual([[A(1), 'agreed']])
    expect(stateOf(store, T)).toMatchObject({ status: 'running' })
    expect(stateOf(store, T).await_seq).not.toBeNull()
    expect(refused(store, 4, [['user', decided(T, 1, 'declined')]])).toStartWith(
      'invalid_transition',
    )
    rebuilt(store)
  })

  test('没在等点头的任务，用决定解除不了', async () => {
    const store = await running()
    ok(store, 1, [['role:aa', askDraft(T)]])
    expect(refused(store, 2, [['user', decided(T, 1)]])).toContain('那张卡片')
  })

  test('答完到重新领之前，旧领取只能报失败', async () => {
    const store = await running()
    ok(store, 1, [['role:aa', approvalAsked(T, 1)]])
    ok(store, 2, [['user', decided(T, 1)]])
    expect(answeredSinceClaim(store.taskEvents(T))).toBe(true)
    for (const draft of [handedIn(T, 1, 1), askDraft(T), stuckDraft(T), approvalAsked(T, 2)])
      expect(refused(store, 3, [['role:aa', draft]])).toContain('重新领取')
    ok(store, 3, [['role:aa', failDraft(T)]])
    expect(states(store)).toEqual([[A(1), 'void', 'failed']])
  })

  test('报失败：等点头时持有人能直接报；提问和普通卡住照旧不行', async () => {
    const store = await running()
    ok(store, 1, [['role:aa', approvalAsked(T, 1)]])
    expect(refused(store, 2, [['role:bb', failDraft(T)]])).toStartWith('actor_mismatch')
    ok(store, 2, [['role:aa', failDraft(T)]])
    expect(states(store)).toEqual([[A(1), 'void', 'failed']])
    rebuilt(store)
    for (const draft of [askDraft(T), stuckDraft(T)]) {
      const s = await running()
      ok(s, 1, [['role:aa', draft]])
      expect(refused(s, 2, [['role:aa', failDraft(T)]])).toContain('等点头时')
    }
  })

  test('重发号按任务和角色认，换了会话也是同一次；点头编号不重复', async () => {
    const store = await running()
    const claim = settle(store, 1, 1, 1)
    expect(refused(store, 5, [['role:aa', approvalAsked(T, 2, 1001)]])).toContain('已经问过')
    expect(refused(store, 5, [['role:aa', approvalAsked(T, 1, 1002)]])).toContain('用过了')
    ok(store, 5, [
      ['user', reassignDraft(T, 9, 600, { role: 'bb', from: { n: claim, role: 'aa' } })],
    ])
    ok(store, 6, [['role:bb', approvalAsked(T, 2, 1001)]])
    expect(states(store)).toEqual([
      [A(1), 'void', 'handed_off'],
      [A(2), 'waiting'],
    ])
  })

  test('没用完的最多五件；拒绝的不占；用掉以后又能问', async () => {
    const store = await running()
    let claim = settle(store, 1, 1, 1, 'declined')
    for (let n = 2; n <= 6; n++) claim = settle(store, n * 5, n, claim)
    expect(refused(store, 40, [['role:aa', approvalAsked(T, 7)]])).toContain('最多 5 件')
    const did = [2, 3, 4, 5, 6].map((n) => ({ approval_id: A(n) }))
    expect(
      refused(store, 41, [['role:aa', handedIn(T, claim, 1, { did: [{ approval_id: A(9) }] })]]),
    ).toContain('没有这个点头编号')
    ok(store, 41, [['role:aa', handedIn(T, claim, 1, { did })], checked(1)])
    expect(states(store).map(([, s]) => s)).toEqual(['declined', ...did.map(() => 'used')])
    rebuilt(store)
  })

  test('只读任务、使用者自己做的，不能申请', async () => {
    const store = await running({ readonly: true })
    expect(refused(store, 1, [['role:aa', approvalAsked(T, 1)]])).toContain('只读')
    const own = await ledger()
    ok(own, 0, [['user', createdDraft(T)]])
    ok(own, 0, [['user', deliveryDrafts(T)['task.claimed']]])
    expect(refused(own, 1, [['user', approvalAsked(T, 1)]])).toContain('只有 bot')
  })

  test.each([
    ['又补了话', 'note', (s: LedgerStore) => ok(s, 9, [['user', noted(T, 1)]])],
    [
      '换人',
      'handed_off',
      (s: LedgerStore) =>
        ok(s, 9, [['user', reassignDraft(T, 9, 600, { role: 'bb', from: { n: 2, role: 'aa' } })]]),
    ],
    ['放回', 'released', (s: LedgerStore) => ok(s, 9, [['user', releaseDraft(T, 'aa', 2)]])],
    ['取消', 'cancelled', (s: LedgerStore) => ok(s, 9, [['user', cancelled(T)]])],
    ['失败', 'failed', (s: LedgerStore) => ok(s, 9, [['role:aa', failDraft(T)]])],
    ['断开', 'disconnected', (s: LedgerStore) => ok(s, 9, [['hub', approvalClosed(T, 1)]])],
    [
      '退回',
      'returned',
      (s: LedgerStore) => {
        ok(s, 9, [['role:aa', handedIn(T, 2, 1)], checked(1)])
        ok(s, 10, [['user', returnDraft(T, 1)]])
      },
    ],
  ] as const)('同意以后%s，永久不算', async (_name, why, act) => {
    const store = await running()
    settle(store, 1, 1, 1)
    expect(states(store)).toEqual([[A(1), 'agreed']])
    act(store)
    expect(states(store)).toEqual([[A(1), 'void', why]])
    rebuilt(store)
  })

  test('转一圈又回到它手上，也不恢复；换会话接手不影响', async () => {
    const store = await running()
    settle(store, 1, 1, 1)
    ok(store, 5, [reclaimed(2, 3)])
    expect(states(store)).toEqual([[A(1), 'agreed']])
    ok(store, 6, [['user', reassignDraft(T, 4, 600, { role: 'bb', from: { n: 3, role: 'aa' } })]])
    ok(store, 7, [['user', reassignDraft(T, 5, 600, { role: 'aa', from: { n: 4, role: 'bb' } })]])
    expect(states(store)).toEqual([[A(1), 'void', 'handed_off']])
  })

  test('断开时关掉：只能中枢写，只能关在等的和同意了没用的；关了再点没有用', async () => {
    const store = await running()
    const claim = settle(store, 1, 1, 1, 'declined')
    ok(store, 5, [['role:aa', approvalAsked(T, 2)]])
    expect(refused(store, 6, [['user', approvalClosed(T, 2)]])).toStartWith('actor_mismatch')
    expect(refused(store, 6, [['role:aa', approvalClosed(T, 2)]])).toStartWith('actor_mismatch')
    expect(refused(store, 6, [['hub', approvalClosed(T, 1, 2)]])).toContain('只能关')
    expect(refused(store, 6, [['hub', approvalClosed(T, 3)]])).toContain('只能关')
    ok(store, 6, [['hub', approvalClosed(T, 2)]])
    expect(refused(store, 7, [['hub', approvalClosed(T, 2)]])).toContain('只能关')
    expect(refused(store, 7, [['user', decided(T, 2)]])).toContain('已经关了')
    // 没有在等的了，换会话也领不走，只能换人或停。
    expect(refused(store, 7, [reclaimed(claim, 8)])).toContain('等点头时')
    ok(store, 8, [['user', cancelled(T)]])
    rebuilt(store)
  })

  test('交了还在等看时断开：没用的关掉，用掉的不动', async () => {
    const store = await running()
    let claim = settle(store, 1, 1, 1)
    claim = settle(store, 5, 2, claim)
    ok(store, 9, [['role:aa', handedIn(T, claim, 1, { did: [{ approval_id: A(1) }] })], checked(1)])
    expect(stateOf(store, T).status).toBe('verifying')
    expect(refused(store, 10, [['hub', approvalClosed(T, 1)]])).toContain('只能关')
    ok(store, 10, [['hub', approvalClosed(T, 2)]])
    expect(states(store)).toEqual([
      [A(1), 'used'],
      [A(2), 'void', 'disconnected'],
    ])
    rebuilt(store)
  })
})

describe('等点头时换会话领取', () => {
  test('等点头能换：仍在等，新领取一开始就停着计时，申请和编号不变，旧领取失效', async () => {
    const store = await running()
    ok(store, 1, [['role:aa', approvalAsked(T, 1)]])
    ok(store, 2, [reclaimed(1, 2)])
    const now = stateOf(store, T)
    expect(now).toMatchObject({ status: 'blocked', claim: claimIdOf(2) })
    expect(now.paused).toBe(new Date(T0 + 120_000).toISOString())
    expect(states(store)).toEqual([[A(1), 'waiting']])
    rebuilt(store)
    expect(refused(store, 3, [reclaimed(1, 3)])).toContain('当前的有效领取')
    // 答完等它来取，仍停着计时；重新领了才接着算。
    ok(store, 32, [['user', decided(T, 1)]])
    expect(stateOf(store, T)).toMatchObject({ status: 'running', paused: now.paused })
    expect(refused(store, 33, [['role:aa', handedIn(T, 1, 1)]])).not.toBe('')
    ok(store, 33, [reclaimed(2, 3)])
    expect(stateOf(store, T).paused).toBeNull()
    ok(store, 34, [['role:aa', handedIn(T, 3, 1, { did: [{ approval_id: A(1) }] })], checked(1)])
    rebuilt(store)
  })

  test.each([
    ['提问', askDraft],
    ['普通卡住', stuckDraft],
  ] as const)('%s的不能换', async (_name, draft) => {
    const store = await running()
    ok(store, 1, [['role:aa', draft(T)]])
    expect(refused(store, 2, [reclaimed(1, 2)])).toContain('等点头时')
  })

  test('别的角色不能换', async () => {
    const store = await running()
    ok(store, 1, [['role:aa', approvalAsked(T, 1)]])
    expect(refused(store, 2, [reclaimed(1, 2, 'bb')])).not.toBe('')
  })
})

describe('补话', () => {
  test('待领、在做、等回答、等点头都能补；交了、结束了不收', async () => {
    const store = await ledger()
    ok(store, 0, [['user', createdDraft(T, { assignee: 'aa' })]])
    ok(store, 1, [['user', noted(T, 1)]])
    ok(store, 2, [['role:aa', roleClaimDraft(T, 'aa', 1, T0 + HOUR)]])
    ok(store, 3, [['user', noted(T, 2)]])
    ok(store, 4, [['role:aa', approvalAsked(T, 1)]])
    ok(store, 5, [['user', noted(T, 3)]])
    // 等点头时补话，不影响这一件还在等。
    expect(states(store)).toEqual([[A(1), 'waiting']])
    ok(store, 6, [['user', decided(T, 1)]])
    ok(store, 7, [reclaimed(1, 2)])
    ok(store, 8, [['role:aa', handedIn(T, 2, 1, { seen_note: N(3) })], checked(1)])
    expect(refused(store, 9, [['user', noted(T, 4)]])).toStartWith('invalid_transition')
    ok(store, 10, [['user', cancelled(T)]])
    expect(refused(store, 11, [['user', noted(T, 4)]])).toStartWith('invalid_transition')
    rebuilt(store)
  })

  test('谁能写：别的角色要带依据，中枢不能写；同一条只记一次', async () => {
    const store = await running()
    expect(refused(store, 1, [['role:bb', noted(T, 1)]])).toContain('依据哪几句')
    expect(refused(store, 1, [['hub', noted(T, 1)]])).toContain('使用者或总入口')
    expect(refused(store, 1, [['user', noted(T, 1, '补', [1, [1]])]])).toContain('只有总入口写')
    ok(store, 1, [['user', noted(T, 1)]])
    expect(refused(store, 2, [['user', noted(T, 1)]])).toContain('已经写过')
  })

  test('没确认过的最多十条、两千字；取走不算，带回编号交过才又能补', async () => {
    const store = await running()
    for (let n = 1; n <= 10; n++) ok(store, n, [['user', noted(T, n)]])
    expect(refused(store, 11, [['user', noted(T, 11)]])).toContain('等它交上来')
    ok(store, 12, [reclaimed(1, 2)])
    expect(refused(store, 13, [['user', noted(T, 11)]])).toContain('等它交上来')
    ok(store, 13, [['role:aa', handedIn(T, 2, 1, { seen_note: N(10) })], checked(1)])
    ok(store, 14, [['user', returnDraft(T, 1)]])
    ok(store, 15, [['user', noted(T, 11, '字'.repeat(1500))]])
    expect(refused(store, 16, [['user', noted(T, 12, '字'.repeat(501))]])).toContain('等它交上来')
    ok(store, 16, [['user', noted(T, 12, '字'.repeat(500))]])
    rebuilt(store)
  })

  test('没看的不收；带的不是最后一条也不收；看过再交记下看到哪一条', async () => {
    const store = await running()
    ok(store, 1, [['user', noted(T, 1)]])
    ok(store, 2, [['user', noted(T, 2)]])
    const submit = (seen_note?: string, n = 1) =>
      [['role:aa', handedIn(T, 1, n, seen_note ? { seen_note } : {})], checked(n)] as const
    for (const seen of [undefined, N(1), N(9)])
      expect(refused(store, 3, submit(seen))).toContain('有补话还没确认')
    ok(store, 3, submit(N(2)))
    ok(store, 4, [['user', returnDraft(T, 1)]])
    expect(unreadNotes(store.taskEvents(T), 'role:aa')).toEqual([])
    expect(refused(store, 5, submit(N(9), 2))).toContain('没有这一条')
    ok(store, 5, [['user', noted(T, 3)]])
    expect(refused(store, 6, submit(undefined, 2))).toContain('有补话还没确认')
    rebuilt(store)
  })

  test('换了人：以前的对新的人都算没看过；领过也不算，带回编号才算', async () => {
    const store = await running()
    ok(store, 1, [['user', noted(T, 1)]])
    ok(store, 2, [reclaimed(1, 2)])
    const unread = (who: string) =>
      unreadNotes(store.taskEvents(T), who).map((n) => n.payload.note_id)
    expect(unread('role:aa')).toEqual([N(1)])
    ok(store, 3, [['user', reassignDraft(T, 3, 600, { role: 'bb', from: { n: 2, role: 'aa' } })]])
    expect(unread('role:bb')).toEqual([N(1)])
    expect(refused(store, 4, [['role:bb', handedIn(T, 3, 1, {}, 'bb')], checked(1)])).toContain(
      '有补话还没确认',
    )
    ok(store, 4, [reclaimed(3, 4, 'bb')])
    expect(refused(store, 5, [['role:bb', handedIn(T, 4, 1, {}, 'bb')], checked(1)])).toContain(
      '有补话还没确认',
    )
    ok(store, 5, [['role:bb', handedIn(T, 4, 1, { seen_note: N(1) }, 'bb')], checked(1)])
    rebuilt(store)
  })
})

test('领取到期和普通卡住的不收补话；等回答、等点头的收', async () => {
  const steps = {
    等回答: ['role:aa', askDraft(T)],
    等点头: ['role:aa', approvalAsked(T, 1)],
    普通卡住: ['role:aa', stuckDraft(T)],
    领取到期: [
      'hub',
      {
        type: 'task.claim_expired',
        workspace: 'ws/demo',
        task_id: T,
        payload: { claim_id: claimIdOf(1), due_at: at(60) },
      } as EventInput,
    ],
  } as const
  const taken: string[] = []
  for (const [name, one] of Object.entries(steps)) {
    const store = await running()
    ok(store, name === '领取到期' ? 60 : 1, [one])
    const seq = store.seq()
    const r = put(store, 61, [['user', noted(T, 1)]])
    if (r.ok) taken.push(name)
    else expect([r.error.code, store.seq()]).toEqual(['invalid_transition', seq])
  }
  expect(taken).toEqual(['等回答', '等点头'])
})

test('工作流的任务和练习任务不收补话', async () => {
  const store = await ledger()
  const draft = createdDraft(T, { assignee: 'aa' })
  const basis = {
    kind: 'flow',
    run_id: `r-${'0'.repeat(16)}`,
    step: STEPS[0],
    seat: 1,
    round: 1,
    inputs: [],
    missing: [],
  }
  const made = { ...draft, payload: { ...draft.payload, basis, readonly: true } } as typeof draft
  ensureRunsOf(store, made)
  ok(store, 0, [['hub', made]])
  expect(refused(store, 1, [['user', noted(T, 1)]])).toContain('不收补话')
})
