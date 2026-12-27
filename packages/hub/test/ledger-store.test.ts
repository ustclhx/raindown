import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  type LedgerEvent,
  ledgerEvent,
  openDatabase,
  TASK_STATUSES,
  type TaskStatus,
  taskView,
} from '@raindown/core'
import { type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import {
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  must,
  startTask,
  stepClock,
  sys,
  tempLedger,
  WS,
} from './ledger-helpers.ts'

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
})
async function ledger(opts: Parameters<typeof tempLedger>[0] = {}) {
  const l = await tempLedger(opts)
  cleanups.push(l.cleanup)
  return l
}

const user = { actor: 'user' }
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code)

describe('append：事件与投影同事务写入', () => {
  test('写入分配 seq 与 ts，投影同步更新，事件符合 ledgerEvent schema', async () => {
    const { store } = await ledger()
    expect(store.seq()).toBe(0)
    const e = createDelivery(store, 't1')
    expect(e.seq).toBe(1)
    expect(ledgerEvent.parse(e)).toEqual(e)
    expect(e.actor).toBe('user')
    const task = store.getTask('t1')
    expect(taskView.parse(task)).toEqual(task as never)
    expect(task).toMatchObject({
      id: 't1',
      status: 'queued',
      claim: null,
      created_by: 'user',
      created_at: e.ts,
      updated_at: e.ts,
    })
    expect(store.seq()).toBe(1)
  })

  test('状态变化留下事件，此前的事件保持不变（task-ledger "只追加"）', async () => {
    const { store } = await ledger()
    createDelivery(store, 't1')
    const before = store.eventsAfter(0)
    startTask(store, 't1')
    const after = store.eventsAfter(0)
    expect(after.slice(0, before.length)).toEqual(before)
    expect(after.slice(before.length).map((e) => e.type)).toEqual(['task.claimed'])
    expect(store.getTask('t1')?.status).toBe('running')
  })

  test('events 表只追加：UPDATE / DELETE 被触发器拒绝', async () => {
    const { store, path } = await ledger()
    createDelivery(store, 't1')
    const db = await openDatabase(path)
    try {
      expect(() => db.exec("UPDATE events SET actor = 'x'")).toThrow(/append-only/)
      expect(() => db.exec('DELETE FROM events')).toThrow(/append-only/)
    } finally {
      db.close()
    }
    expect(store.eventsAfter(0)[0]?.actor).toBe('user')
  })

  test('信封或载荷不合法、类型不认识：invalid_event，不写任何东西', async () => {
    const { store } = await ledger()
    const created = deliveryDrafts('t1')['task.created']
    expect(codeOf(store.append({ ...created, workspace: 'nope' }, user))).toBe('invalid_event')
    expect(codeOf(store.append(created, { actor: 'bad actor' }))).toBe('invalid_event')
    const old = { type: 'node.registered', payload: { node_id: 'n1' } } as unknown as EventInput
    expect(codeOf(store.append(old, sys))).toBe('invalid_event')
    expect(store.seq()).toBe(0)
    expect(store.getTask('t1')).toBeNull()
  })

  test('appendMany 原子：后一条不合法时前一条也不写', async () => {
    const { store } = await ledger()
    createDelivery(store, 't1')
    const d = deliveryDrafts('t1')
    const r = store.appendMany([d['task.claimed'], d['task.claimed']], user)
    expect(codeOf(r)).toBe('invalid_transition')
    expect(store.seq()).toBe(1)
    expect(store.getTask('t1')?.status).toBe('queued')
    expect(store.activeClaim('t1')).toBeNull()
  })

  test('appendMany 的 actors 逐条覆盖身份：缺省项用 actor，每条仍按写入身份白名单校验', async () => {
    const { store } = await ledger()
    createDelivery(store, 't1')
    const d = startTask(store, 't1')
    must(store.append(d['task.blocked:question'], user))
    const before = store.seq()
    const other = deliveryDrafts('t2')['task.created']
    // 覆盖成白名单之外的身份：整个事务不写。
    const r = store.appendMany([other, d['task.replied']], {
      actor: 'user',
      actors: [undefined, 'hub'],
    })
    expect(codeOf(r)).toBe('actor_mismatch')
    expect(store.getTask('t2')).toBeNull()
    expect(store.seq()).toBe(before)
    const written = must(
      store.appendMany([other, d['task.replied']], { actor: 'hub', actors: [undefined, 'user'] }),
    )
    expect(written.map((e) => [e.type, e.actor])).toEqual([
      ['task.created', 'hub'],
      ['task.replied', 'user'],
    ])
  })

  test('appendMany 的 actors 长度与事件数不一致：invalid_arguments，整体不写', async () => {
    const { store } = await ledger()
    const drafts = ['t1', 't2'].map((id) => deliveryDrafts(id)['task.created'])
    for (const actors of [['user'], ['user', undefined, 'hub']])
      expect(codeOf(store.appendMany(drafts, { actor: 'user', actors }))).toBe('invalid_arguments')
    expect(store.seq()).toBe(0)
  })

  test('appendMany 中后面的事件看到前面事件的投影，同一批时间相同', async () => {
    const { store } = await ledger()
    createDelivery(store, 't1')
    const d = startTask(store, 't1')
    must(store.append(d['task.blocked:question'], user))
    const events = must(store.appendMany([d['task.replied'], d['task.unblocked']], user))
    expect(events.map((e) => e.seq)).toEqual([4, 5])
    expect(events[0]?.ts).toBe(events[1]?.ts as string)
    expect(store.getTask('t1')).toMatchObject({ status: 'running', blocked: null })
  })

  test('一致性检查：信封项目和合同、任务的项目不一致都拒绝', async () => {
    const { store } = await ledger()
    createDelivery(store, 't1')
    expect(
      codeOf(store.append(deliveryDrafts('t1', { ws: 'ws/other' })['task.cancelled'], user)),
    ).toBe('invalid_event')
    const created = deliveryDrafts('t2')['task.created']
    const contract = deliveryContractOf({ workspace: 'ws/other' })
    expect(
      codeOf(store.append({ ...created, payload: { ...created.payload, contract } }, user)),
    ).toBe('invalid_event')
  })

  test('幂等键在投影中唯一：直接追加重复键返回 idempotency_conflict', async () => {
    const { store } = await ledger()
    const withKey = (id: string) => {
      const created = deliveryDrafts(id)['task.created']
      const contract = deliveryContractOf({ idempotency_key: 'k1' })
      return { ...created, payload: { ...created.payload, contract } }
    }
    must(store.append(withKey('t1'), user))
    expect(codeOf(store.append(withKey('t2'), user))).toBe('idempotency_conflict')
    expect(store.findTaskByIdempotencyKey('k1')?.id).toBe('t1')
  })
})

