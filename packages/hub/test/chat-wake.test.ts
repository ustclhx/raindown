import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  CHAT_CLAIM_MINUTES,
  type EntryPack,
  loadPrincipalSync,
  NO_REGISTERED_SECRETS,
  openDatabase,
  type Result,
} from '@raindown/core'
import { remindUnclaimed } from '../src/chat/expiry.ts'
import { roleIn } from '../src/chat/facts.ts'
import { createChatService } from '../src/chat/service.ts'
import { startClaimExpiry } from '../src/delivery/expiry.ts'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import { createInboxReactor, type EventInput } from '../src/index.ts'
import type { ChatTextInput } from '../src/ledger/chat.ts'
import { CHAT_REVIEW_DELAY_MS } from '../src/wake/service.ts'
import { saveEntry } from './chat-fake.ts'
import { entryStub } from './chat-real.ts'
import { must, tempLedger, WS } from './ledger-helpers.ts'
import { cleanRoots, principalPath } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { type RoundRole, roundRig } from './wake-round-fixtures.ts'

/**
 * 对话的通知和提醒（add-conversation D14）：真实账本、真实的通知服务，本机接收端真的收到才算。
 * 假实现不模拟通知次数，这些只能在这里验。
 */

const roots: string[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})
afterAll(() => cleanRoots(roots))

const SECOND = 1000
const MINUTE = 60 * SECOND
const CREDS: Record<string, string> = { tok_0000000000aa: 'aa', tok_0000000000bb: 'bb' }
const shownName = (id: string) => (id === 'aa' ? '查订单' : id)

async function start(
  roles: Record<string, RoundRole> = { aa: {}, bb: {} },
  o: Parameters<typeof roundRig>[3] = {},
) {
  const rig = await roundRig(roots, cleanups, roles, o)
  const entry = entryStub()
  const chat = createChatService({
    refuse: null,
    ledger: rig.store,
    home: rig.home,
    credentials: { active: (id) => ({ role: { id: CREDS[id] } }) as never },
    registeredSecrets: NO_REGISTERED_SECRETS,
    now: () => rig.clock.now(),
    entry,
    wake: { notified: (role, seq) => rig.svc.notified(role, seq) },
  })
  let key = 0
  const caller = (id: string): RoleCaller => ({
    kind: 'role',
    principal: must({ ok: true, data: roleIn(rig.home, id, WS) } as Result<never>),
    credential: {
      id: id === 'aa' ? 'tok_0000000000aa' : 'tok_0000000000bb',
      kind: 'automated',
      delegate: false,
    },
  })
  const say = async (to: string, text: string, chat_id?: string) => {
    const sent = must(
      await chat.send({
        workspace: WS,
        to,
        text,
        key: `${++key}`,
        ...(chat_id === undefined ? {} : { chat_id }),
      }),
    )
    return sent
  }
  /** 等该发的都发出去了，再来取一轮。 */
  const take = async (id: string) => {
    await rig.idle()
    const got = chat.claimNext(caller(id), rig.clock.now())
    if (got === null) throw new Error('没有等着的')
    return must(await chat.pack(caller(id), must(got)))
  }
  /** `took` 是请求到了以后，又过多久才写下。 */
  const reply = async (id: string, pack: { id: string; claim_id: string }, took = 0) => {
    const at = rig.clock.now()
    await rig.advance(took)
    return must(
      await chat.report(caller(id), {
        turn_id: pack.id,
        at,
        body: { claim_id: pack.claim_id, status: 'reply', summary: '好' },
      }),
    )
  }
  /** 改角色文件，像中枢写完那样接着重看一遍。 */
  const setRole = (id: string, role: RoundRole) => {
    rig.setRole(id, role)
    rig.svc.refreshSlots()
  }
  /** 接收端到现在收到几次；不同的通知编号各不一样。 */
  const got = async () => {
    await rig.idle()
    expect(new Set(rig.ids()).size).toBe(rig.received.length)
    return rig.received.length
  }
  const notice = (chat_id: string, turn_id: string) =>
    must(chat.view(chat_id)).turns.find((t) => t.turn_id === turn_id)?.notice
  return { rig, chat, entry, caller, say, take, reply, setRole, got, notice }
}

