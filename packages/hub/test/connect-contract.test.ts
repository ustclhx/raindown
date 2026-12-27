import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import type { ConnectService } from '../src/connect/types.ts'
import { createConnectFake } from './connect-fake.ts'
import { connectRig, DEVICE, EXISTING, NEW, SESSION } from './connect-rig.ts'
import { cleanRoots } from './roles-fixtures.ts'

/**
 * `ConnectService` 的约定（add-bot-connect 第 3 节）：同一组规则，真的和假的各过一遍。
 * 页面照假的做，两边答得一样，换过去才不用改。
 */

const MINUTE = 60_000
// 真的那边每接一个就往 config 仓库提交一次。
setDefaultTimeout(30_000)
const OTHER = 'session-bb'
const roots: string[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  cleanRoots(roots)
})

interface Client {
  id: string
  /** 核对码方式才有。 */
  user_code: string | null
  /** 换一次令牌：浏览器方式给授权码。`as` 冒充别的客户端，`at` 换成别的地址。 */
  finish(grant?: string, change?: { as?: string; at?: string }): Promise<string>
}
interface Subject {
  service: ConnectService
  ask(code: string, o?: { name?: string; device?: boolean; redirect_uri?: string }): Promise<Client>
  /** 带着这个回跳地址来登录，收不收。 */
  accepts(code: string, redirect_uri: string): Promise<boolean>
  removeRole(id: string): Promise<unknown>
  now(): number
  advance(ms: number): void
}

const subjects: Record<string, () => Promise<Subject>> = {
  假的: async () => {
    const fake = createConnectFake({ seed: false, roles: [] })
    let n = 0
    return {
      service: fake.service,
      async ask(code, o = {}) {
        // 真的由后端挑核对码，假的由调用方给。
        const user_code = o.device ? `BDF-KM${'PQRSTVWXZ'[n++ % 9]}` : null
        const asked = fake.client.ask(code, {
          ...(o.name === undefined ? {} : { name: o.name }),
          ...(o.redirect_uri === undefined ? {} : { redirect_uri: o.redirect_uri }),
          ...(user_code === null ? {} : { user_code }),
        })
        return {
          id: asked.id,
          user_code,
          async finish(grant, change = {}) {
            const r = await fake.client.finish(
              { ...asked, client_id: change.as ?? asked.client_id, code: change.at ?? asked.code },
              grant,
            )
            return r.ok ? 'ok' : r.error
          },
        }
      },
      async accepts(code, redirect_uri) {
        try {
          fake.client.ask(code, { redirect_uri })
          return true
        } catch {
          return false
        }
      },
      removeRole: fake.removeRole,
      now: fake.now,
      advance: fake.advance,
    }
  },
  真的: async () => {
    const rig = await connectRig(roots, cleanups)
    return {
      service: rig.service,
      async ask(code, o = {}) {
        if (!o.device) {
          const asked = await rig.ask(code, o)
          return {
            id: asked.id,
            user_code: null,
            async finish(grant = 'nope', change = {}) {
              const r = await rig.redeem(asked, grant, {
                ...(change.as === undefined ? {} : { client_id: change.as }),
                ...(change.at === undefined ? {} : { resource: rig.urlOf(change.at) }),
              })
              return r.status === 200 ? 'ok' : r.body.error
            },
          }
        }
        const client_id = await rig.register(o.name)
        const r = await rig.post('/oauth/device_authorization', {
          client_id,
          resource: rig.urlOf(code),
        })
        const device_code = r.body.device_code as string
        return {
          id: [...rig.logins.requests.values()].at(-1)?.id as string,
          user_code: r.body.user_code as string,
          async finish(_grant, change = {}) {
            const t = await rig.post('/oauth/token', {
              grant_type: DEVICE,
              device_code,
              client_id: change.as ?? client_id,
              resource: rig.urlOf(change.at ?? code),
            })
            return t.status === 200 ? 'ok' : t.body.error
          },
        }
      },
      accepts: (code, redirect_uri) =>
        rig.ask(code, { redirect_uri }).then(
          () => true,
          () => false,
        ),
      removeRole: (id) => rig.principals.remove(id),
      now: rig.now,
      advance: rig.advance,
    }
  },
}

