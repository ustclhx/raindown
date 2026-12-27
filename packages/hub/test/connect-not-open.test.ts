import { afterEach, expect, test } from 'bun:test'
import { openTokenStore } from '../src/index.ts'
import { createTrialService } from '../src/principals/trial.ts'
import {
  answerDrafts,
  askDraft,
  awaitOf,
  awaitOverdueDraft,
  claimedTask,
  failDraft,
  reassignDraft,
  reclaimDraft,
  reportOf,
  returnDraft,
  stateOf,
  submitDrafts,
  write,
} from './connect-ledger-fixtures.ts'
import { must, tempLedger, WS } from './ledger-helpers.ts'
import {
  AA,
  credId,
  type EntryHub,
  type RpcDoc,
  roleSecret,
  startEntryHub,
} from './mcp-entry-fixtures.ts'
import { cleanRoots, roleHome, writePrincipal } from './roles-fixtures.ts'
import { T0 } from './wake-ledger-fixtures.ts'

/**
 * 登录接入各处已逐块打开（add-bot-connect 1.1、1.2）：账本、专用地址、领下一件、绑定试单都是最终的样子。
 */

const roots: string[] = []
const cleanups: (() => unknown)[] = []
let hub: EntryHub | undefined
afterEach(async () => {
  await hub?.hub.stop()
  hub = undefined
  for (const c of cleanups.splice(0)) await c()
  cleanRoots(roots)
})

test('账本：新事件和新字段照规则收下，跟着的投影也对（逐条规则见 ledger-connect.test.ts）', async () => {
  const { store, cleanup } = await tempLedger({ now: () => T0 })
  cleanups.push(cleanup)
  const wait = { await_pickup: awaitOf() }
  claimedTask(store, 't_a', 1)
  write(store, 1, askDraft('t_a', { report: reportOf(1) }))
  const answered = write(store, 2, answerDrafts('t_a', wait))
  write(store, 17, awaitOverdueDraft('t_a', answered, 1))
  write(store, 18, reclaimDraft('t_a', 1, 2, 78))
  write(store, 19, submitDrafts('t_a', 2, 1))
  expect(stateOf(store, 't_a').await_seq).toBeNull()
  const returned = write(store, 20, returnDraft('t_a', 1, wait))
  expect(stateOf(store, 't_a').await_seq).toBe(returned)
  const from = { n: 2, role: 'aa' }
  const handed = write(
    store,
    21,
    reassignDraft('t_a', 3, 81, { role: 'bb', from, await_pickup: awaitOf('bb') }),
  )
  expect(stateOf(store, 't_a').await_seq).toBe(handed)
  write(store, 22, failDraft('t_a', { report: reportOf(1) }), 'bb')
  expect(store.snapshot().claim_reports.map((r) => r.status)).toEqual(['question', 'failed'])
})

