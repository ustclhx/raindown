import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type BlockedReason,
  INBOX_TITLE_MAX,
  type InboxConfig,
  type LedgerEvent,
  parseInboxConfig,
} from '@raindown/core'
import {
  bindInboxLevels,
  createInboxReactor,
  type EventInput,
  type InboxReactor,
  type LedgerStore,
  startInbox,
} from '../src/index.ts'
import { createDelivery, deliveryDrafts, must, startTask, tempLedger } from './ledger-helpers.ts'

/**
 * 收件箱反应器（add-m1-inbox 3.1）：inbox spec "条目来源""默认分级""自动关闭"，
 * 以及幂等、续跑、投影重建一致。
 */

const WS = 'ws/product-app'
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

async function setup(config: Pick<InboxConfig, 'levels'> = { levels: [] }) {
  const l = await tempLedger()
  const cursorPath = join(l.dir, 'state', 'inbox-reactor.json')
  bindInboxLevels(l.store, () => config)
  const reactors: InboxReactor[] = []
  const newReactor = () => {
    const r = createInboxReactor({ ledger: l.store, cursorPath })
    r.start()
    reactors.push(r)
    return r
  }
  const reactor = newReactor()
  cleanups.push(() => {
    for (const r of reactors) r.stop()
    l.cleanup()
  })
  return { ...l, cursorPath, reactor, newReactor }
}

/** 建任务并由本人领下。 */
function running(store: LedgerStore, id: string, ws = WS) {
  createDelivery(store, id, ws)
  return startTask(store, id, { ws })
}

function block(
  store: LedgerStore,
  id: string,
  reason: Exclude<BlockedReason, 'claim_expired' | 'approval'>,
  ws = WS,
) {
  return must(store.append(deliveryDrafts(id, { ws })[`task.blocked:${reason}`], { actor: 'user' }))
}

/** 回答提问，任务回到进行中；返回恢复事件。 */
let replies = 0
function answer(store: LedgerStore, id: string) {
  const d = deliveryDrafts(id, { ws: WS, reply: `r-${++replies}` })
  const written = must(
    store.appendMany([d['task.replied'], d['task.unblocked']], { actor: 'user' }),
  )
  return written.at(-1) as LedgerEvent
}

const inboxEvents = (store: LedgerStore) =>
  store.eventsAfter(0, {}, 10_000).filter((e) => e.type.startsWith('inbox.'))

describe('条目来源', () => {
  test('提问保留八个标签、说明与推荐项；重建后不变', async () => {
    const { store, reactor } = await setup()
    running(store, 'reported')
    const options = Array.from({ length: 8 }, (_, i) => ({
      label: `方案 ${i}`,
      description: `说明 ${i}`,
    }))
    const base = deliveryDrafts('reported', { ws: WS })['task.blocked:question']
    const question = { text: '标题用哪个？', options, recommended: '方案 7' }
    const blocked = must(
      store.append({ ...base, payload: { ...base.payload, question } }, { actor: 'user' }),
    )
    await reactor.idle()
    const item = store.getInboxItem(`blk.${blocked.seq}`)
    expect(item?.options).toEqual(options.map((option) => option.label))
    expect(item?.body).toMatch(/^标题用哪个？\n/)
    expect(item?.body).toContain('方案 7（推荐）：说明 7')
    must(store.rebuild())
    expect(store.getInboxItem(`blk.${blocked.seq}`)?.options).toEqual(item?.options)
  })

  test('ws/product-app 的任务 blocked(question)：新增一个 Interrupt 条目，关联任务，操作为回复', async () => {
    const { store, reactor } = await setup()
    running(store, 't1')
    const blocked = block(store, 't1', 'question')
    await reactor.idle()
    const items = store.listInboxItems({ state: 'open' })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: `blk.${blocked.seq}`,
      level: 'interrupt',
      source: 'task',
      source_ref: 't1',
      reason: 'question',
      workspace: WS,
      task_id: 't1',
      actions: ['reply'],
      state: 'open',
      created_by: 'hub',
      closed: null,
    })
    expect(items[0]?.title).toContain(WS)
    expect(items[0]?.body).toContain('要对比哪几家')
    expect(items[0]?.body).toContain('三家（推荐）：只比头部三家')
    // 短 id 是创建事件 seq 的 base36
    const created = inboxEvents(store)[0] as LedgerEvent
    expect(items[0]?.short_id).toBe(created.seq.toString(36))
  })

  test('卡住后立刻恢复（同一批写入）不开条目；旧账本上已结束的卡住不补开', async () => {
    const { store, reactor } = await setup()
    running(store, 't1')
    const d = deliveryDrafts('t1', { ws: WS })
    must(
      store.appendMany([d['task.blocked:question'], d['task.replied'], d['task.unblocked']], {
        actor: 'user',
      }),
    )
    await reactor.idle()
    expect(inboxEvents(store)).toEqual([])
  })
})