// ---------------------------------------------------------------------------
// 状态机：每种状态 × 每种任务事件
// ---------------------------------------------------------------------------

type DraftKey = keyof ReturnType<typeof deliveryDrafts>
const HUB_WRITES: readonly DraftKey[] = ['task.checked']

/** 期望矩阵，直接按 task-ledger spec "任务状态的转换" 手写；身份与关联的校验见 ledger-delivery。 */
const ALLOWED: Record<TaskStatus | 'none', DraftKey[]> = {
  none: ['task.created'],
  queued: ['task.claimed', 'task.cancelled'],
  running: [
    'task.submitted',
    'task.blocked:question',
    'task.blocked:other',
    'task.failed',
    'task.cancelled',
  ],
  verifying: ['task.accepted', 'task.returned', 'task.cancelled'],
  blocked: ['task.replied', 'task.cancelled'],
  // 完成后只有本人退回（owner_return）能重新排队，手动重试不行。
  done: [],
  failed: ['task.requeued'],
  cancelled: [],
}
const STATUS_AFTER: Partial<Record<DraftKey, TaskStatus>> = {
  'task.created': 'queued',
  'task.claimed': 'running',
  'task.submitted': 'verifying',
  'task.accepted': 'done',
  'task.returned': 'running',
  'task.blocked:question': 'blocked',
  'task.blocked:other': 'blocked',
  'task.failed': 'failed',
  'task.cancelled': 'cancelled',
  'task.requeued': 'queued',
}

const write = (store: LedgerStore, key: DraftKey) =>
  store.append(deliveryDrafts('t')[key], HUB_WRITES.includes(key) ? sys : user)

/** 把任务 t 带到指定状态。 */
function reach(store: LedgerStore, status: TaskStatus | 'none') {
  if (status === 'none') return
  const path: Record<TaskStatus, DraftKey[]> = {
    queued: [],
    running: ['task.claimed'],
    verifying: ['task.claimed', 'task.submitted', 'task.checked'],
    blocked: ['task.claimed', 'task.blocked:question'],
    done: ['task.claimed', 'task.submitted', 'task.checked', 'task.accepted'],
    failed: ['task.claimed', 'task.failed'],
    cancelled: ['task.cancelled'],
  }
  createDelivery(store, 't')
  for (const key of path[status]) must(write(store, key))
  expect(store.getTask('t')?.status).toBe(status)
}

describe('状态机：合法与非法转换', () => {
  const keys = Object.keys(deliveryDrafts('t')) as DraftKey[]
  for (const status of ['none', ...TASK_STATUSES] as const) {
    test(`${status}：${ALLOWED[status].join('、') || '什么都不接受'}`, async () => {
      for (const key of keys) {
        const { store } = await ledger()
        reach(store, status)
        const before = store.seq()
        const prev = store.getTask('t')
        const allowed = ALLOWED[status].includes(key)
        const r = write(store, key)
        expect([key, r.ok]).toEqual([key, allowed])
        expect(store.seq()).toBe(allowed ? before + 1 : before)
        if (allowed) expect(store.getTask('t')?.status).toBe(STATUS_AFTER[key] ?? prev?.status)
        else expect(store.getTask('t')).toEqual(prev)
      }
    })
  }

  test('已完成的任务不能再领（spec 场景）', async () => {
    const { store } = await ledger()
    reach(store, 'done')
    const before = store.seq()
    expect(codeOf(write(store, 'task.claimed'))).toBe('invalid_transition')
    expect(store.getTask('t')?.status).toBe('done')
    expect(store.getTask('t')?.finished_at).not.toBeNull()
    expect(store.seq()).toBe(before)
  })
})

