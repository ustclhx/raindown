import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  INBOX_BODY_MAX,
  type InboxCloseReason,
  type InboxConfig,
  type InboxItemView,
  inboxCadence,
  type LedgerEvent,
  loadPrincipal,
  parseInboxConfig,
} from '@raindown/core'
import { sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { planPushes } from '../src/inbox/cadence.ts'
import { createInboxPusher } from '../src/inbox/pusher.ts'
import { pickBody, pickItemId, pickRoundEndReason } from '../src/inbox/reactor.ts'
import {
  bindInboxLevels,
  createInboxReactor,
  type EventInput,
  hubTokensPath,
  type InboxReactor,
  type LedgerStore,
} from '../src/index.ts'
import {
  claimIdOf,
  deliveryDrafts,
  must,
  submissionIdOf,
  tempLedger,
  WS,
} from './ledger-helpers.ts'
import {
  cleanRoots,
  principalPath,
  roleHome,
  roleRecord,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import {
  createdDraft,
  minutes,
  releaseDraft,
  roleClaimDraft,
  roleCred,
  T0,
} from './wake-ledger-fixtures.ts'

/**
 * 收件箱"没人来领"的条目（add-bot-access 4.3；inbox "没人来领的条目"，D15）。
 *
 * 账本用 1C 的夹具直接写带叫醒计划的入队、领取、放回（生产路径在 3B-2 之前不写计划）；没人来领的事件由
 * 第 4 节的检查函数 `sweepPickupOverdue` 写，时间来自注入的账本时钟。"停机"是停掉反应器、之后的事件
 * 照常入账；"再启动"是用同一个游标文件新建反应器并启动（补处理游标之后的事件，再做一次补偿核对）。
 * 每组断言 `pick.<序号>` 的编号、关闭原因和条目数量；补偿再跑一次结果不变；同一任务上别的来源的条目不变。
 */

/** 条目里的时间按中枢所在时区显示：固定在东八区，预期直接写字面值（02:00Z 显示为 10:00）。 */
const savedTz = process.env.TZ
beforeAll(() => {
  process.env.TZ = 'Asia/Shanghai'
})
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ
  else process.env.TZ = savedTz
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

const PLAN = { role: 'aa', pickup_minutes: 5 }
const GOAL_LONG = `整理${'一二三四五六七八九十'.repeat(8)}\n第二行不进标题`

type Summary = [id: string, state: 'open' | 'closed', reason: InboxCloseReason | null][]
/** 按编号排好序的预期（与 `summary` 的顺序一致）。 */
const sorted = (rows: Summary): Summary => [...rows].sort((x, y) => x[0].localeCompare(y[0]))

async function rig(
  o: { config?: InboxConfig; ledger?: (store: LedgerStore) => LedgerStore; home?: string } = {},
) {
  let now = T0
  const l = await tempLedger({ now: () => now })
  cleanups.push(l.cleanup)
  const store: LedgerStore = l.store
  const cursorPath = join(l.dir, 'inbox-reactor.json')
  let reactor: InboxReactor | null = null
  const start = () => {
    const ledger = o.ledger ? o.ledger(store) : store
    if (o.config) bindInboxLevels(ledger, () => o.config as InboxConfig)
    reactor = createInboxReactor({
      ledger,
      cursorPath,
      ...(o.home ? { home: o.home } : {}),
    })
    reactor.start()
  }
  start()
  cleanups.push(() => reactor?.stop())
  const idle = async () => {
    await reactor?.idle()
  }
  /** 停机：反应器不再处理新事件。 */
  const crash = async () => {
    await idle()
    reactor?.stop()
    reactor = null
  }
  /** 再启动：新的反应器读同一个游标文件，补处理并核对。 */
  const boot = async () => {
    start()
    await idle()
  }
  const restart = async () => {
    await crash()
    await boot()
  }
  const set = (ms: number) => {
    now = ms
  }
  const append = async (draft: EventInput, actor: string, at = now) => {
    set(at)
    const e = must(store.append(draft, { actor, at }))
    await idle()
    return e
  }
  /** 在 `at` 跑一次没人来领的检查，返回写了几条。 */
  const sweep = async (at: number) => {
    set(at)
    const n = sweepPickupOverdue(store)
    await idle()
    return n
  }
  const overdueSeqs = (id: string) =>
    store
      .taskEvents(id)
      .filter((e) => e.type === 'task.pickup_overdue')
      .map((e) => e.seq)
  const picks = (id: string): InboxItemView[] =>
    store.listInboxItems({ task_id: id, source: 'pick', limit: 1000 })
  const summary = (id: string): Summary =>
    picks(id)
      .map((i): Summary[number] => [i.id, i.state, i.closed?.reason ?? null])
      .sort((a, b) => a[0].localeCompare(b[0]))
  /** 这张任务一共开过几条没人来领条目（看账本里的创建事件，不只看投影）。 */
  const creations = (id: string) =>
    store
      .taskEvents(id)
      .filter(
        (e) =>
          e.type === 'inbox.item_created' &&
          (e.payload as { item_id: string }).item_id.startsWith('pick.'),
      ).length
  /** 同一任务上另一个来源的条目（与没人来领无关），用来证明它不受影响。 */
  const otherItem = async (id: string) => {
    const created = store.taskEvents(id)[0] as LedgerEvent
    await append(
      {
        type: 'inbox.item_created',
        task_id: id,
        workspace: WS,
        payload: {
          item_id: `oob.${created.seq}`,
          level: 'interrupt',
          source: 'isolation',
          source_ref: id,
          source_seq: created.seq,
          title: '[ws/demo] 工作目录或会话被删除',
          body: '无关的提醒',
        },
      },
      'hub',
    )
    return `oob.${created.seq}`
  }
  const others = (id: string) =>
    store
      .listInboxItems({ task_id: id, limit: 1000 })
      .filter((i) => i.source !== 'pick')
      .map((i) => [i.id, i.state, i.closed?.reason ?? null])
  /** 补偿再跑一次：条目与账本序号都不变。 */
  const reconcileIsStable = async (id: string) => {
    const before = { picks: summary(id), others: others(id), seq: store.seq() }
    reactor?.reconcile()
    await idle()
    expect({ picks: summary(id), others: others(id), seq: store.seq() }).toEqual(before)
  }
  return {
    store,
    idle,
    crash,
    boot,
    restart,
    set,
    append,
    sweep,
    overdueSeqs,
    picks,
    summary,
    creations,
    otherItem,
    others,
    reconcileIsStable,
    handle: (e: LedgerEvent) => {
      // 只处理这一条事件的反应器（不启动、不补处理）：模拟"新一轮的条目已生成、旧一轮的关闭还没处理"。
      createInboxReactor({ ledger: store }).handle(e)
    },
  }
}
type Rig = Awaited<ReturnType<typeof rig>>

/** 指给 aa、带 5 分钟计划的任务，T0 起等；超时在 T0+5 分钟写入。返回入队与超时的序号。 */
async function overdueTask(r: Rig, id: string, o: { goal?: string } = {}) {
  const draft = createdDraft(id, { assignee: 'aa', plan: PLAN })
  if (o.goal !== undefined) {
    ;(draft.payload as { contract: { goal: string } }).contract.goal = o.goal
  }
  const queued = await r.append(draft, 'user', T0)
  expect(await r.sweep(T0 + minutes(5))).toBe(1)
  const overdue = r.overdueSeqs(id).at(-1) as number
  return { queued: queued.seq, overdue }
}

const claim = (r: Rig, id: string, n: number, at: number) =>
  r.append(roleClaimDraft(id, 'aa', n, at + minutes(60)), 'role:aa', at)
const release = (r: Rig, id: string, n: number, at: number) =>
  r.append(releaseDraft(id, 'aa', n, PLAN), 'user', at)
const cancel = (r: Rig, id: string, at: number) =>
  r.append(deliveryDrafts(id)['task.cancelled'], 'user', at)
/** 本人直接把待领的任务转给 bb（没有领取过）。 */
const reassignToBb = (r: Rig, id: string, n: number, at: number) =>
  r.append(
    {
      type: 'task.handed_off',
      task_id: id,
      workspace: WS,
      payload: {
        mode: 'reassign',
        from_claim_id: null,
        previous_claim_id: null,
        previous_claimant: null,
        stop_confirmed_claim_id: null,
        to_claim: {
          claim_id: claimIdOf(n),
          claimant: 'role:bb',
          due_at: new Date(at + minutes(60)).toISOString(),
        },
      },
    },
    'user',
    at,
  )
/** 本人把这一轮的领取 `n` 交上来的结果签收（任务完成）。 */
async function submitAndAccept(r: Rig, id: string, n: number, at: number) {
  const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n) })
  const submitted = d['task.submitted']
  await r.append(
    { ...submitted, payload: { ...submitted.payload, credential: roleCred('aa', n) } },
    'role:aa',
    at,
  )
  await r.append(d['task.checked'], 'hub', at)
  // 提交人是角色、签收人是本人：不是本人自己确认。
  const accepted = d['task.accepted']
  await r.append(
    { ...accepted, payload: { ...accepted.payload, self_confirmed: false } },
    'user',
    at,
  )
}