describe('本机接收端真的收到', () => {
  test('说第一句通知一次，同一轮补话不再通知；页面写已通知', async () => {
    const s = await start()
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    expect(await s.got()).toBe(1)
    for (let i = 0; i < 4; i++) await s.say('aa', `补 ${i}`, chat_id)
    await s.rig.advance(10 * MINUTE)
    expect(await s.got()).toBe(1)
    expect(s.notice(chat_id, turn_id)).toEqual({ state: 'sent' })
    expect(s.rig.received[0]?.body).not.toContain('在吗')
  })

  test('到期没回，再问一次：又通知一次', async () => {
    const s = await start()
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    await s.take('aa')
    await s.rig.advance(CHAT_CLAIM_MINUTES * MINUTE)
    const { seen, turns } = must(s.chat.view(chat_id))
    expect(turns[0]?.how).toBe('expired')
    expect(await s.got()).toBe(1)
    must(await s.chat.again({ turn_id, seen, key: 'again' }))
    expect(await s.got()).toBe(2)
  })

  test('总入口取走后又说一句：并进同一轮，再通知一次', async () => {
    const s = await start()
    must(
      await saveEntry(s.entry, WS, {
        role: 'aa',
        can_send_to: null,
        deliverable: null,
        paused: false,
      }),
    )
    const { chat_id, turn_id } = await s.say('aa', '发公告')
    const pack = (await s.take('aa')) as EntryPack
    expect([pack.kind, await s.got()]).toEqual(['entry', 1])
    expect((await s.say('aa', '先别发', chat_id)).turn_id).toBe(turn_id)
    expect(await s.got()).toBe(2)
  })

  test('在等的那一轮在别的对话里：回完 30 秒还没取走，再通知一次', async () => {
    const s = await start()
    const first = await s.say('aa', '第一件')
    const pack = await s.take('aa')
    const other = await s.say('aa', '第二件')
    expect(other.chat_id).not.toBe(first.chat_id)
    // 正在回的时候叫来也领不到，先不叫。
    expect(await s.got()).toBe(1)
    expect(s.notice(other.chat_id, other.turn_id)).toEqual({ state: 'pending' })
    await s.reply('aa', pack)
    await s.rig.advance(CHAT_REVIEW_DELAY_MS - 1)
    expect(await s.got()).toBe(1)
    await s.rig.advance(1)
    expect(await s.got()).toBe(2)
    await s.rig.advance(10 * MINUTE)
    expect(await s.got()).toBe(2)
  })

  test('30 秒内自己接着取走了：不再通知', async () => {
    const s = await start()
    await s.say('aa', '第一件')
    const pack = await s.take('aa')
    await s.say('aa', '第二件')
    await s.reply('aa', pack)
    await s.rig.advance(CHAT_REVIEW_DELAY_MS - 1)
    await s.take('aa')
    await s.rig.advance(5 * MINUTE)
    expect(await s.got()).toBe(1)
  })

  test('回完时有两轮在等：30 秒内不打断，等满合并通知一次；重启后判法一样', async () => {
    for (const reboot of [false, true]) {
      const s = await start()
      await s.say('aa', '甲')
      const pack = await s.take('aa')
      await s.say('aa', '乙')
      await s.say('aa', '丙')
      await s.reply('aa', pack)
      expect(await s.got()).toBe(1)
      await s.rig.advance(CHAT_REVIEW_DELAY_MS - 1)
      if (reboot) {
        await s.rig.stop()
        await s.rig.boot()
      }
      expect(await s.got()).toBe(1)
      await s.rig.advance(1)
      expect(await s.got()).toBe(2)
      await s.rig.advance(5 * MINUTE)
      expect(await s.got()).toBe(2)
    }
  })

  test('回完 30 秒内又说了新的：新的马上通知，原来在等的仍等满 30 秒', async () => {
    const s = await start()
    await s.say('aa', '甲')
    const pack = await s.take('aa')
    const b = await s.say('aa', '乙')
    await s.reply('aa', pack)
    await s.rig.advance(10 * SECOND)
    const c = await s.say('aa', '丙')
    expect(await s.got()).toBe(2)
    expect(s.notice(b.chat_id, b.turn_id)).toEqual({ state: 'pending' })
    expect(s.notice(c.chat_id, c.turn_id)).toEqual({ state: 'sent' })
    await s.rig.advance(20 * SECOND)
    expect(await s.got()).toBe(3)
  })

  test('回完后 30 秒内又取走一轮、那一轮被停了：在等的马上通知', async () => {
    const s = await start()
    await s.say('aa', '甲')
    const pack = await s.take('aa')
    const b = await s.say('aa', '乙')
    await s.say('aa', '丙')
    await s.reply('aa', pack)
    await s.take('aa')
    must(s.chat.stop(b.turn_id, must(s.chat.view(b.chat_id)).seen))
    expect(await s.got()).toBe(2)
  })

  test('说的时候它没有通知，后来登记了：旧话不补发，页面写收不到通知；重启、别的 bot 有新话都一样', async () => {
    const s = await start({ aa: { wake: false }, bb: {} })
    const old = await s.say('aa', '旧话')
    s.rig.setRole('aa', {})
    await s.rig.stop()
    await s.rig.boot()
    const b = await s.say('bb', '别的')
    expect(await s.got()).toBe(1)
    expect(s.rig.received.map((r) => r.path)).toEqual(['/bb'])
    // 同一轮补一句，还是那一次等待。
    await s.say('aa', '补一句', old.chat_id)
    expect(await s.got()).toBe(1)
    expect(s.notice(old.chat_id, old.turn_id)).toEqual({ state: 'none' })
    must(s.chat.stop(b.turn_id, must(s.chat.view(b.chat_id)).seen))
    // 之后新说的照常通知。
    await s.say('aa', '新话')
    expect(await s.got()).toBe(2)
  })

  test('旧话没有通知计划，别的对话回完给它换了编号：仍不补发', async () => {
    const s = await start({ aa: { wake: false } })
    const old = await s.say('aa', '旧话')
    const first = await s.take('aa')
    const wait = await s.say('aa', '第二件')
    s.rig.setRole('aa', {})
    await s.reply('aa', first)
    expect(old.chat_id).not.toBe(wait.chat_id)
    await s.rig.advance(5 * MINUTE)
    expect(await s.got()).toBe(0)
    expect(s.notice(wait.chat_id, wait.turn_id)).toEqual({ state: 'none' })
  })

  test('有计划、还没发出去通知就关了：不发，页面写收不到通知', async () => {
    const s = await start()
    await s.say('aa', '甲')
    await s.take('aa')
    const b = await s.say('aa', '乙')
    s.rig.setRole('aa', { wake: false })
    expect(s.notice(b.chat_id, b.turn_id)).toEqual({ state: 'none' })
  })

  test('通知失败写原因；重启后不知道结果，写通知过，不说已发送、也不重发', async () => {
    const s = await start()
    s.rig.reply(500)
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    await s.rig.idle()
    expect(s.notice(chat_id, turn_id)).toMatchObject({ state: 'failed', result: 'http_500' })
    await s.rig.stop()
    await s.rig.boot()
    await s.rig.advance(5 * MINUTE)
    expect(await s.got()).toBe(1)
    expect(s.notice(chat_id, turn_id)).toEqual({ state: 'tried' })
  })

  test('回完换了一次等待：上一次的结果不算到这一次头上', async () => {
    const s = await start()
    await s.say('aa', '甲')
    await s.rig.idle()
    s.rig.reply(500)
    const b = await s.say('aa', '乙')
    await s.rig.idle()
    expect(s.notice(b.chat_id, b.turn_id)).toMatchObject({ state: 'failed' })
    s.rig.reply(200)
    await s.reply('aa', await s.take('aa'))
    // 乙换了一次等待，这一次还没通知。
    expect(s.notice(b.chat_id, b.turn_id)).toEqual({ state: 'pending' })
    await s.rig.advance(CHAT_REVIEW_DELAY_MS)
    expect(s.notice(b.chat_id, b.turn_id)).toEqual({ state: 'sent' })
  })

  test('正在回的那一轮不是它回完的（停了、到期、删了）：在等的马上通知', async () => {
    const s = await start()
    for (const end of ['stop', 'expire', 'remove'] as const) {
      const before = await s.got()
      const a = await s.say('aa', `甲 ${end}`)
      await s.take('aa')
      const b = await s.say('aa', `乙 ${end}`)
      expect(await s.got()).toBe(before + 1)
      if (end === 'stop') must(s.chat.stop(a.turn_id, must(s.chat.view(a.chat_id)).seen))
      if (end === 'expire') {
        await s.rig.advance(CHAT_CLAIM_MINUTES * MINUTE)
        s.chat.list()
      }
      if (end === 'remove') must(s.chat.remove(a.chat_id))
      expect(await s.got()).toBe(before + 2)
      must(s.chat.stop(b.turn_id, must(s.chat.view(b.chat_id)).seen))
    }
  })

  test('中途重启：没发出的补一次，发过的不再发；回完后的 30 秒接着算', async () => {
    const s = await start()
    await s.rig.stop()
    await s.say('aa', '停着的时候说的')
    await s.rig.boot()
    expect(await s.got()).toBe(1)
    await s.rig.stop()
    await s.rig.boot()
    expect(await s.got()).toBe(1)

    const pack = await s.take('aa')
    await s.say('aa', '第二件')
    await s.reply('aa', pack)
    await s.rig.advance(10 * SECOND)
    await s.rig.stop()
    await s.rig.boot()
    expect(await s.got()).toBe(1)
    await s.rig.advance(20 * SECOND)
    expect(await s.got()).toBe(2)
    await s.rig.stop()
    await s.rig.boot()
    await s.rig.advance(5 * MINUTE)
    expect(await s.got()).toBe(2)
  })

  test('回完的那个对话删掉、投影重建以后：别的对话里在等的仍会通知一次', async () => {
    const s = await start()
    const first = await s.say('aa', '第一件')
    const pack = await s.take('aa')
    await s.say('aa', '第二件')
    await s.reply('aa', pack)
    await s.rig.stop()
    must(s.chat.remove(first.chat_id))
    must(s.rig.store.rebuild())
    await s.rig.boot()
    await s.rig.advance(CHAT_REVIEW_DELAY_MS)
    expect(await s.got()).toBe(2)
    await s.rig.advance(5 * MINUTE)
    expect(await s.got()).toBe(2)
  })

  test('确定没收到的照原来的办法补发，页面先写没发出去和原因', async () => {
    const s = await start()
    s.rig.reply(500)
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    await s.rig.idle()
    expect(s.notice(chat_id, turn_id)).toMatchObject({ state: 'failed', result: 'http_500' })
    await s.rig.down()
    const other = await s.say('bb', '在吗')
    await s.rig.idle()
    expect(s.notice(other.chat_id, other.turn_id)).toMatchObject({ result: 'unreachable' })
    s.rig.reply(200)
    await s.rig.up()
    const before = s.rig.received.length
    await s.rig.advance(5 * MINUTE)
    expect(s.rig.received.slice(before).some((r) => r.path === '/bb')).toBe(true)
    expect(s.notice(other.chat_id, other.turn_id)).toEqual({ state: 'sent' })
  })

  test('要自己来取的不通知；没登记的照样能取', async () => {
    const s = await start({ aa: { wake: false } })
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    expect(await s.got()).toBe(0)
    expect(s.notice(chat_id, turn_id)).toEqual({ state: 'none' })
    expect((await s.take('aa')).owner).toEqual([[1, '在吗']])
  })

  test('从发送到接收端收到不超过 2 秒，连着 20 次', async () => {
    const s = await start()
    let worst = 0
    for (let i = 1; i <= 20; i++) {
      const from = performance.now()
      const { chat_id, turn_id } = await s.say('aa', `第 ${i} 次`)
      expect(await s.got()).toBe(i)
      worst = Math.max(worst, performance.now() - from)
      must(s.chat.stop(turn_id, must(s.chat.view(chat_id)).seen))
    }
    expect(worst).toBeLessThan(2 * SECOND)
  })
})

