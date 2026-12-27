import { expect, test } from 'bun:test'
import {
  CONNECT_PROBLEMS,
  type ConnectProblem,
  connectProblemPath,
  isConnectProblem,
} from '../src/connect/types.ts'
import {
  CONNECT_FAKE,
  createConnectFake,
  type FakeAsked,
  type FakeExchange,
} from './connect-fake.ts'

/** 假实现要像真的一样答（add-bot-connect 1.4）：页面照它做出来，换成真实后端才不用改。 */

const { codes, requests, roles, session, user_codes } = CONNECT_FAKE
const OTHER = 'session-bb'
const MINUTE = 60_000
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code)
const NEW = {
  kind: 'new' as const,
  name: '示例',
  workspaces: ['ws/demo'],
  can: [],
  principal_kind: 'automated' as const,
  reads_external: false,
}
const EXISTING = { kind: 'existing' as const }
type Fake = ReturnType<typeof createConnectFake>
const got = (x: FakeExchange) => (x.ok ? 'ok' : x.error)
/** 批准一张申请，返回客户端从回跳地址里拿到的授权码。 */
const approved = async (fake: Fake, id: string, input: typeof NEW | typeof EXISTING) => {
  const r = await fake.service.approve(id, input, session)
  if (!r.ok || r.data.next.kind !== 'redirect') throw new Error('没有批准')
  return { role: r.data.role as string, url: new URL(r.data.next.url) }
}
const grantOf = async (fake: Fake, id: string, input: typeof NEW | typeof EXISTING) =>
  (await approved(fake, id, input)).url.searchParams.get('code') as string

test('现成数据：每种情形各有一份', () => {
  const { service } = createConnectFake()
  const states = Object.fromEntries(
    Object.entries(codes).map(([k, c]) => {
      const a = service.address(c)
      return [k, `${a?.state} ${a?.role} ${a?.expires_at === null ? '-' : '有期限'}`]
    }),
  )
  expect(states).toEqual({
    waiting: 'open null 有期限',
    browser: 'open null 有期限',
    verified: 'open null 有期限',
    code_waiting: 'open null 有期限',
    code_entered: 'open null 有期限',
    relogin: 'bound aa -',
    switching: 'open bb 有期限',
    switching_old: 'bound bb -',
    denied: 'open null 有期限',
    connected: 'bound demo-bot -',
    connected_second: 'bound demo-bot -',
    reused: 'bound cc -',
    login_expired: 'bound cc -',
    expired: 'closed null -',
  })
  for (const c of Object.values(codes)) expect(c).toMatch(/^[2-9a-hjkmnp-z]{10}$/)
  const view = (id: string) => service.request(id, session)
  expect(view(requests.browser)).toMatchObject({
    mode: 'browser',
    client: { verified_host: null },
    return_to: { local: true },
    user_code: null,
    role: null,
  })
  expect(view(requests.verified)).toMatchObject({
    client: { verified_host: 'client.example' },
    return_to: { host: 'client.example', local: false },
  })
  expect(view(requests.code_entered)).toMatchObject({
    mode: 'code',
    return_to: null,
    user_code: user_codes.entered,
  })
  expect(view(requests.relogin)?.role).toBe(roles.relogin)
  expect(view(requests.switching)?.role).toBe(roles.switching)
  for (const id of [requests.denied, requests.expired, requests.code_waiting]) {
    expect(view(id)).toBeNull()
  }
  // 同一个角色两份有效的登录，试单各是各的。
  const both = service.logins(roles.connected)
  expect(both.map((l) => l.ended)).toEqual([null, null])
  expect(new Set(both.map((l) => l.trial_run_id)).size).toBe(2)
  expect(service.logins(roles.ended).map((l) => l.trial_run_id === null)).toEqual([false, true])
  expect(service.logins(roles.ended).map((l) => l.ended)).toEqual(['reused', 'expired'])
  expect(service.logins('nobody')).toEqual([])
})

