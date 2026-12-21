import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { loadPrincipal, raindownPaths } from '@raindown/core'
import { sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { type EventInput, type LedgerStore, openLedger, openTokenStore } from '../src/index.ts'
import { readTokenRegistry } from '../src/server/tokens.ts'
import { must, tempLedger, WS } from './ledger-helpers.ts'
import {
  cleanRoots,
  principalPath,
  roleHome,
  roleRecord,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import {
  createdDraft,
  minutes,
  overdueDraft,
  releaseDraft,
  roleClaimDraft,
  T0,
} from './wake-ledger-fixtures.ts'

/**
 * 没人来领的检查函数（add-bot-access 4.1；task-ledger "没人来领的事件"，D13）。
 *
 * 直接调用 `sweepPickupOverdue`：账本用注入的时钟（`now` 是一个可以随意前后拨的变量），结果不随运行的
 * 钟点或日期变。带叫醒计划的入队用 1C 的夹具直接写账本（生产路径在 3B-2 之前不写计划）。
 */

const roots: string[] = []
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
  cleanRoots(roots)
})

const PLAN = { role: 'aa', pickup_minutes: 1 }

async function rig(o: { home?: string } = {}) {
  let now = T0
  const l =
    o.home === undefined
      ? await tempLedger({ now: () => now })
      : await (async () => {
          // 与角色文件、凭据登记表放在同一个临时主目录下的账本。
          const path = raindownPaths(o.home as string).ledgerDb
          mkdirSync(dirname(path), { recursive: true })
          const store = await openLedger(path, { now: () => now })
          return { path, store, cleanup: () => store.close() }
        })()
  cleanups.push(l.cleanup)
  const store: LedgerStore = l.store
  const warnings: unknown[] = []
  const logger = { warn: (message: string, detail?: unknown) => warnings.push([message, detail]) }
  const set = (ms: number) => {
    now = ms
  }
  const append = (draft: EventInput, actor: string, at = now) => {
    set(at)
    return must(store.append(draft, { actor, at }))
  }
  const sweep = (at: number) => {
    set(at)
    return sweepPickupOverdue(store, logger)
  }
  const overdue = (id: string) =>
    store.taskEvents(id).filter((e) => e.type === 'task.pickup_overdue')
  return { l, store, set, append, sweep, overdue, warnings }
}

describe('通知了没人来领', () => {
  test('期限之前不写；到期（恰好到截止时刻也算）写一条，role 是计划里的角色、queued_seq 是这次入队；任务仍待领；角色随后来领照常成功，记号清空', async () => {
    const r = await rig()
    const q = r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
    // 正向前提：它确实是候选。
    expect(r.store.pickupOverdueCandidates()).toEqual(['t-1'])
    expect(r.sweep(T0 + minutes(1) - 1)).toBe(0)
    expect(r.overdue('t-1')).toEqual([])
    expect(r.sweep(T0 + minutes(1))).toBe(1)
    const [event] = r.overdue('t-1')
    expect(event?.actor).toBe('hub')
    expect(event?.ts).toBe(new Date(T0 + minutes(1)).toISOString())
    expect(event?.payload).toEqual({ queued_seq: q.seq, role: 'aa' })
    expect(r.store.getTask('t-1')?.status).toBe('queued')
    expect(r.store.pickupOverdueRounds('t-1')).toEqual([
      { task_id: 't-1', seq: event?.seq as number },
    ])
    expect(r.store.pickupOverdueCandidates()).toEqual([])

    r.append(roleClaimDraft('t-1', 'aa', 1, T0 + minutes(90)), 'role:aa', T0 + minutes(3))
    expect(r.store.getTask('t-1')?.status).toBe('running')
    expect(r.store.pickupOverdueRounds('t-1')).toEqual([])
    expect(r.warnings).toEqual([])
  })

  test('没有叫醒计划的任务：没指派的、指派给自己来的角色（入队没带计划）都不写，过了很久也不写', async () => {
    const r = await rig()
    r.append(createdDraft('t-none'), 'user', T0)
    r.append(createdDraft('t-self', { assignee: 'aa' }), 'user', T0)
    // 正向对照：同时有一张带计划的，同一次检查写了它。
    r.append(createdDraft('t-plan', { assignee: 'aa', plan: PLAN }), 'user', T0)
    expect(r.store.pickupOverdueCandidates().sort()).toEqual(['t-plan', 't-self'])
    expect(r.sweep(T0 + minutes(60 * 24 * 30))).toBe(1)
    expect(r.overdue('t-none')).toEqual([])
    expect(r.overdue('t-self')).toEqual([])
    expect(r.overdue('t-plan')).toHaveLength(1)
    expect(r.sweep(T0 + minutes(60 * 24 * 60))).toBe(0)
    expect(r.warnings).toEqual([])
  })

  test('托管任务、已领走的任务都不在检查之内', async () => {
    const r = await rig()
    r.append(
      {
        type: 'task.created',
        task_id: 't-m',
        workspace: WS,
        payload: {
          contract: {
            kind: 'managed',
            goal: '托管',
            workspace: WS,
            role: 'developer',
            executor: 'fake',
          },
        },
      } as EventInput,
      'user',
      T0,
    )
    r.append(createdDraft('t-run', { assignee: 'aa', plan: PLAN }), 'user', T0)
    r.append(roleClaimDraft('t-run', 'aa', 1, T0 + minutes(90)), 'role:aa', T0 + minutes(0.5))
    expect(r.sweep(T0 + minutes(10))).toBe(0)
    expect(r.overdue('t-m')).toEqual([])
    expect(r.overdue('t-run')).toEqual([])
  })
})