describe('默认分级', () => {
  const cases = [
    ['question', 'interrupt'],
    ['other', 'decide'],
  ] as const
  test('按卡住原因取默认级别', async () => {
    const { store, reactor } = await setup()
    cases.forEach(([reason], i) => {
      running(store, `t${i}`)
      block(store, `t${i}`, reason)
    })
    await reactor.idle()
    const byTask = new Map(store.listInboxItems().map((it) => [it.task_id, it.level]))
    cases.forEach(([, level], i) => {
      expect(byTask.get(`t${i}`)).toBe(level)
    })
  })

  test('inbox.yaml 把 other 设为 Digest：之后的 other 只进摘要；写错的规则不影响其他规则', async () => {
    const parsed = must(
      parseInboxConfig({
        levels: [
          { reason: 'othr', level: 'interrupt' },
          { reason: 'other', level: 'Digest' },
          { source: 'task', workspace: 'ws/other', reason: 'question', level: 'decide' },
        ],
      }),
    )
    expect(parsed.errors.map((e) => e.rule_index)).toEqual([0])
    const { store, reactor } = await setup(parsed)
    running(store, 'a')
    block(store, 'a', 'other')
    running(store, 'b', 'ws/other')
    block(store, 'b', 'question', 'ws/other')
    running(store, 'c')
    block(store, 'c', 'question')
    await reactor.idle()
    const byTask = new Map(store.listInboxItems().map((it) => [it.task_id, it.level]))
    expect(byTask.get('a')).toBe('digest')
    expect(byTask.get('b')).toBe('decide')
    expect(byTask.get('c')).toBe('interrupt')
  })

  test('startInbox 读取 config/inbox.yaml 并热加载', async () => {
    const l = await tempLedger()
    const home = join(l.dir, 'home')
    mkdirSync(join(home, 'config'), { recursive: true })
    writeFileSync(
      join(home, 'config', 'inbox.yaml'),
      'levels:\n  - reason: other\n    level: digest\n  - reason: 42\n    level: decide\n',
    )
    const warnings: unknown[] = []
    const clock = { now: Date.now, setTimeout: () => () => {} }
    const inbox = await startInbox({
      flows: null,
      ledger: l.store,
      home,
      clock,
      watch: false,
      logger: { warn: (_m, d) => warnings.push(d) },
    })
    cleanups.push(() => {
      inbox.stop()
      l.cleanup()
    })
    expect(inbox.config().levels).toHaveLength(1)
    expect(warnings).toHaveLength(1)
    running(l.store, 't1')
    block(l.store, 't1', 'other')
    await inbox.idle()
    expect(l.store.listInboxItems()[0]?.level).toBe('digest')

    writeFileSync(join(home, 'config', 'inbox.yaml'), 'levels: []\n')
    await inbox.reloadConfig()
    running(l.store, 't2')
    block(l.store, 't2', 'other')
    await inbox.idle()
    expect(l.store.listInboxItems({ task_id: 't2' })[0]?.level).toBe('decide')
    // 之前的条目级别不变
    expect(l.store.listInboxItems({ task_id: 't1' })[0]?.level).toBe('digest')
  })
})

