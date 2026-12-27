import { afterEach, describe, expect, test } from 'bun:test'
import {
  openDatabase,
  TRIAL_DELIVERABLE,
  trialDecoyContract,
  trialMainContract,
} from '@raindown/core'
import type { EventInput, LedgerStore } from '../src/index.ts'
import {
  answerDrafts,
  askDraft,
  at,
  awaitOf,
  awaitOverdueDraft,
  claimedTask,
  failDraft,
  reassignDraft,
  reclaimDraft,
  reportOf,
  resumedDraft,
  returnDraft,
  stateOf,
  stuckDraft,
  submitDrafts,
  tryWrite,
  write,
} from './connect-ledger-fixtures.ts'
import { claimIdOf, must, platformAnswerOf, tempLedger, WS } from './ledger-helpers.ts'
import {
  createdDraft,
  minutes,
  overdueDraft,
  roleClaimDraft,
  roleCred,
  T0,
} from './wake-ledger-fixtures.ts'

/**
 * 账本里的接手、等它来取、没来取的提醒与重发号（add-bot-connect D11、D12、D14、D16、D17；task-ledger 规格）。
 * 领取、上报、回答的入口在第 4 块接上，这里直接写事件。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})
async function ledger() {
  const t = await tempLedger({ now: () => T0 })
  // 每个用例结束时重建两次，都要与增量维护的投影逐行相同。
  cleanups.push(() => {
    const before = t.store.snapshot()
    for (let i = 0; i < 2; i++) {
      must(t.store.rebuild())
      expect(t.store.snapshot()).toEqual(before)
    }
    t.cleanup()
  })
  return t.store
}

type Case = [string, EventInput[], { role?: string; actor?: string; at?: number; says?: string }?]
/** 每一批都被拒绝，序号和投影都不变；`says` 是说明里要有的话，保证拒在想验的那一条上。 */
function refuseAll(store: LedgerStore, m: number, cases: Case[]) {
  for (const [name, drafts, o = {}] of cases) {
    const before = [store.seq(), store.snapshot()]
    const r = tryWrite(store, o.at ?? m, drafts, o)
    expect([name, r.ok]).toEqual([name, false])
    if (o.says !== undefined)
      expect([name, r.ok || r.error.message]).toEqual([name, expect.stringContaining(o.says)])
    expect([store.seq(), store.snapshot()]).toEqual(before)
  }
}
const patch = (e: EventInput, extra: object) =>
  ({ ...e, payload: { ...(e.payload as object), ...extra } }) as EventInput

