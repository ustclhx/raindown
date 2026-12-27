import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ok, raindownPaths } from '@raindown/core'
import { type EventInput, openLedger } from '../src/index.ts'
import { H, keyOf, Q, text } from './chat-ledger-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { startReceiver, startWakeHub, WS } from './wake-hub-fixtures.ts'

/**
 * 一时不能通知、后来又能了（add-conversation D14）：真实中枢里，改角色文件、密钥重新加载以后都接着重看一遍。
 * 对话还没装进中枢，话从另一个连接直接写进账本：中枢没有收到提交的通知，之后发出去的只能是重看出来的。
 */

const roots: string[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

async function setup() {
  const rx = startReceiver()
  cleanups.push(() => rx.stop())
  const values = new Map<string, string>()
  const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }], {
    secrets: { watch: false, load: async () => ok(new Map(values)) },
  })
  cleanups.push(() => h.stop())
  const other = await openLedger(raindownPaths(h.home).ledgerDb, { now: () => h.clock.now() })
  cleanups.push(() => other.close())
  must(
    other.append(
      {
        type: 'chat.sent',
        workspace: WS,
        payload: {
          chat_id: H(1),
          turn_id: Q(1),
          to: 'aa',
          msgs: [1],
          refs: [],
          key: keyOf(1),
          wake_plan: { role: 'aa', pickup_minutes: 15 },
        },
      } as EventInput,
      { actor: 'user', texts: [text(1, 1)] },
    ),
  )
  const edit = (id: string, wake: object) => h.cli.request('roles-edit', wake, { id })
  return { rx, h, values, edit }
}

test('通知恢复了：马上补上', async () => {
  const s = await setup()
  must(await s.edit('aa', { wake_url: s.rx.url('aa'), wake_no_auth: true, pickup_minutes: 15 }))
  await s.rx.nth('aa', 1)
})

test('缺的密钥补上了：重新加载以后就发，不等清扫', async () => {
  const s = await setup()
  must(await s.edit('aa', { wake_url: 'secret://bots/demo', pickup_minutes: 15 }))
  writeFileSync(join(raindownPaths(s.h.home).config, 'secrets.sops.yaml'), 'sops: {}\n')
  s.values.set('bots/demo', s.rx.url('aa'))
  // 没有这个角色，什么也不会写；只是带着引用，会先重新加载密钥库。
  const r = await s.edit('zz', { wake_url: 'secret://bots/demo', pickup_minutes: 15 })
  expect(r.ok).toBe(false)
  await s.rx.nth('aa', 1)
})
