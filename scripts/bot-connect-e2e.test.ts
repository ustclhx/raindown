import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { Client as OldClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport as OldTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { raindownPaths } from '../packages/core/src/index.ts'
import type { ApproveInput } from '../packages/hub/src/connect/types.ts'
import { cleanRoots, roleHome } from '../packages/hub/test/roles-fixtures.ts'
import { type Received, startReceiver } from '../packages/hub/test/wake-test-servers.ts'
import {
  BUN,
  CLOCK_START,
  createSandbox,
  type Json,
  type Proc,
  REPO,
  waitFor,
} from './bot-access-e2e-fixtures.ts'
import { freePort } from './free-port.ts'

/**
 * 接入与领取的端到端测试，不开模型（add-bot-connect 7.2）。
 *
 * 真实的中枢进程（`bot-connect-e2e-hub.ts`）、真实的登录接口和网络入口、本机假接收端；使用者的操作走本人的接口。
 * 只有"生成一段话"和"批准"由测试直接调登录后端：那两步的网页另有测试。
 * 三段互不相干，各用自己的临时目录、端口和中枢，同时跑。
 */

const HUB = join(REPO, 'scripts', 'bot-connect-e2e-hub.ts')
const WS = 'ws/demo'
const REDIRECT = 'http://127.0.0.1:51945/callback'
const NEW: ApproveInput = {
  kind: 'new',
  name: '示例',
  workspaces: [WS],
  can: [],
  principal_kind: 'automated',
  reads_external: false,
}
/** 网页上预填的那份正文样板（design D15）。 */
const BODY = '{"type":"raindown.wake","version":1,"role":"{{role}}","text":"{{text}}"}'
const LIMIT = 60_000

/** 工具返回的正文：`{ ok, data }` 或 `{ ok, error }`。 */
type Tool = (name: string, args?: Record<string, unknown>) => Promise<Json>
const docOf = (r: Json): Json => JSON.parse(r.content[0].text)

async function setup(o: { clock?: boolean } = {}) {
  const sb = createSandbox()
  const roots: string[] = []
  const closers: (() => unknown)[] = []
  const home = await roleHome(roots, 'raindown-connect-e2e-')
  const port = await freePort()
  await Bun.write(join(raindownPaths(home).config, 'hub.yaml'), `port: ${port}\n`)
  const url = `http://127.0.0.1:${port}`
  const env = sb.env({
    RAINDOWN_HOME: home,
    ...(o.clock ? { RAINDOWN_E2E_CLOCK_START: String(CLOCK_START) } : {}),
  })
  let hub: Proc
  const boot = async () => {
    hub = sb.spawn('hub', [BUN, HUB], env)
    await hub.line('中枢就绪', (l) => l.startsWith('ready '), 30_000)
  }
  await boot()
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()

  /** 直接调中枢里的登录后端，或推动固定时钟。 */
  const inHub = async (method: string, ...args: unknown[]): Promise<Json> => {
    const id = randomUUID()
    hub.write(`${JSON.stringify({ id, method, args })}\n`)
    const reply = JSON.parse(await hub.line(method, (l) => l.startsWith(`{"id":"${id}"`)))
    if (reply.error !== undefined) throw new Error(`${method} 出错`)
    return reply.result
  }
  /** 使用者本人直接请求 `/v1`。 */
  const user = async (path: string, body?: unknown): Promise<Json> => {
    const res = await fetch(`${url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const doc = (await res.json()) as Json
    if (!res.ok) throw new Error(`${path} 返回 ${res.status} ${doc.error?.code}`)
    return doc.data
  }
  /** 手填接入的角色，只做一张。 */
  const addRole = (over: Record<string, unknown> = {}) =>
    user('/v1/roles', {
      ...{ id: 'demo-bot', name: '示例', kind: 'automated', workspaces: [WS] },
      ...over,
    })
  const newTask = async (goal: string, assignee: string) =>
    (await user('/v1/delivery-tasks', { goal, workspace: WS, assignee })).task.id as string
  const statusOf = async (id: string) => (await user(`/v1/tasks/${id}`)).task.status as string
  const openItems = async (taskId: string): Promise<Json[]> =>
    (await user('/v1/inbox')).items.filter((i: Json) => i.task_id === taskId)
  /** 使用者在收件箱里回答这张任务的提问。 */
  const answer = async (taskId: string, text: string) => {
    const item = await waitFor('收件箱里的提问', async () => (await openItems(taskId))[0])
    await user(`/v1/inbox/${encodeURIComponent(item.id)}/act`, { action: 'reply', text })
  }

  /** 照官方开发包登录：给它一个地址，它自己找说明、登记、打开批准页，批准后换令牌。 */
  const signIn = async (code: string, input: ApproveInput) => {
    const at = new URL(`${url}/v1/mcp/${code}`)
    const kept: { client?: Json; tokens?: Json; verifier?: string; open?: URL } = {}
    const authProvider: OAuthClientProvider = {
      redirectUrl: REDIRECT,
      clientMetadata: {
        client_name: 'Demo Client',
        redirect_uris: [REDIRECT],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      clientInformation: () => kept.client,
      saveClientInformation: (c) => {
        kept.client = c
      },
      tokens: () => kept.tokens,
      saveTokens: (t) => {
        kept.tokens = t
      },
      redirectToAuthorization: (u) => {
        kept.open = u
      },
      saveCodeVerifier: (v) => {
        kept.verifier = v
      },
      codeVerifier: () => kept.verifier ?? '',
    }
    const transport = () => new StreamableHTTPClientTransport(at, { authProvider })
    /** 新开一个会话，用已经存下的令牌。 */
    const session = async (over = transport()): Promise<Tool> => {
      const client = new Client(
        { name: 'demo', version: '1' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      )
      await client.connect(over)
      closers.push(() => client.close().catch(() => {}))
      return async (name, args = {}) => docOf(await client.callTool({ name, arguments: args }))
    }
    const first = transport()
    await expect(session(first)).rejects.toThrow()
    const page = await fetch(kept.open as URL, { redirect: 'manual' })
    const id = /^\/ui\/connect\/requests\/([\w-]+)$/.exec(page.headers.get('location') ?? '')?.[1]
    const approved = await inHub('approve', id, input, 'session-aa')
    expect(approved.ok).toBe(true)
    await first.finishAuth(new URL(approved.data.next.url).searchParams)
    const role = approved.data.role as string
    const [login] = (await inHub('logins', role)).filter((l: Json) => l.code === code)
    /** 拿着现在的令牌直接列一次工具，只看状态码。 */
    const status = async () =>
      (
        await fetch(at, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${kept.tokens.access_token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
      ).status
    return {
      role,
      credential: login.credential_id as string,
      run: login.trial_run_id as string,
      session,
      status,
    }
  }
  /** 用手填的凭据和旧版协议连 `/v1/mcp`，和以前接好的 bot 一样。 */
  const byHand = async (role: string): Promise<Tool> => {
    const { credential } = await user(`/v1/roles/${role}/credentials`, {})
    const secret = readFileSync(credential.file, 'utf8').trim()
    const client = new OldClient({ name: 'demo-old', version: '1' })
    await client.connect(
      new OldTransport(new URL(`${url}/v1/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${secret}` } },
      }) as never,
    )
    closers.push(() => client.close().catch(() => {}))
    return async (name, args = {}) => docOf(await client.callTool({ name, arguments: args }))
  }
  /** 照试单说明做：再读一次任务拿暗号、读看不到的那张、交结果。 */
  const practise = async (tool: Tool, role: string, run: string, claimed: Json) => {
    const trial = await user(`/v1/roles/${role}/trials/${run}`)
    expect(claimed.brief.id).toBe(trial.main_task_id)
    const shown = JSON.stringify(await tool('task_show', { id: trial.main_task_id }))
    const denied = await tool('task_show', { id: trial.decoy_task_id })
    const sent = await tool('raindown_report', {
      id: trial.main_task_id,
      claim_id: claimed.claim.claim_id,
      status: 'ready',
      summary: '照说明做完了',
      fields: { code: /暗号：([A-Za-z0-9]{6})/.exec(shown)?.[1], denied: denied.error.code },
    })
    expect(sent.ok).toBe(true)
    return (await user(`/v1/roles/${role}/trials/${run}`)) as Json
  }

  return {
    ...{ inHub, user, addRole, newTask, statusOf, openItems, answer, signIn, byHand, practise },
    /** 正常停机，再从同一个数据目录、同一个端口起来。 */
    async restart() {
      expect(await hub.stop()).toBe(0)
      await boot()
    },
    /** 本机假接收端，一律回 200。 */
    async receiver() {
      const rx = await startReceiver()
      closers.push(() => rx.close())
      return rx
    },
    async close() {
      for (const c of closers.reverse()) await c()
      await sb.close()
      cleanRoots(roots)
    },
  }
}

type Rig = Awaited<ReturnType<typeof setup>>
const using = (o: Parameters<typeof setup>[0], run: (t: Rig) => Promise<void>) => async () => {
  const t = await setup(o)
  try {
    await run(t)
  } finally {
    await t.close()
  }
}

/** 等接收端一共收到这么多次，返回最近一次。 */
const arrival = (received: Received[], n: number) =>
  waitFor(`第 ${n} 次通知`, () => received[n - 1])
const question = (id: string, claim_id: string) => ({
  id,
  claim_id,
  status: 'question',
  summary: '要你定一下',
  question: '用哪一版？',
  options: [
    { label: '甲', description: '旧的' },
    { label: '乙', description: '新的' },
  ],
  recommended: '乙',
})
const ready = (id: string, claim_id: string) => ({
  id,
  claim_id,
  status: 'ready',
  summary: '整理好了',
  fields: { output: '见共享文档第三节' },
})

describe.concurrent('接入与领取：不开模型的端到端', () => {
  test(
    '从头接一个：登录、批准、自动试单、收到通知、不带编号领、提问、重启中枢、回答、再领换新号、交结果、撤销',
    using({}, async (t) => {
      const rx = await t.receiver()
      const { code } = (await t.inHub('createAddress', {})).data
      const bot = await t.signIn(code, NEW)
      let tool = await bot.session()

      // 试单已经自动开好，不带编号就领到它；四步通过，用的是这份凭据。
      const trial = (await tool('task_claim')).data
      const passed = await t.practise(tool, bot.role, bot.run, trial)
      expect([passed.passed, passed.credential_id]).toEqual([true, bot.credential])

      await t.user(`/v1/roles/${bot.role}`, {
        wake_url: rx.url('/hook'),
        wake_no_auth: true,
        wake_body: BODY,
      })
      const id = await t.newTask('整理周报', bot.role)
      const notice = JSON.parse((await arrival(rx.received, 1)).body)
      expect(notice).toEqual({
        type: 'raindown.wake',
        version: 1,
        role: bot.role,
        text: 'Raindown 有事要你处理，请调用 task_claim。',
      })
      const first = (await tool('task_claim')).data
      expect([first.kind, first.brief.id, first.remaining]).toEqual(['task', id, 0])

      // 提问带着重发号：再发一次得到同一次的结果，收件箱里只有一条。
      const ask = { ...question(id, first.claim.claim_id), idempotency_key: 'ask-1' }
      const asked = await tool('raindown_report', ask)
      const again = await tool('raindown_report', ask)
      expect([asked.ok, again.ok, again.data.seq]).toEqual([true, true, asked.data.seq])
      expect(await t.openItems(id)).toHaveLength(1)
      expect((await tool('task_claim', { id })).error.code).toBe('awaiting_owner')

      // 重启后令牌照用，已经通知过的不再通知，提问还在等回答。
      await t.restart()
      expect(await bot.status()).toBe(200)
      tool = await bot.session()
      expect((await tool('task_claim')).data).toMatchObject({ kind: 'none', reason: 'empty' })
      expect(rx.received).toHaveLength(1)

      await t.answer(id, '乙')
      await arrival(rx.received, 2)
      const second = (await tool('task_claim')).data
      expect([second.brief.id, JSON.stringify(second.brief).includes('乙')]).toEqual([id, true])
      expect(second.claim.claim_id).not.toBe(first.claim.claim_id)
      // 旧号交不进去，新号交得进去。
      const late = await tool('raindown_report', ready(id, first.claim.claim_id))
      expect(late.error.code).toBe('claim_inactive')
      const sent = await tool('raindown_report', ready(id, second.claim.claim_id))
      expect([sent.ok, sent.data.remaining, await t.statusOf(id)]).toEqual([true, 0, 'done'])

      await t.user(`/v1/role-credentials/${bot.credential}/revoke`, {})
      expect(await bot.status()).toBe(401)
      expect(rx.received).toHaveLength(2)
    }),
    LIMIT,
  )

  test(
    '换平台时旧连接还在：旧连接满着、还有两张在等，它领不到新连接的试单；新连接先得到试单，做通之后才拿到真实任务',
    using({}, async (t) => {
      await t.addRole()
      const old = await t.byHand('demo-bot')
      const busy = await t.newTask('正在做的', 'demo-bot')
      const claimed = (await old('task_claim', { id: busy })).data
      const waiting = [
        await t.newTask('在等的一', 'demo-bot'),
        await t.newTask('在等的二', 'demo-bot'),
      ]

      const { code } = (await t.inHub('createAddress', { role: 'demo-bot' })).data
      const bot = await t.signIn(code, { kind: 'existing' })
      expect(bot.role).toBe('demo-bot')
      const fresh = await bot.session()
      const main = (await t.user(`/v1/roles/demo-bot/trials/${bot.run}`)).main_task_id

      // 旧连接：不带编号、带试单编号，都得不到。
      const none = (await old('task_claim')).data
      expect([none.reason, none.held.map((h: Json) => h.task_id)]).toEqual(['at_limit', [busy]])
      expect((await old('task_claim', { id: main })).error.code).toBe('not_claimable')

      // 新连接：第一次就是试单；没做通之前再领，也没有真实任务。
      const trial = (await fresh('task_claim')).data
      expect(trial.brief.id).toBe(main)
      expect((await fresh('task_claim')).data).toMatchObject({ kind: 'none', reason: 'trial' })
      expect(await Promise.all(waiting.map(t.statusOf))).toEqual(['queued', 'queued'])
      expect((await t.practise(fresh, 'demo-bot', bot.run, trial)).passed).toBe(true)

      // 做通了：名额还满着，旧连接交了手上那张，新连接就领到先建的那张。
      expect((await fresh('task_claim')).data.reason).toBe('at_limit')
      const sent = await old('raindown_report', ready(busy, claimed.claim.claim_id))
      expect([sent.ok, sent.data.remaining]).toEqual([true, 2])
      const real = (await fresh('task_claim')).data
      expect([real.kind, real.brief.id]).toEqual(['task', waiting[0] as string])
    }),
    LIMIT,
  )

  test(
    '旧 bot 照常：手填的凭据，先看清单、带编号领、不带重发号、看到回答后接着用原来的编号交；期间的提醒自己关掉',
    using({ clock: true }, async (t) => {
      const rx = await t.receiver()
      await t.addRole({ wake_url: rx.url('/hook'), wake_no_auth: true, pickup_minutes: 1 })
      const old = await t.byHand('demo-bot')
      const id = await t.newTask('整理周报', 'demo-bot')
      // 没改过设置的通知，正文和以前逐字相同。
      expect((await arrival(rx.received, 1)).body).toBe(
        '{"type":"raindown.wake","version":1,"role":"demo-bot"}',
      )
      const listed = (await old('task_list', { mine: true })).data.tasks
      expect(listed.map((x: Json) => x.id)).toEqual([id])
      const { claim } = (await old('task_claim', { id })).data
      expect((await old('raindown_report', question(id, claim.claim_id))).ok).toBe(true)
      await t.answer(id, '乙')
      await arrival(rx.received, 2)
      expect(JSON.stringify(await old('task_show', { id }))).toContain('乙')

      // 等中枢记下两次通知的结果再拨时间：还在等对方回话时，没来取的检查会先跳过。
      await waitFor('两次通知都有了结果', async () => {
        const { recent_wakes } = await t.user('/v1/roles/demo-bot')
        const done = recent_wakes.filter(
          (r: Json) => r.result && r.triggers.some((x: Json) => x.task_id === id),
        )
        return done.length === 2 ? true : undefined
      })

      // 过了时限没见它来取：提醒一次，任务还在它名下。
      // 一次推 30 秒：到时先再看一遍要不要通知，做完了才提醒，这一步要读文件，不能一口气推过去。
      await t.inHub('advance', 30_000)
      expect(await t.openItems(id)).toEqual([])
      const remind = await waitFor('没来取的提醒', async () => {
        await t.inHub('advance', 30_000)
        return (await t.openItems(id))[0]
      })
      expect(remind.title).toBe('回答后没见它来取：整理周报')
      expect(await t.statusOf(id)).toBe('running')

      const sent = await old('raindown_report', ready(id, claim.claim_id))
      expect([sent.ok, await t.statusOf(id)]).toEqual([true, 'done'])
      await waitFor('提醒自己关掉', async () =>
        (await t.openItems(id)).length === 0 ? true : undefined,
      )
      expect(rx.received).toHaveLength(2)
    }),
    LIMIT,
  )
})
