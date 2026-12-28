import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CHAT_CLAIM_MINUTES,
  CHAT_PACK_MAX_BYTES,
  deliverablesDir,
  type EntryPack,
  TRIAL_DELIVERABLE,
  trialDecoyContract,
  trialMainContract,
} from '@raindown/core'
import { Hono } from 'hono'
import { expireTurns, remindUnclaimed } from '../src/chat/expiry.ts'
import type { EntryService } from '../src/chat/types.ts'
import type { EventInput } from '../src/index.ts'
import { hubAuth, innerEnv } from '../src/server/auth.ts'
import { CHAT_FAKE, saveEntry } from './chat-fake.ts'
import { leaked } from './chat-ids.ts'
import { CHAT_ROLES, createChatReal, credsOf, entryStub, FILES } from './chat-real.ts'
import { REGISTERED } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { credId, principalPath, roleSecret, writePrincipal } from './roles-fixtures.ts'
import { testToken } from './server-fixtures.ts'

/**
 * 对话经真实路由（add-conversation D2–D5、D10）：领取、回话、翻看都带角色凭据发 HTTP 请求。
 * 约定测试直接调服务，这里验分流、请求到达的时刻、并发，和每一处等待之后的再核。
 */

const WS = CHAT_FAKE.workspaces.plain
const DUE = CHAT_CLAIM_MINUTES * 60_000

const closes: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closes.splice(0)) await close()
})

async function start(o: Parameters<typeof createChatReal>[0] = {}) {
  const s = await createChatReal(o)
  closes.push(s.close)
  const { env, chat } = s
  let key = 0
  const say = async (to: string, text: string, chat_id?: string, refs: number[] = []) =>
    must(
      await chat.send({
        workspace: WS,
        to,
        text,
        refs,
        key: `${++key}`,
        ...(chat_id === undefined ? {} : { chat_id }),
      }),
    )
  /** 用第 nth 份凭据；不写是第一份。 */
  const call = (role: string, path: string, body: unknown = {}, nth: 0 | 1 = 0) =>
    env.roleCall(credsOf(role)[nth], 'POST', path, body)
  const next = async (role: string, nth: 0 | 1 = 0, body: unknown = {}) => {
    const r = await call(role, '/v1/tasks/claim-next', body, nth)
    if (r.status !== 200) throw new Error(r.text)
    return r.body.data
  }
  const report = (
    role: string,
    pack: { id: string; claim_id: string },
    body: object,
    nth: 0 | 1 = 0,
  ) => call(role, `/v1/tasks/${pack.id}/report`, { claim_id: pack.claim_id, ...body }, nth)
  const view = (chat_id: string) => must(chat.view(chat_id))
  const save = (role: string, paused = false) =>
    saveEntry(s.entry, WS, { role, can_send_to: null, deliverable: null, paused })
  return { ...s, say, call, next, report, view, save }
}
const code = (r: { body: { error?: { code: string } } }) => r.body.error?.code

