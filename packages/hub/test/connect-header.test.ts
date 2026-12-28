import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { startConnectHub } from './connect-start.ts'
import { hubWeb } from './hub-web.ts'
import { type EntryHub, type RpcDoc, toolDoc } from './mcp-entry-fixtures.ts'
import { cleanRoots, principalPath } from './roles-fixtures.ts'
import { unescapeHtml } from './ui-fixtures.ts'

/**
 * 填请求头接入，在真的中枢上从头走一遍（add-bot-connect"填请求头接入"）：使用者那一头经网页的表单，bot 那一头
 * 照只认固定请求头的客户端发请求。没填对、中途失败的几路在 `ui-connect.test.ts`。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const hubs: EntryHub[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.hub.stop()
  cleanRoots(roots)
})

const HEADER = '/ui/connect/header'
const NEW = { name: 'demo-bot', workspaces: 'ws/demo' }
const VERSION = '2025-06-18'

async function setup() {
  const logs: string[] = []
  const log = (...args: unknown[]) => void logs.push(JSON.stringify(args))
  const { h } = await startConnectHub(roots, hubs, {}, { logger: { info: log, warn: log } })
  const web = await hubWeb(h)
  const keys = join(h.home, 'state', 'credentials')
  const count = () => ({
    roles: readdirSync(dirname(principalPath(h.home, 'aa'))).length,
    credentials: existsSync(keys) ? readdirSync(keys).length : 0,
  })
  return { h, logs, count, ...web }
}

/** 结果页上那三样和要发的话。 */
const shownIn = (html: string) => {
  const block = (name: string) =>
    unescapeHtml(new RegExp(`<pre[^>]*data-${name}=""[^>]*>([^<]*)</pre>`).exec(html)?.[1] ?? '')
  return {
    url: block('header-url'),
    name: block('header-name'),
    value: block('header-value'),
    prompt: block('trial-prompt'),
    role: /data-header-values="([^"]+)"/.exec(html)?.[1] ?? '',
    result: /href="(\/ui\/roles\/[^"]+\/trials\/[^"]+)"/.exec(html)?.[1] ?? '',
  }
}

/** 只认固定请求头的客户端：不登录，每个请求带同一个头；连上以后多带协议版本。 */
function headerClient(url: string, name: string, value: string) {
  let ready = false
  let id = 0
  const send = async (method: string, params?: unknown, notify = false) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        [name]: value,
        ...(ready ? { 'MCP-Protocol-Version': VERSION } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        ...(notify ? {} : { id: ++id }),
        method,
        ...(params === undefined ? {} : { params }),
      }),
    })
    const text = await res.text()
    // 应答可能是普通 JSON，也可能是事件流里的一条。
    const json = /^data: (.*)$/m.exec(text)?.[1] ?? text
    return {
      status: res.status,
      headers: res.headers,
      body: json ? (JSON.parse(json) as RpcDoc) : {},
    }
  }
  return {
    send,
    async connect() {
      const hello = await send('initialize', {
        protocolVersion: VERSION,
        capabilities: {},
        clientInfo: { name: 'header-only', version: '1.0.0' },
      })
      expect([hello.status, hello.body.result?.protocolVersion]).toEqual([200, VERSION])
      ready = true
      expect((await send('notifications/initialized', undefined, true)).status).toBe(202)
    },
    tool: async (tool: string, args: Record<string, unknown>) =>
      toolDoc((await send('tools/call', { name: tool, arguments: args })).body),
  }
}

/** 数据目录里有哪些文件写着它。 */
const filesWith = (dir: string, text: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => {
    const path = join(dir, f)
    return statSync(path, { throwIfNoEntry: false })?.isFile() && readFileSync(path).includes(text)
  })

