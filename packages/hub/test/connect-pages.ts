import { fail } from '@raindown/core'
import type { ConnectService, LoginView } from '../src/connect/types.ts'
import type { FillOptions } from './browser-form.ts'
import { CONNECT_FAKE, createConnectFake } from './connect-fake.ts'
import { WS } from './delivery-fixtures.ts'
import { credId } from './roles-fixtures.ts'
import { type UiEnv, unescapeHtml } from './ui-fixtures.ts'
import type { PageWorld, UiPage } from './ui-pages.ts'

/**
 * 接入 bot 的演示内容（add-bot-connect 第 6 块）：`connect-fake.ts` 的现成数据，配上演示环境里真的角色、凭据和试单，
 * 这样角色页、试一试的结果和它对得上。页面测试和走查脚本共用。
 */

const role = (name: string) => ({
  name,
  kind: 'automated' as const,
  workspaces: [WS],
  claim_minutes: 60,
})
const { codes, requests, user_codes, roles } = CONNECT_FAKE

/** 每个现成的登录用哪一份真的凭据；`MANUAL` 是手动签发的那份。 */
const CREDS = {
  [codes.connected]: 41,
  [codes.connected_second]: 42,
  [codes.relogin]: 44,
  [codes.switching_old]: 45,
  [codes.reused]: 46,
  [codes.login_expired]: 47,
} as const
const MANUAL = 43
/** 专门用来断开的角色：断开之后别的页面照常看得到自己的连接。 */
const LEAVING = 'dd'

export const CONNECT_ROLES = {
  [roles.connected]: { file: { ...role('设计师'), can: ['task_create'] }, creds: [41, 42, MANUAL] },
  [roles.relogin]: { file: role('审稿人'), creds: [44] },
  [roles.switching]: { file: role('翻译'), creds: [45] },
  [roles.ended]: { file: role('排版'), creds: [46, 47] },
  [LEAVING]: { file: role('校对'), creds: [48] },
  // 填好了通知地址、请求头和正文的。
  ee: {
    file: {
      ...role('通知示例'),
      wake: {
        url: 'https://hooks.example.test/wake',
        authorization: 'secret://bots/demo-key',
        headers: { 'X-Demo-Event': 'task', 'X-Demo-Key': 'secret://bots/demo-header' },
        body: '{"msg_type":"text","content":"{{text}}"}',
        pickup_minutes: 15,
      },
    },
    creds: [49],
  },
}

export function demoConnect(now: number) {
  const fake = createConnectFake({ now, roles: [...Object.values(roles), LEAVING] })
  /** 专用地址 → 真的试单编号；没做过的为 null。 */
  const trials = new Map<string, string>()
  let env: UiEnv | null = null
  const real = (l: LoginView): LoginView => {
    const n = (CREDS as Record<string, number>)[l.code]
    return n === undefined
      ? l
      : { ...l, credential_id: credId(n), trial_run_id: trials.get(l.code) ?? null }
  }
  const service: ConnectService = {
    ...fake.service,
    logins: (id) => fake.service.logins(id).map(real),
    async disconnectAll(id) {
      const r = await fake.service.disconnectAll(id)
      if (!r.ok) return r
      const ids =
        (CONNECT_ROLES as Record<string, { creds: number[] }>)[id]?.creds.map(credId) ?? []
      if (r.data.revoked.length === 0) return r
      await env?.tokens?.exclusive((tx) => tx.revoke(ids))
      return { ...r, data: { ...r.data, revoked: ids } }
    },
  }
  /** 环境起好之后做几轮试单：一个通过、一个做到一半、一个没通过。 */
  const ready = async (u: UiEnv) => {
    env = u
    trials.set(codes.connected, await runTrial(u, roles.connected, 41, 'pass'))
    trials.set(codes.connected_second, await runTrial(u, roles.connected, 42, 'half'))
    trials.set(codes.relogin, await runTrial(u, roles.relogin, 44, 'fail'))
  }
  return { fake, service, trials, ready }
}