describe('没人来领的条目：生成与关闭', () => {
  test('来了一条：编号是超时事件的序号，标题是目标前 60 字，正文写角色、起点、等了多久和可以怎么做，附任务页与角色页，没有回复动作', async () => {
    const r = await rig()
    const { overdue } = await overdueTask(r, 't-1', { goal: GOAL_LONG })
    expect(r.summary('t-1')).toEqual([[pickItemId(overdue), 'open', null]])
    const item = r.picks('t-1')[0] as InboxItemView
    expect(item).toMatchObject({
      id: `pick.${overdue}`,
      source: 'pick',
      source_ref: 't-1',
      task_id: 't-1',
      workspace: WS,
      level: 'interrupt',
      actions: [],
    })
    expect(item.options).toBeUndefined()
    // 标题：目标第一行的前 60 个字。
    const first = GOAL_LONG.split('\n')[0] as string
    expect(first.length).toBeGreaterThan(60)
    expect(item.title).toBe(`没人来领：${first.slice(0, 60)}…`)
    // 正文：账本里的事实与使用者能做的事；东八区 10:00 入队，等了 5 分钟。逐字比较。
    expect(item.body).toBe(
      [
        '来源：没人来领',
        '这张任务指给了角色 aa，从 2026-12-21 10:00 进入待领时起等了 5 分钟，一直没人来领。',
        '任务仍在待领；这个角色如果还在、还有权限，之后来领照样能领。',
        '你可以在任务页转给别的角色、点“领取”自己接手，或者取消。',
        '想调整它怎么收通知、等多久，去角色页：/ui/roles/aa',
        '有人接手、任务取消或重新放回待领之后，这条提醒会自动关闭。',
      ].join('\n'),
    )
    // 不写通知发送的结果，不出现内部字段名。
    for (const word of ['通知失败', '发送失败', '发送成功', 'pickup', 'wake', 'queued', 'task.']) {
      expect([word, item.body.includes(word) || item.title.includes(word)]).toEqual([word, false])
    }
  })

  test('后来有人领了：条目关闭为 task_running；同一任务别的来源的条目不受影响', async () => {
    const r = await rig()
    const { overdue } = await overdueTask(r, 't-1')
    const other = await r.otherItem('t-1')
    await claim(r, 't-1', 1, T0 + minutes(7))
    expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'closed', 'task_running']])
    expect(r.store.getInboxItem(`pick.${overdue}`)?.closed?.note).toBe(
      '任务已经有人接手，这条提醒自动关闭',
    )
    expect(r.others('t-1')).toEqual([[other, 'open', null]])
    expect(r.creations('t-1')).toBe(1)
  })

  test('直接转手（转给 bb）也关闭为 task_running', async () => {
    const r = await rig()
    const { overdue } = await overdueTask(r, 't-1')
    await reassignToBb(r, 't-1', 1, T0 + minutes(7))
    expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'closed', 'task_running']])
  })

  test('取消与放回待领：取消关闭为 task_cancelled；领走后放回、到期再次超时，新一轮生成一条新编号的条目', async () => {
    const r = await rig()
    const a = await overdueTask(r, 't-a')
    await cancel(r, 't-a', T0 + minutes(7))
    expect(r.summary('t-a')).toEqual([[`pick.${a.overdue}`, 'closed', 'task_cancelled']])

    const b = await overdueTask(r, 't-b')
    await claim(r, 't-b', 1, T0 + minutes(7))
    expect(r.summary('t-b')).toEqual([[`pick.${b.overdue}`, 'closed', 'task_running']])
    const released = await release(r, 't-b', 1, T0 + minutes(8))
    // 新一轮从放回起重新计时：5 分钟之前不写。
    expect(await r.sweep(T0 + minutes(12))).toBe(0)
    expect(await r.sweep(T0 + minutes(13))).toBe(1)
    const second = r.overdueSeqs('t-b').at(-1) as number
    expect(second).toBeGreaterThan(released.seq)
    expect(r.summary('t-b')).toEqual(
      sorted([
        [`pick.${b.overdue}`, 'closed', 'task_running'],
        [`pick.${second}`, 'open', null],
      ]),
    )
    expect(r.creations('t-b')).toBe(2)
  })

  test('结束这一轮的事件与关闭原因：领走、转手、接管为 task_running，取消为 task_cancelled，再次入队为 superseded；不改状态的事件不结束这一轮', () => {
    const ev = (type: string, payload: Record<string, unknown> = {}) =>
      ({ type, payload }) as unknown as LedgerEvent
    const cases: [LedgerEvent, InboxCloseReason | null][] = [
      [ev('task.claimed'), 'task_running'],
      [ev('task.handed_off', { mode: 'reassign' }), 'task_running'],
      [ev('task.handed_off', { mode: 'takeover' }), 'task_running'],
      [ev('task.handed_off', { mode: 'release' }), 'superseded'],
      [ev('task.requeued', { reason: 'manual' }), 'superseded'],
      [ev('task.cancelled'), 'task_cancelled'],
      [ev('task.pickup_overdue'), null],
      [ev('inbox.item_created'), null],
      [ev('policy.decided'), null],
    ]
    expect(cases.map(([e]) => pickRoundEndReason(e))).toEqual(cases.map(([, reason]) => reason))
  })
})

