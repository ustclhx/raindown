import { afterAll, expect, test } from 'bun:test'
import { type LedgerEvent, NO_REGISTERED_SECRETS, type Principal } from '@raindown/core'
import { roleIn } from '../src/chat/facts.ts'
import { createChatService } from '../src/chat/service.ts'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import type { EventInput, LedgerStore } from '../src/index.ts'
import { claimed, ended, H, Q, sent } from './chat-ledger-fixtures.ts'
import { must, tempLedger, WS } from './ledger-helpers.ts'
import { cleanRoots, roleHome, writePrincipal } from './roles-fixtures.ts'
import { roleCred } from './wake-ledger-fixtures.ts'

/**
 * 长对话（add-conversation D15）：打开、翻看要读的事件次数只和对话的长短成正比。按次数算，不按时间，
 * 机器忙不忙都一样。
 */

const roots: string[] = []
afterAll(() => cleanRoots(roots))

const chat_id = H(1)

/** 一问一答 `turns` 轮的对话，第二轮起每句都转着上一句答话。 */
async function long(turns: number) {
  const l = await tempLedger()
  const append = (events: EventInput[], actor: string, n: number) =>
    must(
      l.store.appendMany(events, {
        actor,
        texts: [{ chat_id, n, text: `第 ${n} 句`, external: false }],
      }),
    )
  for (let i = 1; i <= turns; i++) {
    const n = 2 * i - 1
    append([sent(1, i, 'aa', [n], i === 1 ? {} : { refs: [n - 1] })], 'user', n)
    append(
      [claimed(1, i, i, 'aa', 1e6), ended(1, i, 'replied', { claim: i, reply: n + 1 })],
      'role:aa',
      n + 1,
    )
  }
  // 还有一句在等它来取。
  append([sent(1, turns + 1, 'aa', [2 * turns + 1], { refs: [2 * turns] })], 'user', 2 * turns + 1)
  const home = await roleHome(roots, 'raindown-chat-long-')
  writePrincipal(home, 'aa', { kind: 'automated', workspaces: [WS] })
  let reads = 0
  const counted = (e: LedgerEvent) =>
    new Proxy(e, {
      get(target, key) {
        reads++
        return Reflect.get(target, key)
      },
    })
  const { chats } = l.store
  const ledger: LedgerStore = {
    ...l.store,
    chats: { ...chats, events: (id) => chats.events(id).map(counted) },
  }
  const now = l.store.eventsAfter(0, {}, -1).at(-1)?.ts as string
  const chat = createChatService({
    entry: null,
    refuse: null,
    wake: null,
    ledger,
    home,
    credentials: { active: () => ({ role: { id: 'aa' } }) as never },
    registeredSecrets: NO_REGISTERED_SECRETS,
    now: () => Date.parse(now),
  })
  return {
    chat,
    at: Date.parse(now),
    caller: {
      kind: 'role',
      principal: roleIn(home, 'aa', WS) as Principal,
      // 答最后一轮的那份凭据，回执上的 `seen` 是给它的。
      credential: roleCred('aa', turns),
    } satisfies RoleCaller,
    events: chats.events(chat_id).length,
    count: async <T>(what: () => T | Promise<T>): Promise<[number, T]> => {
      reads = 0
      const got = await what()
      return [reads, got]
    },
    close: l.cleanup,
  }
}

test('500 轮的对话：打开、领取、翻前文，每条事件平均最多读 20 次；内容和对应关系都对', async () => {
  const s = await long(500)
  const most = 20 * s.events
  expect(s.events).toBe(1501)
  const [opened, view] = await s.count(() => must(s.chat.view(chat_id)))
  expect(opened).toBeLessThan(most)
  expect(view.messages).toHaveLength(1001)
  expect(view.messages[998]).toMatchObject({ n: 999, from: 'owner', refs: [998], turn_id: Q(500) })
  expect(view.messages[999]).toMatchObject({ from: { role: 'aa' }, turn_id: Q(500) })
  expect(view.turns[499]).toMatchObject({ how: 'replied', reply: 1000 })

  const seen = `${chat_id}:1000`
  const [taken, pack] = await s.count(async () =>
    must(await s.chat.claim(s.caller, { turn_id: Q(501), at: s.at, seen })),
  )
  expect(taken).toBeLessThan(most)
  expect(pack.owner).toEqual([[1001, '第 1001 句']])
  expect('before' in pack).toBe(false)
  const [turned, page] = await s.count(() => must(s.chat.page(s.caller, Q(501), 1)))
  expect(turned).toBeLessThan(most)
  expect(JSON.stringify(page)).toContain('第 1000 句')
  s.close()
}, 30_000)
