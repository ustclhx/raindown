import { expect, test } from 'bun:test'
import {
  CONNECT_PROBLEMS,
  type ConnectProblem,
  connectProblemPath,
  isConnectProblem,
} from '../src/connect/types.ts'
import { CONNECT_FAKE, createConnectFake } from './connect-fake.ts'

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
    denied: 'open null 有期限',
    connected: 'bound demo-bot -',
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
  expect(service.logins(roles.connected).map((l) => l.ended)).toEqual([null])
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

test('核对码只归输对的会话；不分大小写和短横线', async () => {
  const { service } = createConnectFake()
  const got = service.enterCode('bdf kmp', session)
  expect(got.ok && got.data.id).toBe(requests.code_waiting)
  expect(code(service.enterCode('BDFKMP', session))).toBe('ok')
  expect(code(service.enterCode('BDF-KMP', OTHER))).toBe('connect_request_gone')
  expect(service.request(requests.code_waiting, OTHER)).toBeNull()
  expect(code(await service.approve(requests.code_waiting, NEW, OTHER))).toBe(
    'connect_request_gone',
  )
  expect(code(await service.deny(requests.code_waiting, OTHER))).toBe('connect_request_gone')
  const done = await service.approve(requests.code_waiting, NEW, session)
  expect(done.ok && done.data.next).toEqual({ kind: 'wait' })
})

test('输错 5 次锁 10 分钟，锁住时输对也不受理，别的会话不受影响', () => {
  const fake = createConnectFake()
  const wrong = () => fake.service.enterCode('ZZZ-ZZZ', OTHER)
  for (let i = 0; i < 4; i++) {
    const r = wrong()
    expect(!r.ok && r.error.details).toBeUndefined()
  }
  const until = { retry_at: new Date(fake.now() + 10 * MINUTE).toISOString() }
  const fifth = wrong()
  expect(!fifth.ok && fifth.error.details).toEqual(until)
  const right = fake.service.enterCode(user_codes.waiting, OTHER)
  expect(!right.ok && [right.error.code, right.error.details]).toEqual([
    'connect_request_gone',
    until,
  ])
  expect(fake.service.enterCode(user_codes.waiting, session).ok).toBe(true)
  fake.advance(10 * MINUTE)
  const later = wrong()
  expect(!later.ok && later.error.details).toBeUndefined()
})

test('批准：建角色、绑定地址、同一地址其余申请作废；第二次点得到"不在了"', async () => {
  const { service, client } = createConnectFake()
  const second = client.ask(codes.browser)
  expect(code(await service.approve(requests.browser, { kind: 'existing' }, session))).toBe(
    'invalid_arguments',
  )
  const empty = await service.approve(requests.browser, { ...NEW, workspaces: [] }, session)
  expect(!empty.ok && empty.error.code).toBe('invalid_role')
  // 没建成时申请还在，改好可以再点。
  const done = await service.approve(requests.browser, NEW, session)
  if (!done.ok) throw new Error(done.error.message)
  expect(done.data.next).toMatchObject({ kind: 'redirect' })
  expect(service.address(codes.browser)).toMatchObject({ state: 'bound', role: done.data.role })
  for (const id of [requests.browser, second]) {
    expect(code(await service.approve(id, NEW, session))).toBe('connect_request_gone')
  }
  // 批准了还没来换令牌：没有登录；换到之后才有。
  const role = done.data.role as string
  expect(service.logins(role)).toEqual([])
  client.finish(codes.browser)
  expect(service.logins(role).map((l) => l.code)).toEqual([codes.browser])
})

test('重新登录只能确认，成功后同一地址只剩新的；换平台两份都在', async () => {
  const { service, client } = createConnectFake()
  const before = service.logins(roles.relogin)
  expect(code(await service.approve(requests.relogin, NEW, session))).toBe('invalid_arguments')
  const again = await service.approve(requests.relogin, { kind: 'existing' }, session)
  expect(again.ok && again.data.role).toBe(roles.relogin)
  expect(service.logins(roles.relogin)).toEqual(before)
  const fresh = client.finish(codes.relogin)
  expect(service.logins(roles.relogin)).toEqual([fresh])

  const made = await service.createAddress({ role: roles.connected })
  if (!made.ok) throw new Error(made.error.message)
  const id = client.ask(made.data.code)
  expect((await service.approve(id, { kind: 'existing' }, session)).ok).toBe(true)
  client.finish(made.data.code)
  expect(service.logins(roles.connected).length).toBe(2)
})

test('拒绝：给出对方主机和点了才去的链接；核对码方式没有', async () => {
  const { service } = createConnectFake()
  const r = await service.deny(requests.verified, session)
  expect(r.ok && r.data.notify?.host).toBe('client.example')
  expect(r.ok && r.data.notify?.url.includes('error=access_denied')).toBe(true)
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