test('填名字、选项目、点一次，拿到三样；只带固定请求头的客户端用它连上、做完试一试；撤销后 401（从头接一个、撤销）', async () => {
  const s = await setup()
  const before = s.count()
  await s.get(HEADER)
  const done = await s.post(HEADER, NEW)
  expect([done.status, done.location]).toEqual([200, ''])
  expect(done.headers.get('cache-control')).toContain('no-store')
  const got = shownIn(done.html)
  expect([got.url, got.name]).toEqual([`${s.h.hub.url}/v1/mcp`, 'Authorization'])
  expect(got.url).toStartWith('http://127.0.0.1:')
  expect(got.value).toMatch(/^Bearer \S+$/)
  expect(s.count()).toEqual({ roles: before.roles + 1, credentials: before.credentials + 1 })

  const bot = headerClient(got.url, got.name, got.value)
  await bot.connect()
  const tools = (await bot.send('tools/list')).body.result.tools as { name: string }[]
  expect(tools.map((t) => t.name)).toContain('task_claim')

  // 做通之前不给真正的任务，和登录接入的一样（D17）。
  const real = (
    await s.h.user('/v1/delivery-tasks', {
      goal: '整理周报',
      workspace: 'ws/demo',
      assignee: got.role,
    })
  ).body.data.task.id as string
  // 四步：领取、查看、看不到没开放的、交结果。发给它的那句话里有任务编号。
  const id = /练习任务 (t-[\w-]+)/.exec(got.prompt)?.[1] ?? ''
  const claimed = await bot.tool('task_claim', {})
  expect(claimed.isError).toBe(false)
  expect(claimed.text).toContain(id)
  expect((await bot.tool('task_claim', {})).text).not.toContain(real)
  const shown = await bot.tool('task_show', { id })
  const decoy = /查看任务 (t-[\w-]+)/.exec(shown.text)?.[1] ?? ''
  expect((await bot.tool('task_show', { id: decoy })).isError).toBe(true)
  const sent = await bot.tool('raindown_report', {
    id,
    claim_id: /"claim_id":\s*"(c-[^"]+)"/.exec(claimed.text)?.[1],
    status: 'ready',
    summary: '照说明做完了',
    fields: { code: /暗号：([A-Za-z0-9]{6})/.exec(shown.text)?.[1], denied: 'not_found' },
  })
  expect(sent.isError).toBe(false)
  expect((await s.get(got.result)).text).toContain('四步全部通过')
  expect((await bot.tool('task_claim', {})).text).toContain(real)

  // 明文只在凭据文件里：账本、登记表、别的文件、日志、角色页都没有。
  const secret = got.value.slice('Bearer '.length)
  const rolePage = `/ui/roles/${got.role}`
  const page = await s.get(rolePage)
  expect(page.html).not.toContain(secret)
  expect(page.text).toContain('填请求头接入')
  const credential = /data-credential-id="([^"]+)"/.exec(page.html)?.[1] ?? ''
  const files = filesWith(s.h.home, secret)
  expect(files).toHaveLength(1)
  expect(files[0]).toStartWith(join('state', 'credentials', credential))
  expect(s.logs.join('\n')).not.toContain(secret)

  // 和手动签发的一样撤销，当场不能用。
  expect((await s.post(`${rolePage}/credentials/${credential}/revoke`)).status).toBe(303)
  const refused = await bot.send('tools/list')
  expect([refused.status, refused.headers.get('www-authenticate')]).toEqual([401, null])
})

test('刷新、连点两下：只建一个角色、只签一份，钥匙只给第一次（重复提交）', async () => {
  const s = await setup()
  const before = s.count()
  await s.get(HEADER)
  const _once = /name="_once"[^>]*value="([^"]+)"/.exec((await s.get(HEADER)).html)?.[1] ?? ''
  const same = { ...NEW, _once }
  const both = await Promise.all([s.post(HEADER, same), s.post(HEADER, same)])
  const given = both.filter((r) => shownIn(r.html).value !== '')
  expect(given).toHaveLength(1)
  const secret = shownIn(given[0]?.html ?? '').value.slice('Bearer '.length)
  const again = await s.post(HEADER, same, { handmade: true })
  for (const r of [...both.filter((x) => x !== given[0]), again]) {
    expect(r.text).toContain('已经生成过了，钥匙不再显示')
    expect(r.html).not.toContain(secret)
    expect(r.headers.get('cache-control')).toContain('no-store')
  }
  expect(s.count()).toEqual({ roles: before.roles + 1, credentials: before.credentials + 1 })
})

test('没登录打不开、交不了；别的网站、没有来源的提交被拒；bot 拿自己的钥匙也打不开（只给本人）', async () => {
  const s = await setup()
  const before = s.count()
  const page = await s.get(HEADER)
  const _once = /name="_once"[^>]*value="([^"]+)"/.exec(page.html)?.[1] ?? ''
  const fields = { ...NEW, _once }
  for (const origin of ['https://evil.example', 'null', null])
    expect((await s.post(HEADER, fields, { origin })).status).toBe(403)
  const out = await s.post(HEADER, fields, { cookie: null })
  expect(shownIn(out.html).value).toBe('')
  expect((await s.get(`${HEADER}?again=1`, null)).html).not.toContain('data-form="connect-header"')
  expect(s.count()).toEqual(before)

  const { value } = shownIn((await s.post(HEADER, fields)).html)
  const asBot = await fetch(`${s.h.hub.url}${HEADER}?again=1`, {
    redirect: 'manual',
    headers: { Authorization: value },
  })
  expect(await asBot.text()).not.toContain('data-form="connect-header"')
  // 交也交不了：就算猜到了一张还没用过的表单。
  const next = /name="_once"[^>]*value="([^"]+)"/.exec((await s.get(HEADER)).html)?.[1] ?? ''
  const made = s.count()
  const sent = await s.post(
    HEADER,
    { ...NEW, _once: next },
    { handmade: true, cookie: null, headers: { Authorization: value } },
  )
  expect(shownIn(sent.html).value).toBe('')
  expect(s.count()).toEqual(made)
})