describe('自动关闭', () => {
  test('用户答复、任务回到 running：条目关闭，原因 task_running，答复者为 user', async () => {
    const { store, reactor } = await setup()
    running(store, 't1')
    block(store, 't1', 'question')
    await reactor.idle()
    expect(store.listInboxItems({ state: 'open' })).toHaveLength(1)
    const unblocked = answer(store, 't1')
    await reactor.idle()
    expect(store.listInboxItems({ state: 'open' })).toEqual([])
    const [item] = store.listInboxItems({ state: 'closed' })
    expect(item?.closed).toMatchObject({
      reason: 'task_running',
      by: 'hub',
      cause_actor: 'user',
      via: null,
    })
    const closedEvent = inboxEvents(store).at(-1)
    expect(closedEvent).toMatchObject({
      type: 'inbox.item_closed',
      task_id: 't1',
      payload: { cause_seq: unblocked.seq },
    })
  })

  test('取消：注明原因与操作的人', async () => {
    const { store, reactor } = await setup()
    running(store, 'c')
    block(store, 'c', 'question')
    await reactor.idle()
    expect(store.listInboxItems({ state: 'open' })).toHaveLength(1)
    must(store.append(deliveryDrafts('c', { ws: WS })['task.cancelled'], { actor: 'user' }))
    await reactor.idle()
    const [item] = store.listInboxItems({ state: 'closed' })
    expect(item?.closed).toMatchObject({ reason: 'task_cancelled', cause_actor: 'user' })
  })

  test('恢复后再次卡住开新条目，进入终态后关闭', async () => {
    const { store, reactor } = await setup()
    running(store, 't1')
    block(store, 't1', 'other')
    answer(store, 't1')
    block(store, 't1', 'question')
    await reactor.idle()
    expect(store.listInboxItems({ state: 'open' })).toHaveLength(1)
    must(store.append(deliveryDrafts('t1', { ws: WS })['task.cancelled'], { actor: 'user' }))
    await reactor.idle()
    expect(store.listInboxItems({ state: 'open' })).toEqual([])
  })
})