const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code)
const made = async (s: Subject, o: { role?: string; replaces?: string } = {}) => {
  const r = await s.service.createAddress(o)
  if (!r.ok) throw new Error(r.error.message)
  return r.data.code
}
const approved = async (s: Subject, id: string, input: typeof NEW = NEW) => {
  const r = await s.service.approve(id, input, SESSION)
  if (!r.ok || r.data.next.kind !== 'redirect') throw new Error('没有批准')
  const url = new URL(r.data.next.url)
  return { role: r.data.role as string, url, grant: url.searchParams.get('code') as string }
}
/** 从头接上一个角色。 */
const connected = async (s: Subject) => {
  const code = await made(s)
  const client = await s.ask(code)
  const { role, grant } = await approved(s, client.id)
  expect(await client.finish(grant)).toBe('ok')
  return { code, role, client, grant }
}

for (const [name, open] of Object.entries(subjects)) {
  describe(`${name}登录后端`, () => {
    test('地址：形状、过期、只能替换没批准的、沿用要接的角色', async () => {
      const s = await open()
      const { service } = s
      const r = await service.createAddress({})
      if (!r.ok) throw new Error(r.error.message)
      expect(r.data).toEqual({
        code: r.data.code,
        url: r.data.url,
        state: 'open',
        role: null,
        expires_at: new Date(s.now() + 30 * MINUTE).toISOString(),
        awaiting_login: false,
      })
      expect(r.data.code).toMatch(/^[2-9a-hjkmnp-z]{10}$/)
      expect(r.data.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/v1/mcp/${r.data.code}$`))
      expect(service.address(r.data.code)).toEqual(r.data)
      expect(service.address('nnnnnnnnnn')).toBeNull()

      const { code, role } = await connected(s)
      expect(service.address(code)).toMatchObject({ state: 'bound', role, expires_at: null })
      for (const replaces of [code, 'nnnnnnnnnn']) {
        expect(codeOf(await service.createAddress({ replaces }))).toBe('connect_address_invalid')
      }
      expect(codeOf(await service.createAddress({ role: 'nobody' }))).toBe('role_not_found')

      const pending = await s.ask(r.data.code)
      const next = await made(s, { replaces: r.data.code })
      expect(service.address(r.data.code)).toMatchObject({ state: 'closed', expires_at: null })
      expect(service.request(pending.id, SESSION)).toBeNull()
      expect(codeOf(await service.createAddress({ replaces: r.data.code }))).toBe(
        'connect_address_invalid',
      )
      const kept = await made(s, { role })
      expect(codeOf(await service.createAddress({ replaces: kept, role: 'nobody' }))).toBe(
        'invalid_arguments',
      )
      expect(codeOf(await service.createAddress({ replaces: next, role }))).toBe(
        'invalid_arguments',
      )
      expect(service.address(kept)).toMatchObject({ state: 'open', role })
      const again = await made(s, { replaces: kept })
      expect(service.address(again)?.role).toBe(role)
      const same = await made(s, { replaces: again, role })
      s.advance(30 * MINUTE)
      expect(service.address(same)).toMatchObject({ state: 'closed', expires_at: null })
      expect(service.address(code)?.state).toBe('bound')
    })

    test('没批准的地址最多 20 个，再来的把最早的顶掉', async () => {
      const s = await open()
      const all: string[] = []
      for (let i = 0; i < 21; i++) {
        all.push(await made(s))
        s.advance(1)
      }
      const state = all.map((c) => s.service.address(c)?.state)
      expect(state).toEqual(['closed', ...Array.from({ length: 20 }, () => 'open' as const)])
    })

    test('申请：两种方式各看得到什么；一个地址最多 5 张；到时间就不在了', async () => {
      const s = await open()
      const { service } = s
      const code = await made(s)
      const web = await s.ask(code, { name: 'Demo Client' })
      const device = await s.ask(code, { device: true })
      const expires_at = new Date(s.now() + 10 * MINUTE).toISOString()
      const view = service.request(web.id, OTHER)
      expect(view).toEqual({
        id: web.id,
        code,
        expires_at,
        mode: 'browser',
        client: { name: 'Demo Client', verified_host: null },
        return_to: { host: '127.0.0.1:51945', local: true },
        user_code: null,
        role: null,
      })
      expect(service.request(device.id, SESSION)).toBeNull()
      expect(service.pending()).toEqual([
        {
          mode: 'browser',
          id: web.id,
          client: { name: 'Demo Client', verified_host: null },
          role: null,
          expires_at,
        },
        { mode: 'code', expires_at },
      ])
      const later: Client[] = []
      for (let i = 0; i < 4; i++) later.push(await s.ask(code))
      expect(service.request(web.id, SESSION)).toBeNull()
      expect(service.pending().length).toBe(5)
      s.advance(10 * MINUTE)
      expect(service.pending()).toEqual([])
      expect(service.request(later[0]?.id as string, SESSION)).toBeNull()
      expect(codeOf(await service.approve(later[0]?.id as string, NEW, SESSION))).toBe(
        'connect_request_gone',
      )
    })

    test('核对码：只归输对的会话，批准前后各得到什么，只换一次', async () => {
      const s = await open()
      const { service } = s
      const code = await made(s)
      const other = await made(s)
      const device = await s.ask(code, { device: true })
      const typed = (device.user_code as string).toLowerCase().replace('-', ' ')
      const [mine, theirs] = await Promise.all([
        service.enterCode(typed, SESSION),
        service.enterCode(typed, OTHER),
      ])
      expect([codeOf(mine), codeOf(theirs)]).toEqual(['ok', 'connect_request_gone'])
      expect(mine.ok && mine.data).toMatchObject({
        id: device.id,
        mode: 'code',
        return_to: null,
        user_code: device.user_code,
      })
      expect(codeOf(await service.enterCode(typed, SESSION))).toBe('ok')
      expect(service.request(device.id, OTHER)).toBeNull()
      for (const act of [
        () => service.approve(device.id, NEW, OTHER),
        () => service.deny(device.id, OTHER),
      ]) {
        expect(codeOf(await act())).toBe('connect_request_gone')
      }
      // 输对之后，列表里仍然没有编号和核对码。
      expect(service.pending().map((p) => Object.keys(p))).toEqual([['mode', 'expires_at']])
      expect(await device.finish()).toBe('authorization_pending')
      const done = await service.approve(device.id, NEW, SESSION)
      expect(done.ok && done.data.next).toEqual({ kind: 'wait' })
      expect(await device.finish(undefined, { as: 'other' })).toBe('invalid_grant')
      expect(await device.finish(undefined, { at: other })).toBe('invalid_grant')
      expect(await device.finish()).toBe('ok')
      expect(await device.finish()).toBe('invalid_grant')

      const refused = await s.ask(other, { device: true })
      await service.enterCode(refused.user_code as string, SESSION)
      const no = await service.deny(refused.id, SESSION)
      expect(no.ok && no.data).toEqual({ notify: null })
      expect(await refused.finish()).toBe('access_denied')
      const late = await s.ask(other, { device: true })
      const waiting = service.enterCode(late.user_code as string, SESSION)
      s.advance(10 * MINUTE)
      // 排进去时还没过期，轮到时已经过期：按轮到时算。
      expect(codeOf(await waiting)).toBe('connect_request_gone')
      expect(service.request(late.id, SESSION)).toBeNull()
      expect(await late.finish()).toBe('expired_token')
    })

    test('核对码输错 5 次锁 10 分钟，锁住时输对也不受理，别的会话不受影响', async () => {
      const s = await open()
      const code = await made(s)
      const device = await s.ask(code, { device: true })
      const wrong = () => s.service.enterCode('ZZZ-ZZZ', OTHER)
      for (let i = 0; i < 4; i++) {
        const r = await wrong()
        expect(!r.ok && r.error.details).toBeUndefined()
      }
      const until = { retry_at: new Date(s.now() + 10 * MINUTE).toISOString() }
      const fifth = await wrong()
      expect(!fifth.ok && [fifth.error.code, fifth.error.details]).toEqual([
        'connect_request_gone',
        until,
      ])
      s.advance(MINUTE)
      const right = await s.service.enterCode(device.user_code as string, OTHER)
      expect(!right.ok && right.error.details).toEqual(until)
      expect(codeOf(await s.service.enterCode(device.user_code as string, SESSION))).toBe('ok')
      s.advance(9 * MINUTE)
      const after = await wrong()
      expect(!after.ok && after.error.details).toBeUndefined()
    })

    test('批准：写法不对时申请还在；成了之后其余作废；换到令牌才有登录', async () => {
      const s = await open()
      const { service } = s
      const code = await made(s)
      const first = await s.ask(code)
      const second = await s.ask(code)
      expect(codeOf(await service.approve(first.id, EXISTING, SESSION))).toBe('invalid_arguments')
      for (const bad of [{ workspaces: [] }, { name: ' ' }]) {
        const r = await service.approve(first.id, { ...NEW, ...bad } as typeof NEW, SESSION)
        expect(codeOf(r)).toBe('invalid_role')
      }
      const { role, url, grant } = await approved(s, first.id)
      expect(role).toMatch(/^bot-[a-z0-9]{6}$/)
      expect([url.origin, url.pathname]).toEqual(['http://127.0.0.1:51945', '/callback'])
      expect([...url.searchParams.keys()]).toEqual(['code', 'state', 'iss'])
      expect(url.searchParams.get('iss')).toBe(new URL(service.address(code)?.url as string).origin)
      for (const id of [first.id, second.id]) {
        expect(codeOf(await service.approve(id, NEW, SESSION))).toBe('connect_request_gone')
        expect(codeOf(await service.deny(id, SESSION))).toBe('connect_request_gone')
      }
      expect(service.logins(role)).toEqual([])
      expect(await first.finish(grant)).toBe('ok')
      const [login, ...rest] = service.logins(role)
      expect(rest).toEqual([])
      expect(login).toEqual({
        credential_id: expect.stringMatching(/^tok_[0-9a-f]{12}$/) as never,
        client_name: 'Demo Client',
        code,
        connected_at: new Date(s.now()).toISOString(),
        last_used_at: null,
        trial_run_id: expect.stringMatching(/^tr-[0-9a-f]{12}$/) as never,
        ended: null,
      })
    })

    test('批准以后：地址写明在不在等它来连；只有批准的那次登录看得到已经批准过，10 分钟内有效', async () => {
      const s = await open()
      const { service } = s
      const code = await made(s)
      const waiting = () => service.address(code)?.awaiting_login
      const web = await s.ask(code)
      const second = await s.ask(code)
      expect([waiting(), service.approved(web.id, SESSION)]).toEqual([false, null])
      const { role, grant } = await approved(s, web.id)
      expect(waiting()).toBe(true)
      expect(service.approved(web.id, SESSION)).toBe(code)
      expect(service.approved(web.id, OTHER)).toBeNull()
      expect(service.approved(second.id, SESSION)).toBeNull()
      // 连上了就不用再等；断开之后也没有在等的。
      expect(await web.finish(grant)).toBe('ok')
      expect(waiting()).toBe(false)
      await service.disconnectAll(role)
      expect(waiting()).toBe(false)

      // 批准以后它一直没来：授权码 1 分钟过期，核对码到它自己的时间。
      const late = await s.ask(code)
      await approved(s, late.id, EXISTING as never)
      expect(waiting()).toBe(true)
      s.advance(MINUTE)
      expect(waiting()).toBe(false)
      const device = await s.ask(code, { device: true })
      await service.enterCode(device.user_code as string, SESSION)
      expect(codeOf(await service.approve(device.id, EXISTING as never, SESSION))).toBe('ok')
      expect([waiting(), service.approved(device.id, SESSION)]).toEqual([true, code])
      // 批准了又断开：不再等。
      await service.disconnectAll(role)
      expect(waiting()).toBe(false)

      const denied = await s.ask(code)
      await service.deny(denied.id, SESSION)
      expect(service.approved(denied.id, SESSION)).toBeNull()
      s.advance(10 * MINUTE)
      expect(service.approved(device.id, SESSION)).toBeNull()
    })

    test('授权码多久过期：回到本机的 1 分钟，回到别的网站、要人贴代码的 5 分钟；接入页等多久跟着它', async () => {
      for (const [redirect_uri, minutes] of [
        ['http://127.0.0.1:51945/callback', 1],
        ['http://localhost:51945/callback', 1],
        ['https://paste.example/oauth-callback', 5],
      ] as const) {
        const s = await open()
        const waiting = (code: string) => s.service.address(code)?.awaiting_login
        const code = await made(s)
        const late = await s.ask(code, { redirect_uri })
        const { grant } = await approved(s, late.id)
        s.advance(minutes * MINUTE - 1)
        expect(waiting(code)).toBe(true)
        s.advance(1)
        expect(waiting(code)).toBe(false)
        expect(await late.finish(grant)).toBe('invalid_grant')

        const intime = await s.ask(code, { redirect_uri })
        const again = await approved(s, intime.id, EXISTING as never)
        s.advance(minutes * MINUTE - 1)
        expect(await intime.finish(again.grant)).toBe('ok')
      }
    })

    test('换令牌的过程里：从批准到连上，随时看都是在等或者已经连上，没有中间那一下“没连上”', async () => {
      const s = await open()
      const code = await made(s)
      for (const device of [false, true]) {
        const client = await s.ask(code, { device })
        if (device) await s.service.enterCode(client.user_code as string, SESSION)
        const input = device ? EXISTING : NEW
        const r = await s.service.approve(client.id, input as never, SESSION)
        if (!r.ok) throw new Error(r.error.message)
        const { role, next } = r.data
        const grant =
          next.kind === 'redirect' ? new URL(next.url).searchParams.get('code') : undefined
        const seen: string[] = []
        const going = client.finish(grant as never).then((x) => seen.push(x))
        const gaps: number[] = []
        for (let i = 0; seen.length === 0; i++) {
          const here = s.service.logins(role as string).some((l) => l.code === code)
          if (!here && !s.service.address(code)?.awaiting_login) gaps.push(i)
          await new Promise((resolve) => setImmediate(resolve))
        }
        await going
        expect({ seen, gaps }).toEqual({ seen: ['ok'], gaps: [] })
        // 第二轮从头来，旧的登录不能顶着。
        await s.service.disconnectAll(role as string)
      }
    })

    test('同时批准同一地址的两张申请，20 轮：每轮恰好一个成功', async () => {
      const s = await open()
      for (let i = 0; i < 20; i++) {
        const code = await made(s)
        const two = [await s.ask(code), await s.ask(code)]
        const both = await Promise.all(two.map((c) => s.service.approve(c.id, NEW, SESSION)))
        expect(both.map(codeOf)).toEqual(['ok', 'connect_request_gone'])
      }
    })

    test('换令牌：别人拿来的、过期的都不行，码取走就没了，旧的那份不动', async () => {
      const s = await open()
      const { code, role } = await connected(s)
      const elsewhere = await made(s)
      const before = s.service.logins(role)
      for (const change of [{ as: 'other' }, { at: elsewhere }]) {
        const own = await s.ask(code)
        expect(s.service.request(own.id, SESSION)?.role).toBe(role)
        expect(codeOf(await s.service.approve(own.id, NEW, SESSION))).toBe('invalid_arguments')
        const { grant } = await approved(s, own.id, EXISTING as never)
        expect(await own.finish(grant, change)).toBe('invalid_grant')
        expect(await own.finish(grant)).toBe('invalid_grant')
        expect(s.service.logins(role)).toEqual(before)
      }
      const slow = await s.ask(code)
      const { grant } = await approved(s, slow.id, EXISTING as never)
      s.advance(MINUTE)
      expect(await slow.finish(grant)).toBe('invalid_grant')
      expect(s.service.logins(role)).toEqual(before)
    })

    test('重新登录只剩新的；换平台两份都在；用过的码再来，换出的那份断开并写原因', async () => {
      const s = await open()
      const { code, role } = await connected(s)
      const [old] = s.service.logins(role)
      const client = await s.ask(code, { name: 'Another Client' })
      const { grant } = await approved(s, client.id, EXISTING as never)
      expect(s.service.logins(role)).toEqual(old ? [old] : [])
      expect(await client.finish(grant)).toBe('ok')
      const [fresh, ...rest] = s.service.logins(role)
      expect(rest).toEqual([])
      expect(fresh?.client_name).toBe('Another Client')
      expect(fresh?.credential_id === old?.credential_id).toBe(false)

      const second = await made(s, { role })
      const moved = await s.ask(second)
      const again = await approved(s, moved.id, EXISTING as never)
      expect(again.role).toBe(role)
      expect(await moved.finish(again.grant)).toBe('ok')
      const both = s.service.logins(role)
      expect(both.map((l) => l.code)).toEqual([code, second])
      expect(new Set(both.map((l) => l.trial_run_id)).size).toBe(2)

      expect(await client.finish(grant)).toBe('invalid_grant')
      expect(s.service.logins(role).map((l) => [l.code, l.ended])).toEqual([
        [code, 'reused'],
        [second, null],
      ])
    })

    test('断开全部：两份一起撤，没走完的作废，角色和地址留着；没有凭据时也成功', async () => {
      const s = await open()
      const { service } = s
      const { code, role } = await connected(s)
      const second = await made(s, { role })
      const moved = await s.ask(second)
      await moved.finish((await approved(s, moved.id, EXISTING as never)).grant)
      const ids = service.logins(role).map((l) => l.credential_id)
      const waiting = await s.ask(code)
      const going = await s.ask(second)
      const { grant } = await approved(s, going.id, EXISTING as never)
      const r = await service.disconnectAll(role)
      expect(r.ok && r.data).toEqual({ role, revoked: ids, files_not_removed: [], affected: [] })
      expect(service.logins(role)).toEqual([])
      expect(service.request(waiting.id, SESSION)).toBeNull()
      expect(await going.finish(grant)).toBe('invalid_grant')
      for (const c of [code, second]) {
        expect(service.address(c)).toMatchObject({ state: 'bound', role })
      }
      const left = await s.ask(code)
      const again = await service.disconnectAll(role)
      expect(again.ok && again.data).toEqual({
        role,
        revoked: [],
        files_not_removed: [],
        affected: [],
      })
      expect(service.request(left.id, SESSION)).toBeNull()
      const back = await s.ask(code)
      expect(await back.finish((await approved(s, back.id, EXISTING as never)).grant)).toBe('ok')
      expect(codeOf(await service.disconnectAll('nobody'))).toBe('role_not_found')
    })

    test('断开与换令牌同时来，两种先后都不留有效凭据；删了角色也换不到，地址不能再用', async () => {
      const s = await open()
      const { code, role } = await connected(s)
      for (const cutFirst of [true, false]) {
        const client = await s.ask(code)
        const { grant } = await approved(s, client.id, EXISTING as never)
        const jobs = [() => s.service.disconnectAll(role), () => client.finish(grant)]
        await Promise.all((cutFirst ? jobs : jobs.reverse()).map((job) => job()))
        // 不论谁先到，这一次断开之后就什么都不剩。
        expect(s.service.logins(role)).toEqual([])
        expect(await client.finish(grant)).toBe('invalid_grant')
      }
      const open2 = await made(s, { role })
      const client = await s.ask(code)
      const { grant } = await approved(s, client.id, EXISTING as never)
      await s.removeRole(role)
      expect(await client.finish(grant)).toBe('invalid_grant')
      for (const c of [code, open2]) expect(s.service.address(c)?.state).toBe('closed')
      expect(s.service.logins(role)).toEqual([])
    })

    test('用过的授权码再来，连带断开：这个地址上没走完的申请、核对码和授权码一起作废', async () => {
      const s = await open()
      const { service } = s
      const { code, role, client, grant } = await connected(s)
      const going = await s.ask(code)
      const next = await approved(s, going.id, EXISTING as never)
      const web = await s.ask(code)
      const device = await s.ask(code, { device: true })
      expect(await client.finish(grant)).toBe('invalid_grant')
      expect(service.logins(role).map((l) => l.ended)).toEqual(['reused'])
      expect(service.pending()).toEqual([])
      expect(service.request(web.id, SESSION)).toBeNull()
      expect(codeOf(await service.enterCode(device.user_code as string, SESSION))).toBe(
        'connect_request_gone',
      )
      expect(await going.finish(next.grant)).toBe('invalid_grant')
      // 地址还绑着，重新登录就好；断开的那条不再列出。
      const back = await s.ask(code)
      const again = await approved(s, back.id, EXISTING as never)
      expect(await back.finish(again.grant)).toBe('ok')
      expect(service.logins(role).map((l) => l.ended)).toEqual([null])
    })

    test('断开全部：只给这个角色留、还没批准的地址上没走完的也作废，有没有凭据都一样', async () => {
      const s = await open()
      const { service } = s
      const { role } = await connected(s)
      const spare = await made(s, { role })
      const elsewhere = await made(s)
      const other = await s.ask(elsewhere)
      for (const revoked of [1, 0]) {
        const web = await s.ask(spare)
        const device = await s.ask(spare, { device: true })
        const r = await service.disconnectAll(role)
        expect(r.ok && r.data.revoked.length).toBe(revoked)
        expect(service.request(web.id, SESSION)).toBeNull()
        expect(codeOf(await service.approve(web.id, EXISTING, SESSION))).toBe(
          'connect_request_gone',
        )
        expect(codeOf(await service.enterCode(device.user_code as string, SESSION))).toBe(
          'connect_request_gone',
        )
        expect(service.address(spare)).toMatchObject({ state: 'open', role })
      }
      expect(service.request(other.id, SESSION)?.id).toBe(other.id)
    })

    test('90 天没用：写太久没用；这时重新登录照常，之后只剩新的', async () => {
      const s = await open()
      const { code, role } = await connected(s)
      s.advance(90 * 24 * 60 * MINUTE - 1)
      expect(s.service.logins(role).map((l) => l.ended)).toEqual([null])
      s.advance(1)
      expect(s.service.logins(role).map((l) => l.ended)).toEqual(['expired'])
      const back = await s.ask(code)
      const { grant } = await approved(s, back.id, EXISTING as never)
      expect(await back.finish(grant)).toBe('ok')
      expect(s.service.logins(role).map((l) => l.ended)).toEqual([null])
    })

    test('核对码批准后，过了 10 分钟再来取就晚了', async () => {
      const s = await open()
      const device = await s.ask(await made(s), { device: true })
      await s.service.enterCode(device.user_code as string, SESSION)
      const done = await s.service.approve(device.id, NEW, SESSION)
      if (!done.ok) throw new Error(done.error.message)
      s.advance(10 * MINUTE)
      expect(await device.finish()).toBe('expired_token')
      expect(s.service.logins(done.data.role as string)).toEqual([])
    })

    test('回跳地址：带用户名密码的不收，多写斜杠也不收', async () => {
      const s = await open()
      const code = await made(s)
      expect(await s.accepts(code, 'https://client.example/cb')).toBe(true)
      for (const uri of [
        'https://user:pw@client.example/cb',
        'https:///user:pw@client.example/cb',
        'https:////client.example/cb',
      ]) {
        expect([uri, await s.accepts(code, uri)]).toEqual([uri, false])
      }
    })

    test('拒绝：给出对方主机和点了才去的链接，地址还能用', async () => {
      const s = await open()
      const code = await made(s)
      const client = await s.ask(code)
      const r = await s.service.deny(client.id, SESSION)
      expect(r.ok && r.data.notify?.host).toBe('127.0.0.1:51945')
      const url = new URL((r.ok && r.data.notify?.url) || '')
      expect([...url.searchParams.keys()]).toEqual(['error', 'state', 'iss'])
      expect(url.searchParams.get('error')).toBe('access_denied')
      expect(s.service.address(code)?.state).toBe('open')
      expect(s.service.request(client.id, SESSION)).toBeNull()
    })
  })
}