describe('没人来领的条目：重启补偿（按轮次）', () => {
  test('开着时重启：条目仍开着，不被关闭', async () => {
    const r = await rig()
    const { overdue } = await overdueTask(r, 't-1')
    const other = await r.otherItem('t-1')
    await r.restart()
    expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'open', null]])
    expect(r.creations('t-1')).toBe(1)
    expect(r.others('t-1')).toEqual([[other, 'open', null]])
    await r.reconcileIsStable('t-1')
  })

  test('写入后未生成就停机：启动后补开一条；游标已越过这条事件时也由补偿补开', async () => {
    const r = await rig()
    await r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
    await r.crash()
    expect(await r.sweep(T0 + minutes(5))).toBe(1)
    const n1 = r.overdueSeqs('t-1')[0] as number
    expect(r.summary('t-1')).toEqual([])
    await r.boot()
    expect(r.summary('t-1')).toEqual([[`pick.${n1}`, 'open', null]])
    expect(r.creations('t-1')).toBe(1)
    await r.reconcileIsStable('t-1')

    // 第二张：超时写入后、条目生成前停机，其间另一张任务的条目把收件箱游标推过了这条事件。
    await r.append(createdDraft('t-2', { assignee: 'aa', plan: PLAN }), 'user', T0 + minutes(10))
    await r.crash()
    expect(await r.sweep(T0 + minutes(15))).toBe(1)
    const n2 = r.overdueSeqs('t-2')[0] as number
    await r.append(createdDraft('t-3', { assignee: 'aa' }), 'user', T0 + minutes(16))
    const later = await r.otherItem('t-3')
    expect(Number(later.slice('oob.'.length))).toBeGreaterThan(n2)
    expect(r.store.inboxCursor()).toBeGreaterThan(n2)
    await r.boot()
    expect(r.summary('t-2')).toEqual([[`pick.${n2}`, 'open', null]])
    expect(r.creations('t-2')).toBe(1)
    await r.reconcileIsStable('t-2')
  })

  test('离开待领后未关就停机：启动后关闭为 task_running；已经关闭的同类条目不复活', async () => {
    const r = await rig()
    // 已关闭的同类条目：t-0 的条目被使用者忽略。
    const zero = await overdueTask(r, 't-0')
    await r.append(
      {
        type: 'inbox.item_closed',
        task_id: 't-0',
        workspace: WS,
        payload: { item_id: `pick.${zero.overdue}`, reason: 'dismissed', cause_actor: 'user' },
      },
      'hub',
    )
    const { overdue } = await overdueTask(r, 't-1')
    await r.crash()
    await claim(r, 't-1', 1, T0 + minutes(7))
    await r.boot()
    expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'closed', 'task_running']])
    expect(r.summary('t-0')).toEqual([[`pick.${zero.overdue}`, 'closed', 'dismissed']])
    expect(r.creations('t-0')).toBe(1)
    await r.reconcileIsStable('t-1')
    await r.reconcileIsStable('t-0')
  })

  test('当前轮已关闭：任务仍待领、条目已被忽略，重启后仍是关闭，没有新开条目', async () => {
    const r = await rig()
    const { overdue } = await overdueTask(r, 't-1')
    await r.append(
      {
        type: 'inbox.item_closed',
        task_id: 't-1',
        workspace: WS,
        payload: { item_id: `pick.${overdue}`, reason: 'dismissed', cause_actor: 'user' },
      },
      'hub',
    )
    expect(r.store.getTask('t-1')?.status).toBe('queued')
    expect(r.store.pickupOverdueRounds('t-1')).toEqual([{ task_id: 't-1', seq: overdue }])
    await r.restart()
    expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'closed', 'dismissed']])
    expect(r.creations('t-1')).toBe(1)
    await r.reconcileIsStable('t-1')
  })

  describe('各种漏关（再启动后补偿，连跑两次结果相同；别的来源的条目不变）', () => {
    test('直接转手后条目未关：补关为 task_running', async () => {
      const r = await rig()
      const { overdue } = await overdueTask(r, 't-1')
      const other = await r.otherItem('t-1')
      await r.crash()
      await reassignToBb(r, 't-1', 1, T0 + minutes(7))
      await r.boot()
      expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'closed', 'task_running']])
      expect(r.others('t-1')).toEqual([[other, 'open', null]])
      await r.reconcileIsStable('t-1')
    })

    test('取消后条目未关：补关为 task_cancelled', async () => {
      const r = await rig()
      const { overdue } = await overdueTask(r, 't-1')
      const other = await r.otherItem('t-1')
      await r.crash()
      await cancel(r, 't-1', T0 + minutes(7))
      await r.boot()
      expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'closed', 'task_cancelled']])
      expect(r.others('t-1')).toEqual([[other, 'open', null]])
      await r.reconcileIsStable('t-1')
    })

    test('旧轮条目未关、任务已进入新一轮且新一轮条目已生成：旧轮按结束它的转手补关为 task_running，新一轮仍开着', async () => {
      const r = await rig()
      const { overdue } = await overdueTask(r, 't-1')
      const other = await r.otherItem('t-1')
      await r.crash()
      // 旧一轮由直接转给 bb 结束；bb 的领取再被放回（回到 aa 的新一轮）。
      await reassignToBb(r, 't-1', 1, T0 + minutes(7))
      await r.append(
        {
          ...releaseDraft('t-1', 'bb', 1, PLAN),
        },
        'user',
        T0 + minutes(8),
      )
      expect(await r.sweep(T0 + minutes(13))).toBe(1)
      const n2 = r.overdueSeqs('t-1').at(-1) as number
      // 新一轮的条目已经生成（只处理了这一条），旧一轮的关闭还没处理；收件箱游标已越过结束旧一轮的事件。
      r.handle(r.store.taskEvents('t-1').find((e) => e.seq === n2) as LedgerEvent)
      expect(r.summary('t-1')).toEqual(
        sorted([
          [`pick.${n2}`, 'open', null],
          [`pick.${overdue}`, 'open', null],
        ]),
      )
      await r.boot()
      expect(r.summary('t-1')).toEqual(
        sorted([
          [`pick.${n2}`, 'open', null],
          [`pick.${overdue}`, 'closed', 'task_running'],
        ]),
      )
      expect(r.creations('t-1')).toBe(2)
      expect(r.others('t-1')).toEqual([[other, 'open', null]])
      await r.reconcileIsStable('t-1')
    })

    test('新旧两轮的条目都缺失：只补开新一轮一条，旧一轮不补建', async () => {
      const r = await rig()
      await r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
      const other = await r.otherItem('t-1')
      await r.crash()
      expect(await r.sweep(T0 + minutes(5))).toBe(1)
      const n1 = r.overdueSeqs('t-1')[0] as number
      await claim(r, 't-1', 1, T0 + minutes(7))
      await release(r, 't-1', 1, T0 + minutes(8))
      expect(await r.sweep(T0 + minutes(13))).toBe(1)
      const n2 = r.overdueSeqs('t-1').at(-1) as number
      expect(n2).toBeGreaterThan(n1)
      await r.boot()
      expect(r.summary('t-1')).toEqual([[`pick.${n2}`, 'open', null]])
      expect(r.store.getInboxItem(`pick.${n1}`)).toBeNull()
      expect(r.creations('t-1')).toBe(1)
      expect(r.others('t-1')).toEqual([[other, 'open', null]])
      await r.reconcileIsStable('t-1')
    })

    test('新旧两轮的条目都还开着（领走后放回再超时）：旧轮按结束它的领取补关为 task_running，新一轮仍开着', async () => {
      const r = await rig()
      const { overdue } = await overdueTask(r, 't-1')
      const other = await r.otherItem('t-1')
      await r.crash()
      await claim(r, 't-1', 1, T0 + minutes(7))
      await release(r, 't-1', 1, T0 + minutes(8))
      expect(await r.sweep(T0 + minutes(13))).toBe(1)
      const n2 = r.overdueSeqs('t-1').at(-1) as number
      r.handle(r.store.taskEvents('t-1').find((e) => e.seq === n2) as LedgerEvent)
      expect(r.summary('t-1').map((s) => s[1])).toEqual(['open', 'open'])
      await r.boot()
      expect(r.summary('t-1')).toEqual(
        sorted([
          [`pick.${n2}`, 'open', null],
          [`pick.${overdue}`, 'closed', 'task_running'],
        ]),
      )
      expect(r.creations('t-1')).toBe(2)
      expect(r.others('t-1')).toEqual([[other, 'open', null]])
      await r.reconcileIsStable('t-1')
    })
  })

  test('领取之后的两种结局：条目打开时被领走、关闭前停机；一组之后完成并签收，另一组之后放回、再次超时。启动后两组旧条目都补关为 task_running，第二组新一轮开着', async () => {
    const r = await rig()
    const a = await overdueTask(r, 't-a')
    const b = await overdueTask(r, 't-b')
    await r.crash()
    await claim(r, 't-a', 1, T0 + minutes(7))
    await submitAndAccept(r, 't-a', 1, T0 + minutes(9))
    expect(r.store.getTask('t-a')?.status).toBe('done')
    await claim(r, 't-b', 2, T0 + minutes(7))
    await release(r, 't-b', 2, T0 + minutes(8))
    expect(await r.sweep(T0 + minutes(13))).toBe(1)
    const b2 = r.overdueSeqs('t-b').at(-1) as number
    // 停机期间另一张任务的条目把收件箱游标推过了这些事件：启动时不再逐条补处理，只靠按轮次的补偿。
    await r.append(createdDraft('t-z', { assignee: 'aa' }), 'user', T0 + minutes(14))
    await r.otherItem('t-z')
    expect(r.store.inboxCursor()).toBeGreaterThan(b2)
    await r.boot()
    // 只看最新状态的写法会把第一组记成 task_done、第二组记成 superseded。
    expect(r.summary('t-a')).toEqual([[`pick.${a.overdue}`, 'closed', 'task_running']])
    expect(r.summary('t-b')).toEqual(
      sorted([
        [`pick.${b.overdue}`, 'closed', 'task_running'],
        [`pick.${b2}`, 'open', null],
      ]),
    )
    expect(r.creations('t-a')).toBe(1)
    expect(r.creations('t-b')).toBe(2)
    await r.reconcileIsStable('t-a')
    await r.reconcileIsStable('t-b')
  })
})