describe('一时不能通知，后来又能了', () => {
  const gone = (s: Awaited<ReturnType<typeof start>>) => {
    rmSync(principalPath(s.rig.home, 'aa'))
    s.rig.svc.refreshSlots()
  }
  const ways: Record<string, (s: Awaited<ReturnType<typeof start>>) => void> = {
    关了通知: (s) => s.setRole('aa', { wake: false }),
    离开了项目: (s) => s.setRole('aa', { workspaces: ['ws/demo-other'] }),
    角色没了: gone,
  }
  /** 正在回甲，乙等着；回完甲。 */
  const waiting = async () => {
    const s = await start()
    await s.say('aa', '甲')
    const pack = await s.take('aa')
    const b = await s.say('aa', '乙')
    await s.reply('aa', pack)
    return { ...s, b }
  }

  test.each(Object.entries(ways))(
    '回完 10 秒时%s，过了 30 秒才恢复：马上补上，只一次',
    async (_, off) => {
      const s = await waiting()
      await s.rig.advance(10 * SECOND)
      off(s)
      await s.rig.advance(21 * SECOND)
      expect(await s.got()).toBe(1)
      s.setRole('aa', {})
      expect(await s.got()).toBe(2)
      expect(s.notice(s.b.chat_id, s.b.turn_id)).toEqual({ state: 'sent' })
      for (let i = 0; i < 3; i++) {
        s.setRole('aa', {})
        await s.rig.advance(5 * MINUTE)
      }
      expect(await s.got()).toBe(2)
    },
  )

  test.each(Object.entries(ways))(
    '回完 10 秒时%s，没到 30 秒就恢复：仍等到原来那一刻',
    async (_, off) => {
      const s = await waiting()
      await s.rig.advance(10 * SECOND)
      off(s)
      await s.rig.advance(10 * SECOND)
      s.setRole('aa', {})
      await s.rig.advance(10 * SECOND - 1)
      expect(await s.got()).toBe(1)
      await s.rig.advance(1)
      expect(await s.got()).toBe(2)
    },
  )

  test('手改文件、中枢不知道：下一次 30 秒清扫补上', async () => {
    const s = await waiting()
    cleanups.push(
      startClaimExpiry({
        flows: null,
        ledger: s.rig.store,
        home: s.rig.home,
        clock: s.rig.clock,
        slots: s.rig.svc,
        chat: null,
      }),
    )
    s.rig.setRole('aa', { wake: false })
    await s.rig.advance(MINUTE)
    s.rig.setRole('aa', {})
    await s.rig.advance(30 * SECOND)
    expect(await s.got()).toBe(2)
  })

  test('没有通知计划的旧话，怎么开都不补', async () => {
    const s = await start({ aa: { wake: false } })
    await s.say('aa', '旧话')
    s.setRole('aa', {})
    await s.rig.advance(5 * MINUTE)
    expect(await s.got()).toBe(0)
  })

  test('密钥没取到，这一次没发出去：补上以后发一次；没补上不反复记', async () => {
    const secrets = new Map<string, string>()
    const s = await start({ aa: {} }, { secrets })
    const wake = {
      url: 'secret://bots/demo',
      body: '{"id":"{{id}}"}',
      pickup_minutes: 15,
    }
    const { url } = must(loadPrincipalSync(s.rig.home, 'aa')).wake as { url: string }
    s.setRole('aa', { wake })
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    await s.rig.idle()
    for (let i = 0; i < 3; i++) {
      s.rig.svc.refreshSlots()
      await s.rig.advance(30 * SECOND)
    }
    expect(s.notice(chat_id, turn_id)).toMatchObject({ state: 'failed', result: 'secret_missing' })
    expect(s.rig.svc.sender.recent('aa')).toEqual([])
    // 值有了但不是网址，还是发不了。
    secrets.set('bots/demo', '不是网址')
    s.rig.svc.refreshSlots()
    await s.rig.idle()
    expect(s.rig.svc.sender.recent('aa')).toEqual([])
    secrets.set('bots/demo', url)
    s.rig.svc.refreshSlots()
    expect(await s.got()).toBe(1)
    expect(s.notice(chat_id, turn_id)).toEqual({ state: 'sent' })
    s.rig.svc.refreshSlots()
    await s.rig.advance(5 * MINUTE)
    expect(await s.got()).toBe(1)
  })
})

