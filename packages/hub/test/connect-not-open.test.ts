import { afterEach, expect, test } from 'bun:test'
import { type EventInput, openTokenStore } from '../src/index.ts'
import { createTrialService } from '../src/principals/trial.ts'
import {
  claimIdOf,
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  must,
  tempLedger,
  WS,
} from './ledger-helpers.ts'
import {
  AA,
  credId,
  type EntryHub,
  type RpcDoc,
  roleSecret,
  startEntryHub,
} from './mcp-entry-fixtures.ts'
import { cleanRoots, roleHome, writePrincipal } from './roles-fixtures.ts'

/**
 * 登录接入还没接上时如实拒绝（add-bot-connect 1.1、1.2）：账本不收新事件和新字段，专用地址谁来都是 404，
 * 领下一件说还不能用。第 2、3、4 块各自打开时，改写这里对应的一条。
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

test('账本：新事件和新字段整批拒绝，去掉新字段的同一条照常写入', async () => {
  const { store, cleanup } = await tempLedger()
  cleanups.push(cleanup)
  const hex = 'a'.repeat(64)
  const report = { key: `k:${hex}`, digest: hex }
  const await_pickup = { role: 'demo-bot', minutes: 30 }
  const task = (id: string, type: string, payload: unknown) =>
    ({ task_id: id, workspace: WS, type, payload }) as EventInput
  const d = deliveryDrafts('t_a')
  const who: Record<string, string> = {
    'task.pickup_overdue': 'hub',
    'task.checked': 'hub',
    'task.reclaimed': 'role:demo-bot',
  }
  const write = (...events: EventInput[]) =>
    store.appendMany(events, {
      actor: 'user',
      actors: events.map((e) => who[e.type] ?? (e.type.startsWith('hub.') ? 'hub' : 'user')),
    })
  const refused = (event: EventInput) => {
    const before = [store.seq(), store.snapshot()]
    // 前面夹一条合法事件：整批都不能留下。
    const pad: EventInput = {
      type: 'hub.backup_done',
      payload: { path: 'x', size_bytes: 1, duration_ms: 1 },
    }
    const r = write(pad, event)
    expect([event.type, r.ok ? 'ok' : r.error.code]).toEqual([event.type, 'invalid_event'])
    expect(!r.ok && r.error.message).toContain('还不接受')
    expect([store.seq(), store.snapshot()]).toEqual(before)
  }
  const extended = (event: EventInput, extra: Record<string, unknown>) =>
    ({ ...event, payload: { ...(event.payload as object), ...extra } }) as EventInput

  const trial = { run_id: 'tr-0123456789ab', part: 'main', credential_id: 'tok_0123456789ab' }
  refused(
    extended(deliveryDrafts('t_x')['task.created'], { contract: deliveryContractOf({ trial }) }),
  )
  createDelivery(store, 't_a')
  must(write(d['task.claimed']))
  refused(
    task('t_a', 'task.reclaimed', {
      from_claim_id: claimIdOf(1),
      claim_id: claimIdOf(2),
      claimant: 'role:demo-bot',
      credential: {
        id: 'tok_0123456789ab',
        role_id: 'demo-bot',
        kind: 'automated',
        delegate: false,
      },
      due_at: null,
    }),
  )
  refused(
    task('t_a', 'task.pickup_overdue', {
      queued_seq: 1,
      role: 'demo-bot',
      claim_id: claimIdOf(1),
    }),
  )
  refused(extended(d['task.failed'], { report }))
  refused(extended(d['task.blocked:question'], { report }))
  must(write(d['task.blocked:question']))
  refused(extended(d['task.unblocked'], { await_pickup }))
  must(write(d['task.replied'], d['task.unblocked']))
  must(write(d['task.submitted'], d['task.checked']))
  refused(extended(d['task.returned'], { await_pickup }))
  refused(
    task('t_a', 'task.handed_off', {
      mode: 'reassign',
      from_claim_id: claimIdOf(1),
      previous_claim_id: claimIdOf(1),
      previous_claimant: 'user',
      stop_confirmed_claim_id: null,
      to_claim: { claim_id: claimIdOf(2), claimant: 'role:demo-bot', due_at: null },
      await_pickup,
    }),
  )
  must(write(d['task.returned']))
})

test('专用地址：带不带凭据、哪种方法都是同一句 404，不提示登录、不交给角色服务；带 Origin 是 403', async () => {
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

test('领下一件：角色得到 not_claimable，账本不变；多余的参数先报输入错误', async () => {
  hub = await startEntryHub(roots)
  const h = hub
  await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
  const before = (await h.user('/v1/hub/status')).body.data.ledger_seq
  const call = async (body: unknown) => {
    const res = await fetch(`${h.hub.url}/v1/tasks/claim-next`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${roleSecret(AA)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return [res.status, ((await res.json()) as RpcDoc).error?.code]
  }
  expect(await call({})).toEqual([409, 'not_claimable'])
  for (const body of [{ id: 't_1' }, null, [], 'x']) {
    expect([body, await call(body)]).toEqual([body, [400, 'invalid_arguments']])
  }
  expect((await h.user('/v1/hub/status')).body.data.ledger_seq).toBe(before)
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