describe('先后次序', () => {
  test('领取先提交：检查拿到候选之后、进写事务之前领取提交了，事务里重取到的已不是待领，不写', async () => {
    const r = await rig()
    r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
    r.set(T0 + minutes(2))
    let raced = 0
    const racing: Pick<LedgerStore, 'pickupOverdueCandidates' | 'withTaskSnapshot'> = {
      pickupOverdueCandidates: () => {
        const ids = r.store.pickupOverdueCandidates()
        // 候选是按投影找的；此刻领取抢先提交。
        must(
          r.store.append(roleClaimDraft('t-1', 'aa', 1, T0 + minutes(90)), {
            actor: 'role:aa',
            at: T0 + minutes(2),
          }),
        )
        raced++
        return ids
      },
      withTaskSnapshot: (id, fn) => r.store.withTaskSnapshot(id, fn),
    }
    expect(sweepPickupOverdue(racing)).toBe(0)
    expect(raced).toBe(1)
    expect(r.overdue('t-1')).toEqual([])
    expect(r.store.getTask('t-1')?.status).toBe('running')
  })

  test('超时先提交：写一条，随后领取照常成功', async () => {
    const r = await rig()
    r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
    expect(r.sweep(T0 + minutes(2))).toBe(1)
    const claimed = r.store.append(roleClaimDraft('t-1', 'aa', 1, T0 + minutes(90)), {
      actor: 'role:aa',
      at: T0 + minutes(2),
    })
    expect(claimed.ok).toBe(true)
    expect(r.store.getTask('t-1')?.status).toBe('running')
    expect(r.overdue('t-1')).toHaveLength(1)
  })

  test('重复扫描：同一轮只写一条，之后再扫（包括更晚的时间）都是 0', async () => {
    const r = await rig()
    r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
    expect(r.sweep(T0 + minutes(2))).toBe(1)
    expect(r.sweep(T0 + minutes(2))).toBe(0)
    expect(r.sweep(T0 + minutes(500))).toBe(0)
    expect(r.overdue('t-1')).toHaveLength(1)
    expect(r.warnings).toEqual([])
  })

  test('两次入队：放回待领后按新的入队重新计时，旧一轮不再写；新一轮到期写一条，queued_seq 指向放回', async () => {
    const r = await rig()
    const plan = { role: 'aa', pickup_minutes: 10 }
    r.append(createdDraft('t-1', { assignee: 'aa', plan }), 'user', T0)
    // 第一轮期限之前被领走、又被放回（新一轮从放回起计 10 分钟）。
    r.append(roleClaimDraft('t-1', 'aa', 1, T0 + minutes(90)), 'role:aa', T0 + minutes(5))
    const released = r.append(releaseDraft('t-1', 'aa', 1, plan), 'user', T0 + minutes(8))
    // 第一轮的期限（T0+10）过了，但新一轮（T0+18）还没到：不写。
    expect(r.sweep(T0 + minutes(12))).toBe(0)
    expect(r.sweep(T0 + minutes(18) - 1)).toBe(0)
    expect(r.overdue('t-1')).toEqual([])
    expect(r.sweep(T0 + minutes(18))).toBe(1)
    expect(r.overdue('t-1').map((e) => e.payload)).toEqual([
      { queued_seq: released.seq, role: 'aa' },
    ])

    // 两轮都超时：各自写一条，各自指向自己的入队。
    const r2 = await rig()
    const q1 = r2.append(createdDraft('t-2', { assignee: 'aa', plan: PLAN }), 'user', T0)
    expect(r2.sweep(T0 + minutes(1))).toBe(1)
    r2.append(roleClaimDraft('t-2', 'aa', 1, T0 + minutes(90)), 'role:aa', T0 + minutes(2))
    const q2 = r2.append(releaseDraft('t-2', 'aa', 1, PLAN), 'user', T0 + minutes(3))
    expect(r2.sweep(T0 + minutes(4))).toBe(1)
    expect(r2.sweep(T0 + minutes(9))).toBe(0)
    expect(r2.overdue('t-2').map((e) => e.payload)).toEqual([
      { queued_seq: q1.seq, role: 'aa' },
      { queued_seq: q2.seq, role: 'aa' },
    ])
  })

  test('放回时没带计划的新一轮：不再写（计划只看最近一次入队）', async () => {
    const r = await rig()
    r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
    r.append(roleClaimDraft('t-1', 'aa', 1, T0 + minutes(90)), 'role:aa', T0 + minutes(0.5))
    r.append(releaseDraft('t-1', 'aa', 1), 'user', T0 + minutes(0.7))
    expect(r.sweep(T0 + minutes(60))).toBe(0)
    expect(r.overdue('t-1')).toEqual([])
  })

  test('停机跨过期限：账本关掉、过了期限再打开，第一次检查写一条，时间是检查的时刻', async () => {
    const r = await rig()
    const q = r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
    expect(r.sweep(T0 + minutes(0.5))).toBe(0)
    r.store.close()
    const reopened = await openLedger(r.l.path, { now: () => T0 + minutes(45) })
    cleanups.push(() => reopened.close())
    expect(sweepPickupOverdue(reopened)).toBe(1)
    const events = reopened.taskEvents('t-1').filter((e) => e.type === 'task.pickup_overdue')
    expect(events.map((e) => [e.ts, e.payload])).toEqual([
      [new Date(T0 + minutes(45)).toISOString(), { queued_seq: q.seq, role: 'aa' }],
    ])
    expect(sweepPickupOverdue(reopened)).toBe(0)
  })

  test('时钟回拨：回到期限之前不写、不出错；已经写过的不撤销，回拨后再扫也不再写', async () => {
    const r = await rig()
    r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0 + minutes(10))
    r.append(createdDraft('t-2', { assignee: 'aa', plan: PLAN }), 'user', T0 + minutes(10))
    // 时钟回到入队之前：不写，不报错。
    expect(r.sweep(T0)).toBe(0)
    expect(r.sweep(T0 + minutes(10.5))).toBe(0)
    expect(r.warnings).toEqual([])
    expect(r.overdue('t-1')).toEqual([])
    // 正常到期写两条，再回拨：不撤销、不再写、不出错。
    expect(r.sweep(T0 + minutes(11))).toBe(2)
    expect(r.sweep(T0 + minutes(5))).toBe(0)
    expect(r.overdue('t-1')).toHaveLength(1)
    expect(r.overdue('t-2')).toHaveLength(1)
    expect(r.store.getTask('t-1')?.status).toBe('queued')
    expect(r.warnings).toEqual([])
  })
})