describe('没送到、等着补发的时候又不能通知了', () => {
  type S = Awaited<ReturnType<typeof start>>
  /** `aa` 的地址存在密钥库里。 */
  const kept = async () => {
    const secrets = new Map<string, string>()
    const s = await start({ aa: {}, bb: {} }, { secrets })
    const { url } = must(loadPrincipalSync(s.rig.home, 'aa')).wake as { url: string }
    const wake = { url: 'secret://bots/demo', body: '{"id":"{{id}}"}', pickup_minutes: 15 }
    const key = (on: boolean) => {
      if (on) secrets.set('bots/demo', url)
      else secrets.delete('bots/demo')
      s.rig.svc.refreshSlots()
    }
    key(true)
    s.setRole('aa', { wake })
    return { ...s, key, wake }
  }
  type K = Awaited<ReturnType<typeof kept>>
  const switches: Record<string, (s: K, on: boolean) => void> = {
    移走密钥: (s, on) => s.key(on),
    关了通知: (s, on) => s.setRole('aa', { wake: on ? s.wake : false }),
    离开项目: (s, on) =>
      s.setRole('aa', { wake: s.wake, ...(on ? {} : { workspaces: ['ws/demo-other'] }) }),
    角色没了: (s, on) => {
      if (on) return s.setRole('aa', { wake: s.wake })
      rmSync(principalPath(s.rig.home, 'aa'))
      s.rig.svc.refreshSlots()
    },
  }

  test.each(Object.entries(switches))(
    '对方一直 503，反复%s又恢复：总共收到三次，同一个编号',
    async (_, set) => {
      const s = await kept()
      s.rig.reply(503)
      const { chat_id, turn_id } = await s.say('aa', '在吗')
      await s.rig.idle()
      for (let i = 0; i < 6; i++) {
        set(s, false)
        await s.rig.advance(100 * SECOND)
        set(s, true)
        await s.rig.idle()
        expect(s.rig.received).toHaveLength(Math.min(3, i + 2))
      }
      await s.rig.advance(10 * MINUTE)
      expect(s.rig.received).toHaveLength(3)
      expect(new Set(s.rig.ids()).size).toBe(1)
      expect(s.notice(chat_id, turn_id)).toMatchObject({ state: 'failed', result: 'http_503' })
      expect(s.rig.svc.sender.recent('aa').map((r) => r.result)).toEqual(Array(3).fill('http_503'))
    },
  )

  test('停着的时候那一轮被停了：恢复以后不再叫；别的话照常', async () => {
    const s = await kept()
    s.rig.reply(503)
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    await s.rig.idle()
    s.key(false)
    await s.rig.advance(30 * SECOND)
    must(s.chat.stop(turn_id, must(s.chat.view(chat_id)).seen))
    s.rig.reply(200)
    s.key(true)
    await s.rig.advance(MINUTE)
    expect(s.rig.received).toHaveLength(1)
    await s.say('aa', '另一句')
    await s.rig.idle()
    expect(new Set(s.rig.ids()).size).toBe(2)
  })

  test('到时它正在回别的话：等它回完再接着，编号不变', async () => {
    const s: S = await start()
    s.rig.reply(503)
    for (const text of ['甲', '乙', '丙']) {
      await s.say('aa', text)
      await s.rig.idle()
    }
    const third = s.rig.ids()[2] as string
    const pack = await s.take('aa')
    await s.rig.advance(MINUTE)
    expect(s.rig.received).toHaveLength(3)
    s.rig.reply(200)
    await s.reply('aa', pack)
    await s.rig.advance(CHAT_REVIEW_DELAY_MS)
    // 乙是最早在等的，回完换了一次等待；丙还是原来那次。
    expect(s.rig.ids().filter((id) => id === third)).toHaveLength(2)
    await s.rig.advance(5 * MINUTE)
    expect(s.rig.received).toHaveLength(5)
  })

  test('21 轮等着密钥，清扫 23 次：一条记录也没有，页面写缺密钥；补上后合并通知一次', async () => {
    const s = await kept()
    s.key(false)
    const all: Awaited<ReturnType<typeof s.say>>[] = []
    for (let i = 0; i < 21; i++) {
      all.push(await s.say('aa', `第 ${i} 件`))
      await s.rig.idle()
    }
    for (let i = 0; i < 23; i++) {
      await s.rig.advance(30 * SECOND)
      s.rig.svc.refreshSlots()
      await s.rig.idle()
    }
    expect(s.rig.svc.sender.recent('aa')).toEqual([])
    const states = () => all.map((t) => s.notice(t.chat_id, t.turn_id))
    for (const n of states()) expect(n).toMatchObject({ state: 'failed', result: 'secret_missing' })
    s.key(true)
    expect(await s.got()).toBe(1)
    expect(s.rig.svc.sender.recent('aa')).toHaveLength(1)
    for (const n of states()) expect(n).toEqual({ state: 'sent' })
    // 取走以后密钥又没了：那一轮的结果不跟着变。
    const pack = await s.take('aa')
    s.key(false)
    const taken = all.find((t) => t.turn_id === pack.id) as (typeof all)[number]
    expect(s.notice(taken.chat_id, taken.turn_id)).toEqual({ state: 'sent' })
  })
})