/** 开一轮试单并用第 `n` 份凭据做：全做对、只领到为止、暗号填错。返回试单编号。 */
export async function runTrial(
  u: UiEnv,
  id: string,
  n: number,
  how: 'pass' | 'half' | 'fail',
): Promise<string> {
  const started = await u.trials?.start(id)
  if (!started?.ok) throw new Error('演示环境没有开出试单')
  const { run_id: run, main_task_id: main } = started.data
  const claim = await u.roleCall(n, 'POST', `/v1/tasks/${main}/claim`, {})
  if (claim.status !== 200) throw new Error(`没有领到试单：${claim.text}`)
  if (how === 'half') return run
  await u.roleCall(n, 'GET', `/v1/tasks/${main}`)
  const contract = u.store.getTask(main)?.contract as { goal: string; context?: string[] }
  const decoy = /t-\d{8}-\d{6}-[0-9a-f]{6}/.exec(contract.goal)?.[0] ?? ''
  await u.roleCall(n, 'GET', `/v1/tasks/${decoy}`)
  const code = /暗号：(\S+)/.exec(contract.context?.join('\n') ?? '')?.[1] ?? ''
  const sent = await u.roleCall(n, 'POST', `/v1/tasks/${main}/report`, {
    claim_id: claim.body.data.claim.claim_id,
    status: 'ready',
    summary: '试单完成',
    fields: { code: how === 'pass' ? code : 'wrong-code', denied: 'not_found' },
  })
  if (sent.status !== 200) throw new Error(`没有交上试单：${sent.text}`)
  return run
}

/** 走查时把页面留下来单独打开：去掉自动跳转，不然会离开这一页。 */
const still = (html: string) => html.replace(/<meta http-equiv="refresh"[^>]*>/gi, '')

const get =
  (path: string): UiPage['open'] =>
  async (w) => {
    const { status, html } = await w.u.get(path)
    return { status, html, url: path }
  }
const post =
  (path: string, fields: Record<string, string> = {}, o: FillOptions = {}) =>
  async (w: PageWorld) => {
    const { status, html } = await w.u.post(path, fields, o)
    return { status, html: still(html), url: null }
  }
/** 先输对核对码，这份申请才归这次登录。 */
const enter = (w: PageWorld) =>
  w.u.post('/ui/connect/code', { user_code: user_codes.waiting.toLowerCase() })

const REQUEST = '/ui/connect/requests'
const HEADER = '/ui/connect/header'
type Row = [name: string, route: string | null, open: UiPage['open']]

export const CONNECT_PAGES: Row[] = [
  ['connect', 'GET /ui/connect', get('/ui/connect')],
  [
    'connect-create-rejected',
    'POST /ui/connect',
    post('/ui/connect', { role: 'nope' }, { handmade: true }),
  ],
  ['connect-waiting', 'GET /ui/connect/:code', get(`/ui/connect/${codes.waiting}`)],
  ['connect-switching', 'GET /ui/connect/:code', get(`/ui/connect/${codes.switching}`)],
  ['connect-closed', 'GET /ui/connect/:code', get(`/ui/connect/${codes.expired}`)],
  ['connect-passed', 'GET /ui/connect/:code', get(`/ui/connect/${codes.connected}`)],
  ['connect-trying', 'GET /ui/connect/:code', get(`/ui/connect/${codes.connected_second}`)],
  ['connect-not-passed', 'GET /ui/connect/:code', get(`/ui/connect/${codes.relogin}`)],
  ['connect-no-result', 'GET /ui/connect/:code', get(`/ui/connect/${codes.switching_old}`)],
  ['connect-reused', 'GET /ui/connect/:code', get(`/ui/connect/${codes.reused}`)],
  ['connect-login-expired', 'GET /ui/connect/:code', get(`/ui/connect/${codes.login_expired}`)],
  ['connect-missing', 'GET /ui/connect/:code', get('/ui/connect/nope')],
  ['connect-code', 'GET /ui/connect/code', get('/ui/connect/code')],
  [
    'connect-code-rejected',
    'POST /ui/connect/code',
    post('/ui/connect/code', { user_code: 'ZZZ-ZZZ' }),
  ],
  ['connect-header', 'GET /ui/connect/header', get(HEADER)],
  ['connect-header-existing', 'GET /ui/connect/header', get(`${HEADER}?role=${roles.switching}`)],
  ['connect-header-missing', 'GET /ui/connect/header', get(`${HEADER}?role=nope`)],
  [
    'connect-header-rejected',
    'POST /ui/connect/header',
    async (w) => {
      await w.u.get(HEADER)
      return post(HEADER, { name: '' })(w)
    },
  ],
  ['connect-request', 'GET /ui/connect/requests/:id', get(`${REQUEST}/${requests.browser}`)],
  [
    'connect-request-verified',
    'GET /ui/connect/requests/:id',
    get(`${REQUEST}/${requests.verified}`),
  ],
  [
    'connect-request-code',
    'GET /ui/connect/requests/:id',
    async (w) => {
      await enter(w)
      return get(`${REQUEST}/${requests.code_waiting}`)(w)
    },
  ],
  [
    'connect-request-relogin',
    'GET /ui/connect/requests/:id',
    get(`${REQUEST}/${requests.relogin}`),
  ],
  [
    'connect-request-switching',
    'GET /ui/connect/requests/:id',
    get(`${REQUEST}/${requests.switching}`),
  ],
  ['connect-request-missing', 'GET /ui/connect/requests/:id', get(`${REQUEST}/${requests.denied}`)],
  [
    'connect-approve-rejected',
    'POST /ui/connect/requests/:id/approve',
    post(`${REQUEST}/${requests.browser}/approve`, { kind: 'new', name: '' }),
  ],
]