// ---------------------------------------------------------------------------
// 读取接口、订阅、备份
// ---------------------------------------------------------------------------

describe('LedgerReader', () => {
  test('eventsAfter：按 seq、过滤与 limit', async () => {
    const { store } = await ledger()
    createDelivery(store, 'a')
    createDelivery(store, 'b', 'ws/other')
    const d = startTask(store, 'a')
    must(store.append(d['task.blocked:question'], user))
    expect(store.eventsAfter(0).map((e) => e.seq)).toEqual([1, 2, 3, 4])
    expect(store.eventsAfter(2).map((e) => e.seq)).toEqual([3, 4])
    expect(store.eventsAfter(0, { task_id: 'a' }).map((e) => e.seq)).toEqual([1, 3, 4])
    expect(store.eventsAfter(0, { workspace: 'ws/other' }).map((e) => e.task_id)).toEqual(['b'])
    expect(store.eventsAfter(0, {}, 2).map((e) => e.seq)).toEqual([1, 2])
    for (const e of store.eventsAfter(0)) ledgerEvent.parse(e)
  })

  test('subscribe：提交后按序回调；失败的写入不通知；取消订阅后不再回调', async () => {
    const { store } = await ledger()
    const seen: LedgerEvent[] = []
    const seqAtCallback: number[] = []
    const off = store.subscribe((e) => {
      seen.push(e)
      seqAtCallback.push(store.seq())
    })
    store.subscribe(() => {
      throw new Error('坏订阅者不影响写入')
    })
    createDelivery(store, 't')
    const d = deliveryDrafts('t')
    must(store.appendMany([d['task.claimed'], d['task.blocked:question']], user))
    store.append(d['task.claimed'], user) // 非法
    expect(seen.map((e) => e.seq)).toEqual([1, 2, 3])
    // appendMany 的两条事件在整个事务提交后才通知，回调时 seq 已是 3
    expect(seqAtCallback).toEqual([1, 3, 3])
    off()
    must(store.append(d['task.cancelled'], user))
    expect(seen).toHaveLength(3)
  })

  test('重新打开后数据仍在', async () => {
    const { store, path } = await ledger()
    createDelivery(store, 't')
    store.close()
    const again = await openLedger(path)
    try {
      expect(again.seq()).toBe(1)
      expect(again.getTask('t')?.status).toBe('queued')
    } finally {
      again.close()
    }
  })
})

describe('backupTo', () => {
  test('VACUUM INTO 生成可打开的一致副本', async () => {
    const { store, dir } = await ledger()
    createDelivery(store, 't')
    startTask(store, 't')
    const target = join(dir, "backup's.db")
    store.backupTo(target)
    expect(existsSync(target)).toBe(true)
    const copy = await openLedger(target)
    try {
      expect(copy.seq()).toBe(2)
      expect(copy.snapshot()).toEqual(store.snapshot())
    } finally {
      copy.close()
    }
  })
})

describe('rebuild（task-ledger "投影可重建"）', () => {
  test('删除投影后重建：每张任务与全部投影一致；写 hub.rebuilt', async () => {
    const { store, path } = await ledger({ now: stepClock() })
    createDelivery(store, 'a')
    createDelivery(store, 'b')
    const a = startTask(store, 'a')
    must(store.append(a['task.submitted'], user))
    must(store.append(a['task.checked'], sys))
    must(store.append(a['task.accepted'], user))
    const b = startTask(store, 'b', { claim: 'c-00000000000000bb' })
    must(store.append(b['task.blocked:question'], user))
    const before = [store.getTask('a'), store.getTask('b')]
    const hard = store.snapshot()

    // 模拟投影被清空（另开连接直接删）
    const db = await openDatabase(path)
    db.exec('DELETE FROM tasks; DELETE FROM task_claims; DELETE FROM task_submissions;')
    db.close()
    expect(store.getTask('a')).toBeNull()

    const seqBefore = store.seq()
    const r = must(store.rebuild())
    expect(r).toMatchObject({ events_replayed: seqBefore, ledger_seq: seqBefore + 1 })
    expect(store.eventsAfter(seqBefore)[0]).toMatchObject({ type: 'hub.rebuilt', actor: 'hub' })
    expect(store.snapshot()).toEqual(hard)
    expect([store.getTask('a'), store.getTask('b')]).toEqual(before)
  })

  test('账本自相矛盾时重建失败并保留原投影', async () => {
    const { store, path } = await ledger()
    createDelivery(store, 't')
    // 绕过 store 写入一条非法事件（只追加，触发器允许 INSERT）
    const db = await openDatabase(path)
    db.prepare(
      'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('2026-10-24T00:00:00.000Z', 'task.failed', WS, 't', 'user', '{"message":"x"}')
    db.close()
    const snap = store.snapshot()
    expect(codeOf(store.rebuild())).toBe('ledger_inconsistent')
    expect(store.snapshot()).toEqual(snap)
  })
})