test('待批准列表里，核对码方式没有编号也没有核对码', () => {
  const { service } = createConnectFake()
  const text = JSON.stringify(service.pending())
  for (const hidden of [
    requests.code_waiting,
    requests.code_entered,
    ...Object.values(user_codes),
  ]) {
    expect(text.includes(hidden)).toBe(false)
  }
  const inCode = service.pending().filter((p) => p.mode === 'code')
  expect(inCode.map((p) => Object.keys(p))).toEqual([
    ['mode', 'expires_at'],
    ['mode', 'expires_at'],
  ])
})

test('核对码只归输对的会话；不分大小写和短横线；批准前后客户端各得到什么', async () => {
  const { service, client } = createConnectFake()
  const device = client.seeded(requests.code_waiting)
  const entered = await service.enterCode('bdf kmp', session)
  expect(entered.ok && entered.data.id).toBe(requests.code_waiting)
  expect(code(await service.enterCode('BDFKMP', session))).toBe('ok')
  expect(code(await service.enterCode('BDF-KMP', OTHER))).toBe('connect_request_gone')
  expect(service.request(requests.code_waiting, OTHER)).toBeNull()
  expect(code(await service.approve(requests.code_waiting, NEW, OTHER))).toBe(
    'connect_request_gone',
  )
  expect(code(await service.deny(requests.code_waiting, OTHER))).toBe('connect_request_gone')
  expect(got(await client.finish(device))).toBe('authorization_pending')
  const done = await service.approve(requests.code_waiting, NEW, session)
  expect(done.ok && done.data.next).toEqual({ kind: 'wait' })
  // 别的客户端、别的地址来取都不行，也不影响原来的那个；取过一次就没有了。
  expect(got(await client.finish({ ...device, client_id: 'other' }))).toBe('invalid_grant')
  expect(got(await client.finish({ ...device, code: codes.waiting }))).toBe('invalid_grant')
  // 设备码当授权码用也不行，用错了不耽误它照常来取。
  const misused = () => client.finish(device, device.device_code as string)
  expect(got(await misused())).toBe('invalid_grant')
  expect(got(await client.finish(device))).toBe('ok')
  expect(got(await client.finish(device))).toBe('invalid_grant')
  expect(got(await misused())).toBe('invalid_grant')
  const role = (done.ok && done.data.role) as string
  expect(service.logins(role).map((l) => l.ended)).toEqual([null])

  expect((await service.deny(requests.code_entered, session)).ok).toBe(true)
  expect(got(await client.finish(client.seeded(requests.code_entered)))).toBe('access_denied')
})

test('核对码排队时才核对：轮到时已经过期、已经归别人的都不算', async () => {
  const fake = createConnectFake()
  const [mine, theirs] = await Promise.all([
    fake.service.enterCode(user_codes.waiting, session),
    fake.service.enterCode(user_codes.waiting, OTHER),
  ])
  expect([code(mine), code(theirs)]).toEqual(['ok', 'connect_request_gone'])
  const late = createConnectFake()
  const waiting = late.service.enterCode(user_codes.waiting, session)
  late.advance(10 * MINUTE)
  expect(code(await waiting)).toBe('connect_request_gone')
  expect(got(await late.client.finish(late.client.seeded(requests.code_waiting)))).toBe(
    'expired_token',
  )
})

test('输错 5 次锁 10 分钟，锁住时输对也不受理，别的会话不受影响', async () => {
  const fake = createConnectFake()
  const wrong = () => fake.service.enterCode('ZZZ-ZZZ', OTHER)
  for (let i = 0; i < 4; i++) {
    const r = await wrong()
    expect(!r.ok && r.error.details).toBeUndefined()
  }
  const until = { retry_at: new Date(fake.now() + 10 * MINUTE).toISOString() }
  const fifth = await wrong()
  expect(!fifth.ok && fifth.error.details).toEqual(until)
  const right = await fake.service.enterCode(user_codes.waiting, OTHER)
  expect(!right.ok && [right.error.code, right.error.details]).toEqual([
    'connect_request_gone',
    until,
  ])
  expect((await fake.service.enterCode(user_codes.waiting, session)).ok).toBe(true)
  fake.advance(10 * MINUTE)
  const later = await wrong()
  expect(!later.ok && later.error.details).toBeUndefined()
})

