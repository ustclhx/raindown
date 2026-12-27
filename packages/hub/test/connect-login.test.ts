import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { roleShowOp } from '@raindown/core'
import { type LoginFs, openLoginStore, roleLoginsPath } from '../src/connect/store.ts'
import { hubTokensPath, openTokenStore } from '../src/server/tokens.ts'
import {
  behindProxy,
  connectRig,
  DEVICE,
  EXISTING,
  ISSUER,
  NEW,
  PORT,
  pkce,
  REDIRECT,
  type Reply,
  type Rig,
  type RigOptions,
  SESSION,
  USER_TOKEN,
} from './connect-rig.ts'
import { cleanRoots } from './roles-fixtures.ts'

/** 登录接口与令牌（add-bot-connect D1、D2、D5–D7、D9）：真的登记表、令牌表和角色文件，时间由测试推。 */

setDefaultTimeout(30_000)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const roots: string[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  cleanRoots(roots)
})
const rigOf = (o?: RigOptions) => connectRig(roots, cleanups, o)
/** 停下再从同一个数据目录起来。 */
const restart = async (rig: Rig, o: RigOptions = {}) => {
  await rig.close()
  return rigOf({ home: rig.home, now: rig.now(), ...o })
}
const problemOf = (r: Reply) =>
  /^\/ui\/connect\/problem\/([\w-]+)$/.exec(r.headers.get('location') ?? '')?.[1]
const errorOf = (r: Reply) => [r.status, r.body.error]
const active = (rig: Rig, role: string) =>
  rig.tokens.roleCredentials(role).filter((c) => c.revoked_at === null).length