describe('接手', () => {
  test('换新领取号：旧的以 reclaimed 结束，任务仍在进行，截止按新值；旧号交不进，新号交得进', async () => {
    const store = await ledger()
    claimedTask(store, 't-a', 1)
    write(store, 30, reclaimDraft('t-a', 1, 2, 90))
    expect(stateOf(store, 't-a')).toMatchObject({
      status: 'running',
      claim: claimIdOf(2),
      due: at(90),
      paused: null,
    })
    expect(store.taskClaims('t-a').map((c) => [c.claim_id, c.state, c.end_reason])).toEqual([
      [claimIdOf(1), 'ended', 'reclaimed'],
      [claimIdOf(2), 'active', null],
    ])
    refuseAll(store, 31, [['旧号交结果', submitDrafts('t-a', 1, 1)]])
    write(store, 31, submitDrafts('t-a', 2, 1))
    expect(stateOf(store, 't-a').status).toBe('verifying')
  })

  test('转给别人之前要确认停手的是接手后的那条', async () => {
    const store = await ledger()
    claimedTask(store, 't-a', 1)
    write(store, 1, reclaimDraft('t-a', 1, 2, 61))
    const to = (n: number) => reassignDraft('t-a', 3, 90, { role: 'bb', from: { n, role: 'aa' } })
    refuseAll(store, 2, [['确认的是旧领取', [to(1)]]])
    write(store, 2, to(2))
    expect(store.taskClaims('t-a').map((c) => c.end_reason)).toEqual([
      'reclaimed',
      'handed_off',
      null,
    ])
  })

  test('不合规的接手整批拒绝', async () => {
    const store = await ledger()
    claimedTask(store, 't-a', 1)
    const human = { ...roleCred('aa', 2), kind: 'human', delegate: true } as const
    refuseAll(store, 5, [
      ['旧编号不是有效的', [reclaimDraft('t-a', 9, 2, 65)], { says: '当前的有效领取' }],
      [
        '写入者是别的角色',
        [reclaimDraft('t-a', 1, 2, 65, {}, 'bb')],
        { role: 'bb', says: '领取人' },
      ],
      ['写入者是使用者', [reclaimDraft('t-a', 1, 2, 65)], { actor: 'user', says: '领取人' }],
      ['写入者与领取人不同', [reclaimDraft('t-a', 1, 2, 65)], { actor: 'role:bb', says: '领取人' }],
      [
        '凭据是别的角色的',
        [reclaimDraft('t-a', 1, 2, 65, { credential: roleCred('bb', 2) })],
        { says: '不一致' },
      ],
      ['凭据类别不同', [reclaimDraft('t-a', 1, 2, 65, { credential: human })], { says: '类别' }],
      ['没有截止时间', [reclaimDraft('t-a', 1, 2, null)], { says: '截止时间' }],
      ['新编号用过', [reclaimDraft('t-a', 1, 1, 65)], { says: '已存在' }],
    ])
    write(store, 6, askDraft('t-a'))
    refuseAll(store, 7, [
      ['在等回答', [reclaimDraft('t-a', 1, 2, 67)]],
      [
        '提问后假装接着做',
        [resumedDraft('t-a'), reclaimDraft('t-a', 1, 2, 67)],
        { says: '还在等使用者回答' },
      ],
    ])
    write(store, 8, createdDraft('t-b'))
    refuseAll(store, 9, [['任务待领', [reclaimDraft('t-b', 1, 2, 69)]]])
  })

  test('自己报的卡住：同一批里先记恢复、再换号；只写恢复不行', async () => {
    const store = await ledger()
    claimedTask(store, 't-a', 1)
    write(store, 5, stuckDraft('t-a'))
    refuseAll(store, 6, [['没有跟着接手', [resumedDraft('t-a')], { says: '同批' }]])
    write(store, 6, [resumedDraft('t-a'), reclaimDraft('t-a', 1, 2, 66)])
    expect(stateOf(store, 't-a')).toMatchObject({ status: 'running', due: at(66), paused: null })
  })

  test('到了截止时间先记到期，不能接手；在等它来取的不计时，过了原来的截止也能接手', async () => {
    const store = await ledger()
    const ms = (n: number) => 60 + n / minutes(1)
    claimedTask(store, 't-a', 1)
    claimedTask(store, 't-b', 2)
    claimedTask(store, 't-c', 3)
    claimedTask(store, 't-d', 4)
    write(store, 50, submitDrafts('t-c', 3, 3))
    write(store, 51, returnDraft('t-c', 3, { await_pickup: awaitOf() }))
    write(store, 52, stuckDraft('t-d'))
    write(store, ms(-1), reclaimDraft('t-a', 1, 11, 120))
    refuseAll(store, 60, [
      ['恰好到截止', [reclaimDraft('t-b', 2, 12, 120)], { says: '先记到期' }],
      ['过了一毫秒', [reclaimDraft('t-b', 2, 12, 120)], { at: ms(1), says: '先记到期' }],
    ])
    write(store, 60, {
      type: 'task.claim_expired',
      task_id: 't-b',
      workspace: WS,
      payload: { claim_id: claimIdOf(2), due_at: at(60) },
    } as EventInput)
    expect(store.taskClaims('t-b')[0]?.end_reason).toBe('expired')
    write(store, 200, reclaimDraft('t-c', 3, 13, 260))
    // 自己报的卡住：先恢复，截止顺延等的那一段，也不算过期。
    write(store, 200, [resumedDraft('t-d'), reclaimDraft('t-d', 4, 14, 260)])
    expect(['t-c', 't-d'].map((id) => stateOf(store, id).due)).toEqual([at(260), at(260)])
  })

  test('重放和写入同一条规则：账本里混进"提问后没等回答就接手"，重建也拒绝', async () => {
    const t = await tempLedger({ now: () => T0 })
    cleanups.push(t.cleanup)
    claimedTask(t.store, 't-a', 1)
    write(t.store, 5, askDraft('t-a'))
    const before = t.store.snapshot()
    const db = await openDatabase(t.path)
    for (const e of [resumedDraft('t-a'), reclaimDraft('t-a', 1, 2, 66)])
      db.prepare(
        'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(at(6), e.type, WS, 't-a', 'role:aa', JSON.stringify(e.payload))
    db.close()
    const r = t.store.rebuild()
    expect(r.ok || r.error.message).toContain('还在等使用者回答')
    expect(t.store.snapshot()).toEqual(before)
  })

  test('试单：绑定的凭据才领得到；接手也要用领取时那一份，不带截止时间', async () => {
    const store = await ledger()
    const pair = (n: number, bound?: string) => {
      const runId = `tr-${String(n).padStart(12, '0')}`
      const main = trialMainContract({
        workspace: WS,
        roleId: 'aa',
        runId,
        code: 'Ab12Cd',
        decoyId: `t-d${n}`,
      })
      const created = (id: string, contract: object) =>
        ({
          type: 'task.created',
          task_id: id,
          workspace: WS,
          payload: { contract, deliverable: TRIAL_DELIVERABLE },
        }) as EventInput
      const mark = bound === undefined ? {} : { credential_id: bound }
      return {
        main: created(`t-m${n}`, { ...main, trial: { ...main.trial, ...mark } }),
        decoy: created(`t-d${n}`, trialDecoyContract({ workspace: WS, runId })),
        badDecoy: created(`t-d${n}`, {
          ...trialDecoyContract({ workspace: WS, runId }),
          trial: { run_id: runId, part: 'decoy', ...mark },
        }),
      }
    }
    const claim = (id: string, n: number) =>
      patch(roleClaimDraft(id, 'aa', n, T0), { due_at: null })
    const bound = pair(1, roleCred('aa', 1).id)
    refuseAll(store, 0, [['诱饵也带凭据', [bound.main, bound.badDecoy], { says: '固定模板' }]])
    write(store, 0, [bound.main, bound.decoy])
    refuseAll(store, 1, [['另一份凭据来领', [claim('t-m1', 2)], { says: '另一份凭据' }]])
    write(store, 1, claim('t-m1', 1))
    const same = { credential: roleCred('aa', 1) }
    refuseAll(store, 2, [
      ['另一份凭据接手', [reclaimDraft('t-m1', 1, 2, null)], { says: '那份凭据' }],
      ['带了截止时间', [reclaimDraft('t-m1', 1, 2, 62, same)], { says: '不设截止时间' }],
    ])
    write(store, 2, reclaimDraft('t-m1', 1, 2, null, same))
    expect(stateOf(store, 't-m1')).toMatchObject({ claim: claimIdOf(2), due: null })
    // 没绑定的试单，角色的哪份凭据都能领，但领了以后只能用它接手。
    const free = pair(2)
    write(store, 3, [free.main, free.decoy])
    write(store, 3, claim('t-m2', 5))
    refuseAll(store, 4, [
      ['没绑定的也不换凭据', [reclaimDraft('t-m2', 5, 6, null)], { says: '那份凭据' }],
    ])
  })
})

/** 三种让 aa 来取的办法：本人回答、退回、转给它。返回这一轮的事件序号，都在第 200 分钟。 */
const ROUNDS: Record<string, (store: LedgerStore, id: string) => number> = {
  回答: (store, id) => {
    claimedTask(store, id, 1)
    write(store, 20, askDraft(id))
    return write(store, 200, answerDrafts(id, { await_pickup: awaitOf() }))
  },
  退回: (store, id) => {
    claimedTask(store, id, 1)
    write(store, 20, submitDrafts(id, 1, 1))
    return write(store, 200, returnDraft(id, 1, { await_pickup: awaitOf() }))
  },
  转给它: (store, id) => {
    write(store, 0, createdDraft(id))
    return write(store, 200, reassignDraft(id, 1, 240, { await_pickup: awaitOf() }))
  },
}
const rounds = Object.entries(ROUNDS)

describe('等它来取', () => {
  test.each(rounds)('%s：记下这一轮，领取暂停着、不会到期', async (_name, make) => {
    const store = await ledger()
    const seq = make(store, 't-a')
    const s = stateOf(store, 't-a')
    expect(s).toMatchObject({ status: 'running', await_seq: seq, claim: claimIdOf(1) })
    expect(s.paused).not.toBeNull()
    expect(store.taskRound('t-a')?.seq).toBe(seq)
    expect(store.awaitPickupCandidates()).toEqual(['t-a'])
    const expired = {
      type: 'task.claim_expired',
      task_id: 't-a',
      workspace: WS,
      payload: { claim_id: claimIdOf(1), due_at: s.due },
    } as EventInput
    refuseAll(store, 900, [['写到期', [expired], { says: '来取' }]])
  })

  test.each(rounds)('%s后重新领取：换新号，截止从此刻重算，不再等', async (_name, make) => {
    const store = await ledger()
    make(store, 't-a')
    write(store, 230, reclaimDraft('t-a', 1, 2, 290))
    expect(stateOf(store, 't-a')).toMatchObject({
      await_seq: null,
      claim: claimIdOf(2),
      due: at(290),
      paused: null,
    })
    expect(store.taskRound('t-a')).toBeNull()
  })

  // 领取 60 分钟；回答、退回那两组 20 分钟时开始等人，转给它的从 200 分钟起算、截止 240。
  const dueAfter = { 回答: 60 + 210, 退回: 60 + 210, 转给它: 240 + 30 } as Record<string, number>
  test.each(rounds)(
    '%s后 30 分钟用旧号接着报：先顺延等人的时长，再处理这次上报，编号不变',
    async (name, make) => {
      for (const [report, status] of [
        [submitDrafts('t-a', 1, 2), 'verifying'],
        [[askDraft('t-a')], 'blocked'],
        [[stuckDraft('t-a')], 'blocked'],
      ] as const) {
        const store = await ledger()
        make(store, 't-a')
        write(store, 230, [...report])
        expect([name, stateOf(store, 't-a')]).toEqual([
          name,
          {
            status,
            await_seq: null,
            overdue_seq: null,
            claim: claimIdOf(1),
            due: at(dueAfter[name] as number),
            paused: at(230),
          },
        ])
      }
      const store = await ledger()
      make(store, 't-a')
      write(store, 230, failDraft('t-a'))
      expect(stateOf(store, 't-a')).toMatchObject({
        status: 'failed',
        await_seq: null,
        claim: null,
      })
      expect(store.taskClaims('t-a').at(-1)?.end_reason).toBe('failed')
    },
  )

  test('回答后当场用旧号接着做：截止时间只顺延等回答的那一段；没带这个字段的照旧规则', async () => {
    for (const extra of [{ await_pickup: awaitOf() }, {}]) {
      const store = await ledger()
      claimedTask(store, 't-a', 1)
      write(store, 20, askDraft('t-a'))
      write(store, 200, answerDrafts('t-a', extra))
      if (!('await_pickup' in extra)) {
        expect(stateOf(store, 't-a')).toMatchObject({ await_seq: null, due: at(240), paused: null })
        expect(store.taskRound('t-a')).toBeNull()
      }
      write(store, 200, submitDrafts('t-a', 1, 1))
      expect(stateOf(store, 't-a').due).toBe(at(240))
    }
  })

  test('取消、放回、又转给别人：旧的那一轮作废', async () => {
    const make = ROUNDS.回答 as (typeof ROUNDS)[string]
    const from = { n: 1, role: 'aa' }
    const handed = (extra: object) => patch(reassignDraft('t-a', 2, 300, { from }), extra)
    const cancelled = {
      type: 'task.cancelled',
      task_id: 't-a',
      workspace: WS,
      payload: {},
    } as EventInput
    for (const [e, status] of [
      [cancelled, 'cancelled'],
      [handed({ mode: 'release', to_claim: null }), 'queued'],
      [
        handed({
          mode: 'takeover',
          to_claim: { claim_id: claimIdOf(2), claimant: 'user', due_at: null },
        }),
        'running',
      ],
      [handed({}), 'running'],
    ] as const) {
      const store = await ledger()
      make(store, 't-a')
      write(store, 210, e)
      expect(stateOf(store, 't-a')).toMatchObject({ status, await_seq: null, paused: null })
    }
    const store = await ledger()
    make(store, 't-a')
    const seq = write(
      store,
      210,
      reassignDraft('t-a', 2, 300, { role: 'bb', from, await_pickup: awaitOf('bb') }),
    )
    expect(stateOf(store, 't-a')).toMatchObject({
      await_seq: seq,
      claim: claimIdOf(2),
      paused: at(210),
    })
  })

  test('不合规的字段整批拒绝', async () => {
    const store = await ledger()
    const wait = { await_pickup: awaitOf() }
    claimedTask(store, 't-a', 1)
    write(store, 1, askDraft('t-a'))
    refuseAll(store, 2, [
      [
        '角色不是持有人',
        answerDrafts('t-a', { await_pickup: awaitOf('bb') }),
        { says: '持有角色' },
      ],
      ['分钟数为 0', answerDrafts('t-a', { await_pickup: awaitOf('aa', 0) })],
      ['角色自己写', answerDrafts('t-a', wait), { actor: 'role:aa' }],
      ['中枢写', answerDrafts('t-a', wait), { actor: 'hub' }],
      [
        '接着做时带',
        [patch(resumedDraft('t-a'), wait), ...submitDrafts('t-a', 1, 1)],
        { says: '不能带' },
      ],
    ])
    const from = { n: 1, role: 'aa' }
    const handed = (extra: object) => patch(reassignDraft('t-a', 2, 60, { from, ...wait }), extra)
    refuseAll(store, 3, [
      ['放回带它', [handed({ mode: 'release', to_claim: null })], { says: '只有转给角色' }],
      [
        '接管带它',
        [
          handed({
            mode: 'takeover',
            to_claim: { claim_id: claimIdOf(2), claimant: 'user', due_at: null },
          }),
        ],
        { says: '只有转给角色' },
      ],
      [
        '转给的不是它',
        [reassignDraft('t-a', 2, 60, { role: 'bb', from, ...wait })],
        { says: '持有角色' },
      ],
    ])
    // 使用者自己持有的任务不等谁来取。
    write(
      store,
      3,
      handed({
        mode: 'takeover',
        await_pickup: undefined,
        to_claim: { claim_id: claimIdOf(2), claimant: 'user', due_at: null },
      }),
    )
    must(store.append(askDraft('t-a'), { actor: 'user' }))
    refuseAll(store, 4, [['本人持有', answerDrafts('t-a', wait), { says: '持有角色' }]])
    // 从平台读来的退回不带。
    claimedTask(store, 't-p', 5, 5)
    write(store, 6, submitDrafts('t-p', 5, 5))
    const platform = { platform_answer: platformAnswerOf(store, 't-p') }
    const append = (extra: object) =>
      store.append(returnDraft('t-p', 5, { ...platform, ...extra }), {
        actor: 'user',
        platformSignOff: true,
        at: T0 + minutes(7),
      })
    const r = append(wait)
    expect(!r.ok && r.error.message).toContain('平台')
    must(append({}))
    expect(stateOf(store, 't-p')).toMatchObject({ await_seq: null, paused: null })
  })
})

describe('没来取的提醒', () => {
  test.each(rounds)('%s：到时限写一条，任务仍在等；取走后清掉', async (_name, make) => {
    const store = await ledger()
    const seq = make(store, 't-a')
    const overdue = (over: object = {}) => [patch(awaitOverdueDraft('t-a', seq, 1), over)]
    refuseAll(store, 215, [
      ['不是当前这一轮', overdue({ queued_seq: seq - 1 }), { says: '序号' }],
      ['领取编号不对', overdue({ claim_id: claimIdOf(9) }), { says: '有效领取' }],
      ['角色不对', overdue({ role: 'bb' }), { says: 'role' }],
      ['早一毫秒', overdue(), { at: 215 - 1 / 60_000, says: '期限' }],
      ['不是中枢写的', overdue(), { actor: 'user' }],
      ['当成没人来领写', overdue({ claim_id: undefined })],
    ])
    const written = write(store, 215, overdue())
    expect(stateOf(store, 't-a')).toMatchObject({
      status: 'running',
      await_seq: seq,
      overdue_seq: written,
    })
    expect(store.awaitPickupCandidates()).toEqual([])
    refuseAll(store, 216, [['同一轮第二条', overdue(), { says: '已经记过' }]])
    write(store, 220, reclaimDraft('t-a', 1, 2, 280))
    expect(stateOf(store, 't-a')).toMatchObject({ await_seq: null, overdue_seq: null })
    refuseAll(store, 300, [['已经取走', overdue()]])
  })

  test('没来取甲、去做了别的：照样提醒；旧号续报就不再提醒；下一轮重新计时', async () => {
    const store = await ledger()
    const seq = (ROUNDS.回答 as (typeof ROUNDS)[string])(store, 't-a')
    claimedTask(store, 't-b', 2, 201)
    write(store, 202, submitDrafts('t-b', 2, 2))
    write(store, 215, awaitOverdueDraft('t-a', seq, 1))
    write(store, 230, askDraft('t-a'))
    expect(stateOf(store, 't-a')).toMatchObject({ await_seq: null, overdue_seq: null })
    const next = write(store, 240, answerDrafts('t-a', { await_pickup: awaitOf() }, 2))
    refuseAll(store, 254, [
      ['还没到这一轮的时限', [awaitOverdueDraft('t-a', next, 1)], { says: '期限' }],
      ['拿上一轮的来写', [awaitOverdueDraft('t-a', seq, 1)], { says: '序号' }],
    ])
    write(store, 255, awaitOverdueDraft('t-a', next, 1))
  })

  test('先没人来领、领走、回答后又没来取：两种提醒各记各的', async () => {
    const store = await ledger()
    const q = write(
      store,
      0,
      createdDraft('t-a', { assignee: 'aa', plan: { role: 'aa', pickup_minutes: 5 } }),
    )
    refuseAll(store, 5, [['待领时写没来取', [awaitOverdueDraft('t-a', q, 1)]]])
    write(store, 5, overdueDraft('t-a', q, 'aa'))
    write(store, 6, roleClaimDraft('t-a', 'aa', 1, T0 + minutes(66)))
    refuseAll(store, 9, [['正在做、没在等', [awaitOverdueDraft('t-a', q, 1)], { says: '序号' }]])
    write(store, 7, askDraft('t-a'))
    const seq = write(store, 8, answerDrafts('t-a', { await_pickup: awaitOf() }))
    write(store, 23, awaitOverdueDraft('t-a', seq, 1))
  })
})

describe('重发号', () => {
  test('提问、报卡住、报失败的键按领取记下；同一次领取里四种上报共用，换了领取可以再用', async () => {
    const store = await ledger()
    claimedTask(store, 't-a', 1)
    const seqs = [
      write(store, 1, askDraft('t-a', { report: reportOf(1) })),
      write(store, 2, [resumedDraft('t-a'), stuckDraft('t-a', { report: reportOf(2, 'b') })]),
    ]
    const reused = (n: number): Case[] => [
      [
        `键 ${n} 提问`,
        [resumedDraft('t-a'), askDraft('t-a', { report: reportOf(n) })],
        { says: '重发号' },
      ],
      [
        `键 ${n} 报失败`,
        [resumedDraft('t-a'), failDraft('t-a', { report: reportOf(n) })],
        { says: '重发号' },
      ],
      [
        `键 ${n} 交结果`,
        [resumedDraft('t-a'), ...submitDrafts('t-a', 1, 1, 'aa', { submit_key: reportOf(n).key })],
        { says: '重发号' },
      ],
    ]
    refuseAll(store, 3, [...reused(1), ...reused(2)])
    // 交结果用过的键，别的上报也不能再用。
    write(store, 4, [
      resumedDraft('t-a'),
      ...submitDrafts('t-a', 1, 1, 'aa', { submit_key: reportOf(3).key }),
    ])
    write(store, 5, returnDraft('t-a', 1))
    refuseAll(store, 6, [
      ['提问用了交结果的键', [askDraft('t-a', { report: reportOf(3) })], { says: '重发号' }],
    ])
    // 不带键的照旧。
    write(store, 6, askDraft('t-a'))
    write(store, 7, answerDrafts('t-a'))
    // 接手之后是新的领取，键从头算；报失败的键在领取结束后仍查得到。
    write(store, 8, reclaimDraft('t-a', 1, 2, 68))
    seqs.push(write(store, 9, failDraft('t-a', { report: reportOf(1, 'c') })))
    expect([
      store.claimReport(claimIdOf(1), reportOf(1).key),
      store.claimReport(claimIdOf(1), reportOf(2).key),
      store.claimReport(claimIdOf(2), reportOf(1).key),
      store.claimReport(claimIdOf(2), reportOf(2).key),
    ]).toEqual([
      { status: 'question', digest: 'a'.repeat(64), seq: seqs[0] as number },
      { status: 'blocked', digest: 'b'.repeat(64), seq: seqs[1] as number },
      { status: 'failed', digest: 'c'.repeat(64), seq: seqs[2] as number },
      null,
    ])
    // 卡住的说明里不带重发号，它只在这张表里。
    expect(JSON.stringify(store.snapshot().tasks)).not.toContain('k:')
  })
})