test('批准：建角色、绑定地址、同一地址其余申请作废；第二次点得到"不在了"', async () => {
  const fake = createConnectFake()
  const { service, client } = fake
  const second = client.ask(codes.browser)
  expect(code(await service.approve(requests.browser, EXISTING, session))).toBe('invalid_arguments')
  const empty = await service.approve(requests.browser, { ...NEW, workspaces: [] }, session)
  expect(!empty.ok && empty.error.code).toBe('invalid_role')
  // 没建成时申请还在，改好可以再点。
  const { role, url } = await approved(fake, requests.browser, NEW)
  expect([url.origin, url.pathname]).toEqual(['http://127.0.0.1:51945', '/callback'])
  expect([...url.searchParams.keys()]).toEqual(['code', 'state', 'iss'])
  // 回跳里的 iss 就是登录服务的根地址，与专用地址同一个。
  const issuer = url.searchParams.get('iss')
  expect(issuer).toBe(new URL(service.address(codes.browser)?.url as string).origin)
  expect(service.address(codes.browser)).toMatchObject({ state: 'bound', role })
  for (const id of [requests.browser, second.id]) {
    expect(code(await service.approve(id, NEW, session))).toBe('connect_request_gone')
  }
  // 批准了还没来换令牌：没有登录；换到之后才有。
  expect(service.logins(role)).toEqual([])
  const grant = url.searchParams.get('code') as string
  expect(got(await client.finish(client.seeded(requests.browser), grant))).toBe('ok')
  expect(service.logins(role).map((l) => [l.code, l.client_name, l.trial_run_id === null])).toEqual(
    [[codes.browser, 'Demo Client', false]],
  )
})

test('同时批准同一地址的两张申请，20 轮：每轮恰好一个成功', async () => {
  for (let i = 0; i < 20; i++) {
    const { service, client } = createConnectFake()
    const second = client.ask(codes.browser)
    const both = await Promise.all(
      [requests.browser, second.id].map((id) => service.approve(id, NEW, session)),
    )
    expect(both.map(code)).toEqual(['ok', 'connect_request_gone'])
  }
})

test('换令牌：没批准的、已拒绝的、用过的、过期的、别人拿来的都不行，旧凭据不动', async () => {
  const fake = createConnectFake()
  const { service, client } = fake
  const before = service.logins(roles.relogin)
  const same = () => expect(service.logins(roles.relogin)).toEqual(before)
  const asked = client.seeded(requests.relogin)
  expect(code(await service.approve(requests.relogin, NEW, session))).toBe('invalid_arguments')
  // 没批准。
  for (const guess of [undefined, 'grant-1', asked.id]) {
    expect(got(await client.finish(asked, guess))).toBe('invalid_grant')
  }
  same()
  // 已拒绝。
  const refused = client.ask(codes.relogin)
  expect((await service.deny(refused.id, session)).ok).toBe(true)
  expect(got(await client.finish(refused))).toBe('invalid_grant')
  same()
  // 换个客户端、换个地址：码先取走，原来的客户端也不能再用。
  const steal = async (change: Partial<FakeAsked>) => {
    const own = client.ask(codes.relogin)
    const grant = await grantOf(fake, own.id, EXISTING)
    expect(got(await client.finish({ ...own, ...change }, grant))).toBe('invalid_grant')
    expect(got(await client.finish(own, grant))).toBe('invalid_grant')
    same()
  }
  await steal({ client_id: 'other' })
  await steal({ code: codes.connected })
  // 过期：60 秒整就不行。
  const slow = client.ask(codes.relogin)
  const expired = await grantOf(fake, slow.id, EXISTING)
  fake.advance(MINUTE)
  expect(got(await client.finish(slow, expired))).toBe('invalid_grant')
  same()
})