describe('领取和回话', () => {
  test('连发 5 句，领一次全拿到；回话、原样重发 99 次只有一条，换一句是冲突', async () => {
    const s = await start()
    const { chat_id } = await s.say('aa', '1')
    for (let i = 2; i <= 5; i++) await s.say('aa', `${i}`, chat_id)
    const pack = await s.next('aa')
    expect(pack).toMatchObject({ kind: 'chat', project: WS })
    expect(pack.owner.map(([, t]: [number, string]) => t)).toEqual(['1', '2', '3', '4', '5'])
    const body = { status: 'reply', summary: '好', idempotency_key: 'r-1' }
    const first = await s.report('aa', pack, body)
    expect(first.status).toBe(200)
    for (let i = 0; i < 99; i++) expect((await s.report('aa', pack, body)).text).toBe(first.text)
    expect(code(await s.report('aa', pack, { ...body, summary: '不好' }))).toBe(
      'submission_conflict',
    )
    expect(s.view(chat_id).messages.map((m) => m.text)).toEqual(['1', '2', '3', '4', '5', '好'])
    expect(await s.next('aa')).toEqual({ kind: 'none', reason: 'empty' })
  })

  test('任务名额满了照样拿到对话；回完再领是 at_limit', async () => {
    const s = await start()
    const task = await s.env.create({ workspace: WS, assignee: 'aa' })
    expect((await s.next('aa')).brief.id).toBe(task.id)
    await s.env.create({ workspace: WS, assignee: 'aa' })
    await s.say('aa', '进展怎么样')
    const pack = await s.next('aa')
    expect(pack.kind).toBe('chat')
    await s.report('aa', pack, { status: 'reply', summary: '快了' })
    expect(await s.next('aa')).toMatchObject({ kind: 'none', reason: 'at_limit' })
  })

  test('试一试还没过：先给试一试，对话不给，带着编号也领不到', async () => {
    const s = await start({ trial_first: 0 })
    const contract = trialMainContract({
      workspace: WS,
      roleId: 'aa',
      runId: 'tr-000000000001',
      code: 'Ab12Cd',
      decoyId: 't-d1',
    })
    const trial = { ...contract.trial, credential_id: credId(credsOf('aa')[0]) }
    const made = (task_id: string, c: object) =>
      ({
        type: 'task.created',
        task_id,
        workspace: WS,
        payload: { contract: c, deliverable: TRIAL_DELIVERABLE },
      }) as EventInput
    const decoy = trialDecoyContract({ workspace: WS, runId: 'tr-000000000001' })
    must(
      s.env.store.appendMany([made('t-m1', { ...contract, trial }), made('t-d1', decoy)], {
        actor: 'user',
      }),
    )
    const { turn_id } = await s.say('aa', '在吗')
    expect((await s.next('aa')).brief.id).toBe('t-m1')
    // 清单里也一样：没做通的这份不提示，做得通的那份照常看到。
    const waiting = async (nth: 0 | 1) => {
      const path = '/v1/tasks?mine=true&chats=true'
      return (await s.env.roleCall(credsOf('aa')[nth], 'GET', path)).body.data.chats
    }
    expect(await waiting(0)).toBeUndefined()
    expect(await waiting(1)).toContain('有 1 轮')
    const early = await s.call('aa', `/v1/tasks/${turn_id}/claim`)
    expect([early.status, code(early)]).toEqual([409, 'not_claimable'])
    // 另一份凭据没有练习要做，照常领到。
    expect((await s.next('aa', 1)).id).toBe(turn_id)
  })

  test('用错状态都是 400，写明这个编号能用哪几种，什么都没写', async () => {
    const s = await start()
    await s.say('aa', '在吗')
    const pack = await s.next('aa')
    const task = await s.env.create({ workspace: WS, assignee: 'aa' })
    const claim_id = (await s.call('aa', `/v1/tasks/${task.id}/claim`)).body.data.claim.claim_id
    const seq = s.env.store.seq()
    const onTurn = await s.report('aa', pack, { status: 'ready', summary: 'x' })
    const onTask = await s.report(
      'aa',
      { id: task.id, claim_id },
      { status: 'reply', summary: 'x' },
    )
    expect([onTurn.status, onTask.status]).toEqual([400, 400])
    expect(onTurn.body.error.message).toContain('reply')
    expect(onTask.body.error.message).toContain('ready')
    expect(s.env.store.seq()).toBe(seq)
  })

  test('翻看走任务详情的入口；别人的、不存在的编号答得一样', async () => {
    const s = await start()
    const { chat_id } = await s.say('aa', '第一句')
    await s.report('aa', await s.next('aa'), { status: 'reply', summary: '答第一句' })
    const { turn_id } = await s.say('aa', '第二句', chat_id)
    await s.next('aa')
    const get = (role: string, id: string, q = '') =>
      s.env.roleCall(credsOf(role)[0], 'GET', `/v1/tasks/${id}${q}`)
    const page = await get('aa', turn_id, '?part=1')
    expect(page.status).toBe(200)
    expect(page.body.data.before).toEqual([
      ['owner', '第一句'],
      ['me', '答第一句'],
    ])
    expect((await get('aa', turn_id, '?part=0')).status).toBe(400)
    const none = 'q-ffffffffffffffff'
    const alike = (r: { status: number; text: string }, id: string) =>
      [r.status, r.text.replaceAll(id, '*')] as const
    expect(alike(await get('bb', turn_id), turn_id)).toEqual(alike(await get('bb', none), none))
    expect(alike(await s.call('bb', `/v1/tasks/${turn_id}/claim`), turn_id)).toEqual(
      alike(await s.call('bb', `/v1/tasks/${none}/claim`), none),
    )
  })

  test('登记过的密钥：两头都不收，账本和正文里都没有', async () => {
    const s = await start()
    const text = `密钥是 ${REGISTERED}`
    const sent = await s.chat.send({ workspace: WS, to: 'aa', text, key: 'x' })
    expect(sent.ok ? '' : sent.error.code).toBe('secret_detected')
    const { chat_id } = await s.say('aa', '在吗')
    const pack = await s.next('aa')
    expect(code(await s.report('aa', pack, { status: 'reply', summary: text }))).toBe(
      'secret_detected',
    )
    expect(JSON.stringify([s.env.store.eventsAfter(0), s.view(chat_id)])).not.toContain(REGISTERED)
  })
})