describe('幂等、续跑与重建', () => {
  test('重放源事件不重复开条目、不误关后来的条目；重建投影后条目一致', async () => {
    const { store, reactor } = await setup()
    running(store, 't1')
    const first = block(store, 't1', 'question')
    const unblock = answer(store, 't1')
    const second = block(store, 't1', 'question')
    await reactor.idle()
    const before = store.snapshot().inbox_items
    const seq = store.seq()
    // 直接重放旧事件：已存在的条目不重复创建，旧的 unblocked 不关闭后来开的条目
    const fresh = createInboxReactor({ ledger: store })
    for (const e of [first, unblock, second]) fresh.handle(e)
    await fresh.idle()
    expect(store.seq()).toBe(seq)
    expect(store.listInboxItems({ state: 'open' }).map((i) => i.id)).toEqual([`blk.${second.seq}`])

    must(store.rebuild())
    expect(store.snapshot().inbox_items).toEqual(before)
    // 重建只写 hub.rebuilt，反应器不因此写任何东西
    await reactor.idle()
    expect(store.seq()).toBe(seq + 1)
  })

  test('中枢重启：从上次处理的位置续跑，停机期间的卡住与恢复都被处理；没有游标文件时从账本推导', async () => {
    const { store, reactor, newReactor, cursorPath } = await setup()
    running(store, 't1')
    running(store, 't2')
    block(store, 't1', 'question')
    await reactor.idle()
    reactor.stop()
    expect(existsSync(cursorPath)).toBe(true)

    // 停机期间：t1 恢复，t2 卡住
    answer(store, 't1')
    block(store, 't2', 'other')
    const r2 = newReactor()
    await r2.idle()
    expect(store.listInboxItems({ state: 'open' }).map((i) => i.task_id)).toEqual(['t2'])
    expect(store.listInboxItems({ task_id: 't1' })[0]?.closed?.reason).toBe('task_running')
    r2.stop()

    const count = inboxEvents(store).length
    rmSync(cursorPath)
    expect(store.inboxCursor()).toBeGreaterThan(0)
    const r3 = newReactor()
    await r3.idle()
    expect(inboxEvents(store)).toHaveLength(count)
  })

  test('性质：随机事件序列 + 中途重启与重建，卡住的任务恰有一个未关闭条目，其余没有', async () => {
    const seen = { open: 0, closed: 0 }
    for (let seed = 1; seed <= 30; seed++) {
      let a = seed
      const rnd = () => {
        a = (a * 1103515245 + 12345) % 2147483648
        return a / 2147483648
      }
      const { store, newReactor } = await setup()
      let reactor = newReactor()
      const reasons = ['question', 'other'] as const
      const tasks: string[] = []
      const held = new Map<string, ReturnType<typeof running>>()
      for (let step = 0; step < 40; step++) {
        const roll = rnd()
        if (tasks.length === 0 || roll < 0.15) {
          const id = `t${tasks.length}`
          held.set(id, running(store, id))
          tasks.push(id)
          continue
        }
        if (roll < 0.2) {
          await reactor.idle()
          reactor.stop()
          reactor = newReactor()
          continue
        }
        if (roll < 0.25) {
          must(store.rebuild())
          continue
        }
        const id = tasks[Math.floor(rnd() * tasks.length)] as string
        const status = store.getTask(id)?.status
        const d = held.get(id) ?? deliveryDrafts(id, { ws: WS })
        const pick = rnd()
        if (status === 'running') {
          if (pick < 0.7) block(store, id, reasons[pick < 0.35 ? 0 : 1])
          else if (pick < 0.85) must(store.append(d['task.failed'], { actor: 'user' }))
          else must(store.append(d['task.cancelled'], { actor: 'user' }))
        } else if (status === 'blocked') {
          if (pick < 0.75) answer(store, id)
          else must(store.append(d['task.cancelled'], { actor: 'user' }))
        } else if (status === 'failed') {
          must(store.append(d['task.requeued'], { actor: 'user' }))
        } else if (status === 'queued') {
          held.set(id, startTask(store, id, { ws: WS }))
        }
        if (rnd() < 0.3) await reactor.idle()
      }
      await reactor.idle()
      for (const id of tasks) {
        const open = store.listInboxItems({ task_id: id, source: 'task', state: 'open' })
        const task = store.getTask(id)
        if (task?.status === 'blocked') {
          const lastBlocked = store
            .taskEvents(id)
            .filter((e) => e.type === 'task.blocked')
            .at(-1)
          expect(open.map((i) => i.id)).toEqual([`blk.${lastBlocked?.seq}`])
        } else expect(open).toEqual([])
      }
      for (const it of store.listInboxItems({ limit: 10_000 })) {
        if (it.state === 'open') seen.open++
        else seen.closed++
      }
      const snap = store.snapshot().inbox_items
      const seq = store.seq()
      must(store.rebuild())
      expect(store.snapshot().inbox_items).toEqual(snap)
      const again = newReactor()
      await again.idle()
      expect(store.seq()).toBe(seq + 1)
    }
    expect(seen.open).toBeGreaterThan(5)
    expect(seen.closed).toBeGreaterThan(20)
  }, 60_000)
})