describe('回话的请求处理得慢：30 秒从写下那一刻算', () => {
  test.each([2, 31 * SECOND])('处理了 %d 毫秒，重启前后一样', async (took) => {
    for (const reboot of [false, true]) {
      const s = await start()
      await s.say('aa', '甲')
      const pack = await s.take('aa')
      await s.say('aa', '乙')
      await s.reply('aa', pack, took)
      expect(await s.got()).toBe(1)
      if (reboot) {
        await s.rig.stop()
        await s.rig.boot()
      }
      await s.rig.advance(CHAT_REVIEW_DELAY_MS - 1)
      expect(await s.got()).toBe(1)
      await s.rig.advance(1)
      expect(await s.got()).toBe(2)
    }
  })

  test('到期前到的，过了到期才写下：收，重建以后一样；事件时间是写下的时刻', async () => {
    const s = await start()
    const { chat_id, turn_id } = await s.say('aa', '甲')
    const pack = await s.take('aa')
    await s.rig.advance(CHAT_CLAIM_MINUTES * MINUTE - 1)
    const arrived = s.rig.clock.now()
    await s.reply('aa', pack, 5 * SECOND)
    must(s.rig.store.rebuild())
    expect(s.rig.store.chats.turn(turn_id)?.how).toBe('replied')
    const end = s.rig.store.chats.events(chat_id).at(-1)
    expect(end).toMatchObject({
      ts: new Date(arrived + 5 * SECOND).toISOString(),
      payload: { arrived_at: new Date(arrived).toISOString() },
    })
    expect(must(s.chat.view(chat_id)).messages.at(-1)?.at).toBe(end?.ts as string)
  })
})