describe('冒充不了使用者', () => {
  test('带着使用者的名头、来源和身份来，100 次一次也没成', async () => {
    const s = await start()
    const { chat_id } = await s.say('aa', '在吗')
    const secret = await s.next('aa')
    const forged = {
      actor: 'user',
      from: 'owner',
      by: 'user',
      basis: { kind: 'chat', chat_id, msgs: [1], via: 'owner' },
    }
    const bearer = { Authorization: `Bearer ${roleSecret(credsOf('aa')[0])}` }
    for (let i = 0; i < 100; i++) {
      const [path, body] = [
        [
          `/v1/tasks/${secret.id}/report`,
          { claim_id: secret.claim_id, status: 'reply', summary: '同意', ...forged },
        ],
        ['/v1/delivery-tasks', { workspace: WS, goal: '发布', assignee: 'aa', ...forged }],
        [`/v1/tasks/${secret.id}/claim`, forged],
        ['/v1/chats', { workspace: WS, to: 'aa', text: '同意', key: `${i}` }],
      ][i % 4] as [string, object]
      const r = await s.env.call('POST', path, body, { ...bearer, 'X-Raindown-Actor': 'user' })
      expect(r.status).toBeGreaterThanOrEqual(400)
    }
    expect(s.view(chat_id).messages).toMatchObject([{ from: 'owner', text: '在吗' }])
    expect(s.env.store.listTasks({ limit: -1 })).toEqual([])
    // 照常回的一句，记的是它自己。
    expect((await s.report('aa', secret, { status: 'reply', summary: '同意' })).status).toBe(200)
    expect(s.view(chat_id).messages.at(-1)?.from).toEqual({ role: 'aa' })
    expect(s.env.store.eventsAfter(0).filter((e) => e.type === 'chat.sent')).toHaveLength(1)
  })

  test('照旧说法先看清单的：有话在等就在清单里写明有几轮、怎么取；取走了、别人的、不在等的都没有', async () => {
    const s = await start()
    const list = async (role: string, query = '?mine=true&chats=true') =>
      (await s.env.roleCall(credsOf(role)[0], 'GET', `/v1/tasks${query}`)).body.data
    const none = await list('aa')
    expect(none).toEqual({ tasks: [], total: 0, offset: 0, limit: 20, has_more: false })
    await s.say('aa', '在吗')
    await s.say('aa', '另一件')
    const chats = '有 2 轮对话在等你回，不在这份清单里：调用 task_claim，不传参数去取'
    for (const query of ['?mine=true&chats=true', '?chats=true', '?status=done&chats=true'])
      expect(await list('aa', query)).toEqual({ ...none, chats })
    // 已经开着的旧会话不会带这个参数：收到的和以前一字不差，不然它读不懂整份清单。
    expect(await list('aa', '?mine=true')).toEqual(none)
    expect(await list('cc')).toEqual(none)
    // 手上正回着一轮，再领也不给，不催它去取。
    const pack = await s.next('aa')
    expect(await list('aa')).toEqual(none)
    await s.report('aa', pack, { status: 'reply', summary: '在' })
    expect((await list('aa')).chats).toContain('有 1 轮')
    // 离开了那个项目，那几轮领不到，也不提。
    writePrincipal(s.env.home, 'aa', { ...FILES.aa, workspaces: [CHAT_FAKE.workspaces.entry] })
    expect((await list('aa')).chats).toBeUndefined()
  })

  test('清单说有就领得到：上一轮到期还没清扫的照样提示，差一毫秒到期的不提示', async () => {
    const s = await start()
    const list = async () =>
      (await s.env.roleCall(credsOf('aa')[0], 'GET', '/v1/tasks?mine=true&chats=true')).body.data
    await s.say('aa', '在吗')
    await s.next('aa')
    await s.say('aa', '另一件')
    s.advance(CHAT_CLAIM_MINUTES * 60_000 - 1)
    expect((await list()).chats).toBeUndefined()
    s.advance(1)
    const seq = s.env.store.seq()
    expect((await list()).chats).toContain('有 1 轮')
    // 读清单不写账本，到期由领取和清扫记。
    expect(s.env.store.seq()).toBe(seq)
    expect((await s.next('aa')).owner).toEqual([[1, '另一件']])
  })

  test('没绑定角色的旧工具：任务、事件、收件箱、日报里都没有对话的内容', async () => {
    const s = await start({ reactor: true })
    const words = '私下说的一句'
    const { chat_id, turn_id } = await s.say('aa', words)
    must(
      await s.chat.toTask({
        chat_id,
        msgs: [1],
        to: 'cc',
        seen: s.view(chat_id).seen,
        key: 't',
      }),
    )
    const again = await s.say('aa', words, chat_id)
    s.advance(15 * 60_000)
    must(remindUnclaimed(s.env.store, s.now(), (id) => id))
    const other = { 'X-Raindown-Actor': 'codex' }
    const get = async (path: string, headers = {}) => {
      const r = await s.env.call('GET', path, undefined, headers)
      return JSON.stringify(r.body)
    }
    // 使用者自己看得到提醒；别的身份列表里没有，也点不动。
    expect(await get('/v1/inbox')).toContain(again.turn_id)
    const [item] = s.env.store.listInboxItems({ source: 'chat', limit: -1 })
    for (const path of [
      '/v1/tasks',
      '/v1/inbox',
      '/v1/inbox?state=closed',
      `/v1/tasks/${turn_id}`,
    ]) {
      const text = await get(path, other)
      for (const x of [words, chat_id, turn_id.slice(2), again.turn_id, String(item?.title)])
        expect([path, text.replace(path, '').includes(x) && !path.includes(turn_id)]).toEqual([
          path,
          false,
        ])
    }
    const act = await s.env.call('POST', `/v1/inbox/${item?.id}/act`, { action: 'dismiss' }, other)
    expect(act.status).toBe(404)
    // 级别调成只进日报，日报里也不写。
    await s.env.reports.fire(s.now())
    const report = s.env.store.listInboxItems({ source: 'digest', limit: -1 })
    expect(JSON.stringify(report)).not.toContain(String(item?.title))
  })
})

