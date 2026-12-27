/**
 * 走查"接入 bot"用的真后端（add-bot-connect 第 6 块）：真的中枢、真的登录后端，加一个照协议做事的示例 bot，
 * 在浏览器里能从"生成一段话"一路点到"接好了"。由 `bun scripts/ui-walk.ts --connect` 启动。
 *
 * bot 那一头在 `/walk`：贴上那段话里的地址，选用网页登录还是核对码；批准后它自己来换令牌、做练习任务。
 * 数据在临时目录里，密钥库只在内存里；端口随机，停下就删。
 */
import { join } from 'node:path'
import { DEVICE, pkce } from '../packages/hub/test/connect-rig.ts'
import { startConnectHub } from '../packages/hub/test/connect-start.ts'
import {
  callMsg,
  type EntryHub,
  type RpcDoc,
  toolDoc,
} from '../packages/hub/test/mcp-entry-fixtures.ts'
import { memoryVault } from '../packages/hub/test/memory-vault.ts'
import { cleanRoots } from '../packages/hub/test/roles-fixtures.ts'

/** 批准故意慢一点，好看清按钮的变化、试连点。 */
const APPROVE_DELAY = 1500

const htmlPage = (title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><h1>${title}</h1>${body}`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  )

export async function connectWorld(port: number) {
  const base = `http://127.0.0.1:${port}`
  const roots: string[] = []
  const hubs: EntryHub[] = []
  const vault = memoryVault()
  const { h, backend, client } = await startConnectHub(roots, hubs, {}, { secrets: vault.hub })
  vault.install(h.home)
  const issued = await h.user('/v1/ui/login-code', {})
  const login = await fetch(`${h.hub.url}${issued.body.data.login_path}`, { redirect: 'manual' })
  const session = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

  const said: string[] = []
  const say = (line: string) => {
    said.push(line)
    console.log(line)
  }
  /** 照练习任务的说明做四步；`wrong` 时暗号填错。 */
  const practise = async (token: string, code: string, wrong: boolean) => {
    const tool = async (name: string, args: Record<string, unknown>) =>
      toolDoc(
        (
          await client.http(`/v1/mcp/${code}`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify(callMsg(name, args)),
          })
        ).body as RpcDoc,
      )
    const role = backend.service.address(code)?.role ?? ''
    const run = backend.service.logins(role).find((l) => l.code === code)?.trial_run_id
    const trial = (await h.user(`/v1/roles/${role}/trials/${run}`)).body.data
    const claimed = await tool('task_claim', {})
    const shown = await tool('task_show', { id: trial.main_task_id })
    await tool('task_show', { id: trial.decoy_task_id })
    const secret = /暗号：([A-Za-z0-9]{6})/.exec(shown.text)?.[1] ?? ''
    const sent = await tool('raindown_report', {
      id: trial.main_task_id,
      claim_id: /"claim_id":\s*"(c-[^"]+)"/.exec(claimed.text)?.[1],
      status: 'ready',
      summary: '照说明做完了',
      fields: { code: wrong ? 'wrong1' : secret, denied: 'not_found' },
    })
    say(`bot：练习任务${sent.isError ? '没交上' : wrong ? '交了（故意填错暗号）' : '交了'}`)
  }

  type Asked = { code: string; client_id: string; verifier: string }
  const asked = new Map<string, Asked>()
  /** 最近一次换到的令牌，重跑之后再做一遍用。 */
  let last: { token: string; code: string } | null = null
  const back = `${base}/walk/callback`
  const connected = async (token: string, code: string, wrong: boolean) => {
    last = { token, code }
    say('bot：连上了')
    await practise(token, code, wrong)
  }

  const bot = async (req: Request, path: string): Promise<Response> => {
    const url = new URL(req.url)
    const form =
      req.method === 'POST' ? new URLSearchParams(await req.text()) : new URLSearchParams()
    const code = /\/v1\/mcp\/([a-z0-9]{10})/.exec(form.get('url') ?? '')?.[1] ?? ''
    if (path === '/walk/ask') {
      const client_id = await client.register('Demo Client', [back])
      const { verifier, challenge } = pkce()
      const state = crypto.randomUUID()
      asked.set(state, { code, client_id, verifier })
      const r = await client.http(
        client.authorizeQuery(code, client_id, challenge, { redirect_uri: back, state }),
      )
      return new Response(null, {
        status: 303,
        headers: { Location: r.headers.get('location') ?? '/walk' },
      })
    }
    if (path === '/walk/device') {
      const client_id = await client.register('Demo Client')
      const resource = client.urlOf(code)
      const r = await client.post('/oauth/device_authorization', { client_id, resource })
      const { device_code, user_code } = r.body
      void (async () => {
        for (let i = 0; i < 120; i++) {
          await Bun.sleep(5200)
          const t = await client.post('/oauth/token', {
            grant_type: DEVICE,
            device_code,
            client_id,
            resource,
          })
          if (t.status === 200) return connected(t.body.access_token, code, false)
          if (!['authorization_pending', 'slow_down'].includes(t.body.error))
            return say(`bot：核对码方式结束，${t.body.error}`)
        }
      })()
      return htmlPage('bot 给的核对码', `<p id="user-code">${user_code}</p>`)
    }
    if (path === '/walk/callback') {
      const a = asked.get(url.searchParams.get('state') ?? '')
      const grant = url.searchParams.get('code')
      if (!a || !grant)
        return htmlPage('bot：没有接上', `<p>${url.searchParams.get('error') ?? ''}</p>`)
      const t = await client.redeem({ ...a, id: '' }, grant, { redirect_uri: back })
      if (t.status !== 200) return htmlPage('bot：没有接上', `<p>${t.body.error}</p>`)
      const role = backend.service.address(a.code)?.role ?? ''
      const { credentials } = (await h.user(`/v1/roles/${role}`)).body.data
      // 第一次接上故意做错一步，好看没通过和重跑。
      await connected(t.body.access_token, a.code, credentials.length === 1)
      return htmlPage('bot：已经接上', `<p><a href="/ui/connect/${a.code}">回到 Raindown</a></p>`)
    }
    if (path === '/walk/again') {
      if (last) await practise(last.token, last.code, false)
      return htmlPage('bot：又做了一遍', '')
    }
    if (path.startsWith('/walk/notify')) {
      say(`bot：收到通知 ${req.method}`)
      return new Response('ok')
    }
    return htmlPage(
      '示例 bot',
      `<form method="post"><input name="url" size="60" aria-label="地址"><button formaction="/walk/ask">用网页登录</button><button formaction="/walk/device">用核对码</button></form>
<form method="post" action="/walk/again"><button>再做一遍练习任务</button></form><pre id="said">${said.join('\n')}</pre>`,
    )
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    idleTimeout: 60,
    fetch: async (req) => {
      const url = new URL(req.url)
      if (url.pathname.startsWith('/walk')) return bot(req, url.pathname)
      const headers = new Headers(req.headers)
      // 换成演示环境的会话和来源；别的网站来的不改，照样会被拒。
      headers.set('Cookie', session)
      headers.delete('Host')
      if (headers.get('origin') === base) headers.set('Origin', h.hub.url)
      if (/\/approve$/.test(url.pathname)) await Bun.sleep(APPROVE_DELAY)
      const body = req.method === 'POST' ? await req.arrayBuffer() : undefined
      const res = await fetch(`${h.hub.url}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        redirect: 'manual',
        ...(body && body.byteLength > 0 ? { body } : {}),
      })
      const out = new Headers(res.headers)
      for (const k of ['Set-Cookie', 'Content-Encoding', 'Content-Length']) out.delete(k)
      return new Response(res.body, { status: res.status, headers: out })
    },
  })
  return {
    base,
    home: join(h.home),
    async stop() {
      await server.stop(true)
      for (const x of hubs) await x.hub.stop()
      cleanRoots(roots)
    },
  }
}