describe('等待期间改了角色', () => {
  /**
   * 角色文件、凭据登记表与账本在同一个临时主目录里；检查函数不读角色文件，期限取入队事件上记的分钟数。
   * 三组（删掉叫醒方式、删除角色、撤销全部凭据）各一张任务，另有一组把等待时长从 1 分钟改成 60 分钟：
   * 都在入队时的期限（1 分钟）写入。凭据用登记表真的撤掉，并回读确认。
   */
  test('删掉叫醒方式、删除角色、撤销全部凭据、改长等待时长：都按入队时的计划在期限后写入', async () => {
    const home = await roleHome(roots, 'raindown-overdue-change-')
    const file = (wake?: { url: string; pickup_minutes: number }) => ({
      name: '收通知',
      kind: 'automated' as const,
      workspaces: [WS],
      ...(wake === undefined ? {} : { wake }),
    })
    const wake = { url: 'http://127.0.0.1:9/wake', pickup_minutes: 1 }
    for (const id of ['aa', 'bb', 'cc', 'dd']) writePrincipal(home, id, file(wake))
    writeRegistry(home, [
      roleRecord(2, 'aa', 'automated'),
      roleRecord(3, 'bb', 'automated'),
      roleRecord(4, 'cc', 'automated'),
      roleRecord(5, 'dd', 'automated'),
    ])
    const r = await rig({ home })
    expect(r.l.path).toBe(raindownPaths(home).ledgerDb)
    for (const id of ['aa', 'bb', 'cc', 'dd']) {
      r.append(
        createdDraft(`t-${id}`, { assignee: id, plan: { role: id, pickup_minutes: 1 } }),
        'user',
        T0,
      )
    }

    // aa 删掉叫醒方式；bb 整个角色删掉；cc 的凭据经登记表全部撤销；dd 的等待时长改成 60 分钟。
    writePrincipal(home, 'aa', file())
    rmSync(principalPath(home, 'bb'))
    const tokens = must(await openTokenStore(home))
    const cc = tokens.roleCredentials('cc')
    expect(cc).toHaveLength(1)
    for (const cred of cc) expect((await tokens.revoke(cred.id)).ok).toBe(true)
    await tokens.close()
    writePrincipal(home, 'dd', file({ ...wake, pickup_minutes: 60 }))
    // 正向前提：改动确实生效了（重新打开登记表回读，cc 的凭据都已撤销）。
    const aa = await loadPrincipal(home, 'aa')
    expect(aa.ok && aa.data.wake === undefined).toBe(true)
    expect((await loadPrincipal(home, 'bb')).ok).toBe(false)
    const dd = await loadPrincipal(home, 'dd')
    expect(dd.ok && dd.data.wake?.pickup_minutes).toBe(60)
    const reread = must(await readTokenRegistry(home)) ?? []
    const ccRecords = reread.filter((t) => t.actor === 'role:cc')
    expect(ccRecords.length).toBe(1)
    expect(ccRecords.every((t) => t.revoked_at !== null)).toBe(true)

    expect(r.sweep(T0 + minutes(1))).toBe(4)
    for (const id of ['aa', 'bb', 'cc', 'dd']) {
      expect([id, r.overdue(`t-${id}`).map((e) => e.payload)]).toEqual([
        id,
        [{ queued_seq: r.store.taskEvents(`t-${id}`)[0]?.seq as number, role: id }],
      ])
    }
  })
})