describe('15 分钟没人来取', () => {
  async function withInbox() {
    const s = await start()
    let reactor = createInboxReactor({ ledger: s.rig.store })
    reactor.start()
    cleanups.push(() => reactor.stop())
    const items = async (state: 'open' | 'closed' = 'open') => {
      await reactor.idle()
      return s.rig.store.listInboxItems({ source: 'chat', state, limit: -1 })
    }
    const remind = () => must(remindUnclaimed(s.rig.store, s.rig.clock.now(), shownName))
    /** 收件箱停掉再起。 */
    const reboot = (between = () => {}) => {
      reactor.stop()
      between()
      reactor = createInboxReactor({ ledger: s.rig.store })
      reactor.start()
    }
    return { ...s, items, remind, reboot }
  }

  test('到 15 分钟开一条，写是谁没来取、不写说了什么；重启两次、又过一小时仍是一条；取走后自动关闭', async () => {
    const s = await withInbox()
    const { chat_id, turn_id } = await s.say('aa', '私下说的一句')
    await s.rig.advance(15 * MINUTE - 1)
    expect(s.remind()).toBe(0)
    await s.say('aa', '补一句', chat_id)
    await s.rig.advance(1)
    expect(s.remind()).toBe(1)
    for (let i = 0; i < 2; i++) {
      s.reboot()
      await s.rig.advance(30 * MINUTE)
      expect(s.remind()).toBe(0)
    }
    const open = await s.items()
    expect(open).toMatchObject([{ source_ref: turn_id, workspace: WS, level: 'interrupt' }])
    expect(open[0]?.title).toContain('查订单')
    expect(JSON.stringify(open)).not.toContain('私下说的')
    await s.take('aa')
    expect(await s.items()).toEqual([])
    expect((await s.items('closed'))[0]?.closed?.reason).toBe('resolved')
  })

  test('停、改发、转成任务、删掉都关；收件箱停着的时候发生的，起来后补关', async () => {
    const s = await withInbox()
    const seen = (chat_id: string) => must(s.chat.view(chat_id)).seen
    const ways: ((t: { chat_id: string; turn_id: string }) => unknown)[] = [
      (t) => must(s.chat.stop(t.turn_id, seen(t.chat_id))),
      async (t) =>
        must(
          await s.chat.move({
            turn_id: t.turn_id,
            to: 'bb',
            seen: seen(t.chat_id),
            key: t.turn_id,
          }),
        ),
      async (t) =>
        must(
          await s.chat.toTask({
            chat_id: t.chat_id,
            msgs: [1],
            to: 'bb',
            seen: seen(t.chat_id),
            key: t.turn_id,
          }),
        ),
      (t) => must(s.chat.remove(t.chat_id)),
    ]
    for (const way of ways) {
      const t = await s.say('aa', '在吗')
      await s.rig.advance(15 * MINUTE)
      s.remind()
      expect((await s.items()).map((i) => i.source_ref)).toContain(t.turn_id)
      await way(t)
      expect((await s.items()).map((i) => i.source_ref)).not.toContain(t.turn_id)
    }
    const t = await s.say('aa', '在吗')
    await s.rig.advance(15 * MINUTE)
    s.remind()
    s.reboot(() => must(s.chat.stop(t.turn_id, seen(t.chat_id))))
    expect((await s.items()).map((i) => i.source_ref)).not.toContain(t.turn_id)
  })

  test('总入口取走后又并进新话：从新的一次等待算起，满 15 分钟再开一条', async () => {
    const s = await withInbox()
    must(
      await saveEntry(s.entry, WS, {
        role: 'aa',
        can_send_to: null,
        deliverable: null,
        paused: false,
      }),
    )
    const { chat_id, turn_id } = await s.say('aa', '发公告')
    await s.rig.advance(15 * MINUTE)
    expect(s.remind()).toBe(1)
    await s.take('aa')
    await s.say('aa', '先别发', chat_id)
    expect([s.remind(), (await s.items()).length]).toEqual([0, 0])
    await s.rig.advance(15 * MINUTE)
    expect(s.remind()).toBe(1)
    expect(await s.items()).toMatchObject([{ source_ref: turn_id }])
  })

  test('接在 30 秒清扫里：启动时先扫一次，之后每 30 秒；到期的作废、没人来取的提醒', async () => {
    const s = await withInbox()
    const stop = startClaimExpiry({
      flows: null,
      ledger: s.rig.store,
      home: s.rig.home,
      clock: s.rig.clock,
      chat: { ledger: s.rig.store, nameOf: shownName },
    })
    cleanups.push(stop)
    const taken = await s.say('aa', '取走不回')
    await s.take('aa')
    await s.say('bb', '没人来')
    await s.rig.advance(CHAT_CLAIM_MINUTES * MINUTE + 30 * SECOND)
    expect(s.rig.store.chats.turn(taken.turn_id)?.how).toBe('expired')
    expect(await s.items()).toEqual([])
    await s.rig.advance(5 * MINUTE)
    expect((await s.items()).map((i) => i.title)).toEqual(['15 分钟了，bb还没来取你的话'])
  })

  test('删对话时库正被占着、没清干净：放开以后，下一次清扫就清掉', async () => {
    const clock = new FakeClock(Date.now())
    const l = await tempLedger({ now: () => clock.now() })
    cleanups.push(l.cleanup)
    const chat_id = 'h-0123456789abcdef'
    const event = (type: string, payload: object, texts: ChatTextInput[] = []) =>
      must(
        l.store.append({ type, workspace: WS, payload: { chat_id, ...payload } } as EventInput, {
          actor: 'user',
          texts,
        }),
      )
    const turn = { turn_id: 'q-0123456789abcdef', to: 'aa', key: `k:${'a'.repeat(64)}` }
    event('chat.sent', { ...turn, msgs: [1], refs: [] }, [
      { chat_id, n: 1, text: '要清掉的话', external: false },
    ])
    const other = await openDatabase(l.path)
    other.exec('BEGIN')
    other.prepare('SELECT COUNT(*) FROM events').get()
    event('chat.deleted', {})
    cleanups.push(
      startClaimExpiry({
        flows: null,
        ledger: l.store,
        home: dirname(l.path),
        clock,
        chat: { ledger: l.store, nameOf: shownName },
      }),
    )
    expect(l.store.chats.pendingCleanup()).toBe(true)
    other.exec('ROLLBACK')
    other.close()
    await clock.advance(30 * SECOND)
    expect(l.store.chats.pendingCleanup()).toBe(false)
  })
})