/** 另起一段话，由一个网站上的 bot 来申请；不动现成的数据，走查时别的页面照旧。 */
const asked = async (w: PageWorld, id: string, role?: string) => {
  const made = await w.connect.service.createAddress(role === undefined ? {} : { role })
  if (!made.ok) throw new Error('没有生成地址')
  const { code } = made.data
  const from = w.connect.fake.client.ask(code, {
    id,
    return_to: { host: 'client.example', local: false },
  })
  return { code, from }
}

/** 批准、拒绝、断开之后的几页。 */
export const CONNECT_DONE_PAGES: Row[] = [
  [
    'connect-header-values',
    'POST /ui/connect/header',
    async (w) => {
      await w.u.get(HEADER)
      return post(HEADER, { name: '小助手', workspaces: WS })(w)
    },
  ],
  [
    'connect-header-repeated',
    'POST /ui/connect/header',
    async (w) => {
      const _once = w.u.hidden((await w.u.get(HEADER)).html, '_once')
      const same = { _once, name: '小助手二号', workspaces: WS }
      await w.u.post(HEADER, same)
      return post(HEADER, same, { handmade: true })(w)
    },
  ],
  [
    'connect-header-failed',
    'POST /ui/connect/header',
    async (w) => {
      const { principals } = w.u
      if (!principals) throw new Error('演示环境没有角色服务')
      const { issueCredential } = principals
      principals.issueCredential = async () =>
        fail('failure', 'credential_not_issued', '凭据未签发：没能写进登记表')
      try {
        await w.u.get(HEADER)
        const shown = await post(HEADER, { name: '小助手三号', workspaces: WS })(w)
        // 没签成照实回 500；这里登记的是它的样子。
        if (shown.status !== 500) throw new Error('没有走到签发失败')
        return { ...shown, status: 200 }
      } finally {
        principals.issueCredential = issueCredential
      }
    },
  ],
  // 试一试没开成：三样照给，这一页就能补开。
  [
    'connect-header-no-trial',
    'POST /ui/connect/header',
    async (w) => {
      const { trials } = w.u
      if (!trials) throw new Error('演示环境没有试单服务')
      const { start } = trials
      trials.start = async () => fail('failure', 'internal_error', '没开成')
      try {
        await w.u.get(HEADER)
        return await post(HEADER, { name: '小助手四号', workspaces: WS })(w)
      } finally {
        trials.start = start
      }
    },
  ],
  // 两份填请求头接入的钥匙都没做通：各自写明，各自重跑。
  [
    'connect-header-role',
    'GET /ui/roles/:id',
    async (w) => {
      const at = `${HEADER}?role=${LEAVING}`
      for (let i = 0; i < 2; i++) {
        await w.u.get(at)
        await w.u.post(HEADER, { role: LEAVING })
      }
      return get(`/ui/roles/${LEAVING}?step=3`)(w)
    },
  ],
  [
    'connect-approved',
    'POST /ui/connect/requests/:id/approve',
    async (w) => {
      const { code } = await asked(w, 'req-approve')
      const shown = await post(`${REQUEST}/req-approve/approve`, {
        kind: 'new',
        name: '设计师二号',
        workspaces: WS,
      })(w)
      if (w.connect.service.address(code)?.state !== 'bound') throw new Error('没有批准成')
      return shown
    },
  ],
  [
    'connect-wait-login',
    'GET /ui/connect/:code',
    async (w) => {
      const { code } = await asked(w, 'req-wait', LEAVING)
      await w.u.post(`${REQUEST}/req-wait/approve`, { kind: 'existing' })
      return get(`/ui/connect/${code}`)(w)
    },
  ],
  [
    'connect-already-approved',
    'POST /ui/connect/requests/:id/approve',
    async (w) => {
      await asked(w, 'req-twice', LEAVING)
      await w.u.post(`${REQUEST}/req-twice/approve`, { kind: 'existing' })
      return post(`${REQUEST}/req-twice/approve`, { kind: 'existing' })(w)
    },
  ],
  [
    'connect-denied-late-rejected',
    'POST /ui/connect/requests/:id/deny',
    async (w) => {
      await asked(w, 'req-late', LEAVING)
      await w.u.post(`${REQUEST}/req-late/approve`, { kind: 'existing' })
      return post(`${REQUEST}/req-late/deny`)(w)
    },
  ],
  [
    'connect-disconnected',
    'GET /ui/connect/:code',
    async (w) => {
      const { code } = await asked(w, 'req-lost', LEAVING)
      await w.u.post(`${REQUEST}/req-lost/approve`, { kind: 'existing' })
      await w.connect.service.disconnectAll(LEAVING)
      return get(`/ui/connect/${code}`)(w)
    },
  ],
  [
    'connect-denied',
    'POST /ui/connect/requests/:id/deny',
    async (w) => {
      await asked(w, 'req-deny')
      return post(`${REQUEST}/req-deny/deny`)(w)
    },
  ],
  [
    'role-disconnect-rejected',
    'POST /ui/roles/:id/disconnect',
    post('/ui/roles/nope/disconnect', {}, { handmade: true }),
  ],
  [
    'role-disconnected',
    'GET /ui/roles/:id',
    async (w) => {
      const { from } = await asked(w, 'req-leave', LEAVING)
      const ok = await w.connect.service.approve('req-leave', { kind: 'existing' }, '')
      if (!ok.ok || ok.data.next.kind !== 'redirect') throw new Error('没有批准成')
      const key = new URL(ok.data.next.url).searchParams.get('code') ?? ''
      await w.connect.fake.client.finish(from, key)
      const done = await w.u.post(`/ui/roles/${LEAVING}/disconnect`)
      const { status, html } = await w.u.get(unescapeHtml(done.location ?? ''))
      return { status, html, url: null }
    },
  ],
]

/** 不套外壳的几页：没登录也能看，或者只是在站内再打开一次。 */
export const CONNECT_BARE_PAGES: Row[] = [
  ...(
    [
      'address-unavailable',
      'identity-unreachable',
      'identity-rejected',
      'return-address',
      'request-incomplete',
    ] as const
  ).map(
    (reason): Row => [
      `login-problem-${reason}`,
      'GET /ui/connect/problem/:reason',
      get(`/ui/connect/problem/${reason}`),
    ],
  ),
  ['login-problem-missing', 'GET /ui/connect/problem/:reason', get('/ui/connect/problem/nope')],
  [
    'login-again',
    'GET /ui/connect',
    async (w) => {
      const { status, html } = await w.u.get('/ui/connect', { cookie: null })
      return { status, html: still(html), url: null }
    },
  ],
]