describe('到期按请求到达的时刻', () => {
  test.each([
    [-1, 200],
    [0, 409],
    [1, 409],
  ])('回话差 %i 毫秒到，请求体慢慢才到，清扫没跑：%i', async (off, status) => {
    const s = await start()
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    const pack = await s.next('aa')
    s.advance(DUE + off)
    const slow = s.env.slowRoleCall(credsOf('aa')[0], `/v1/tasks/${turn_id}/report`, {
      claim_id: pack.claim_id,
      status: 'reply',
      summary: '在',
    })
    await slow.opened
    s.advance(5)
    slow.release()
    const r = await slow.response
    expect(r.status).toBe(status)
    expect(s.env.store.chats.turn(turn_id)?.how).toBe(status === 200 ? 'replied' : 'expired')
    expect(s.env.store.chats.nextNo(chat_id)).toBe(status === 200 ? 3 : 2)
  })

  test('到期前到的，清扫先写了：仍是作废，回话不存', async () => {
    const s = await start()
    const { chat_id, turn_id } = await s.say('aa', '在吗')
    const pack = await s.next('aa')
    s.advance(DUE - 1)
    const slow = s.env.slowRoleCall(credsOf('aa')[0], `/v1/tasks/${turn_id}/report`, {
      claim_id: pack.claim_id,
      status: 'reply',
      summary: '在',
    })
    await slow.opened
    s.advance(1)
    must(expireTurns(s.env.store, s.now()))
    slow.release()
    expect(code(await slow.response)).toBe('claim_inactive')
    expect(s.view(chat_id).messages).toHaveLength(1)
  })

  test('不带编号来领：差 1 毫秒还算在回，到点就给下一轮', async () => {
    const s = await start()
    await s.say('aa', '第一件')
    await s.next('aa')
    const other = await s.say('aa', '第二件')
    s.advance(DUE - 1)
    expect((await s.next('aa')).kind).toBe('none')
    s.advance(1)
    expect((await s.next('aa')).id).toBe(other.turn_id)
  })
})

describe('认角色时读文件慢：到达时刻仍按认证之前的算', () => {
  /** 从 `slow` 起，下一次读角色文件（首次认证那一次）多花 `ms` 毫秒。 */
  async function slowAuth() {
    let ms = 0
    const s = await start({
      afterPrincipalRead: async () => {
        s.advance(ms)
        ms = 0
      },
    })
    return {
      ...s,
      slow: (n: number) => {
        ms = n
      },
    }
  }

  test.each([
    [-1, 200, 'replied'],
    [0, 409, 'expired'],
  ] as const)('回话差 %i 毫秒到期：%i', async (off, status, how) => {
    const s = await slowAuth()
    const { turn_id } = await s.say('aa', '在吗')
    const pack = await s.next('aa')
    s.advance(DUE + off)
    s.slow(2)
    expect((await s.report('aa', pack, { status: 'reply', summary: '在' })).status).toBe(status)
    expect(s.env.store.chats.turn(turn_id)?.how).toBe(how)
  })

  test('不带编号来领：到期前 1 毫秒到的，手上那一轮还算在回', async () => {
    const s = await slowAuth()
    const { turn_id } = await s.say('aa', '第一件')
    await s.next('aa')
    await s.say('aa', '第二件')
    s.advance(DUE - 1)
    s.slow(2)
    expect((await s.next('aa')).kind).toBe('none')
    expect(s.env.store.chats.turn(turn_id)?.state).toBe('claimed')
  })

  test('带编号接手：到期前 1 毫秒到的接得上，新的到期从到达时刻算', async () => {
    const s = await slowAuth()
    const { turn_id } = await s.say('aa', '第一件')
    await s.next('aa')
    s.advance(DUE - 1)
    const at = s.now()
    s.slow(2)
    expect((await s.call('aa', `/v1/tasks/${turn_id}/claim`)).status).toBe(200)
    expect(s.env.store.chats.turn(turn_id)?.due_at).toBe(new Date(at + DUE).toISOString())
  })
})

