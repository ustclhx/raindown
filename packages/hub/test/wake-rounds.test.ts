import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { loadPrincipalSync } from '@raindown/core'
import type { EventInput } from '../src/index.ts'
import { createWakeState } from '../src/wake/state.ts'
import {
  answerDrafts,
  askDraft,
  awaitOf,
  claimedTask,
  reclaimDraft,
  returnDraft,
  submitDrafts,
  tryWrite,
  write,
} from './connect-ledger-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { cleanRoots, principalPath } from './roles-fixtures.ts'
import { createdDraft, minutes, roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'
import { type Rig, type RoundRole, roundRig } from './wake-round-fixtures.ts'

/**
 * 补发、同一轮只叫一次、名额空出和重启后再看一遍、没来领没来取的时限（add-bot-connect D16，tasks 5.2–5.5）。
 * 接收端是本机的真实端口，时钟是假的。
 */

const roots: string[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const rig = (
  roles: Record<string, RoundRole> = { aa: {} },
  o: Parameters<typeof roundRig>[3] = {},
) => roundRig(roots, cleanups, roles, o)

const SECOND = 1000
const planned = (id: string, role = 'aa') =>
  createdDraft(id, { assignee: role, plan: { role, pickup_minutes: 15 } })
/** 假时钟此刻是第几分钟。 */
const now = (r: Rig) => (r.clock.now() - T0) / minutes(1)
/** 此刻写一批事件，等发送有结果；返回最后一条的序号。 */
const put = async (r: Rig, drafts: EventInput | EventInput[], role = 'aa') => {
  const seq = write(r.store, now(r), drafts, role)
  await r.idle()
  return seq
}
const claim = (r: Rig, id: string, n: number, role = 'aa') =>
  put(r, roleClaimDraft(id, role, n, r.clock.now() + minutes(600)), role)
const results = (r: Rig, role = 'aa') => r.svc.sender.recent(role).map((x) => x.result)
const tasksOf = (r: Rig, role = 'aa') =>
  r.svc.sender.recent(role).map((x) => x.triggers.map((t) => t.task_id))
const overdue = (r: Rig) => r.store.pickupOverdueRounds().map((x) => x.task_id)

describe('确定没收到的补发', () => {
  test('先拒绝连接、40 秒后恢复：三分钟内送到恰好一次', async () => {
    const r = await rig()
    await r.down()
    await put(r, planned('t-1'))
    await r.advance(30 * SECOND)
    expect(results(r)).toEqual(['unreachable', 'unreachable'])
    await r.advance(10 * SECOND)
    await r.up()
    await r.advance(80 * SECOND)
    expect(results(r)).toEqual(['unreachable', 'unreachable', 'ok'])
    expect(r.received.length).toBe(1)
    await r.advance(minutes(10))
    expect(r.received.length).toBe(1)
  })

  for (const status of [429, 503]) {
    test(`先回 ${status}：30 秒后补到，编号与第一次相同，之后不再发`, async () => {
      const r = await rig()
      r.reply(status)
      await put(r, planned('t-1'))
      r.reply(200)
      await r.advance(29 * SECOND)
      expect(r.received.length).toBe(1)
      await r.advance(1 * SECOND)
      expect(results(r)).toEqual([`http_${status}`, 'ok'])
      const [first, second] = r.ids()
      expect(first === second && first !== '').toBe(true)
      await r.advance(minutes(10))
      expect(r.received.length).toBe(2)
    })
  }

  for (const [name, reply, result] of [
    ['收下后不回应', 'hang', 'timeout'],
    ['收下后断开', 'drop', 'unreachable'],
    ['回 500', 500, 'http_500'],
    ['回 404', 404, 'http_404'],
    ['要求跳转', 307, 'redirect_refused'],
  ] as const) {
    test(`${name}：不补，到时限没人来领照常提醒使用者`, async () => {
      const r = await rig({ aa: {} }, { httpTimeoutMs: 150 })
      r.reply(reply)
      await put(r, planned('t-1'))
      r.reply(200)
      await r.to(14)
      expect(results(r)).toEqual([result])
      expect(r.received.length).toBe(1)
      expect(r.sweep()).toBe(0)
      await r.to(15)
      expect(r.sweep()).toBe(1)
    })
  }

  test('三次都没送到就不再叫，重启也不再叫，到时提醒使用者', async () => {
    const r = await rig()
    r.reply(503)
    await put(r, planned('t-1'))
    await r.advance(30 * SECOND)
    await r.advance(90 * SECOND)
    expect(results(r)).toEqual(['http_503', 'http_503', 'http_503'])
    await r.advance(minutes(5))
    await r.stop()
    await r.boot()
    expect(r.received.length).toBe(3)
    await r.to(15)
    expect(r.sweep()).toBe(1)
  })

  test('补发前已经领走：30 秒时记"已无需通知"，接收端没有再收到', async () => {
    const r = await rig()
    r.reply(503)
    await put(r, planned('t-1'))
    await r.advance(10 * SECOND)
    await claim(r, 't-1', 1)
    await r.advance(20 * SECOND)
    expect(results(r)).toEqual(['http_503', 'skipped'])
    expect(r.received.length).toBe(1)
  })

  test('等补发时来了新任务：新任务另算一次、立刻发；补发到时照发，编号还是原来的', async () => {
    const r = await rig({ aa: { max_active: 2 } })
    r.reply(503)
    await put(r, planned('t-1'))
    r.reply(200)
    await r.advance(5 * SECOND)
    await put(r, planned('t-2'))
    expect(tasksOf(r)).toEqual([['t-1'], ['t-2']])
    await r.advance(25 * SECOND)
    expect(tasksOf(r)).toEqual([['t-1'], ['t-2'], ['t-1']])
    const [first, other, again] = r.ids()
    expect([again === first, other === first]).toEqual([true, false])
    await r.advance(minutes(5))
    expect(r.received.length).toBe(3)
  })

  test('一次叫两张没送到，其中一张被领走：只补剩下的，编号不变', async () => {
    const r = await rig({ aa: { max_active: 2, wake: false } })
    await put(r, createdDraft('t-1', { assignee: 'aa' }))
    await put(r, createdDraft('t-2', { assignee: 'aa' }))
    r.setRole('aa', { max_active: 2 })
    r.reply(503)
    r.svc.review()
    await r.idle()
    await claim(r, 't-2', 1)
    r.reply(200)
    await r.advance(30 * SECOND)
    expect(tasksOf(r)).toEqual([['t-1', 't-2'], ['t-1']])
    const [first, again] = r.ids()
    expect(first === again).toBe(true)
  })

  test('停止时清掉补发和空位复查的定时', async () => {
    const r = await rig({ aa: {}, bb: {} })
    r.reply(503)
    await put(r, planned('t-1', 'bb'))
    claimedTask(r.store, 't-2', 1, now(r))
    await put(r, submitDrafts('t-2', 1, 1))
    expect(r.clock.pending).toBe(2)
    await r.stop()
    expect(r.clock.pending).toBe(0)
  })
})

describe('没送到、等着补发的时候又不能通知了（add-conversation D14，任务和对话一样）', () => {
  /** `aa` 的地址存在密钥库里。 */
  const kept = async () => {
    const secrets = new Map<string, string>()
    const r = await rig({ aa: { max_active: 1 } }, { secrets })
    const { url } = must(loadPrincipalSync(r.home, 'aa')).wake as { url: string }
    const wake = { url: 'secret://bots/demo', body: '{"id":"{{id}}"}', pickup_minutes: 15 }
    const key = (on: boolean) => {
      if (on) secrets.set('bots/demo', url)
      else secrets.delete('bots/demo')
      r.svc.refreshSlots()
    }
    const set = (role: RoundRole | null) => {
      if (role === null) rmSync(principalPath(r.home, 'aa'))
      else r.setRole('aa', { max_active: 1, ...role })
      r.svc.refreshSlots()
    }
    key(true)
    set({ wake })
    return { r, key, set, wake }
  }
  type K = Awaited<ReturnType<typeof kept>>
  const switches: Record<string, (s: K, on: boolean) => unknown> = {
    移走密钥: (s, on) => s.key(on),
    关了通知: (s, on) => s.set({ wake: on ? s.wake : false }),
    离开项目: (s, on) => s.set({ wake: s.wake, ...(on ? {} : { workspaces: ['ws/demo-other'] }) }),
    角色没了: (s, on) => s.set(on ? { wake: s.wake } : null),
  }

  test.each(Object.entries(switches))(
    '对方一直 503，反复%s又恢复：总共收到三次，同一个编号，停着时没有记录',
    async (_, flip) => {
      const s = await kept()
      s.r.reply(503)
      await put(
        s.r,
        createdDraft('t-1', { assignee: 'aa', plan: { role: 'aa', pickup_minutes: 60 } }),
      )
      for (let i = 0; i < 6; i++) {
        flip(s, false)
        for (let n = 0; n < 4; n++) {
          await s.r.advance(30 * SECOND)
          s.r.svc.refreshSlots()
          await s.r.idle()
        }
        flip(s, true)
        await s.r.idle()
        expect(s.r.received).toHaveLength(Math.min(3, i + 2))
      }
      await s.r.advance(minutes(5))
      expect(s.r.received).toHaveLength(3)
      expect(new Set(s.r.ids()).size).toBe(1)
      expect(results(s.r)).toEqual(Array(3).fill('http_503'))
    },
  )

  test('到时名额满了：空出 60 秒后接着补，编号不变；中途来的新任务不顶替它', async () => {
    const r = await rig()
    r.reply(503)
    await put(r, planned('t-1'))
    // 使用者安排的另一张，它自己领走了，名额占满。
    await put(r, createdDraft('t-9', { assignee: 'aa' }))
    await claim(r, 't-9', 9)
    await r.advance(5 * 30 * SECOND)
    expect(r.received).toHaveLength(1)
    r.reply(200)
    await put(r, submitDrafts('t-9', 9, 9))
    r.svc.refreshSlots()
    await r.advance(59 * SECOND)
    expect(r.received).toHaveLength(1)
    await r.advance(1 * SECOND)
    expect(tasksOf(r).at(-1)).toEqual(['t-1'])
    expect(new Set(r.ids()).size).toBe(1)
    await r.advance(minutes(5))
    expect(r.received).toHaveLength(2)
  })

  /** `aa` 上限 2，甲、乙合在一次通知里，对方回 503。 */
  const pair = async () => {
    const r = await rig({ aa: { max_active: 2, wake: false } })
    await put(r, planned('t-1'))
    await put(r, planned('t-2'))
    r.setRole('aa', { max_active: 2 })
    r.reply(503)
    r.svc.review()
    await r.idle()
    const max = async (n: number) => {
      r.setRole('aa', { max_active: n })
      r.svc.refreshSlots()
      await r.idle()
    }
    return { r, max }
  }

  test('两张合在一次通知里，名额变少拆成两份补：这个编号总共只发三次，之后也不换编号再叫', async () => {
    const { r, max } = await pair()
    await max(1)
    await r.advance(30 * SECOND)
    expect(tasksOf(r)).toEqual([['t-1', 't-2'], ['t-1']])
    await max(2)
    for (let i = 0; i < 10; i++) {
      await r.advance(30 * SECOND)
      r.svc.refreshSlots()
      r.svc.review()
      await r.idle()
    }
    expect(r.received).toHaveLength(3)
    expect(new Set(r.ids()).size).toBe(1)
    // 都没人来领，到时限照常提醒。
    await r.to(16)
    expect(r.sweep()).toBe(2)
  })

  test('拆开的两份后来都停着：能发时并回一次发', async () => {
    const { r, max } = await pair()
    await max(1)
    await r.advance(30 * SECOND)
    // 名额占满，两份都停下。
    await put(r, createdDraft('t-9', { assignee: 'aa' }))
    await claim(r, 't-9', 9)
    await r.advance(90 * SECOND)
    expect(r.received).toHaveLength(2)
    r.reply(200)
    await max(3)
    await r.advance(60 * SECOND)
    expect(tasksOf(r).at(-1)?.toSorted()).toEqual(['t-1', 't-2'])
    expect([r.received.length, new Set(r.ids()).size]).toEqual([3, 1])
  })

  /** 甲没送到，它领着别的占满名额；`freed` 秒时交掉。返回后对方恢复正常。 */
  const freedAt = async (freed: number) => {
    const r = await rig()
    r.reply(503)
    await put(r, planned('t-1'))
    await put(r, createdDraft('t-9', { assignee: 'aa' }))
    await claim(r, 't-9', 9)
    await r.advance(freed * SECOND)
    r.reply(200)
    await put(r, submitDrafts('t-9', 9, 9))
    r.svc.refreshSlots()
    await r.idle()
    return r
  }

  test('名额空出才一秒来了新任务：新任务马上叫，停着的补发仍等满 60 秒', async () => {
    const r = await freedAt(40)
    await r.advance(1 * SECOND)
    await put(r, planned('t-2'))
    expect(tasksOf(r).at(-1)).toEqual(['t-2'])
    expect(new Set(r.ids()).size).toBe(2)
    await r.advance(58 * SECOND)
    expect(r.received).toHaveLength(2)
    await r.advance(1 * SECOND)
    expect(tasksOf(r).at(-1)).toEqual(['t-1'])
    expect(r.ids()[2]).toBe(r.ids()[0] as string)
  })

  test('补发到时，名额才空出一秒：也等满 60 秒', async () => {
    const r = await freedAt(29)
    await r.advance(59 * SECOND)
    expect(r.received).toHaveLength(1)
    await r.advance(1 * SECOND)
    expect([r.received.length, new Set(r.ids()).size]).toEqual([2, 1])
  })

  test('上限在文件里调高了、还没看到就到了补发的时间：从看到算起等满 60 秒', async () => {
    const r = await rig()
    r.reply(503)
    await put(r, planned('t-1'))
    await put(r, createdDraft('t-9', { assignee: 'aa' }))
    await claim(r, 't-9', 9)
    r.reply(200)
    r.setRole('aa', { max_active: 2 })
    await r.advance(30 * SECOND)
    await r.advance(59 * SECOND)
    expect(r.received).toHaveLength(1)
    await r.advance(1 * SECOND)
    expect(r.received).toHaveLength(2)
  })

  test('停着时提醒过使用者的：下一次清扫就去掉，之后不再为它查', async () => {
    const s = await kept()
    s.r.reply(503)
    await put(s.r, planned('t-1'))
    s.set({ wake: false })
    await s.r.to(15)
    expect(s.r.sweep()).toBe(1)
    s.set({ wake: s.wake })
    const asked: string[] = []
    s.r.svc.sender.resume((role) => {
      asked.push(role)
      return false
    })
    expect(asked).toEqual([])
  })

  test('停着的时候照常计时：到时限提醒使用者；提醒过以后恢复也不再叫', async () => {
    const s = await kept()
    s.r.reply(503)
    await put(s.r, planned('t-1'))
    s.set({ wake: false })
    await s.r.to(14)
    expect(s.r.sweep()).toBe(0)
    await s.r.to(15)
    expect(s.r.sweep()).toBe(1)
    s.r.reply(200)
    s.set({ wake: s.wake })
    await s.r.advance(minutes(5))
    expect(s.r.received).toHaveLength(1)
  })

  test('停着的时候被领走了：恢复以后不再叫，别的任务照常', async () => {
    const s = await kept()
    s.r.reply(503)
    await put(s.r, planned('t-1'))
    s.set({ wake: false })
    await s.r.advance(30 * SECOND)
    await claim(s.r, 't-1', 1)
    await put(s.r, submitDrafts('t-1', 1, 1))
    s.r.reply(200)
    s.set({ wake: s.wake })
    await s.r.advance(minutes(2))
    expect(s.r.received).toHaveLength(1)
    await put(s.r, planned('t-2'))
    expect(new Set(s.r.ids()).size).toBe(2)
  })
})

describe('名额', () => {
  test('满着时来的第二张：这次记"已无需通知"；甲交了 60 秒后叫到乙', async () => {
    const r = await rig()
    claimedTask(r.store, 't-1', 1)
    await put(r, planned('t-2'))
    expect([results(r), r.received.length]).toEqual([['skipped'], 0])
    await r.to(5)
    await put(r, submitDrafts('t-1', 1, 1))
    await r.advance(59 * SECOND)
    expect(r.received.length).toBe(0)
    await r.advance(1 * SECOND)
    expect([results(r), tasksOf(r).at(-1)]).toEqual([['skipped', 'ok'], ['t-2']])
    await claim(r, 't-2', 2)
    await r.advance(minutes(5))
    expect(r.received.length).toBe(1)
  })

  test('交了 10 秒后接着领走乙：不再叫', async () => {
    const r = await rig()
    claimedTask(r.store, 't-1', 1)
    await put(r, planned('t-2'))
    await put(r, submitDrafts('t-1', 1, 1))
    await r.advance(10 * SECOND)
    await claim(r, 't-2', 2)
    await r.advance(minutes(5))
    expect(r.received.length).toBe(0)
  })

  test('提问后 5 秒就得到回答：回答时叫一次，60 秒后不再叫', async () => {
    const r = await rig()
    claimedTask(r.store, 't-1', 1)
    await put(r, askDraft('t-1'))
    await r.advance(5 * SECOND)
    await put(r, answerDrafts('t-1', { await_pickup: awaitOf() }))
    expect(results(r)).toEqual(['ok'])
    await r.advance(minutes(5))
    expect(r.received.length).toBe(1)
  })

  test('调高上限也算从满变成有空', async () => {
    const r = await rig()
    claimedTask(r.store, 't-1', 1)
    await put(r, planned('t-2'))
    r.setRole('aa', { max_active: 2 })
    r.svc.refreshSlots()
    await r.advance(60 * SECOND)
    expect(tasksOf(r).at(-1)).toEqual(['t-2'])
    expect(r.received.length).toBe(1)
  })

  test('没轮到的不算叫过：一次来两张只叫先来的，等它领走做完再叫第二张', async () => {
    const r = await rig()
    claimedTask(r.store, 't-0', 9)
    await put(r, [planned('t-1')])
    await put(r, [planned('t-2')])
    await put(r, submitDrafts('t-0', 9, 9))
    await r.advance(60 * SECOND)
    expect(tasksOf(r).at(-1)).toEqual(['t-1'])
    await claim(r, 't-1', 1)
    await put(r, submitDrafts('t-1', 1, 1))
    await r.advance(60 * SECOND)
    expect(tasksOf(r).at(-1)).toEqual(['t-2'])
    expect(r.received.length).toBe(2)
  })
})

describe('同一轮只叫一次', () => {
  test('五张任务：送到、404、超时、发送途中停机、等补发；重启后只有最后一张再收到一次（算新通知），其余到时提醒', async () => {
    const r = await rig({ aa: { max_active: 5 }, bb: {} }, { httpTimeoutMs: 300 })
    await put(r, planned('t-ok'))
    r.reply(404)
    await put(r, planned('t-404'))
    r.reply('hang')
    await put(r, planned('t-timeout'))
    r.reply(503)
    await put(r, planned('t-retry'))
    expect(results(r)).toEqual(['ok', 'http_404', 'timeout', 'http_503'])
    // 发送途中停掉：请求已经到了对方，没等到结果；这一轮在发出之前就已经记下。
    r.reply('hang')
    const seq = write(r.store, now(r), planned('t-stopped', 'bb'))
    while (r.svc.sender.recent('bb').length === 0) await new Promise((x) => setImmediate(x))
    expect(JSON.parse(readFileSync(r.statePath, 'utf8')).sent).toContain(seq)
    await r.stop()
    const sent = r.received.length

    r.reply(200)
    await r.boot()
    expect(r.received.length).toBe(sent + 1)
    expect(tasksOf(r)).toEqual([['t-retry']])
    expect(r.svc.sender.recent('bb')).toEqual([])
    expect(new Set(r.ids()).size).toBe(sent + 1)

    await r.to(15)
    expect(r.sweep()).toBe(5)
  })

  test('升级前就在等的三张：第一次启动零请求，之后新建的照常叫一次；删掉记录再启动也是零请求', async () => {
    const r = await rig(
      { aa: {} },
      {
        before: (x) => {
          for (const id of ['t-1', 't-2', 't-3']) write(x.store, 0, planned(id))
        },
      },
    )
    expect(r.received.length).toBe(0)
    await put(r, planned('t-4'))
    expect(tasksOf(r)).toEqual([['t-4']])
    await r.stop()
    rmSync(r.statePath)
    await r.boot()
    expect(r.received.length).toBe(1)
  })

  test('停机期间回答的：启动后叫一次；再重启没有第二次', async () => {
    const r = await rig()
    claimedTask(r.store, 't-1', 1)
    await put(r, askDraft('t-1'))
    await r.stop()
    write(r.store, now(r), answerDrafts('t-1', { await_pickup: awaitOf() }))
    await r.boot()
    expect(results(r)).toEqual(['ok'])
    await r.stop()
    await r.boot()
    expect(r.received.length).toBe(1)
  })

  test('连着回答两次（中间旧编号又提问）：每一轮恰好叫一次，前一轮等着的补发不发', async () => {
    const r = await rig()
    claimedTask(r.store, 't-1', 1)
    await put(r, askDraft('t-1'))
    r.reply(503)
    await put(r, answerDrafts('t-1', { await_pickup: awaitOf() }))
    await put(r, askDraft('t-1'))
    r.reply(200)
    await r.advance(30 * SECOND)
    expect(results(r)).toEqual(['http_503', 'skipped'])
    await put(r, answerDrafts('t-1', { await_pickup: awaitOf() }, 2))
    expect(results(r).at(-1)).toBe('ok')
    await r.advance(minutes(5))
    expect(r.received.length).toBe(2)
    expect(new Set(r.ids()).size).toBe(2)
  })

  test('记录写不进去：照发', async () => {
    const r = await rig({ aa: {} }, { before: (x) => void mkdirSync(x.statePath) })
    await put(r, planned('t-1'))
    expect(results(r)).toEqual(['ok'])
    await r.advance(minutes(5))
    expect(r.received.length).toBe(1)
  })
})

describe('去重记录', () => {
  test('放记录的目录用不了：照发一次，不中断，警告里是原来的错误', async () => {
    const r = await rig(
      { aa: {} },
      {
        before: (x) => {
          const dir = dirname(x.statePath)
          rmSync(dir, { recursive: true, force: true })
          writeFileSync(dir, '')
        },
      },
    )
    await put(r, planned('t-1'))
    expect([results(r), r.received.length]).toEqual([['ok'], 1])
    const warned: unknown[] = []
    const state = createWakeState({
      path: r.statePath,
      ledger: r.store,
      logger: { warn: (_m, detail) => void warned.push(detail) },
    })
    state.mark([1])
    expect(warned).toEqual([{ code: 'EEXIST' }, { code: 'EEXIST' }])
  })

  test('结束的轮次和删掉的角色都收回', async () => {
    const r = await rig({ aa: {}, bb: {} })
    const file = () => JSON.parse(readFileSync(r.statePath, 'utf8'))
    const seq = await put(r, planned('t-1'))
    await r.to(5)
    claimedTask(r.store, 't-2', 1, 5)
    await r.idle()
    expect(file()).toMatchObject({
      sent: [seq],
      waited: { [seq]: minutes(5) },
      open: { aa: null },
    })
    await put(r, submitDrafts('t-2', 1, 1))
    await claim(r, 't-1', 2)
    expect(file()).toEqual({ version: 1, sent: [], waited: {}, open: { aa: null } })
    rmSync(principalPath(r.home, 'aa'))
    r.svc.refreshSlots()
    expect(file().open).toEqual({})
  })
})

describe('补叫只看这一轮是谁安排的', () => {
  test('使用者先指派、之后才登记通知：没有叫醒计划，重启后仍叫一次', async () => {
    const r = await rig({ aa: { wake: false } })
    await put(r, createdDraft('t-1', { assignee: 'aa' }))
    r.setRole('aa', {})
    await r.stop()
    await r.boot()
    expect(tasksOf(r)).toEqual([['t-1']])
    await r.stop()
    await r.boot()
    expect(r.received.length).toBe(1)
  })

  test('角色自己建的、没指派的：登记了通知也不叫', async () => {
    const r = await rig({ aa: {}, bb: {} })
    must(tryWrite(r.store, 0, [createdDraft('t-role', { assignee: 'aa' })], { actor: 'role:bb' }))
    must(tryWrite(r.store, 0, [createdDraft('t-self', { assignee: 'aa' })], { actor: 'role:aa' }))
    await put(r, createdDraft('t-open'))
    await r.stop()
    await r.boot()
    expect(r.received.length).toBe(0)
    // 正向对照：使用者指派的一张照常叫，前面那几张也没有跟着带上。
    await put(r, planned('t-1'))
    expect(tasksOf(r)).toEqual([['t-1']])
  })

  test('已经提醒过使用者的不再叫', async () => {
    const r = await rig()
    claimedTask(r.store, 't-1', 1)
    r.setRole('aa', { max_active: 2, wake: false })
    r.svc.refreshSlots()
    await put(r, planned('t-2'))
    await r.to(15)
    expect(r.sweep()).toBe(1)
    r.setRole('aa', { max_active: 2 })
    await r.stop()
    await r.boot()
    expect(r.received.length).toBe(0)
  })
})

describe('没来领、没来取的时限', () => {
  for (const restart of [false, true]) {
    test(`占满一小时后刚空出不会立刻提醒，前后有空的时间累计够了才提醒${restart ? '；中途两次重启也接得上' : ''}`, async () => {
      const r = await rig()
      const reboot = async () => {
        if (!restart) return
        await r.stop()
        await r.boot()
      }
      await put(r, planned('t-2'))
      await r.to(5)
      claimedTask(r.store, 't-1', 1, 5)
      await r.idle()
      await r.to(30)
      await reboot()
      await r.to(65)
      expect(r.sweep()).toBe(0)
      await put(r, submitDrafts('t-1', 1, 1))
      expect(r.sweep()).toBe(0)
      await r.to(70)
      await reboot()
      await r.to(74)
      expect(r.sweep()).toBe(0)
      await r.to(75)
      expect(r.sweep()).toBe(1)
      expect(overdue(r)).toEqual(['t-2'])
    })
  }

  test('反复短暂占满：每 10 分钟做别的 1 分钟，有空的时间接着累计，不会永远等不到', async () => {
    const r = await rig()
    await put(r, planned('t-2'))
    await r.to(9)
    claimedTask(r.store, 't-1', 1, 9)
    await r.to(10)
    await put(r, submitDrafts('t-1', 1, 1))
    await r.to(15)
    expect(r.sweep()).toBe(0)
    await r.to(16)
    expect(r.sweep()).toBe(1)
  })

  /** 过 `ms` 之后清扫一次；和别的定时撞在同一刻时，先排的先跑。 */
  const sweepAt = (r: Rig, ms: number, seen: number[]) =>
    r.clock.setTimeout(() => void seen.push(r.sweep()), ms)

  for (const sweepFirst of [true, false]) {
    const order = sweepFirst ? '先清扫' : '先到定时'
    test(`一分钟时限撞上首次空位复查（${order}）：先叫一次，再提醒；提醒后不再叫`, async () => {
      const r = await rig()
      claimedTask(r.store, 't-1', 1)
      await put(r, createdDraft('t-2', { assignee: 'aa', plan: { role: 'aa', pickup_minutes: 1 } }))
      const seen: number[] = []
      await r.to(5)
      if (sweepFirst) sweepAt(r, minutes(1), seen)
      await put(r, submitDrafts('t-1', 1, 1))
      if (!sweepFirst) sweepAt(r, minutes(1), seen)
      await r.advance(minutes(1))
      expect([seen, r.received.length]).toEqual([[0], 1])
      await r.advance(30 * SECOND)
      expect(r.sweep()).toBe(1)
      await r.advance(minutes(5))
      expect(r.received.length).toBe(1)
    })

    test(`一分钟时限撞上排定的补发（${order}）：最后一次补完才提醒`, async () => {
      const r = await rig()
      r.reply(503)
      const seen: number[] = []
      // 首发后第 30 秒那次补完才排第 120 秒的补发：清扫要么早排、要么晚排。
      if (sweepFirst) sweepAt(r, minutes(2), seen)
      await put(r, createdDraft('t-1', { assignee: 'aa', plan: { role: 'aa', pickup_minutes: 1 } }))
      await r.advance(30 * SECOND)
      if (!sweepFirst) sweepAt(r, 90 * SECOND, seen)
      r.reply(200)
      await r.advance(30 * SECOND)
      expect(r.sweep()).toBe(0)
      await r.advance(minutes(1))
      expect([seen, results(r)]).toEqual([[0], ['http_503', 'http_503', 'ok']])
      expect(r.sweep()).toBe(1)
    })
  }

  test('角色已删：不看名额，照计划提醒', async () => {
    const r = await rig()
    claimedTask(r.store, 't-1', 1)
    await put(r, planned('t-2'))
    rmSync(principalPath(r.home, 'aa'))
    await r.to(15)
    expect(r.sweep()).toBe(1)
  })

  test('退回后没来取：到时写一条带领取编号的；只有取走或续报才停，做别的任务不算；取走后这一轮不再提醒', async () => {
    const r = await rig({ aa: { max_active: 3 } })
    for (const [id, n] of [
      ['t-1', 1],
      ['t-2', 2],
      ['t-3', 3],
    ] as const) {
      claimedTask(r.store, id, n)
      await put(r, submitDrafts(id, n, n))
      await put(r, returnDraft(id, n, { await_pickup: awaitOf() }))
    }
    // 做别的任务。
    claimedTask(r.store, 't-other', 4, now(r))
    await r.to(10)
    await put(r, reclaimDraft('t-2', 2, 5, 120))
    await put(r, submitDrafts('t-3', 3, 6))
    await r.to(14)
    expect(r.sweep()).toBe(0)
    await r.to(15)
    expect(r.sweep()).toBe(1)
    const event = r.store.taskEvents('t-1').at(-1)
    expect(event?.payload).toMatchObject({ role: 'aa', claim_id: 'c-0000000000000001' })
    expect(r.sweep()).toBe(0)
    await put(r, reclaimDraft('t-1', 1, 7, 120))
    expect(overdue(r)).toEqual([])
  })
})