describe('登录说明与登记', () => {
  test('两份说明：字段齐，地址固定用 127.0.0.1；不能用的地址没有说明', async () => {
    const rig = await rigOf()
    const code = await rig.address()
    const path = `/.well-known/oauth-protected-resource/v1/mcp/${code}`
    const resource = await rig.http(path, { headers: { host: `localhost:${PORT}` } })
    expect(resource.body).toEqual({
      resource: `${ISSUER}/v1/mcp/${code}`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      resource_name: 'Raindown',
    })
    const server = await rig.http('/.well-known/oauth-authorization-server')
    expect(server.body).toEqual({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      registration_endpoint: `${ISSUER}/oauth/register`,
      device_authorization_endpoint: `${ISSUER}/oauth/device_authorization`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token', DEVICE],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    })
    for (const r of [resource, server]) expect(r.headers.get('cache-control')).toBe('no-store')
    rig.advance(30 * MINUTE)
    for (const c of [code, 'nnnnnnnnnn', 'x']) {
      expect((await rig.http(`/.well-known/oauth-protected-resource/v1/mcp/${c}`)).status).toBe(404)
    }
    const open = await rigOf({
      cimd: { resolve: async () => [{ address: '93.184.216.34', family: 4 }] },
    })
    expect(
      (await open.http('/.well-known/oauth-authorization-server')).body
        .client_id_metadata_document_supported,
    ).toBe(true)
  })

  test('网页脚本、改了域名解析的都进不来：只认本机 Host，带 Origin 的 POST 403，没有跨站响应头', async () => {
    const rig = await rigOf()
    const code = await rig.address()
    const paths: [string, string][] = [
      ['GET', `/.well-known/oauth-protected-resource/v1/mcp/${code}`],
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', '/oauth/authorize'],
      ['POST', '/oauth/register'],
      ['POST', '/oauth/device_authorization'],
      ['POST', '/oauth/token'],
    ]
    const cors = (r: Reply) =>
      [...r.headers.keys()].filter((k) => k.startsWith('access-control-')).length
    for (const [method, path] of paths) {
      for (const host of ['evil.example', `evil.example:${PORT}`, '127.0.0.1', `127.0.0.1:1`]) {
        const r = await rig.http(path, { method, headers: { host } })
        expect([path, host, r.status, cors(r)]).toEqual([path, host, 421, 0])
      }
      if (method === 'POST') {
        for (const origin of ['http://evil.example', ISSUER, 'null']) {
          const r = await rig.http(path, { method, headers: { origin } })
          expect([path, origin, r.status, cors(r)]).toEqual([path, origin, 403, 0])
        }
      }
      const ask = await rig.http(path, {
        method: 'OPTIONS',
        headers: { origin: 'http://evil.example', 'access-control-request-method': method },
      })
      expect([path, ask.status >= 400, cors(ask)]).toEqual([path, true, 0])
    }
    const text = await rig.http('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    })
    expect(errorOf(text)).toEqual([400, 'invalid_client_metadata'])
    expect(rig.logins.data.clients).toEqual([])
  })

  test('登记：一律不带密钥，名字清干净；格式不对、太大、回跳不合规矩的都不收', async () => {
    const rig = await rigOf()
    const send = (body: unknown) =>
      rig.http('/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      })
    const made = await send({
      client_name: ' Claude\u0000\u202e Code\n假的 ',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token', 'implicit'],
      token_endpoint_auth_method: 'client_secret_basic',
      logo_uri: 'https://client.example/logo.png',
    })
    expect(made.status).toBe(201)
    expect(made.body).toEqual({
      client_id: expect.stringMatching(/^rdc_[\w-]{22}$/) as never,
      client_id_issued_at: Math.floor(rig.now() / 1000),
      client_name: 'Claude Code 假的',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
    for (const uri of [
      'http://client.example/cb',
      'http://127.0.0.2/cb',
      'http://localhost.evil.example/cb',
      'https://user@client.example/cb',
      'https://user:pw@client.example/cb',
      'https:///user:pw@client.example/cb',
      'https:////client.example/cb',
      'https://client.example/cb#x',
      'https://client.example/cb?code=1',
      'https://client.example/cb?a=1&state=2',
      'https://client.example/cb?iss=1',
      'https://client.example/cb?error=1',
      'https://client.example/c\tb',
      'https://client.example\\@evil.example/',
      'javascript:alert(1)',
      'myapp://cb',
      '/cb',
      '',
    ]) {
      expect([uri, ...errorOf(await send({ redirect_uris: [REDIRECT, uri] }))]).toEqual([
        uri,
        400,
        'invalid_redirect_uri',
      ])
    }
    for (const bad of ['{', '[]', 'null', { redirect_uris: 'x' }, { grant_types: ['implicit'] }]) {
      expect(errorOf(await send(bad))).toEqual([400, 'invalid_client_metadata'])
    }
    expect(errorOf(await send({}))).toEqual([400, 'invalid_redirect_uri'])
    expect((await send({ client_name: 'x'.repeat(17_000) })).status).toBe(413)
    expect((await send({ grant_types: [DEVICE] })).status).toBe(201)
    expect(rig.logins.data.clients.length).toBe(2)
  })

  test('刷满登记：最多 200 个，先清没被批准过的里最早的；没用过的 24 小时后清掉', async () => {
    const rig = await rigOf()
    const { asked } = await rig.signIn()
    const ids: string[] = []
    for (let i = 0; i < 201; i++) {
      ids.push(await rig.register(`c${i}`))
      rig.advance(1)
    }
    const kept = () => rig.logins.data.clients.map((c) => c.client_id)
    expect(kept().length).toBe(200)
    expect([kept().includes(asked.client_id), kept().includes(ids[0] as string)]).toEqual([
      true,
      false,
    ])
    expect(kept().includes(ids[2] as string)).toBe(true)
    rig.advance(DAY)
    const last = await rig.register('last')
    expect(kept()).toEqual([asked.client_id, last])
  })

  test('200 个全都批准过：新来的照样登记得上、开得了申请，清掉的是最久没用的', async () => {
    const rig = await rigOf()
    const { code, asked } = await rig.signIn()
    const at = (i: number) => new Date(rig.now() + i).toISOString()
    await rig.logins.commit((f) => {
      for (let i = 1; i < 200; i++) {
        f.clients.push({
          client_id: `rdc_${i}`,
          name: 'x',
          redirect_uris: [REDIRECT],
          created_at: at(0),
          last_used_at: at(i),
        })
      }
    })
    rig.advance(1000)
    const fresh = await rig.ask(code)
    const kept = rig.logins.data.clients.map((c) => c.client_id)
    expect([kept.length, kept.at(-1), kept.includes(asked.client_id)]).toEqual([
      200,
      fresh.client_id,
      false,
    ])
  })
})

describe('授权请求', () => {
  test('各种不对：都停在自己的说明页，没有跳走，没有生成申请', async () => {
    const rig = await rigOf()
    const code = await rig.address()
    const id = await rig.register('Demo Client', [REDIRECT, 'https://client.example/cb?a=1'])
    const { challenge } = pkce()
    const other = await rig.address()
    await rig.service.createAddress({ replaces: other })
    const cases: [string, Record<string, string | undefined>, string][] = [
      ['没有 code_challenge', { code_challenge: undefined }, 'request-incomplete'],
      ['plain', { code_challenge_method: 'plain' }, 'request-incomplete'],
      ['没写方法', { code_challenge_method: undefined }, 'request-incomplete'],
      ['校验串太短', { code_challenge: 'abc' }, 'request-incomplete'],
      ['隐式', { response_type: 'token' }, 'request-incomplete'],
      ['没有 resource', { resource: undefined }, 'request-incomplete'],
      ['没有回跳', { redirect_uri: undefined }, 'request-incomplete'],
      ['没有客户端', { client_id: undefined }, 'request-incomplete'],
      ['路径多一段', { redirect_uri: `${REDIRECT}/x` }, 'return-address'],
      ['没登记的主机', { redirect_uri: 'https://evil.example/cb' }, 'return-address'],
      ['外部 http', { redirect_uri: 'http://client.example/cb?a=1' }, 'return-address'],
      ['https 换端口', { redirect_uri: 'https://client.example:444/cb?a=1' }, 'return-address'],
      ['localhost 顶替', { redirect_uri: 'http://localhost:51945/callback' }, 'return-address'],
      ['带用户名', { redirect_uri: 'http://u@127.0.0.1:51945/callback' }, 'return-address'],
      ['多写斜杠', { redirect_uri: 'https:///u:p@client.example/cb?a=1' }, 'return-address'],
      ['带片段', { redirect_uri: `${REDIRECT}#x` }, 'return-address'],
      ['带 code', { redirect_uri: `${REDIRECT}?code=1` }, 'return-address'],
      ['换掉的地址', { resource: rig.urlOf(other) }, 'address-unavailable'],
      ['没有的地址', { resource: rig.urlOf('nnnnnnnnnn') }, 'address-unavailable'],
      ['手填入口', { resource: `${ISSUER}/v1/mcp` }, 'address-unavailable'],
      [
        'localhost 写法',
        { resource: `http://localhost:${PORT}/v1/mcp/${code}` },
        'address-unavailable',
      ],
      ['末尾斜杠', { resource: `${rig.urlOf(code)}/` }, 'address-unavailable'],
      ['没登记的客户端', { client_id: 'rdc_none' }, 'identity-rejected'],
      ['网址不合规矩', { client_id: 'https://127.0.0.1/a' }, 'identity-rejected'],
      ['取不到文档', { client_id: 'https://client.example/a' }, 'identity-unreachable'],
    ]
    for (const [what, over, reason] of cases) {
      const r = await rig.http(rig.authorizeQuery(code, id, challenge, over))
      expect([what, r.status, problemOf(r)]).toEqual([what, 303, reason])
    }
    const twice = `${rig.authorizeQuery(code, id, challenge)}&redirect_uri=https%3A%2F%2Fevil.example`
    expect(problemOf(await rig.http(twice))).toBe('request-incomplete')
    expect(rig.service.pending()).toEqual([])
    rig.advance(30 * MINUTE)
    const late = await rig.http(rig.authorizeQuery(code, id, challenge))
    expect(problemOf(late)).toBe('address-unavailable')
  })

  test('取文档之前先认地址：没有本人刚生成的地址，谁也不能让中枢往外发请求', async () => {
    const asked: string[] = []
    const rig = await rigOf({
      cimd: {
        resolve: async (host) => {
          asked.push(host)
          return behindProxy(host)
        },
      },
    })
    const r = await rig.http(
      rig.authorizeQuery('nnnnnnnnnn', 'https://client.example/a', pkce().challenge),
    )
    expect(problemOf(r)).toBe('address-unavailable')
    const device = await rig.post('/oauth/device_authorization', {
      client_id: 'https://client.example/a',
      resource: rig.urlOf('nnnnnnnnnn'),
    })
    expect(errorOf(device)).toEqual([400, 'invalid_target'])
    expect(asked).toEqual([])
  })

  test('本机端口每次不同也行；换令牌时回跳地址逐字比，端口也要一样；回跳原串不被改写', async () => {
    const rig = await rigOf()
    const registered = 'http://localhost/callback?a=%7e'
    const used = 'http://localhost:51945/callback?a=%7e'
    for (const swapped of [
      'http://localhost:51946/callback?a=%7e',
      'http://localhost:51945/callback?a=~',
    ]) {
      const code = await rig.address()
      const client_id = await rig.register('Demo Client', [registered])
      const { verifier, challenge } = pkce()
      const r = await rig.http(
        rig.authorizeQuery(code, client_id, challenge, { redirect_uri: used, state: 'a b&c' }),
      )
      const id = r.headers.get('location')?.split('/').at(-1) as string
      const { url, grant } = await rig.approve({ id })
      expect(url.href.startsWith(`${used}&code=`)).toBe(true)
      expect(url.searchParams.get('state')).toBe('a b&c')
      expect(url.searchParams.get('iss')).toBe(ISSUER)
      const asked = { id, client_id, code, verifier }
      expect(errorOf(await rig.redeem(asked, grant, { redirect_uri: swapped }))).toEqual([
        400,
        'invalid_grant',
      ])
    }
  })
})

describe('授权码', () => {
  test('截走的：校验串不对就拒绝，之后真的也不能用；缺东西、重复参数、别的编码都不收', async () => {
    const rig = await rigOf()
    const code = await rig.address()
    const asked = await rig.ask(code)
    const { role, grant } = await rig.approve(asked)
    // 写法不对的还没走到取码那一步，码还在。
    for (const missing of ['resource', 'client_id', 'redirect_uri', 'code_verifier']) {
      const r = await rig.redeem(asked, grant, { [missing]: '' })
      expect([missing, ...errorOf(r)]).toEqual([missing, 400, 'invalid_request'])
    }
    const json = await rig.http('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(errorOf(json)).toEqual([400, 'invalid_request'])
    const twice = await rig.http('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=authorization_code&grant_type=refresh_token&code=${grant}`,
    })
    expect(errorOf(twice)).toEqual([400, 'invalid_request'])
    expect(errorOf(await rig.post('/oauth/token', { grant_type: 'password' }))).toEqual([
      400,
      'unsupported_grant_type',
    ])
    expect(errorOf(await rig.redeem(asked, grant, { code_verifier: pkce().verifier }))).toEqual([
      400,
      'invalid_grant',
    ])
    expect(errorOf(await rig.redeem(asked, grant))).toEqual([400, 'invalid_grant'])
    expect([active(rig, role), rig.service.logins(role)]).toEqual([0, []])
  })

  test('用过的码再来，换出的那份作废；中枢刚重启过也一样；过了 60 秒只是不认，不牵连', async () => {
    const first = await rigOf()
    const a = await first.signIn()
    expect(await first.call(a.access, a.code)).toBe(200)
    const rig = await restart(first)
    expect(await rig.call(a.access, a.code)).toBe(200)
    expect(errorOf(await rig.redeem(a.asked, a.grant))).toEqual([400, 'invalid_grant'])
    expect(await rig.call(a.access, a.code)).toBe(401)
    expect(errorOf(await rig.refresh(a.asked, a.refresh))).toEqual([400, 'invalid_grant'])
    expect(rig.service.logins(a.role).map((l) => l.ended)).toEqual(['reused'])
    expect(active(rig, a.role)).toBe(0)

    const b = await rig.signIn()
    rig.advance(MINUTE)
    expect(errorOf(await rig.redeem(b.asked, b.grant))).toEqual([400, 'invalid_grant'])
    expect(await rig.call(b.access, b.code)).toBe(200)
  })

  test('批准了还没换就删掉角色：换不到，登记表里没有多出凭据', async () => {
    const rig = await rigOf()
    const asked = await rig.ask(await rig.address())
    const { role, grant } = await rig.approve(asked)
    expect((await rig.principals.remove(role)).ok).toBe(true)
    expect(errorOf(await rig.redeem(asked, grant))).toEqual([400, 'invalid_grant'])
    expect(rig.tokens.list()).toEqual([])
  })
})

describe('核对码', () => {
  test('批准前按间隔来，太快的让它慢下来；说明里没有带码的链接', async () => {
    const rig = await rigOf()
    const code = await rig.address()
    const client_id = await rig.register()
    const r = await rig.post('/oauth/device_authorization', {
      client_id,
      resource: rig.urlOf(code),
    })
    expect(r.body).toEqual({
      device_code: expect.stringMatching(/^[\w-]{43}$/) as never,
      user_code: expect.stringMatching(
        /^[BCDFGHJKLMNPQRSTVWXZ]{3}-[BCDFGHJKLMNPQRSTVWXZ]{3}$/,
      ) as never,
      verification_uri: `${ISSUER}/ui/connect/code`,
      expires_in: 600,
      interval: 5,
    })
    const poll = async () =>
      (
        await rig.post('/oauth/token', {
          grant_type: DEVICE,
          device_code: r.body.device_code,
          client_id,
          resource: rig.urlOf(code),
        })
      ).body
    expect((await poll()).error).toBe('authorization_pending')
    rig.advance(4000)
    expect((await poll()).error).toBe('slow_down')
    rig.advance(9000)
    expect((await poll()).error).toBe('slow_down')
    rig.advance(15_000)
    expect((await poll()).error).toBe('authorization_pending')
    const typed = await rig.service.enterCode(r.body.user_code.toLowerCase(), SESSION)
    if (!typed.ok) throw new Error('没有输对')
    expect((await rig.service.approve(typed.data.id, NEW, SESSION)).ok).toBe(true)
    const got = await poll()
    expect(await rig.call(got.access_token, code)).toBe(200)
    expect((await poll()).error).toBe('invalid_grant')
    const cases: [Record<string, string>, string][] = [
      [{ client_id: 'rdc_none' }, 'invalid_client'],
      [{ client_id: 'https://client.example/a' }, 'temporarily_unavailable'],
      [{ resource: `${ISSUER}/v1/mcp` }, 'invalid_target'],
      [{ resource: '' }, 'invalid_request'],
    ]
    for (const [over, error] of cases) {
      const bad = await rig.post('/oauth/device_authorization', {
        client_id,
        resource: rig.urlOf(code),
        ...over,
      })
      expect(bad.body.error).toBe(error)
    }
  })
})

describe('令牌', () => {
  test('只在自己的地址有效：手填入口、别的地址、直接请求接口、网页会话都是 401', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    const b = await rig.signIn()
    expect(await rig.call(a.access, a.code)).toBe(200)
    expect(await rig.call(a.access, null)).toBe(401)
    expect(await rig.call(a.access, b.code)).toBe(401)
    for (const [path, headers] of [
      ['/v1/binding', {}],
      ['/v1/binding', { 'x-connect-code': a.code }],
      ['/v1/hub/tokens', {}],
    ] as const) {
      const r = await rig.http(path, {
        headers: { Authorization: `Bearer ${a.access}`, ...headers },
      })
      expect([path, r.status, r.headers.get('www-authenticate')]).toEqual([path, 401, null])
    }
    // 同一个角色的两个地址也不能互换：换平台时两个连接互不相通。
    const twin = await rig.signIn(await rig.address({ role: a.role }))
    expect(twin.role).toBe(a.role)
    expect([await rig.call(twin.access, twin.code), await rig.call(a.access, a.code)]).toEqual([
      200, 200,
    ])
    expect([await rig.call(twin.access, a.code), await rig.call(a.access, twin.code)]).toEqual([
      401, 401,
    ])
    // 续期令牌不能当访问令牌用；手填的角色凭据在专用地址上不认。
    expect(await rig.call(a.refresh, a.code)).toBe(401)
    const manual = await rig.principals.issueCredential(a.role, {})
    if (!manual.ok) throw new Error(manual.error.message)
    expect(await rig.call(manual.data.secret, null)).toBe(200)
    const used = () =>
      rig.tokens.list().find((t) => t.id === manual.data.credential.id)?.last_used_at
    const before = used()
    rig.advance(1000)
    expect(await rig.call(manual.data.secret, a.code)).toBe(401)
    // 没放行的不算来过。
    expect(used()).toBe(before)
    rig.advance(-1000)
    expect(await rig.call(USER_TOKEN, a.code)).toBe(403)
    rig.advance(HOUR + 59_000)
    expect(await rig.call(a.access, a.code)).toBe(200)
    rig.advance(1000)
    expect(await rig.call(a.access, a.code)).toBe(401)
  })

  test('登录提示只在专用地址给：没带令牌只写去哪看，带了没认出的另写失效；GET 与 POST 都给', async () => {
    const rig = await rigOf()
    const code = await rig.address()
    const where = `resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/v1/mcp/${code}"`
    for (const method of ['GET', 'POST']) {
      const bare = await rig.http(`/v1/mcp/${code}`, { method })
      expect([bare.status, bare.headers.get('www-authenticate')]).toEqual([401, `Bearer ${where}`])
      const wrong = await rig.http(`/v1/mcp/${code}`, {
        method,
        headers: { Authorization: 'Bearer x' },
      })
      expect([wrong.status, wrong.headers.get('www-authenticate')]).toEqual([
        401,
        `Bearer error="invalid_token", ${where}`,
      ])
      const manual = await rig.http('/v1/mcp', { method })
      expect([manual.status, manual.headers.get('www-authenticate')]).toEqual([401, null])
    }
    const none = await rig.http('/v1/mcp/nnnnnnnnnn')
    expect([none.status, none.body.error.code]).toEqual([404, 'connect_address_invalid'])
  })

  test('续期：凭据编号不变，旧的访问令牌用到自己过期；一分钟 10 次，10 个都能用；重启照常', async () => {
    const first = await rigOf()
    const a = await first.signIn()
    const access = [a.access]
    let current = a.refresh
    for (let i = 0; i < 10; i++) {
      first.advance(5000)
      const r = await first.refresh(
        a.asked,
        current,
        i % 2 ? { resource: first.urlOf(a.code) } : {},
      )
      expect([r.status, r.body.token_type, r.body.expires_in]).toEqual([200, 'Bearer', 3600])
      current = r.body.refresh_token
      access.push(r.body.access_token)
    }
    const rig = await restart(first)
    for (const token of access) expect(await rig.call(token, a.code)).toBe(200)
    expect(rig.service.logins(a.role).map((l) => l.credential_id)).toEqual([a.credential])
    rig.advance(2 * HOUR)
    for (const token of access) expect(await rig.call(token, a.code)).toBe(401)
    const later = await rig.refresh(a.asked, current)
    expect(await rig.call(later.body.access_token, a.code)).toBe(200)
    // 过期的访问令牌不留着。
    expect(rig.logins.data.logins[0]?.access.length).toBe(1)
  })

  test('别的客户端、别的地址拿来续期、随便编的都被拒，凭据不受影响', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    const b = await rig.signIn()
    const invented = `rdr_${'a'.repeat(22)}${'b'.repeat(43)}`
    for (const [token, over] of [
      [a.refresh, { client_id: b.asked.client_id }],
      [a.refresh, { resource: rig.urlOf(b.code) }],
      [invented, {}],
      ['rdr_x', {}],
      [a.access, {}],
    ] as const) {
      expect(errorOf(await rig.refresh(a.asked, token, over))).toEqual([400, 'invalid_grant'])
    }
    expect(await rig.call(a.access, a.code)).toBe(200)
    expect((await rig.refresh(a.asked, a.refresh)).status).toBe(200)
  })

  test('续期 150 次后有人拿第 1 次的来：整份作废，两边手里的都失效，页面有原因；撤销后原因也收掉', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    let r = a.refresh
    let access = a.access
    for (let i = 0; i < 150; i++) {
      const next = await rig.refresh(a.asked, r)
      if (next.status !== 200) throw new Error(`第 ${i} 次没有续上`)
      r = next.body.refresh_token
      access = next.body.access_token
    }
    expect(await rig.call(access, a.code)).toBe(200)
    // 别的客户端拿来的也算：令牌已经漏了。
    const stolen = await rig.refresh(a.asked, a.refresh, { client_id: 'rdc_thief' })
    expect(errorOf(stolen)).toEqual([400, 'invalid_grant'])
    expect(await rig.call(access, a.code)).toBe(401)
    expect(errorOf(await rig.refresh(a.asked, r))).toEqual([400, 'invalid_grant'])
    const again = await restart(rig)
    expect(await again.call(access, a.code)).toBe(401)
    expect(again.service.logins(a.role).map((l) => [l.credential_id, l.ended])).toEqual([
      [a.credential, 'reused'],
    ])
    await again.backend.sweep()
    expect(again.service.logins(a.role).length).toBe(1)
    const cut = await again.service.disconnectAll(a.role)
    expect(cut.ok && cut.data.revoked).toEqual([a.credential])
    expect(again.service.logins(a.role)).toEqual([])
  })

  test('批准后没来换令牌时中枢重启：地址还绑着，但不再是等它连上来，也不记得批准过', async () => {
    const first = await rigOf()
    const code = await first.address()
    const asked = await first.ask(code)
    await first.approve(asked)
    expect(first.service.address(code)).toMatchObject({ state: 'bound', awaiting_login: true })
    const rig = await restart(first)
    expect(rig.service.address(code)).toMatchObject({ state: 'bound', awaiting_login: false })
    expect(rig.service.approved(asked.id, SESSION)).toBeNull()
  })

  test('令牌的角色要和地址绑定的角色一致', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    const b = await rig.signIn()
    await rig.logins.commit((f) => {
      for (const x of f.addresses) if (x.code === a.code) x.role = b.role
    })
    expect(await rig.call(a.access, a.code)).toBe(401)
    expect(errorOf(await rig.refresh(a.asked, a.refresh))).toEqual([400, 'invalid_grant'])
  })

  test('旧的续期令牌再来，连带断开：没走完的申请、批准了没换的都作废', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    expect((await rig.refresh(a.asked, a.refresh)).status).toBe(200)
    const going = await rig.ask(a.code)
    const { grant } = await rig.approve(going, EXISTING)
    const waiting = await rig.ask(a.code)
    expect(errorOf(await rig.refresh(a.asked, a.refresh))).toEqual([400, 'invalid_grant'])
    expect(rig.service.request(waiting.id, SESSION)).toBeNull()
    expect(errorOf(await rig.redeem(going, grant))).toEqual([400, 'invalid_grant'])
    expect(rig.service.logins(a.role).map((l) => l.ended)).toEqual(['reused'])
  })

  test('90 天一到、还没收拾：列表、有效数、调用、续期说的都一样；开始重新登录后，收拾也不会把它弄没', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    const state = async () => {
      const shown = await rig.principals.show(a.role)
      if (!shown.ok) throw new Error(shown.error.message)
      const listed = await rig.principals.list()
      return {
        ended: rig.service.logins(a.role).map((l) => l.ended),
        active: [
          shown.data.role.active_credentials,
          listed.ok ? listed.data.roles[0]?.active_credentials : null,
          rig.tokens.active(a.credential) === null ? 0 : 1,
        ],
        since: shown.data.credentials[0]?.revoked_at,
      }
    }
    expect(await state()).toEqual({ ended: [null], active: [1, 1, 1], since: null })
    const expiry = new Date(rig.now() + 90 * DAY).toISOString()
    rig.advance(90 * DAY)
    const over = { ended: ['expired'], active: [0, 0, 0], since: expiry }
    expect(await state()).toEqual(over as never)
    expect(await rig.call(a.access, a.code)).toBe(401)
    // 不经收拾，直接拿它来续。
    expect(errorOf(await rig.refresh(a.asked, a.refresh))).toEqual([400, 'invalid_grant'])
    expect((await state()).active).toEqual([0, 0, 0])

    const b = await rig.signIn()
    rig.advance(90 * DAY)
    const back = await rig.ask(b.code)
    await rig.backend.sweep()
    const { grant } = await rig.approve(back, EXISTING)
    expect((await rig.redeem(back, grant)).status).toBe(200)
    expect(rig.service.logins(b.role).map((l) => l.ended)).toEqual([null])
  })

  test('撤销过的、被重新登录换掉的再撤一次：仍然没有文件位置，不去删文件', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    const fresh = await rig.signIn(a.code)
    const none = { path: null, removed: true }
    for (const id of [a.credential, fresh.credential, fresh.credential]) {
      const r = await rig.principals.revokeCredential(id)
      expect(r.ok && r.data.credential_file).toEqual(none)
      const t = await rig.principals.revokeToken(id)
      expect(t.ok && t.data.credential_file).toEqual(none)
    }
    const shown = await rig.principals.show(a.role)
    expect(shown.ok && shown.data.credentials.map((c) => c.file)).toEqual([null, null])
  })

  test('令牌表丢了再启动：登录的凭据不算有效、没有文件位置，收拾时撤销并记一条；手填的一点不变', async () => {
    const first = await rigOf()
    const a = await first.signIn()
    const manual = await first.principals.issueCredential(a.role, {})
    if (!manual.ok) throw new Error(manual.error.message)
    await first.close()
    unlinkSync(roleLoginsPath(first.home))
    const rig = await rigOf({ home: first.home, now: first.now() })
    const shown = async () => {
      const r = await rig.principals.show(a.role)
      if (!r.ok) throw new Error(r.error.message)
      return {
        active: r.data.role.active_credentials,
        files: r.data.credentials.map((c) => c.file !== null),
      }
    }
    expect(await shown()).toEqual({ active: 1, files: [false, true] })
    const stored = () =>
      (
        JSON.parse(readFileSync(hubTokensPath(rig.home), 'utf8')) as {
          tokens: { id: string; revoked_at: string | null; login?: boolean }[]
        }
      ).tokens.map((t) => [t.id, t.revoked_at === null, t.login])
    const kept = [manual.data.credential.id, true, undefined]
    expect(stored()).toEqual([[a.credential, true, true], kept])
    await rig.backend.sweep()
    expect(stored()).toEqual([[a.credential, false, true], kept])
    expect(rig.logs.filter((l) => l.includes(a.credential)).length).toBe(1)
    await rig.backend.sweep()
    expect(rig.logs.filter((l) => l.includes(a.credential)).length).toBe(1)
    expect(await shown()).toEqual({ active: 1, files: [false, true] })
    expect(await rig.call(manual.data.secret, null)).toBe(200)
  })

  test('90 天没用：续不了，页面写太久没用；定时收拾后登记也撤销', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    const b = await rig.signIn()
    rig.advance(89 * DAY)
    const kept = await rig.refresh(b.asked, b.refresh)
    expect(kept.status).toBe(200)
    rig.advance(DAY)
    expect(rig.service.logins(a.role).map((l) => l.ended)).toEqual(['expired'])
    await rig.backend.sweep()
    expect([active(rig, a.role), active(rig, b.role)]).toEqual([0, 1])
    expect(rig.service.logins(a.role).map((l) => l.ended)).toEqual(['expired'])
    expect(errorOf(await rig.refresh(a.asked, a.refresh))).toEqual([400, 'invalid_grant'])
    expect((await rig.refresh(b.asked, kept.body.refresh_token)).status).toBe(200)
  })

  test('撤销一份：下一次调用就 401，续期也不行，重启后仍然如此；没撤的照常', async () => {
    const first = await rigOf()
    const a = await first.signIn()
    const second = await first.signIn(await first.address({ role: a.role }))
    // 批准了重新登录、还没换的也一起作废。
    const going = await first.ask(a.code)
    const { grant } = await first.approve(going, EXISTING)
    const revoked = await first.principals.revokeCredential(a.credential)
    if (!revoked.ok) throw new Error(revoked.error.message)
    expect(revoked.data.credential_file).toEqual({ path: null, removed: true })
    expect(errorOf(await first.redeem(going, grant))).toEqual([400, 'invalid_grant'])
    for (const rig of [first, await restart(first)]) {
      expect(await rig.call(a.access, a.code)).toBe(401)
      expect(errorOf(await rig.refresh(a.asked, a.refresh))).toEqual([400, 'invalid_grant'])
      expect(await rig.call(second.access, second.code)).toBe(200)
      expect(rig.service.logins(a.role).map((l) => l.code)).toEqual([second.code])
    }
  })

  test('列表、有效数、命令行：登录签发的没有文件，显示是哪个工具登录的；断开全部时手填的一起撤', async () => {
    const rig = await rigOf()
    const a = await rig.signIn()
    const manual = await rig.principals.issueCredential(a.role, {})
    if (!manual.ok) throw new Error(manual.error.message)
    const shown = await rig.principals.show(a.role)
    if (!shown.ok) throw new Error(shown.error.message)
    expect(shown.data.role.active_credentials).toBe(2)
    expect(shown.data.credentials.map((c) => [c.id, c.note, c.file === null])).toEqual([
      [a.credential, '登录：Demo Client', true],
      [manual.data.credential.id, undefined, false],
    ])
    const text = roleShowOp.human?.(shown.data as never) ?? ''
    const line = text.split('\n').find((l) => l.includes(a.credential)) ?? ''
    expect([line.includes('登录：Demo Client'), line.includes('文件')]).toEqual([true, false])
    const cut = await rig.service.disconnectAll(a.role)
    expect(cut.ok && new Set(cut.data.revoked)).toEqual(
      new Set([a.credential, manual.data.credential.id]),
    )
    expect(await rig.call(manual.data.secret, null)).toBe(401)
    expect(await rig.roleExists(a.role)).toBe(true)
  })
})