describe('写入被拒时', () => {
  test('某一张写入失败只记下任务编号与错误码，继续检查下一张', async () => {
    const r = await rig()
    r.append(createdDraft('t-1', { assignee: 'aa', plan: PLAN }), 'user', T0)
    r.append(createdDraft('t-2', { assignee: 'aa', plan: PLAN }), 'user', T0)
    // 让 t-1 的写入被账本拒绝：事务里抢先写一条同一轮的超时，检查自己的那条就成了"同一轮第二条"。
    const failing: Pick<LedgerStore, 'pickupOverdueCandidates' | 'withTaskSnapshot'> = {
      pickupOverdueCandidates: () => r.store.pickupOverdueCandidates(),
      withTaskSnapshot: (id, fn) =>
        r.store.withTaskSnapshot(id, (snap, tx) => {
          if (id === 't-1' && snap.last_queued) {
            tx.append([overdueDraft(id, snap.last_queued.seq, 'aa')], { actor: 'hub' })
            return fn({ ...snap, pickup_overdue_seq: null }, tx)
          }
          return fn(snap, tx)
        }),
    }
    r.set(T0 + minutes(2))
    const warned: unknown[] = []
    expect(sweepPickupOverdue(failing, { warn: (m, d) => warned.push([m, d]) })).toBe(1)
    expect(warned).toEqual([['没人来领的检查写入失败', { task_id: 't-1', code: 'invalid_event' }]])
    // 失败的整笔回滚（连同抢先写的那条），另一张照常写入。
    expect(r.overdue('t-1')).toEqual([])
    expect(r.overdue('t-2')).toHaveLength(1)
  })
})