describe('崩溃与写入失败后的兜底（PR #28 审查第 1 条）', () => {
  /** 包一层账本：fail(drafts) 为 true 时 appendMany 整体失败，模拟写入失败。 */
  function flaky(store: LedgerStore, fail: (drafts: readonly EventInput[]) => boolean) {
    return {
      ...store,
      appendMany(drafts: readonly EventInput[], opts: { actor: string }) {
        if (fail(drafts)) {
          return {
            ok: false as const,
            error: { kind: 'failure' as const, code: 'internal_error', message: '模拟写入失败' },
          }
        }
        return store.appendMany(drafts, opts)
      },
    } as LedgerStore
  }
  const hasCreate = (drafts: readonly EventInput[]) =>
    drafts.some((d) => d.type === 'inbox.item_created')

  /** 让 t1 处于卡住 A（已开条目 blk.A），返回卡住 A 的事件。 */
  async function blockedOnce() {
    const env = await setup()
    running(env.store, 't1')
    const a = block(env.store, 't1', 'question')
    await env.reactor.idle()
    expect(env.store.getInboxItem(`blk.${a.seq}`)?.state).toBe('open')
    return { ...env, a }
  }

  /** 回答后又卡住 B。 */
  function blockAgain(store: LedgerStore) {
    answer(store, 't1')
    return block(store, 't1', 'other')
  }

  test('旧版本在"关闭旧条目"与"开新条目"之间崩溃：重启后核对补开 blk.B', async () => {
    const { store, reactor, newReactor, a } = await blockedOnce()
    reactor.stop()
    const b = blockAgain(store)
    // 崩溃前只写出了关闭事件（cause_seq=B 把 inboxCursor 推过了 B）
    must(
      store.append(
        {
          task_id: 't1',
          workspace: WS,
          type: 'inbox.item_closed',
          payload: { item_id: `blk.${a.seq}`, reason: 'superseded', cause_seq: b.seq },
        },
        { actor: 'hub' },
      ),
    )
    expect(store.inboxCursor()).toBe(b.seq)
    const r2 = newReactor()
    await r2.idle()
    expect(store.listInboxItems({ state: 'open' }).map((i) => i.id)).toEqual([`blk.${b.seq}`])
  })

  test('关闭旧条目与开新条目一直写不进去：两者都不写，随后的核对一起补上', async () => {
    const { store, newReactor, reactor, a, cursorPath } = await blockedOnce()
    reactor.stop()
    let failing = true
    const r = createInboxReactor({
      ledger: flaky(store, () => failing),
      cursorPath,
    })
    r.start()
    cleanups.push(() => r.stop())
    const b = blockAgain(store)
    await r.idle()
    // 两条都没写：旧条目仍然 open，blk.B 不存在
    expect(store.getInboxItem(`blk.${a.seq}`)?.state).toBe('open')
    expect(store.getInboxItem(`blk.${b.seq}`)).toBeNull()
    expect(store.inboxCursor()).toBeLessThan(b.seq)
    failing = false
    r.reconcile()
    expect(store.getInboxItem(`blk.${a.seq}`)?.closed?.reason).toBe('superseded')
    expect(store.getInboxItem(`blk.${b.seq}`)?.state).toBe('open')
    // 重启不重复
    r.stop()
    const seq = store.seq()
    await newReactor().idle()
    expect(store.seq()).toBe(seq)
  })

  test('item_created 写入失败：同一轮 drain 的核对补开；一直失败时重启后补开', async () => {
    const { store, cursorPath, reactor } = await setup()
    reactor.stop()
    running(store, 't1')
    running(store, 't2')
    let failures = 1
    const r = createInboxReactor({
      ledger: flaky(store, (d) => hasCreate(d) && failures-- > 0),
      cursorPath,
    })
    r.start()
    const b1 = block(store, 't1', 'question')
    await r.idle()
    expect(store.getInboxItem(`blk.${b1.seq}`)?.state).toBe('open')
    r.stop()

    // 一直失败：游标照样推进，但重启后的核对会补开
    const broken = createInboxReactor({ ledger: flaky(store, hasCreate), cursorPath })
    broken.start()
    const b2 = block(store, 't2', 'question')
    await broken.idle()
    broken.stop()
    expect(store.getInboxItem(`blk.${b2.seq}`)).toBeNull()
    const healed = createInboxReactor({ ledger: store, cursorPath })
    healed.start()
    cleanups.push(() => healed.stop())
    await healed.idle()
    expect(store.getInboxItem(`blk.${b2.seq}`)?.state).toBe('open')
  })

  test('用户已收起的卡住条目，核对不会重新打开', async () => {
    const { store, reactor, newReactor } = await setup()
    running(store, 't1')
    const b = block(store, 't1', 'question')
    await reactor.idle()
    must(
      store.append(
        {
          task_id: 't1',
          workspace: WS,
          type: 'inbox.item_closed',
          payload: { item_id: `blk.${b.seq}`, reason: 'dismissed', via: 'web' },
        },
        { actor: 'user' },
      ),
    )
    reactor.stop()
    const seq = store.seq()
    const r2 = newReactor()
    await r2.idle()
    r2.reconcile()
    expect(store.seq()).toBe(seq)
    expect(store.listInboxItems({ state: 'open' })).toEqual([])
  })
})