describe('补处理与补偿用同一个"第一条结束事件"', () => {
  /**
   * 停机期间：领取（结束旧一轮）→ 放回。启动时从游标之后补处理，游标分别停在领取之前、领取与放回之间、
   * 放回之后；三种位置都按领取关闭（task_running，cause_seq 是领取那条）。
   */
  async function scenario(cursorAt: 'before' | 'between' | 'after') {
    const r = await rig()
    const { overdue } = await overdueTask(r, 't-1')
    await r.crash()
    const bump = async (at: number) => {
      await r.append(createdDraft(`t-z${at}`, { assignee: 'aa' }), 'user', at)
      await r.otherItem(`t-z${at}`)
    }
    const taken = await claim(r, 't-1', 1, T0 + minutes(7))
    if (cursorAt === 'between') await bump(T0 + minutes(7))
    const released = await release(r, 't-1', 1, T0 + minutes(8))
    if (cursorAt === 'after') await bump(T0 + minutes(9))
    const cursor = r.store.inboxCursor()
    if (cursorAt === 'before') expect(cursor).toBeLessThan(taken.seq)
    if (cursorAt === 'between') {
      expect(cursor).toBeGreaterThan(taken.seq)
      expect(cursor).toBeLessThan(released.seq)
    }
    if (cursorAt === 'after') expect(cursor).toBeGreaterThan(released.seq)
    await r.boot()
    expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'closed', 'task_running']])
    const closes = r.store.taskEvents('t-1').filter((e) => e.type === 'inbox.item_closed')
    expect(closes).toHaveLength(1)
    const close = closes[0]
    expect(close?.type === 'inbox.item_closed' && close.payload.cause_seq).toBe(taken.seq)
    expect(close?.type === 'inbox.item_closed' && close.payload.cause_actor).toBe('role:aa')
    expect(close?.type === 'inbox.item_closed' && close.payload.note).toBe(
      '任务已经有人接手，这条提醒自动关闭',
    )
    await r.reconcileIsStable('t-1')
  }
  test('游标在领取之前', () => scenario('before'))
  test('游标在领取与放回之间，仍按领取关闭', () => scenario('between'))
  test('游标在放回之后', () => scenario('after'))
})