test('重新登录成功后同一地址只剩新的，名字是申请里的那个；用过的码再来一次，新的这份作废', async () => {
  const fake = createConnectFake()
  const { service, client } = fake
  const before = service.logins(roles.relogin)
  const asked = client.seeded(requests.relogin)
  const grant = await grantOf(fake, requests.relogin, EXISTING)
  expect(service.logins(roles.relogin)).toEqual(before)
  expect(got(await client.finish(asked, grant))).toBe('ok')
  const [fresh, ...rest] = service.logins(roles.relogin)
  expect(rest).toEqual([])
  expect([fresh?.client_name, fresh?.ended]).toEqual(['Another Client', null])
  expect(fresh?.credential_id === before[0]?.credential_id).toBe(false)
  expect(fresh?.trial_run_id === before[0]?.trial_run_id).toBe(false)
  expect(got(await client.finish(asked, grant))).toBe('invalid_grant')
  expect(service.logins(roles.relogin).map((l) => [l.credential_id, l.ended])).toEqual([
    [fresh?.credential_id as string, 'reused'],
  ])
})

test('换平台：两份都在，各有各的试单', async () => {
  const fake = createConnectFake()
  const [old] = fake.service.logins(roles.switching)
  const grant = await grantOf(fake, requests.switching, EXISTING)
  expect(got(await fake.client.finish(fake.client.seeded(requests.switching), grant))).toBe('ok')
  const both = fake.service.logins(roles.switching)
  expect(both.map((l) => l.code)).toEqual([codes.switching_old, codes.switching])
  expect(both[0]).toEqual(old as (typeof both)[0])
  expect(new Set(both.map((l) => l.trial_run_id)).size).toBe(2)
})

test('断开全部：登录的和手填的一起撤，没走完的申请和授权码作废，角色和地址留着', async () => {
  const fake = createConnectFake()
  const { service, client } = fake
  const ids = service.logins(roles.connected).map((l) => l.credential_id)
  const pending = client.ask(codes.connected)
  const byCode = client.ask(codes.connected, { user_code: 'KLM-NPQ' })
  const going = client.ask(codes.connected_second)
  const grant = await grantOf(fake, going.id, EXISTING)
  const r = await service.disconnectAll(roles.connected)
  if (!r.ok) throw new Error(r.error.message)
  expect(r.data.revoked.length).toBe(3)
  expect(ids.every((id) => r.data.revoked.includes(id))).toBe(true)
  expect([r.data.role, r.data.files_not_removed]).toEqual([roles.connected, []])
  expect(r.data.affected.map((g) => g.tasks.length)).toEqual([1])
  expect(service.logins(roles.connected)).toEqual([])
  expect(got(await client.finish(going, grant))).toBe('invalid_grant')
  expect(code(await service.approve(pending.id, EXISTING, session))).toBe('connect_request_gone')
  expect(code(await service.enterCode('KLM-NPQ', session))).toBe('connect_request_gone')
  expect(got(await client.finish(byCode))).toBe('invalid_grant')
  for (const c of [codes.connected, codes.connected_second]) {
    expect(service.address(c)).toMatchObject({ state: 'bound', role: roles.connected })
  }
  // 别的角色的申请不受影响；已经没有凭据时再断一次照样成功；之后还能重新登录。
  expect(service.request(requests.relogin, session)).not.toBeNull()
  const empty = { role: roles.connected, revoked: [], files_not_removed: [], affected: [] }
  const waiting = client.ask(codes.connected)
  const again = await service.disconnectAll(roles.connected)
  expect(again.ok && again.data).toEqual(empty)
  expect(service.request(waiting.id, session)).toBeNull()
  const back = client.ask(codes.connected)
  expect(got(await client.finish(back, await grantOf(fake, back.id, EXISTING)))).toBe('ok')
  expect(code(await service.disconnectAll('nobody'))).toBe('role_not_found')
})