describe('账本层的约束与脱敏', () => {
  test('重复创建、关闭不存在或已关闭的条目被拒绝；标题超长被截断，疑似密钥被脱敏', async () => {
    const { store } = await setup()
    const fakeToken = ['gh', 'p_', 'Z'.repeat(36)].join('')
    const created = must(
      store.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: 'prop.x',
            level: 'decide',
            source: 'proposal',
            source_ref: 'x',
            title: '长'.repeat(300),
            body: `日志里有 ${fakeToken}`,
          },
        },
        { actor: 'hub' },
      ),
    )
    expect(created.type).toBe('inbox.item_created')
    const item = store.getInboxItem('prop.x')
    expect(item?.title.length).toBe(INBOX_TITLE_MAX)
    expect(item?.body).not.toContain(fakeToken)
    expect(item?.body).toContain('[REDACTED:github-token]')
    const dup = store.append(
      {
        type: 'inbox.item_created',
        payload: {
          item_id: 'prop.x',
          level: 'decide',
          source: 'proposal',
          source_ref: 'x',
          title: 't',
        },
      },
      { actor: 'hub' },
    )
    expect(dup.ok ? null : dup.error.code).toBe('duplicate_item')
    const missing = store.append(
      { type: 'inbox.item_closed', payload: { item_id: 'prop.y', reason: 'dismissed' } },
      { actor: 'user' },
    )
    expect(missing.ok ? null : missing.error.code).toBe('not_found')
    must(
      store.append(
        {
          type: 'inbox.item_closed',
          payload: { item_id: 'prop.x', reason: 'dismissed', via: 'web' },
        },
        { actor: 'user' },
      ),
    )
    const again = store.append(
      { type: 'inbox.item_closed', payload: { item_id: 'prop.x', reason: 'dismissed' } },
      { actor: 'user' },
    )
    expect(again.ok ? null : again.error.code).toBe('item_closed')
    expect(store.getInboxItem('prop.x')?.closed).toMatchObject({ by: 'user', via: 'web' })
    const update = store.append(
      { type: 'inbox.item_updated', payload: { item_id: 'prop.x', level: 'digest' } },
      { actor: 'hub' },
    )
    expect(update.ok ? null : update.error.code).toBe('item_closed')
  })

  test('inbox.item_updated 改级别与顺延时间，重建后一致', async () => {
    const { store } = await setup()
    must(
      store.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: 'prop.z',
            level: 'interrupt',
            source: 'proposal',
            source_ref: 'z',
            title: 't',
          },
        },
        { actor: 'hub' },
      ),
    )
    must(
      store.append(
        {
          type: 'inbox.item_updated',
          payload: {
            item_id: 'prop.z',
            level: 'decide',
            deferred_until: '2026-10-25T00:00:00.000Z',
          },
        },
        { actor: 'hub' },
      ),
    )
    expect(store.getInboxItem('prop.z')).toMatchObject({
      level: 'decide',
      deferred_until: '2026-10-25T00:00:00.000Z',
    })
    const snap = store.snapshot().inbox_items
    must(store.rebuild())
    expect(store.snapshot().inbox_items).toEqual(snap)
  })
})
