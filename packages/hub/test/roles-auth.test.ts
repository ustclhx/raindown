import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ENDPOINTS,
  fillPath,
  HEADERS,
  ok,
  type Principal,
  ROLE_CLIENT_PROTOCOL,
  raindownPaths,
} from '@raindown/core'
import { Hono } from 'hono'
import { createHubApp, openTokenStore, type RunningHub, runHub } from '../src/index.ts'
import { asMiddleware, endpointIndex, roleRouteDecision } from '../src/server/auth.ts'
import {
  cleanRoots,
  credId,
  principalPath,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * 角色凭据的认证与默认拒绝（add-role-claims 2.5、2.6；hub-daemon "Token 认证"、role-identity
 * "角色身份不能被声明""角色的改动立即生效"、role-visibility "角色凭据默认拒绝"的中间件部分）。
 * 角色记录由夹具直接写进登记表（签发入口在 9B）。
 */

const roots: string[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  cleanRoots(roots)
})

interface Reply {
  status: number
  body: { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } }
  text: string
}

/** 起一个真实中枢：角色 helper（human）与 bot（automated）各一份有效凭据。 */
async function start(o: { records?: Record<string, unknown>[] } = {}) {
  const home = await roleHome(roots)
  writePrincipal(home, 'helper', { workspaces: ['ws/demo', 'ws/demo-other'] })
  writePrincipal(home, 'bot', { name: '自动评审', kind: 'automated' })
  writeRegistry(
    home,
    o.records ?? [roleRecord(1, 'helper', 'human'), roleRecord(2, 'bot', 'automated')],
  )
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const url = hub.url
  const call = async (
    path: string,
    opts: {
      token?: string | null
      actor?: string
      expect?: string
      /** 随预期角色一起带的约定版本；缺省同我们自己的客户端，`null` 不带。 */
      protocol?: string | null
      method?: string
      body?: unknown
    } = {},
  ): Promise<Reply> => {
    const token = opts.token === undefined ? userToken : opts.token
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST')
    const res = await fetch(`${url}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(opts.actor === undefined ? {} : { 'X-Raindown-Actor': opts.actor }),
        ...(opts.expect === undefined ? {} : { 'X-Raindown-Expect-Role': opts.expect }),
        ...((opts.expect === undefined && opts.protocol === undefined) || opts.protocol === null
          ? {}
          : { [HEADERS.roleProtocol]: opts.protocol ?? ROLE_CLIENT_PROTOCOL }),
        'Content-Type': 'application/json',
      },
      ...(method === 'POST' ? { body: JSON.stringify(opts.body ?? {}) } : {}),
    })
    const text = await res.text()
    let body: Reply['body'] = { ok: false }
    try {
      body = JSON.parse(text)
    } catch {
      // 网页或事件流
    }
    return { status: res.status, body, text }
  }
  const seq = async () =>
    ((await call('/v1/health', { token: null })).body.data as { ledger_seq: number }).ledger_seq
  const newTask = async (ws = 'ws/demo') => {
    const r = await call('/v1/delivery-tasks', { body: { goal: '整理周报', workspace: ws } })
    expect(r.status).toBe(201)
    return (r.body.data as { task: { id: string } }).task.id
  }
  return { home, call, seq, newTask, userToken }
}

const helper = roleSecret(1)
const bot = roleSecret(2)
const code = (r: Reply) => [r.status, r.body.error?.code]

describe('中枢升级后还连着的旧会话（add-bot-connect）', () => {
  const OUTDATED = 'Raindown 已经升级，这个会话连的还是旧程序。请重开这个会话再做一次；任务没有动过'

  test('带预期角色、没带约定版本或版本不对：读和写都在处理之前拒绝，说清楚要重开，账本不变', async () => {
    const { call, seq, newTask } = await start()
    const id = await newTask()
    const claimed = await call(`/v1/tasks/${id}/claim`, { token: bot, expect: 'bot', body: {} })
    const claimId = (claimed.body.data as { claim: { claim_id: string } }).claim.claim_id
    await newTask()
    const before = await seq()
    const requests: [string, unknown?][] = [
      ['/v1/tasks'],
      [`/v1/tasks/${id}`],
      ['/v1/kb/search', { query: '周报' }],
      ['/v1/tasks/claim-next', {}],
      [`/v1/tasks/${id}/claim`, {}],
      [
        `/v1/tasks/${id}/report`,
        { claim_id: claimId, status: 'failed', summary: '做不了', reason: '缺权限' },
      ],
    ]
    // 上一版的本机连接：升级后头一个会遇到的就是它。
    const previous = String(Number(ROLE_CLIENT_PROTOCOL) - 1)
    for (const protocol of [null, '1', '', previous]) {
      for (const [path, body] of requests) {
        const r = await call(path, { token: bot, expect: 'bot', protocol, body })
        expect([path, r.status, r.body]).toEqual([
          path,
          409,
          {
            ok: false,
            error: {
              kind: 'failure',
              code: 'client_outdated',
              message: OUTDATED,
              retryable: false,
            },
          },
        ] as never)
      }
    }
    expect(await seq()).toBe(before)
  })

  test('不带预期角色的直接调用不看版本；凭据不属于这个角色时仍先说角色不对', async () => {
    const { call, newTask } = await start()
    const id = await newTask()
    expect((await call('/v1/tasks', { token: bot })).status).toBe(200)
    expect((await call('/v1/tasks', { token: bot, protocol: '1' })).status).toBe(200)
    expect((await call(`/v1/tasks/${id}/claim`, { token: bot, body: {} })).status).toBe(200)
    expect(
      (await call('/v1/tasks', { token: bot, expect: 'helper', protocol: null })).body.error?.code,
    ).toBe('role_mismatch')
  })
})

describe('角色凭据认证（D4）', () => {
  test('路径里的百分号编码写坏了：角色凭据得到明确的拒绝，不写事件', async () => {
    const { call, seq } = await start()
    const before = await seq()
    for (const [method, path] of [
      ['GET', '/v1/tasks/%'],
      ['POST', '/v1/tasks/%E0%A4%A/report'],
    ] as const) {
      const r = await call(path, { method, token: helper })
      expect([path, ...code(r)]).toEqual([path, 404, 'not_found'])
    }
    expect(await seq()).toBe(before)
  })

  test('会话绑定：显式映射成公开字段，不带负责人等内部字段', async () => {
    const { call } = await start()
    const r = await call('/v1/binding', { token: helper })
    expect(r.status).toBe(200)
    expect(r.body.data).toEqual({
      kind: 'role',
      role: {
        id: 'helper',
        name: '写作助手',
        kind: 'human',
        workspaces: ['ws/demo', 'ws/demo-other'],
        can: [],
        reads_external: false,
        claim_minutes: 120,
      },
      credential: { id: credId(1), delegate: true },
    })
    const b = await call('/v1/binding', { token: bot })
    expect(b.body.data).toMatchObject({
      kind: 'role',
      role: { id: 'bot', kind: 'automated' },
      credential: { id: credId(2), delegate: false },
    })
    // 其他绑定照旧。
    expect((await call('/v1/binding')).body.data).toEqual({ kind: 'user' })
  })

  test('角色凭据冒充本人或别的身份：403 actor_mismatch，不产生事件；声明自己的身份可以', async () => {
    const { call, seq } = await start()
    const before = await seq()
    for (const actor of ['user', 'role:bot', 'claude', 'ROLE:helper']) {
      expect(code(await call('/v1/tasks', { token: helper, actor }))).toEqual([
        403,
        'actor_mismatch',
      ])
    }
    expect((await call('/v1/binding', { token: helper, actor: 'role:helper' })).status).toBe(200)
    expect(await seq()).toBe(before)
  })

  test('预期角色头：属于别的角色 403 role_mismatch；普通凭据带它也是 role_mismatch', async () => {
    const { call, userToken } = await start()
    expect((await call('/v1/binding', { token: helper, expect: 'helper' })).status).toBe(200)
    expect(code(await call('/v1/binding', { token: helper, expect: 'bot' }))).toEqual([
      403,
      'role_mismatch',
    ])
    expect(code(await call('/v1/binding', { token: userToken, expect: 'helper' }))).toEqual([
      403,
      'role_mismatch',
    ])
    // 身份头先于预期角色头。
    expect(
      code(await call('/v1/binding', { token: helper, actor: 'user', expect: 'bot' })),
    ).toEqual([403, 'actor_mismatch'])
  })

  test('角色文件现读：删掉、手改出错、改类别都 403 role_unavailable；改回、移回后同一份凭据恢复', async () => {
    const { call, home } = await start()
    const path = principalPath(home, 'helper')
    const original = readFileSync(path, 'utf8')
    const unavailable = async () => {
      const r = await call('/v1/binding', { token: helper })
      expect(code(r)).toEqual([403, 'role_unavailable'])
      expect(r.body.error?.message).toBe('这个角色已被删除或配置有误，请使用者在角色页检查')
      expect(r.text).not.toContain('surprise')
    }
    writeFileSync(path, `${original}surprise: 1\n`)
    await unavailable()
    writeFileSync(path, original.replace('kind: human', 'kind: automated'))
    await unavailable()
    writeFileSync(path, original)
    expect((await call('/v1/binding', { token: helper })).status).toBe(200)
    renameSync(path, join(home, 'helper.yaml'))
    await unavailable()
    renameSync(join(home, 'helper.yaml'), path)
    expect((await call('/v1/binding', { token: helper })).status).toBe(200)
    // 收回项目、项目登记被删：下一次调用按当前文件。
    rmSync(join(home, 'config', 'workspaces', 'demo-other.yaml'))
    await unavailable()
  })

  test('从角色文件里收回一个项目：下一次绑定立即反映新列表；加回后恢复', async () => {
    const { call, home } = await start()
    const workspaces = async () =>
      (
        (await call('/v1/binding', { token: helper })).body.data as {
          role: { workspaces: string[] }
        }
      ).role.workspaces
    expect(await workspaces()).toEqual(['ws/demo', 'ws/demo-other'])
    writePrincipal(home, 'helper', { workspaces: ['ws/demo'] })
    expect(await workspaces()).toEqual(['ws/demo'])
    writePrincipal(home, 'helper', { workspaces: ['ws/demo', 'ws/demo-other'] })
    expect(await workspaces()).toEqual(['ws/demo', 'ws/demo-other'])
  })

  test('撤销过的记录与不认识的值：401；不带令牌 401', async () => {
    const { call } = await start({
      records: [roleRecord(1, 'helper', 'human', { revoked: true })],
    })
    expect(code(await call('/v1/binding', { token: helper }))).toEqual([401, 'unauthorized'])
    expect(code(await call('/v1/binding', { token: roleSecret(9) }))).toEqual([401, 'unauthorized'])
    expect(code(await call('/v1/tasks', { token: null }))).toEqual([401, 'unauthorized'])
  })
})

/** 接口路径里的参数一律填一个合法样子的值。 */
const pathOf = (path: string) =>
  fillPath(
    path,
    Object.fromEntries([...path.matchAll(/:(\w+)/g)].map((m) => [m[1] as string, 'x-1'])),
  )

describe('角色凭据默认拒绝（D4）', () => {
  test('声明为 deny 的每个接口：带不合法的请求体也是 403 forbidden（不进入业务处理），账本最大序号不变', async () => {
    const { call, seq } = await start()
    const before = await seq()
    const denied = Object.entries(ENDPOINTS).filter(
      ([name, def]) => def.role === 'deny' && name !== 'health',
    )
    expect(denied.length).toBeGreaterThan(40)
    for (const [name, def] of denied) {
      const r = await call(pathOf(def.path), { token: helper, method: def.method, body: '{' })
      expect([name, ...code(r)]).toEqual([name, 403, 'forbidden'])
      expect(r.body.error?.message).toBe('角色凭据不能调用这个接口')
    }
    expect(await seq()).toBe(before)
  })

  test('没有挂载的路径：角色 403 forbidden，本人仍是 404；健康检查公开；网页不认角色凭据', async () => {
    const { call } = await start()
    expect(code(await call('/v1/nope', { token: helper }))).toEqual([403, 'forbidden'])
    expect(code(await call('/v1/nope'))).toEqual([404, 'not_found'])
    expect((await call('/v1/health', { token: helper })).status).toBe(200)
    const page = await call('/ui/board', { token: helper })
    expect(page.status).toBe(401)
    expect(page.text).not.toContain('整理周报')
  })

  test('七个按范围放行的接口：角色只读到可见范围；看不到的编号与不存在的编号响应相同；看得到的能领取', async () => {
    // 第 2 节这里断言"可见范围接通之前一律 403"；第 4 节接上真实过滤后改为断言过滤后的结果（add-role-claims 4.1）。
    const { call, seq, newTask } = await start()
    const mine = await newTask()
    const hidden = await newTask('ws/demo-other')
    const ghost = 't-ffffffffffff'
    const before = await seq()
    // 列表：bot 只有 ws/demo，只列出那一张。
    const list = await call('/v1/tasks', { token: bot })
    expect(list.status).toBe(200)
    expect((list.body.data as { tasks: { id: string }[] }).tasks.map((t) => t.id)).toEqual([mine])
    expect(list.text).not.toContain(hidden)
    // 详情：看得到的 200；看不到的与不存在的除编号外逐字节相同（404 not_found）。
    expect((await call(`/v1/tasks/${mine}`, { token: bot })).status).toBe(200)
    const same = (a: Reply, aId: string, b: Reply, bId: string) =>
      expect([a.status, a.text.replaceAll(aId, 'ID')]).toEqual([
        b.status,
        b.text.replaceAll(bId, 'ID'),
      ])
    const reqs = (task: string) =>
      [
        ['GET', `/v1/tasks/${task}`, undefined],
        ['POST', `/v1/tasks/${task}/claim`, {}],
        ['POST', `/v1/tasks/${task}/report`, { status: 'ready' }],
      ] as const
    for (const [i, [method, path, body]] of reqs(hidden).entries()) {
      const seen = await call(path, { token: bot, method, body })
      const [, ghostPath] = reqs(ghost)[i] ?? []
      const missing = await call(ghostPath as string, { token: bot, method, body })
      expect([path, ...code(seen)]).toEqual([path, 404, 'not_found'])
      same(seen, hidden, missing, ghost)
      expect(seen.text).not.toContain('整理周报')
    }
    // 领取与上报：第 5 节放行看得到的任务——领取成功（账本加一条领取）；上报缺领取编号是用法错误，不写入。
    const claimed = await call(`/v1/tasks/${mine}/claim`, { token: bot, body: {} })
    expect(claimed.status).toBe(200)
    expect(claimed.body.data?.claim).toMatchObject({ mine: true })
    expect(
      code(await call(`/v1/tasks/${mine}/report`, { token: bot, body: { status: 'ready' } })),
    ).toEqual([400, 'invalid_arguments'])
    // 建任务：没有建任务能力的角色 403。
    expect(
      code(
        await call('/v1/delivery-tasks', { token: bot, body: { goal: 'x', workspace: 'ws/demo' } }),
      ),
    ).toEqual([403, 'forbidden'])
    // 只有看得到的那次领取写了账本；看不到、不存在的请求和其余写都没有。
    expect(await seq()).toBe(before + 1)
    // 知识：检索放行，搜不到的记一条（add-knowledge-evolution D2）；读不存在与读不到的条目都是 404 not_found。
    expect((await call('/v1/kb/search', { token: bot, body: { query: '周报' } })).status).toBe(200)
    expect(await seq()).toBe(before + 2)
    expect(code(await call('/v1/kb/get', { token: bot, body: { id: 'x' } }))).toEqual([
      404,
      'not_found',
    ])
    for (const def of [ENDPOINTS['tasks-list'], ENDPOINTS['tasks-show']]) {
      expect(def.role).toBe('scoped')
    }
    // 读不到的条目不写账本。
    expect(await seq()).toBe(before + 2)
    // 本人照常。
    expect((await call(`/v1/tasks/${hidden}`)).status).toBe(200)
  })

  test('请求写法变体：末尾斜杠、大小写、路径编码、HEAD、OPTIONS、网页与静态资源都读不到看不到的任务和知识', async () => {
    const { call, newTask, seq } = await start()
    // 任务建在 bot 看不到的项目里；第 4 节之后能进处理器的写法拿到的也只是过滤后的结果。
    const id = await newTask('ws/demo-other')
    const before = await seq()
    const encoded = `/v1/tasks/${encodeURIComponent(id).replace(/t/, '%74')}`
    const variants: [string, string, unknown?][] = [
      ['GET', '/v1/tasks/'],
      ['GET', '/V1/TASKS'],
      ['GET', '/v1/Tasks'],
      ['GET', '/v1/%74asks'],
      ['GET', `/v1/tasks/${id}/`],
      ['GET', encoded],
      ['GET', `/v1/tasks/${id.toUpperCase()}`],
      ['GET', '/v1//tasks'],
      ['HEAD', '/v1/tasks'],
      ['HEAD', `/v1/tasks/${id}`],
      ['OPTIONS', '/v1/tasks'],
      ['OPTIONS', `/v1/tasks/${id}`],
      ['POST', '/v1/kb/search/', { query: '周报' }],
      ['POST', '/v1/KB/search', { query: '周报' }],
      ['POST', `/v1/tasks/${id}/claim/`, {}],
      ['GET', '/ui/board'],
      ['GET', `/ui/tasks/${id}`],
      ['GET', '/ui/items'],
      ['GET', '/ui/static/app.js'],
      ['GET', '/ui/static/app.css'],
    ]
    const results: Record<string, number> = {}
    for (const [method, path, body] of variants) {
      const r = await call(path, { token: bot, method, ...(body ? { body } : {}) })
      const key = `${method} ${path}`
      results[key] = r.status
      // 看不到的任务按不存在回答，消息里只回显请求的编号（与不存在的编号相同）；此外不出现这张任务的任何内容。
      const rest = r.text.replace(`没有任务 ${id}`, '')
      expect([key, rest.includes('整理周报'), rest.includes(id)]).toEqual([key, false, false])
      // 200 只有公开的静态资源与过滤后的任务列表（列表里没有看不到的那张，上一行已断言）。
    }
    expect(await seq()).toBe(before)
    // HEAD 按 GET 的处理器执行，过滤在处理器里：列表 200（过滤后），看不到的详情与不存在相同（404）。
    expect(results['HEAD /v1/tasks']).toBe(200)
    expect(results[`HEAD /v1/tasks/${id}`]).toBe(404)
    const viaEncoded = await call('/v1/%74asks', { token: bot })
    expect((viaEncoded.body.data as { tasks: unknown[] }).tasks).toEqual([])
    // 使用者令牌同样的请求：与角色领取之前的行为一致。
    const user: Record<string, number> = {}
    for (const [method, path, body] of variants) {
      user[`${method} ${path}`] = (await call(path, { method, ...(body ? { body } : {}) })).status
    }
    const statuses = (role: number[], userSide: number[]) => ({ role, user: userSide })
    const keys = variants.map(([method, path]) => `${method} ${path}`)
    expect(
      statuses(
        keys.map((k) => results[k] as number),
        keys.map((k) => user[k] as number),
      ),
    ).toEqual(
      statuses(
        // 角色：大写的 /V1 不在 /v1 下，没有这个路由（404，不经认证、不读数据）；网页要网页会话（401）；
        // 静态资源公开；命中任务列表与详情模板的写法进处理器按可见范围过滤（列表 200 且不含看不到的任务，
        // 看不到的详情与大写编号都是 404，与不存在相同）；其余没有对应模板的写法在认证处 403。
        [
          403, 404, 403, 200, 403, 404, 404, 403, 200, 404, 403, 403, 403, 403, 403, 401, 401, 401,
          200, 200,
        ],
        // 使用者：路径编码按解码后的路由匹配、HEAD 按 GET 处理（200）；其他写法没有路由（404）。
        [
          404, 404, 404, 200, 404, 200, 404, 404, 200, 200, 404, 404, 404, 404, 404, 401, 401, 401,
          200, 200,
        ],
      ),
    )
  })

  test('使用者令牌：不声明身份是本人，声明 claude 是降级身份；声明 role:* 是 reserved_actor', async () => {
    const { call, newTask, seq } = await start()
    const id = await newTask()
    const before = await seq()
    expect(code(await call(`/v1/tasks/${id}/claim`, { actor: 'role:helper', body: {} }))).toEqual([
      403,
      'reserved_actor',
    ])
    expect(code(await call(`/v1/tasks/${id}/claim`, { actor: 'claude', body: {} }))).toEqual([
      403,
      'user_only',
    ])
    expect(await seq()).toBe(before)
  })
})

describe('请求到达时按实际命中的模板判定（真实挂载的应用，两种注册顺序）', () => {
  const testRoutes = (order: 'param-first' | 'static-first') => {
    const child = new Hono()
    const ok200 = (label: string) => (c: import('hono').Context) => c.text(label)
    const param = () => child.get('/v1/tasks/:id', ok200('detail'))
    const fixed = () => child.get('/v1/tasks/export', ok200('export'))
    if (order === 'param-first') {
      param()
      fixed()
    } else {
      fixed()
      param()
    }
    // 同一模板分层注册的处理器只算一次；不同参数名算两个模板。
    child.get('/v1/tasks/:id/events', ok200('events-a'))
    const layered = new Hono()
    layered.get('/v1/tasks/:id/events', ok200('events-b'))
    const renamed = new Hono()
    renamed.get('/v1/tasks/:task/report', ok200('renamed'))
    renamed.post('/v1/tasks/:id/report', ok200('report'))
    renamed.get('/v1/tasks/:id/report', ok200('report-get'))
    // 两参数路径（不在 ENDPOINTS 里）。
    renamed.get('/v1/roles/:id/trials/:run', ok200('trial'))
    return [
      { path: '/', app: child },
      { path: '/', app: layered },
      { path: '/', app: renamed },
    ]
  }

  for (const order of ['param-first', 'static-first'] as const) {
    test(`注册顺序 ${order}`, async () => {
      const home = await roleHome(roots)
      writeRegistry(home, [roleRecord(1, 'helper', 'human')])
      const opened = await openTokenStore(home)
      if (!opened.ok) throw new Error(opened.error.message)
      const principal: Principal = {
        id: 'helper',
        name: '写作助手',
        kind: 'human',
        owner: 'user',
        workspaces: ['ws/demo'],
        can: [],
        reads_external: false,
        claim_minutes: 120,
      }
      const app = createHubApp({
        token: 'user-token-fixture',
        tokens: opened.data,
        principals: async () => ok(principal),
        mount: testRoutes(order),
      })
      const get = async (path: string, token = helper) => {
        const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } })
        return { status: res.status, text: await res.text() }
      }
      // 正常详情：唯一命中 tasks-show（scoped），通过认证到达处理器。
      expect(await get('/v1/tasks/t-1')).toEqual({ status: 200, text: 'detail' })
      // 重叠的固定路径：两个模板同时命中，不借用 tasks-show 的权限。
      expect((await get('/v1/tasks/export')).status).toBe(403)
      expect(await get('/v1/tasks/export', 'user-token-fixture')).toMatchObject({ status: 200 })
      // 未知路径：只有中间件。
      expect((await get('/v1/unknown/thing')).status).toBe(403)
      // 同一模板分层注册：一个模板，但不在 ENDPOINTS 里，拒绝。
      expect((await get('/v1/tasks/t-1/events')).status).toBe(403)
      // 参数名不同的两个模板同时命中：拒绝（不能把参数名统一后算成一个）。
      expect((await get('/v1/tasks/t-1/report')).status).toBe(403)
      // 两参数路径：没有登记，拒绝；本人照常。
      expect((await get('/v1/roles/helper/trials/r-1')).status).toBe(403)
      expect(await get('/v1/roles/helper/trials/r-1', 'user-token-fixture')).toEqual({
        status: 200,
        text: 'trial',
      })
      // 公开健康检查与网页例外（网页不走 /v1 鉴权，也不认 Bearer）。
      expect((await get('/v1/health')).status).toBe(200)
      await opened.data.close()
    })

    test(`判定函数：同一模板去重、两参数且需要 URL 编码的放行（${order}）`, async () => {
      const decisions: (string | null)[] = []
      const index = endpointIndex({
        detail: { method: 'GET', path: '/v1/tasks/:id', role: 'scoped' },
        pair: { method: 'GET', path: '/v1/x/:a/y/:b', role: 'scoped' },
        hidden: { method: 'GET', path: '/v1/tasks/export', role: 'scoped' },
        denied: { method: 'GET', path: '/v1/d/:id', role: 'deny' },
      })
      const app = new Hono()
      app.use(
        '/v1/*',
        asMiddleware(async (c, next) => {
          decisions.push(roleRouteDecision(c, index))
          await next()
        }),
      )
      const params: string[] = []
      const routes = [
        () => app.get('/v1/tasks/:id', (c) => c.text('1')),
        () => app.get('/v1/tasks/export', (c) => c.text('2')),
      ]
      if (order === 'static-first') routes.reverse()
      for (const r of routes) r()
      app.get('/v1/tasks/:id', (c) => c.text('again'))
      app.get('/v1/x/:a/y/:b', (c) => {
        params.push(c.req.param('a'), c.req.param('b'))
        return c.text('pair')
      })
      app.get('/v1/d/:id', (c) => c.text('d'))
      for (const path of [
        '/v1/tasks/t-1',
        '/v1/tasks/export',
        `/v1/x/${encodeURIComponent('a/b c')}/y/${encodeURIComponent('中文')}`,
        '/v1/d/1',
        '/v1/none',
      ]) {
        await app.request(path)
      }
      expect(decisions).toEqual(['detail', null, 'pair', null, null])
      expect(params).toEqual(['a/b c', '中文'])
    })
  }
})