test('不存在的专用地址：带不带凭据、哪种方法都是同一句 404，不提示登录、不交给角色服务；带 Origin 是 403', async () => {
  hub = await startEntryHub(roots)
  const h = hub
  const url = `${h.hub.url}/v1/mcp/demaaaaaaa`
  const texts = new Set<string>()
  for (const method of ['GET', 'POST']) {
    for (const token of [null, h.userToken, roleSecret(AA), 'not-a-token']) {
      const headers = token === null ? undefined : { Authorization: `Bearer ${token}` }
      const res = await fetch(url, {
        method,
        ...(headers ? { headers } : {}),
        ...(method === 'POST' ? { body: '{"jsonrpc":' } : {}),
      })
      expect([method, res.status, res.headers.get('www-authenticate')]).toEqual([method, 404, null])
      texts.add(await res.text())
    }
    const cross = await fetch(url, { method, headers: { Origin: 'http://evil.example' } })
    expect([
      cross.status,
      ((await cross.json()) as RpcDoc).error.code,
      cross.headers.get('access-control-allow-origin'),
    ]).toEqual([403, 'origin_not_allowed', null])
  }
  expect([...texts].map((t) => JSON.parse(t).error)).toMatchObject([
    {
      kind: 'failure',
      code: 'connect_address_invalid',
      message: '这个接入地址不能用了，请让使用者重新生成',
    },
  ])
  expect(h.handled()).toBe(0)
  // 原来的入口不受影响。
  expect((await h.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(200)
})

test('领下一件：多余的参数先报输入错误、账本不变；没有参数或空请求体就领到一张', async () => {
  hub = await startEntryHub(roots)
  const h = hub
  await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
  const before = (await h.user('/v1/hub/status')).body.data.ledger_seq
  const call = async (body: unknown) => {
    const res = await fetch(`${h.hub.url}/v1/tasks/claim-next`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${roleSecret(AA)}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return [res.status, ((await res.json()) as RpcDoc).error?.code]
  }
  for (const body of [{ id: 't_1' }, null, [], 'x']) {
    expect([body, await call(body)]).toEqual([body, [400, 'invalid_arguments']])
  }
  expect((await h.user('/v1/hub/status')).body.data.ledger_seq).toBe(before)
  expect(await call(undefined)).toEqual([200, undefined])
  expect((await h.user('/v1/hub/status')).body.data.ledger_seq).toBe(before + 1)
  expect(await call({})).toEqual([200, undefined])
  expect(credId(AA)).toMatch(/^tok_/)
})

test('试单：给了凭据编号时，写法不对和找不到分开说，什么都不写', async () => {
  const home = await roleHome(roots)
  writePrincipal(home, 'demo-bot', { kind: 'automated', workspaces: [WS] })
  const tokens = must(await openTokenStore(home))
  cleanups.push(() => void tokens.close())
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  const trials = createTrialService({ home, tokens, ledger: l.store })
  const before = l.store.seq()
  const codeOf = async (id: string) => {
    const r = await trials.start('demo-bot', id)
    return r.ok ? 'ok' : r.error.code
  }
  expect(await codeOf('nope')).toBe('invalid_arguments')
  expect(await codeOf('tok_0123456789ab')).toBe('not_found')
  expect(l.store.seq()).toBe(before)
  expect((await trials.start('demo-bot')).ok).toBe(true)
})

test('按凭据查最近一轮试单：各看各的，重跑后换成新的，不绑定的不算', async () => {
  const home = await roleHome(roots)
  writePrincipal(home, 'demo-bot', { kind: 'automated', workspaces: [WS] })
  const tokens = must(await openTokenStore(home))
  cleanups.push(() => void tokens.close())
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  const trials = createTrialService({ home, tokens, ledger: l.store })
  const [a, b] = ['tok_00000000000a', 'tok_00000000000b']
  const latest = () => [a, b].map((id) => l.store.credentialLatestTrialRun(id))
  const run = async (id: string) => must(await trials.startBound('demo-bot', id)).run_id
  expect(latest()).toEqual([null, null])
  const first = await run(a)
  expect(latest()).toEqual([first, null])
  const other = await run(b)
  expect(latest()).toEqual([first, other])
  const again = await run(a)
  expect(again).not.toBe(first)
  expect(latest()).toEqual([again, other])
  must(await trials.start('demo-bot'))
  expect(latest()).toEqual([again, other])
})

test('改角色：三个新字段写得进、读得出，角色自己读不到；换地址时返回里写明清掉了什么', async () => {
  hub = await startEntryHub(roots)
  const h = hub
  const marks = ['mark-header-value', 'mark-body-text']
  const wake = {
    url: 'https://bot.example/a',
    headers: { 'X-A': marks[0] as string },
    body: `{"t":"{{text}}","m":"${marks[1]}"}`,
  }
  const set = await h.user('/v1/roles/aa', {
    max_active: 3,
    wake_url: wake.url,
    wake_no_auth: true,
    wake_headers: wake.headers,
    wake_body: wake.body,
  })
  expect(set.body.data).toMatchObject({ role: { max_active: 3 }, wake })
  expect('wake_cleared' in set.body.data).toBe(false)
  // 此刻真的存着，本人读得到；角色自己读到的绑定里没有。
  const own = JSON.stringify((await h.user('/v1/roles/aa')).body)
  expect(marks.map((m) => own.includes(m))).toEqual([true, true])
  const res = await fetch(`${h.hub.url}/v1/binding`, {
    headers: { Authorization: `Bearer ${roleSecret(AA)}` },
  })
  const text = await res.text()
  expect(res.status).toBe(200)
  for (const hidden of [...marks, 'max_active', 'wake', 'X-A']) {
    expect([hidden, text.includes(hidden)]).toEqual([hidden, false])
  }
  const moved = await h.user('/v1/roles/aa', {
    wake_url: 'https://bot.example/b',
    wake_no_auth: true,
  })
  expect(moved.body.data.wake_cleared).toEqual({ headers: ['X-A'], body: true })
  expect(moved.body.data.wake).toEqual({ url: 'https://bot.example/b', pickup_minutes: 15 })
  const bad = await h.user('/v1/roles/aa', { max_active: 21 })
  expect([bad.status, bad.body.error.code]).toEqual([422, 'invalid_role'])
})