describe('查没人来领条目时不截断', () => {
  test('实时关闭与启动补偿查 pick 来源的条目都不带上限（limit: -1）', async () => {
    const calls: unknown[] = []
    const r = await rig({
      ledger: (store) =>
        new Proxy(store, {
          get(target, key, receiver) {
            if (key === 'listInboxItems') {
              return (filter: Parameters<LedgerStore['listInboxItems']>[0]) => {
                if (filter?.source === 'pick') calls.push(filter.limit)
                return target.listInboxItems(filter)
              }
            }
            const value = Reflect.get(target, key, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })
    const { overdue } = await overdueTask(r, 't-1')
    await r.crash()
    await claim(r, 't-1', 1, T0 + minutes(7))
    await r.boot()
    expect(r.summary('t-1')).toEqual([[`pick.${overdue}`, 'closed', 'task_running']])
    // 正向前提：确实查过（启动补处理、补偿、实时都有）。
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.filter((limit) => limit !== -1)).toEqual([])
  })
})

describe('配置成只进日报', () => {
  test('来源 pick 覆盖为 digest 级：日报条目里列出它、单发计划为零、条目仍开着；被领走或忽略之后次日的日报不再列出', async () => {
    const config = must(parseInboxConfig({ levels: [{ source: 'pick', level: 'digest' }] }))
    const r = await rig({ config })
    const a = await overdueTask(r, 't-a', { goal: '整理甲' })
    const b = await overdueTask(r, 't-b', { goal: '整理乙' })
    const item = r.store.getInboxItem(`pick.${a.overdue}`) as InboxItemView
    expect(item.level).toBe('digest')
    const clock = new FakeClock(T0 + minutes(10))
    const pusher = createInboxPusher({ ledger: r.store, clock, config: () => config })
    cleanups.push(() => pusher.stop())
    // 单发计划：白天、渠道从没推过，也一条都没有。
    const open = r.store.listInboxItems({ state: 'open', limit: -1 })
    expect(open.filter((i) => i.source === 'pick')).toHaveLength(2)
    expect(planPushes(open, 'a', T0 + minutes(10), inboxCadence(config))).toEqual([])

    /** 计划时刻 at 的日报（日期是它的前一天）：返回那天的日报与条目正文。 */
    const digestBody = async (at: number) => {
      r.set(at)
      clock.time = at
      await pusher.fireReport(at)
      const date = new Date(at - 24 * 60 * 60 * 1000)
      const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      return {
        report: r.store.dailyReport(day),
        body: r.store.getInboxItem(`rpt.${day}`)?.body ?? null,
      }
    }
    const { body: first } = await digestBody(T0 + minutes(30))
    expect(first).toContain('没人来领或没来取、只进日报的任务 2 个：')
    expect(first).toContain('- 没人来领：整理甲')
    expect(first).toContain('- 没人来领：整理乙')
    // 进日报之后条目不关闭。
    expect(r.summary('t-a')).toEqual([[`pick.${a.overdue}`, 'open', null]])
    expect(r.summary('t-b')).toEqual([[`pick.${b.overdue}`, 'open', null]])

    // 甲被领走、乙被忽略：次日的日报不再列出（那天没别的事，日报照记、不进收件箱）。
    await claim(r, 't-a', 1, T0 + minutes(40))
    await r.append(
      {
        type: 'inbox.item_closed',
        task_id: 't-b',
        workspace: WS,
        payload: { item_id: `pick.${b.overdue}`, reason: 'dismissed', cause_actor: 'user' },
      },
      'hub',
      T0 + minutes(41),
    )
    const next = await digestBody(T0 + minutes(30) + minutes(24 * 60))
    expect(next.report).not.toBeNull()
    expect([next.report?.other.quiet_pickups, next.report?.waiting.unclaimed]).toEqual([0, 0])
    expect(next.body?.includes('没人来领') ?? false).toBe(false)
  })

  test('别的段落把日报条目撑到长度上限时，没人来领仍然列得出来（第二轮复核）', async () => {
    const config = must(parseInboxConfig({ levels: [{ source: 'pick', level: 'digest' }] }))
    const r = await rig({ config })
    // 二十五条只进日报的提醒，每条标题 200 多字：光这一段就超过条目正文的长度上限。
    for (let i = 0; i < 25; i++) {
      const created = await r.append(createdDraft(`t-r${i}`, { assignee: 'aa' }), 'user', T0)
      await r.append(
        {
          type: 'inbox.item_created',
          task_id: `t-r${i}`,
          workspace: WS,
          payload: {
            item_id: `sug.${created.seq}`,
            level: 'digest',
            source: 'suggestion',
            source_ref: `t-r${i}`,
            source_seq: created.seq,
            title: `建议 ${i} ${'长'.repeat(230)}`,
            body: '理由',
          },
        },
        'hub',
        T0,
      )
    }
    const a = await overdueTask(r, 't-a', { goal: '整理甲' })
    const clock = new FakeClock(T0 + minutes(30))
    const pusher = createInboxPusher({ ledger: r.store, clock, config: () => config })
    cleanups.push(() => pusher.stop())
    r.set(T0 + minutes(30))
    await pusher.fireReport(T0 + minutes(30))
    const digest = r.store
      .listInboxItems({ state: 'open', limit: -1 })
      .find((i) => i.id.startsWith('rpt.'))
    // 正向对照：那一段确实在里面，而且列不全了。
    expect(digest?.body.length ?? 0).toBeLessThanOrEqual(INBOX_BODY_MAX)
    expect(digest?.body).toMatch(/只进日报的其他提醒 25 条：[\s\S]*……另有 \d+ 项/)
    expect(digest?.body.includes('没人来领或没来取、只进日报的任务 1 个：')).toBe(true)
    expect(digest?.body.includes('- 没人来领：整理甲')).toBe(true)
    expect(r.summary('t-a')).toEqual([[`pick.${a.overdue}`, 'open', null]])
  })
})

describe('等待期间角色被删除或撤掉凭据', () => {
  test('提醒照样生成，正文按条件说"如果还在、还有权限"，不无条件保证能领', async () => {
    const roots: string[] = []
    cleanups.push(() => cleanRoots(roots))
    const home = await roleHome(roots, 'raindown-pick-body-')
    writePrincipal(home, 'aa', { name: '收通知', kind: 'automated', workspaces: [WS] })
    writePrincipal(home, 'cc', { name: '收通知', kind: 'automated', workspaces: [WS] })
    writeRegistry(home, [roleRecord(2, 'aa', 'automated'), roleRecord(3, 'cc', 'automated')])
    const r = await rig({ home })
    await r.append(createdDraft('t-del', { assignee: 'aa', plan: PLAN }), 'user', T0)
    await r.append(
      createdDraft('t-rev', { assignee: 'cc', plan: { role: 'cc', pickup_minutes: 5 } }),
      'user',
      T0,
    )
    // aa 被删除，cc 的凭据全部撤掉（登记表里确认已撤）。
    rmSync(principalPath(home, 'aa'))
    writeRegistry(home, [roleRecord(3, 'cc', 'automated', { revoked: true })])
    expect((await loadPrincipal(home, 'aa')).ok).toBe(false)
    const registry = JSON.parse(readFileSync(hubTokensPath(home), 'utf8')) as {
      tokens: { actor: string; revoked_at: string | null }[]
    }
    expect(
      registry.tokens.filter((t) => t.actor === 'role:cc').map((t) => t.revoked_at !== null),
    ).toEqual([true])

    expect(await r.sweep(T0 + minutes(5))).toBe(2)
    for (const [id, role] of [
      ['t-del', 'aa'],
      ['t-rev', 'cc'],
    ] as const) {
      const body = r.picks(id)[0]?.body ?? ''
      expect([id, body.includes(`这张任务指给了角色 ${role}，`)]).toEqual([id, true])
      expect(body).toContain('这个角色如果还在、还有权限，之后来领照样能领。')
      expect(body).toContain(`去角色页：/ui/roles/${role}`)
      // 没有条件限定的旧说法不出现。
      expect(body.includes('任务仍在待领，这个角色之后来领照样能领')).toBe(false)
      expect(body.includes('会收通知的角色')).toBe(false)
    }
  })
})

test('没人来领的正文：实际等的时间与设定不同时才写出设定的等待时长', () => {
  const at = (iso: string, minutes: number) =>
    pickBody({
      task_id: 't-1',
      role: 'aa',
      queued_at: iso,
      overdue_at: new Date(Date.parse(iso) + minutes * 60_000).toISOString(),
      pickup_minutes: 5,
    }).split('\n')[1]
  expect(at('2026-12-21T02:00:00.000Z', 5)).toBe(
    '这张任务指给了角色 aa，从 2026-12-21 10:00 进入待领时起等了 5 分钟，一直没人来领。',
  )
  expect(at('2026-12-21T02:00:00.000Z', 42)).toBe(
    '这张任务指给了角色 aa，从 2026-12-21 10:00 进入待领时起等了 42 分钟（设定的等待时长是 5 分钟），一直没人来领。',
  )
})