test('领取和上报的路由自己不看钟，只用到达时取的那一个', () => {
  for (const f of ['delivery', 'worker-report']) {
    const source = readFileSync(join(import.meta.dir, `../src/${f}/routes.ts`), 'utf8')
    expect([f, source.match(/Date\.now|\bnow\(|new Date\(\)/g)]).toEqual([f, null])
    expect(source).toContain("c.get('arrivedAt')")
  }
})

test('网络入口在进程内重走一遍时，到达时刻用外层的那一个', async () => {
  let time = 1000
  const headers = { Authorization: `Bearer ${testToken}` }
  const app = new Hono()
  app.use('*', hubAuth({ token: testToken, now: () => time }))
  app.get('/in', (c) => c.json(c.get('arrivedAt')))
  app.get('/out', (c) => {
    time += 5
    return app.fetch(new Request('http://hub/in', { headers }), innerEnv(c))
  })
  expect(await (await app.request('/out', { headers })).json()).toBe(1000)
  expect(await (await app.request('/in', { headers })).json()).toBe(1005)
})

describe('同时来', () => {
  test('两份会话同时领，100 轮：每轮恰好一份拿到对话', async () => {
    const s = await start()
    for (let i = 0; i < 100; i++) {
      const [a, b] = [await s.say('aa', `甲 ${i}`), await s.say('aa', `乙 ${i}`)]
      const got = await Promise.all([s.next('aa'), s.next('aa', 1)])
      expect(got.map((g) => g.kind).sort()).toEqual(['chat', 'none'])
      for (const t of [a, b]) must(s.chat.stop(t.turn_id, s.view(t.chat_id).seen))
    }
  }, 30_000)

  /** 总入口的替身，组包和决定都停在 `gate` 上，由测试放行。 */
  const gated = () => {
    const base = entryStub()
    let open: () => void = () => {}
    let entered: () => void = () => {}
    let gate: Promise<void> | null = null
    const wait = async () => {
      const g = gate
      gate = null
      entered()
      await g
    }
    const entry: EntryService = {
      ...base,
      async pack(turn, p, rule) {
        await wait()
        return base.pack(turn, p, rule)
      },
      async route(caller, turn, actions) {
        await wait()
        return base.route(caller, turn, actions)
      },
    }
    /** 让下一次停住；`at` 在它停住时完成，`open` 放行。 */
    const hold = () => {
      gate = new Promise<void>((r) => {
        open = r
      })
      const at = new Promise<void>((r) => {
        entered = r
      })
      return { at, open: () => open() }
    }
    return { entry, hold }
  }

  test('领到、内容还没给出时被另一份会话接手，100 轮：先来的都只知道作废，里面没有别人的编号', async () => {
    const g = gated()
    const s = await start({ entry: g.entry })
    must(await s.save('aa'))
    for (let i = 0; i < 100; i++) {
      const { chat_id, turn_id } = await s.say('aa', `${i}`)
      const h = g.hold()
      const first = s.call('aa', '/v1/tasks/claim-next')
      await h.at
      const second = await s.call('aa', `/v1/tasks/${turn_id}/claim`, {}, 1)
      expect(second.body.data.owner).toEqual([[1, `${i}`]])
      h.open()
      const lost = await first
      expect(code(lost)).toBe('claim_inactive')
      expect(lost.text).not.toContain(second.body.data.claim_id)
      must(s.chat.stop(turn_id, s.view(chat_id).seen))
    }
  }, 30_000)

  const ways: Record<string, (s: Awaited<ReturnType<typeof start>>) => unknown> = {
    凭据断开: (s) => s.env.tokens?.revoke(credId(credsOf('aa')[0])),
    不能进这个项目了: (s) =>
      writePrincipal(s.env.home, 'aa', { ...CHAT_ROLES.aa?.file, workspaces: [] }),
    角色文件删了: (s) => rmSync(principalPath(s.env.home, 'aa')),
    变成能读外部内容的: (s) =>
      writePrincipal(s.env.home, 'aa', { ...CHAT_ROLES.aa?.file, reads_external: true }),
    使用者停了: (s) => {
      const [t] = s.env.store.chats.turns({ role: 'aa', state: 'claimed' })
      must(s.chat.stop(t?.turn_id as string, s.view(t?.chat_id as string).seen))
    },
    使用者又说了一句: (s) => {
      const [t] = s.env.store.chats.turns({ role: 'aa', state: 'claimed' })
      return s.say('aa', '等等', t?.chat_id)
    },
    对话删了: (s) => {
      const [t] = s.env.store.chats.turns({ role: 'aa', state: 'claimed' })
      must(s.chat.remove(t?.chat_id as string))
    },
  }
  test.each(Object.entries(ways))(
    '组包、做决定等文件的时候%s：不给内容，也不写',
    async (_what, change) => {
      for (const what of ['pack', 'route'] as const) {
        const g = gated()
        const s = await start({ entry: g.entry })
        must(await s.save('aa'))
        await s.say('aa', '不该给出去的原话')
        const pack: EntryPack | null = what === 'route' ? await s.next('aa') : null
        const h = g.hold()
        const waiting =
          pack === null
            ? s.call('aa', '/v1/tasks/claim-next')
            : s.report('aa', pack, {
                status: 'route',
                summary: '答一句',
                actions: [{ op: 'reply', msgs: [1], text: '迟到的回话' }],
              })
        await h.at
        await change(s)
        const seq = s.env.store.seq()
        h.open()
        const r = await waiting
        expect(r.status).toBeGreaterThanOrEqual(400)
        expect(r.text).not.toContain('不该给出去的原话')
        expect(s.env.store.seq()).toBe(seq)
      }
    },
  )

  test('转成任务和它自己起任务同时来，100 轮：每轮恰好一张', async () => {
    const s = await start()
    let tasks = 0
    for (let i = 0; i < 100; i++) {
      const { chat_id, turn_id } = await s.say('aa', `核对退款 ${i}`)
      const pack = await s.next('aa')
      const { seen } = s.view(chat_id)
      const [made, started] = await Promise.all([
        s.chat.toTask({ chat_id, msgs: [1], to: 'cc', seen, key: `t${i}` }),
        s.report('aa', pack, { status: 'start', summary: '核对退款' }),
      ])
      expect([made.ok, started.status === 200].filter(Boolean)).toHaveLength(1)
      if (made.ok) {
        expect(code(started)).toBe('claim_inactive')
        expect(started.text).not.toContain(made.data.task_id)
      }
      expect(s.env.store.listTasks({ limit: -1 })).toHaveLength(++tasks)
      expect(s.env.store.chats.turn(turn_id)?.state).toBe('ended')
    }
  }, 60_000)
})

describe('总入口暂停、换人以后，原来领的那一次', () => {
  const lost: Record<string, (s: Awaited<ReturnType<typeof start>>) => unknown> = {
    暂停: async (s) => must(await s.save('demo-bot', true)),
    换人: async (s) => must(await s.save('aa')),
    取消: async (s) =>
      must(
        await saveEntry(s.entry, WS, {
          role: null,
          can_send_to: null,
          deliverable: null,
          paused: false,
        }),
      ),
  }
  test.each(Object.entries(lost))(
    '%s了：不能起任务、不能做决定，什么都没写；仍能回话',
    async (_, change) => {
      const s = await start()
      must(await s.save('demo-bot'))
      const { chat_id } = await s.say('demo-bot', '核对退款')
      const pack = await s.next('demo-bot')
      expect(pack.kind).toBe('entry')
      await change(s)
      const seq = s.env.store.seq()
      const started = await s.report('demo-bot', pack, { status: 'start', summary: '核对' })
      expect([started.status, code(started)]).toEqual([403, 'not_entry'])
      const routed = await s.report('demo-bot', pack, {
        status: 'route',
        summary: '答',
        actions: [{ op: 'reply', msgs: [1], text: '好' }],
      })
      expect(code(routed)).toBe('not_entry')
      expect(s.env.store.seq()).toBe(seq)
      expect((await s.report('demo-bot', pack, { status: 'reply', summary: '好' })).status).toBe(
        200,
      )
      expect(s.view(chat_id).turns[0]?.how).toBe('replied')
    },
  )

  test.each(Object.entries(lost))(
    '组包的时候%s了：给普通的一包，没有名单，还能回',
    async (_, change) => {
      const base = entryStub()
      let during: (() => unknown) | null = null
      const s = await start({
        entry: {
          ...base,
          async pack(turn, p, rule) {
            const made = await base.pack(turn, p, rule)
            await during?.()
            return made
          },
        },
      })
      must(await s.save('demo-bot'))
      await s.say('demo-bot', '在吗')
      during = () => change(s)
      const pack = await s.next('demo-bot')
      expect([pack.kind, 'roster' in pack]).toEqual(['chat', false])
      expect((await s.report('demo-bot', pack, { status: 'reply', summary: '在' })).status).toBe(
        200,
      )
    },
  )

  test('没按总入口领的普通一轮：暂停着照样能起任务', async () => {
    const s = await start()
    must(await s.save('demo-bot', true))
    await s.say('demo-bot', '核对退款')
    const pack = await s.next('demo-bot')
    expect(pack.kind).toBe('chat')
    expect((await s.report('demo-bot', pack, { status: 'start', summary: '核对' })).status).toBe(
      200,
    )
  })

  test('备料以后约定改了：自己起任务、转成任务都退回重试，什么都没写；再来一次用新的', async () => {
    const base = entryStub()
    let reads = -1
    const s = await start({
      entry: {
        ...base,
        usable(ws) {
          const now = base.usable(ws)
          // 第一次读到的是旧约定，之后都是新的。
          return now === null || reads < 0
            ? now
            : { ...now, deliverable: reads++ ? 'general' : 'old' }
        },
      },
    })
    must(await s.save('demo-bot'))
    // 总入口的约定也管别的 bot 自己起的任务。
    const { chat_id } = await s.say('aa', '核对退款')
    const pack = await s.next('aa')
    writeFileSync(
      join(deliverablesDir(s.env.home), 'old.yaml'),
      readFileSync(join(deliverablesDir(s.env.home), 'general.yaml'), 'utf8'),
    )
    const seq = s.env.store.seq()
    reads = 0
    const started = await s.report('aa', pack, { status: 'start', summary: '核对' })
    expect(code(started)).toBe('hub_busy')
    reads = 0
    const input = { chat_id, msgs: [1], to: 'cc', seen: s.view(chat_id).seen }
    const made = await s.chat.toTask({ ...input, key: 'a' })
    expect(made.ok ? '' : made.error.code).toBe('hub_busy')
    expect(s.env.store.seq()).toBe(seq)
    reads = 1
    must(await s.chat.toTask({ ...input, key: 'a' }))
  })
})

describe('备料的时候改了同名约定的内容', () => {
  /** 发出去、还没做完时改约定文件。 */
  async function during<T>(home: string, run: () => Promise<T>): Promise<T> {
    const path = join(deliverablesDir(home), 'general.yaml')
    const doing = run()
    writeFileSync(path, readFileSync(path, 'utf8').replace(/max_length: \d+/, 'max_length: 1900'))
    return await doing
  }
  test.each(['start', '转成任务'])('%s：退回重试，什么都没写；再来一次用新的', async (what) => {
    const s = await start()
    const { chat_id } = await s.say('aa', '核对退款')
    const pack = await s.next('aa')
    const run = async () => {
      if (what === 'start')
        return s.chat.report(s.bot.caller('aa'), {
          turn_id: pack.id,
          at: s.now(),
          body: { claim_id: pack.claim_id, status: 'start', summary: '核对' },
        })
      const { seen } = s.view(chat_id)
      return s.chat.toTask({ chat_id, msgs: [1], to: 'aa', seen, key: 't' })
    }
    const seq = s.env.store.seq()
    const r = await during(s.env.home, run)
    expect(r.ok ? 'ok' : r.error.code).toBe('hub_busy')
    expect(s.env.store.seq()).toBe(seq)
    must<unknown>(await run())
    const task = s.env.store.listTasks({ limit: -1 })[0]
    expect(JSON.stringify(s.env.store.taskEvents(task?.id as string)[0])).toContain('1900')
  })
})

describe('起过任务以后原样重发', () => {
  /** `aa` 起了一张；`full` 时手上已有一张，新的在排队。 */
  async function started(full: boolean) {
    const s = await start()
    const go = async (text: string) => {
      await s.say('aa', text)
      const pack = await s.next('aa')
      const body = { status: 'start', summary: text, idempotency_key: 'k' }
      const r = await s.report('aa', pack, body)
      return { again: () => s.report('aa', pack, body), first: r, task: r.body.data.task_id }
    }
    if (full) await go('先占着')
    const one = await go('核对退款')
    const tasks = () => s.env.store.listTasks({ limit: -1 }).length
    const give = (to: string) => s.owner.handOff(one.task, to)
    return { ...s, ...one, tasks, give }
  }
  const stopTask = async (s: Awaited<ReturnType<typeof started>>) =>
    expect((await s.env.call('POST', `/v1/tasks/${s.task}/cancel`, {})).status).toBe(200)
  const quiet = async (s: Awaited<ReturnType<typeof started>>) => {
    const n = s.tasks()
    const r = await s.again()
    expect([r.status, code(r)]).toEqual([409, 'claim_inactive'])
    expect(r.body.error.message).toContain('已经起过任务')
    expect(leaked(s.env.store, s.env.home, 'aa', r.text)).toEqual([])
    expect(s.tasks()).toBe(n)
  }

  test.each([false, true])('任务转给别人了（还在排队：%p）：没有编号，不重复建', async (full) => {
    const s = await started(full)
    expect((await s.again()).text).toBe(s.first.text)
    must<unknown>(await s.give('cc'))
    await quiet(s)
  })

  test('排队时就取消了：同样没有编号', async () => {
    const s = await started(true)
    await stopTask(s)
    await quiet(s)
  })

  test('还归它的（取消、交了）：和第一次一样', async () => {
    for (const end of ['cancel', 'ready']) {
      const s = await started(false)
      if (end === 'cancel') await stopTask(s)
      else {
        const { task_id, claim_id } = s.first.body.data
        const body = { status: 'ready', summary: '好了', fields: { output: '见表' } }
        expect((await s.report('aa', { id: task_id, claim_id }, body)).status).toBe(200)
      }
      expect((await s.again()).text).toBe(s.first.text)
    }
  })

  test('它离开了项目：只说作废', async () => {
    const s = await started(false)
    writePrincipal(s.env.home, 'aa', {
      ...CHAT_ROLES.aa?.file,
      workspaces: [CHAT_FAKE.workspaces.leftover],
    })
    const r = await s.again()
    expect(code(r)).toBe('claim_inactive')
    expect(leaked(s.env.store, s.env.home, 'aa', r.text)).toEqual([])
  })
})

describe('说了就算派活', () => {
  test('用一份凭据起了任务，另一份带同样的编号、重发号、内容再报：作废，没有编号', async () => {
    const s = await start()
    await s.say('aa', '把昨天的退款核对一遍，只看台湾')
    const pack = await s.next('aa')
    const body = { status: 'start', summary: '核对昨日退款', idempotency_key: 's-1' }
    const first = await s.report('aa', pack, body)
    expect(first.status).toBe(200)
    const { task_id, claim_id } = first.body.data
    expect(s.env.store.getTask(task_id)).toMatchObject({
      status: 'running',
      assignee: 'aa',
      contract: { goal: '把昨天的退款核对一遍，只看台湾', title: '核对昨日退款' },
    })
    expect((await s.report('aa', pack, body)).text).toBe(first.text)
    const other = await s.report('aa', pack, body, 1)
    expect(code(other)).toBe('claim_inactive')
    for (const id of [task_id, claim_id]) expect(other.text).not.toContain(id)
    // 领到的编号照常能交，经原来的入口。
    const done = await s.report(
      'aa',
      { id: task_id, claim_id },
      {
        status: 'ready',
        summary: '核对好了',
        fields: { output: '见表' },
      },
    )
    expect(done.status).toBe(200)
  })

  test('有外部内容：能读的起出来是只读并带标记；还能建任务的那个接不了，这一轮还在', async () => {
    const s = await start()
    const { chat_id } = await s.say('bb', '最近的差评在说什么')
    const said = await s.report('bb', await s.next('bb'), { status: 'reply', summary: '发货慢' })
    expect(said.text).toContain('seen')
    await s.say('bb', '整理成表', chat_id, [2])
    const pack = await s.next('bb')
    expect(pack.material).toEqual([['me', '发货慢', 'external']])
    const got = await s.report('bb', pack, { status: 'start', summary: '整理差评' })
    expect(got.status).toBe(200)
    const [made] = s.env.store.taskEvents(got.body.data.task_id)
    expect(made?.payload).toMatchObject({ readonly: true, provenance: { external: true } })

    // 不能读的，页面上转不给它；账本里真有这么一轮，它也看不到原文、起不了任务。
    const turn_id = 'q-00000000000000e1'
    const n = s.env.store.chats.nextNo(chat_id)
    must(
      s.env.store.append(
        {
          type: 'chat.sent',
          workspace: WS,
          payload: {
            chat_id,
            turn_id,
            to: 'demo-bot',
            msgs: [n],
            refs: [2],
            key: `k:${'e'.repeat(64)}`,
          },
        },
        { actor: 'user', texts: [{ chat_id, n, text: '整理成表', external: false }] },
      ),
    )
    const other = await s.next('demo-bot')
    expect(other.id).toBe(turn_id)
    expect(JSON.stringify(other)).not.toContain('发货慢')
    const refused = await s.report('demo-bot', other, { status: 'start', summary: '整理' })
    expect(code(refused)).toBe('readonly_task')
    expect(refused.body.error.message).toContain('请使用者自己派')
    expect(s.env.store.chats.turn(turn_id)?.state).toBe('claimed')
  })

  test('删掉有 6 句话、起过任务的对话再重建：正文没有回来，任务照常', async () => {
    const s = await start()
    const { chat_id } = await s.say('aa', '第 1 句')
    for (let i = 2; i <= 5; i++) await s.say('aa', `第 ${i} 句`, chat_id)
    const got = await s.report('aa', await s.next('aa'), { status: 'start', summary: '做事' })
    await s.say('aa', '第 6 句', chat_id)
    must(s.chat.remove(chat_id))
    must(s.env.store.rebuild())
    expect(s.env.store.chats.texts(chat_id)).toEqual([])
    expect(s.chat.view(chat_id).ok).toBe(false)
    expect(s.env.store.getTask(got.body.data.task_id)).toMatchObject({
      status: 'running',
      contract: { goal: '第 1 句\n第 2 句\n第 3 句\n第 4 句\n第 5 句' },
    })
  })
})

test('问回来的先挂着：暂停时照普通 bot 发、不带；恢复后和下一句一起给它', async () => {
  const s = await start()
  must(await s.save('aa'))
  const { chat_id } = await s.say('aa', '把价格改一下')
  await s.report('aa', await s.next('aa'), {
    status: 'route',
    summary: '问一句',
    actions: [{ op: 'ask', msgs: [1], text: '改成多少？' }],
  })
  must(await s.save('aa', true))
  await s.say('aa', '你在吗', chat_id)
  const plain = await s.next('aa')
  expect([plain.kind, plain.owner]).toEqual(['chat', [[3, '你在吗']]])
  // 恢复成总入口时，接手正在回的普通一轮，给的仍是普通的那一包。
  must(await s.save('aa'))
  const taken = await s.call('aa', `/v1/tasks/${plain.id}/claim`)
  expect(taken.body.data.kind).toBe('chat')
  await s.report('aa', taken.body.data, { status: 'reply', summary: '在' })
  await s.say('aa', '99 元', chat_id)
  const all = await s.next('aa')
  expect(all.owner).toEqual([
    [1, '把价格改一下'],
    [5, '99 元'],
  ])
  expect(JSON.stringify(all).length).toBeLessThan(CHAT_PACK_MAX_BYTES)
})