describe('写不下去的时候', () => {
  const failing = () => {
    const flag = { on: false }
    const rename: LoginFs['rename'] = async (from, to) => {
      if (flag.on) throw new Error('盘满了')
      await (await import('node:fs/promises')).rename(from, to)
    }
    return { flag, fs: { rename } }
  }

  test('令牌表、试单、登记表各自写不成：都不发令牌，旧的照用，列表里没有多出来的', async () => {
    const login = failing()
    const token = failing()
    let trial = true
    const rig = await rigOf({
      loginFs: login.fs,
      tokenFs: token.fs,
      startTrial: async () => ({ ok: trial }),
    })
    const old = await rig.signIn()
    for (const what of ['令牌表', '试单', '登记表']) {
      const asked = await rig.ask(old.code)
      const { grant } = await rig.approve(asked, EXISTING)
      if (what === '令牌表') login.flag.on = true
      if (what === '试单') trial = false
      if (what === '登记表') token.flag.on = true
      expect([what, ...errorOf(await rig.redeem(asked, grant))]).toEqual([
        what,
        500,
        'server_error',
      ])
      login.flag.on = false
      token.flag.on = false
      trial = true
      expect(await rig.call(old.access, old.code)).toBe(200)
      expect([
        active(rig, old.role),
        rig.service.logins(old.role).map((l) => l.credential_id),
      ]).toEqual([1, [old.credential]])
      expect(rig.logins.data.logins.length).toBe(1)
    }
    // 续期写不成：回错误，手上那个还能再试。
    login.flag.on = true
    expect(errorOf(await rig.refresh(old.asked, old.refresh))).toEqual([500, 'server_error'])
    login.flag.on = false
    expect((await rig.refresh(old.asked, old.refresh)).status).toBe(200)
  })

  test('重新登录成了、旧的没清掉：同一个地址只列新的一条，旧令牌再来也改不了它', async () => {
    // 换令牌要写两次令牌表：第一次加上新的，第二次清掉旧的。让第二次写不成。
    let left = Number.POSITIVE_INFINITY
    const real = await import('node:fs/promises')
    const rig = await rigOf({
      loginFs: {
        rename: async (from, to) => {
          if (left-- <= 0) throw new Error('盘满了')
          await real.rename(from, to)
        },
      },
    })
    const swap = async (code: string) => {
      const asked = await rig.ask(code)
      const { grant } = await rig.approve(asked, EXISTING)
      left = 1
      expect((await rig.redeem(asked, grant)).status).toBe(200)
      left = Number.POSITIVE_INFINITY
    }
    // 旧的早先因为重复使用断开过。
    const a = await rig.signIn()
    await rig.redeem(a.asked, a.grant)
    expect(rig.service.logins(a.role).map((l) => l.ended)).toEqual(['reused'])
    await swap(a.code)
    expect(rig.logins.data.logins.length).toBe(2)
    expect(rig.service.logins(a.role).map((l) => l.ended)).toEqual([null])
    // 旧的本来有效：换掉之后，拿它用过的令牌来，不改写任何东西。
    const b = await rig.signIn()
    expect((await rig.refresh(b.asked, b.refresh)).status).toBe(200)
    await swap(b.code)
    const now = rig.service.logins(b.role)
    expect(errorOf(await rig.refresh(b.asked, b.refresh))).toEqual([400, 'invalid_grant'])
    expect(errorOf(await rig.redeem(b.asked, b.grant))).toEqual([400, 'invalid_grant'])
    const rows = rig.logins.data.logins.filter((l) => l.code === b.code)
    expect(rows.map((l) => l.ended)).toEqual([null, null])
    expect(rig.service.logins(b.role)).toEqual(now)
    expect(now.map((l) => l.ended)).toEqual([null])
  })

  test('撤销没能写进登记表：当场一样不能用，没走完的登录也一样作废', async () => {
    const token = failing()
    const rig = await rigOf({ tokenFs: token.fs })
    const a = await rig.signIn()
    const waiting = await rig.ask(a.code)
    token.flag.on = true
    const r = await rig.principals.revokeCredential(a.credential)
    expect(!r.ok && r.error.code).toBe('hub_tokens_write_failed')
    token.flag.on = false
    expect(await rig.call(a.access, a.code)).toBe(401)
    expect(rig.service.request(waiting.id, SESSION)).toBeNull()
    expect(rig.service.logins(a.role)).toEqual([])
  })

  test('登录签发的标记只能在角色凭据上，写在别处就拒绝启动', async () => {
    const rig = await rigOf()
    await rig.signIn()
    await rig.close()
    const path = hubTokensPath(rig.home)
    const file = JSON.parse(readFileSync(path, 'utf8'))
    const { role: _role, ...plain } = file.tokens[0]
    writeFileSync(path, JSON.stringify({ ...file, tokens: [{ ...plain, actor: 'demo' }] }))
    const r = await openTokenStore(rig.home)
    expect(!r.ok && r.error.message).toContain('标着登录签发')
  })

  test('批准时地址没写成：刚建的角色删掉，申请还在，可以再点', async () => {
    const login = failing()
    const rig = await rigOf({ loginFs: login.fs })
    const asked = await rig.ask(await rig.address())
    login.flag.on = true
    const r = await rig.service.approve(asked.id, NEW, SESSION)
    expect(!r.ok && r.error.code).toBe('write_failed')
    login.flag.on = false
    const listed = await rig.principals.list()
    expect(listed.ok && listed.data.roles).toEqual([])
    expect((await rig.service.approve(asked.id, NEW, SESSION)).ok).toBe(true)
  })

  test('文件：0600；读不懂就拒绝启动，不改动它', async () => {
    const rig = await rigOf()
    await rig.address()
    const path = roleLoginsPath(rig.home)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    await rig.close()
    for (const bad of ['{', '{}', JSON.stringify({ ...JSON.parse(rig.file()), extra: 1 })]) {
      writeFileSync(path, bad)
      const r = await openLoginStore(rig.home)
      expect(!r.ok && r.error.code).toBe('invalid_role_logins')
      expect(rig.file()).toBe(bad)
    }
  })
})
