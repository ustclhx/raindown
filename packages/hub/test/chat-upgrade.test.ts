import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { copyFileSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { HEADERS, openDatabase, ROLE_CLIENT_PROTOCOL, raindownPaths } from '@raindown/core'
import { type ChatHub, chatHub, WS } from './chat-hub-rig.ts'
import { said, sayTo, setEntryOn } from './hub-browser.ts'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
import type { Json } from './wake-hub-fixtures.ts'

/**
 * 从没有对话的那一版升级上来（add-conversation 7.1）：旧任务、旧通知、旧知识逐条不变，旧的角色建单不补通知，
 * 角色以后要当总入口才能建，还开着的旧会话说得清要重开。夹具见 `fixtures/before-chat/README.md`，只在临时副本上打开。
 */

setDefaultTimeout(60_000)
const FIXTURE = join(import.meta.dir, 'fixtures', 'before-chat')
const old = JSON.parse(readFileSync(join(FIXTURE, 'before.json'), 'utf8')) as {
  ids: Record<string, string>
  read: Record<string, Json>
}
const digest = () =>
  readdirSync(FIXTURE).map((f) =>
    createHash('sha256')
      .update(readFileSync(join(FIXTURE, f)))
      .digest('hex'),
  )
const before = digest()

const roots: string[] = []
let c: ChatHub
afterEach(async () => {
  await c?.stop()
  cleanRoots(roots)
  expect(digest()).toEqual(before)
})

const eventsIn = async (path: string) => {
  const db = await openDatabase(path)
  try {
    return db.prepare('SELECT * FROM events ORDER BY seq').all()
  } finally {
    db.close()
  }
}
/** 同样的角色、同样的时刻，账本和通知记录换成旧的那份，再启动。 */
async function upgraded() {
  c = await chatHub(roots)
  await c.h.clock.advance(16 * 60_000)
  await c.h.hub.stop()
  const { ledgerDb, state } = raindownPaths(c.h.home)
  for (const f of [ledgerDb, `${ledgerDb}-wal`, `${ledgerDb}-shm`]) rmSync(f, { force: true })
  copyFileSync(join(FIXTURE, 'ledger.db'), ledgerDb)
  copyFileSync(join(FIXTURE, 'wake-state.json'), join(state, 'wake-state.json'))
  const events = await eventsIn(ledgerDb)
  await c.restart()
  return { c, events, ledgerDb }
}
/** 夜里不打扰按本机时区算，测试固定在零时区，启动时会把提醒顺延：顺延和它记的那一条不比。 */
const deferral = (e: Json) => e?.type === 'inbox.item_updated' && 'deferred_until' in e.payload
const steady = (value: Json): Json =>
  Array.isArray(value)
    ? value.filter((v) => !deferral(v)).map(steady)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value).flatMap(([k, v]) =>
            k === 'deferred_until' || (k === 'updated_at' && 'deferred_until' in value)
              ? []
              : [[k, steady(v)]],
          ),
        )
      : value
const id = (name: string) => old.ids[name] as string

test('旧任务、收件箱、建议逐条不变；事件原样；没有补发通知；重建以后也一样', async () => {
  const { events, ledgerDb } = await upgraded()
  const same = async () => {
    for (const [path, was] of Object.entries(old.read)) {
      const r = await c.h.call('GET', path, c.h.userToken)
      expect([path, r.status]).toEqual([path, 200])
      expect(steady(r.body.data)).toMatchObject(steady(was))
    }
  }
  await same()
  expect((await eventsIn(ledgerDb)).slice(0, events.length)).toEqual(events)
  // 扫几轮，旧的没有一张因为升级多一次通知。
  await c.h.clock.advance(2 * 60_000)
  expect([c.rx.count('aa'), c.rx.count('demo-bot')]).toEqual([0, 0])
  c.ok(await c.h.call('POST', '/v1/hub/rebuild', c.h.userToken, {}))
  await same()
  // 每一页旧任务都打得开；没有对话时对话页照常。
  for (const name of Object.keys(old.ids).filter((k) => !k.includes('suggestion')))
    expect([name, (await c.web.get(`/ui/tasks/${id(name)}`)).status]).toEqual([name, 200])
  expect((await c.web.get('/ui/chats')).status).toBe(200)
})

test('以前角色自己建的那张：页面照旧写不会通知；使用者放回以后才通知', async () => {
  await upgraded()
  const page = `/ui/tasks/${id('role_made')}`
  expect((await c.web.get(page)).html).toContain('data-role-created')
  const work = await c.take('aa', id('role_made'))
  c.ok(
    await c.h.call('POST', `/v1/tasks/${id('role_made')}/handoff`, c.h.userToken, {
      mode: 'release',
      seen_claim_id: work.claim_id,
      stop_confirmed: true,
    }),
  )
  await c.rx.nth('aa', 1)
  expect((await c.web.get(page)).html).not.toContain('data-role-created')
})

test('升级后没设总入口：开了能力的角色也建不了，说明写清去哪设；设好就行，旧任务能接着做，对话能用', async () => {
  await upgraded()
  const ask = () =>
    c.bot('demo-bot', '/v1/delivery-tasks', {
      workspace: WS,
      goal: '补昨天的日报',
      assignee: 'aa',
      idempotency_key: 'k-1',
    })
  const no = await ask()
  expect([no.status, no.body.error.code]).toEqual([403, 'not_entry'])
  for (const word of ['总入口', '项目页']) expect(no.body.error.message).toContain(word)
  await setEntryOn(c.web, WS, 'demo-bot')
  c.ok(await ask())
  await c.rx.nth('aa', 1)
  // 升级前领走的、在等签收的，照常往下走。
  const { claim } = (await c.show(id('running'))).task
  expect(claim.claimant).toBe('role:aa')
  await c.press(`/ui/tasks/${id('verifying')}`, `/ui/tasks/${id('verifying')}/accept`)
  expect((await c.show(id('verifying'))).task.status).toBe('done')
  await c.press(`/ui/tasks/${id('running')}`, `/ui/tasks/${id('running')}/notes`, {
    _text: '升级以后补的一句',
  })
  const chat = await sayTo(c.web, { workspace: WS, to: 'demo-bot', text: '在吗' })
  const pack = await c.next('demo-bot')
  expect(pack.kind).toBe('entry')
  c.ok(await c.report('demo-bot', pack, { status: 'reply', summary: '在的' }))
  expect(said((await c.web.get(`/ui/chats/${chat}`)).html)).toContain('在的')
})

test('升级前就开着的会话：什么都没动，说清要重开；重开以后照常', async () => {
  await upgraded()
  const call = (protocol: string) =>
    c.h.call(
      'POST',
      '/v1/tasks/claim-next',
      roleSecret(2),
      {},
      {
        [HEADERS.expectRole]: 'aa',
        [HEADERS.roleProtocol]: protocol,
      },
    )
  const seq = (await c.h.events()).length
  for (const version of ['2', '5']) {
    const r = await call(version)
    expect([r.status >= 400, r.body.error.code]).toEqual([true, 'client_outdated'])
    expect(r.body.error.message).toContain('请重开这个会话')
  }
  expect((await c.h.events()).length).toBe(seq)
  expect((await call(ROLE_CLIENT_PROTOCOL)).status).toBe(200)
})