test('断开与换令牌同时来：谁先到都不会留下有效的凭据；删了角色也换不到', async () => {
  for (const disconnectFirst of [true, false]) {
    const fake = createConnectFake()
    const asked = fake.client.seeded(requests.relogin)
    const grant = await grantOf(fake, requests.relogin, EXISTING)
    const cut = () => fake.service.disconnectAll(roles.relogin)
    const swap = () => fake.client.finish(asked, grant)
    if (disconnectFirst) {
      const [, x] = await Promise.all([cut(), swap()])
      expect(got(x)).toBe('invalid_grant')
    } else {
      const [x, r] = await Promise.all([swap(), cut()])
      expect(x.ok && r.ok && r.data.revoked.includes(x.login.credential_id)).toBe(true)
    }
    expect(fake.service.logins(roles.relogin)).toEqual([])
  }
  const fake = createConnectFake()
  const grant = await grantOf(fake, requests.relogin, EXISTING)
  await fake.removeRole(roles.relogin)
  expect(got(await fake.client.finish(fake.client.seeded(requests.relogin), grant))).toBe(
    'invalid_grant',
  )
  expect(fake.service.address(codes.relogin)?.state).toBe('closed')
})

test('拒绝：给出对方主机和点了才去的链接；核对码方式没有', async () => {
  const { service } = createConnectFake()
  const r = await service.deny(requests.verified, session)
  expect(r.ok && r.data.notify?.host).toBe('client.example')
  const url = new URL((r.ok && r.data.notify?.url) || '')
  expect(url.searchParams.get('error')).toBe('access_denied')
  expect(url.searchParams.get('iss')).toBe(
    new URL(service.address(codes.verified)?.url as string).origin,
  )
  expect(service.address(codes.verified)?.state).toBe('open')
  expect(code(await service.approve(requests.verified, NEW, session))).toBe('connect_request_gone')
  const byCode = await service.deny(requests.code_entered, session)
  expect(byCode.ok && byCode.data.notify).toBeNull()
})

test('重新生成只能替换没批准的；角色不在时不给地址；到时间就过期', async () => {
  const fake = createConnectFake()
  const { service } = fake
  for (const replaces of [codes.connected, codes.expired, 'nnnnnnnnnn']) {
    expect(code(await service.createAddress({ replaces }))).toBe('connect_address_invalid')
  }
  expect(code(await service.createAddress({ role: 'nobody' }))).toBe('role_not_found')
  const made = await service.createAddress({ replaces: codes.browser })
  expect(made.ok && made.data.state).toBe('open')
  expect(service.address(codes.browser)?.state).toBe('closed')
  expect(service.request(requests.browser, session)).toBeNull()
  // 要接的角色跟着过来；另给同一个也行，给了别的就拒绝，旧地址和它的申请都还在。
  for (const role of [roles.connected, 'nobody']) {
    expect(code(await service.createAddress({ replaces: codes.switching, role }))).toBe(
      'invalid_arguments',
    )
    expect(code(await service.createAddress({ replaces: codes.waiting, role }))).toBe(
      'invalid_arguments',
    )
  }
  expect(service.address(codes.waiting)?.state).toBe('open')
  expect(service.request(requests.switching, session)).not.toBeNull()
  const kept = await service.createAddress({ replaces: codes.switching })
  expect(kept.ok && kept.data.role).toBe(roles.switching)
  expect(service.address(codes.switching)?.state).toBe('closed')
  const same = await service.createAddress({
    replaces: (kept.ok && kept.data.code) || '',
    role: roles.switching,
  })
  expect(same.ok && same.data.role).toBe(roles.switching)
  fake.advance(10 * MINUTE)
  expect(service.pending()).toEqual([])
  fake.advance(20 * MINUTE)
  expect(made.ok && service.address(made.data.code)?.state).toBe('closed')
  expect(service.address(codes.connected)?.state).toBe('bound')
  expect(createConnectFake({ seed: false }).service.pending()).toEqual([])
})

test('出错页的原因表：地址与原因一一对应，表外的不认', () => {
  for (const reason of Object.keys(CONNECT_PROBLEMS) as ConnectProblem[]) {
    expect(connectProblemPath(reason)).toBe(`/ui/connect/problem/${reason}`)
    expect(isConnectProblem(reason)).toBe(true)
  }
  for (const bad of ['', 'other', 'toString', '__proto__'])
    expect(isConnectProblem(bad)).toBe(false)
})
