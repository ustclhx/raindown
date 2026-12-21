/**
 * 读取计数（add-bot-access 2.2、D2；role-onboarding "中枢不读客户端变量"的网络通道部分），由
 * `mcp-entry-reads.test.ts` 用 `bun test <本文件>` 在子进程里运行（替换 `node:fs` 的读取函数只影响这个进程）。
 * 不是测试文件名，不会被 bun test 收集。
 *
 * 计数的对象：凭据相关的环境变量（含客户端用的 `RAINDOWN_ROLE_TOKEN`）、凭据文件、任何 `config/hub.yaml`、
 * `state/hub.token`，以及新开的 SQLite 连接（账本、检索索引、其他）。网络入口的每次工具调用都要为 0；
 * 网络通道被拒（注入 403）时同样为 0，不改走本地。同一进程里的本机角色会话（不带通道）、另开一份临时账本作正向对照，能数到非零。
 */
import { expect, mock, test } from 'bun:test'
import * as realFs from 'node:fs'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import * as realFsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WATCHED_ENV = [
  'RAINDOWN_ROLE_TOKEN',
  'RAINDOWN_HUB_TOKEN_FILE',
  'RAINDOWN_HUB_TOKEN',
  'RAINDOWN_LEASE_TOKEN_FILE',
  'RAINDOWN_HUB_URL',
  'FLOW_ROLE_TOKEN',
  'FLOW_HUB_TOKEN_FILE',
  'FLOW_HUB_TOKEN',
  'FLOW_LEASE_TOKEN_FILE',
  'FLOW_HUB_URL',
]
const counts = { env: new Map<string, number>(), files: new Map<string, number>() }
let credFile = ''
const watchedPath = (p: unknown) => {
  const s = String(p instanceof URL ? p.pathname : p)
  if (credFile !== '' && s === credFile) return 'credential'
  if (s.endsWith(join('config', 'hub.yaml'))) return 'hub.yaml'
  if (s.endsWith(join('state', 'hub.token'))) return 'hub.token'
  return null
}
const hit = (p: unknown) => {
  const kind = watchedPath(p)
  if (kind) counts.files.set(kind, (counts.files.get(kind) ?? 0) + 1)
}
const wrap =
  // biome-ignore lint/suspicious/noExplicitAny: 包住任意签名的读取函数
    <F extends (...a: any[]) => any>(f: F) =>
    // biome-ignore lint/suspicious/noExplicitAny: 同上
    (...a: any[]) => {
      hit(a[0])
      return f(...a)
    }
mock.module('node:fs/promises', () => ({
  ...realFsp,
  readFile: wrap(realFsp.readFile),
  open: wrap(realFsp.open),
  default: { ...realFsp, readFile: wrap(realFsp.readFile), open: wrap(realFsp.open) },
}))
mock.module('node:fs', () => ({
  ...realFs,
  readFileSync: wrap(realFs.readFileSync),
  existsSync: wrap(realFs.existsSync),
  openSync: wrap(realFs.openSync),
  default: {
    ...realFs,
    readFileSync: wrap(realFs.readFileSync),
    existsSync: wrap(realFs.existsSync),
    openSync: wrap(realFs.openSync),
  },
}))
// 新开的 SQLite 连接（`openDatabase` 每次都现取 `bun:sqlite` 的 Database 来建）：按路径种类计数。
// 中枢启动时自己打开的账本在清计数之前，不算客户端另开。
const realSqlite = await import('bun:sqlite')
const opened = new Map<string, number>()
class CountingDatabase extends realSqlite.Database {
  // biome-ignore lint/suspicious/noExplicitAny: 原样转交构造参数
  constructor(...a: any[]) {
    const path = String(a[0] ?? '')
    const kind = path.endsWith('index.db')
      ? 'index.db'
      : path.includes('ledger')
        ? 'ledger'
        : 'other'
    opened.set(kind, (opened.get(kind) ?? 0) + 1)
    // biome-ignore lint/suspicious/noExplicitAny: 同上
    super(...(a as [any]))
  }
}
mock.module('bun:sqlite', () => ({
  ...realSqlite,
  Database: CountingDatabase,
  default: CountingDatabase,
}))
const env = process.env
process.env = new Proxy(env, {
  get(target, key) {
    if (typeof key === 'string' && WATCHED_ENV.includes(key)) {
      counts.env.set(key, (counts.env.get(key) ?? 0) + 1)
    }
    return Reflect.get(target, key)
  },
}) as NodeJS.ProcessEnv
const reset = () => {
  counts.env.clear()
  counts.files.clear()
  opened.clear()
}
const snapshot = () => ({
  env: Object.fromEntries([...counts.env].sort()),
  files: Object.fromEntries([...counts.files].sort()),
  db: Object.fromEntries([...opened].sort()),
})

test('网络入口与网络通道不读凭据文件、凭据环境变量与中枢配置；本机角色会话作正向对照', async () => {
  const { HubClient } = await import('@raindown/core')
  const { cleanRoots } = await import('../roles-fixtures.ts')
  const { AA, callMsg, roleSecret, startEntryHub, toolDoc } = await import(
    '../mcp-entry-fixtures.ts'
  )
  const roots: string[] = []
  const dir = mkdtempSync(join(tmpdir(), 'raindown-entry-reads-'))
  roots.push(dir)
  credFile = join(dir, 'aa.token')
  writeFileSync(credFile, `${roleSecret(AA)}\n`, { mode: 0o600 })
  // 环境里客户端用的变量、本机会话用的凭据文件变量都设好：网络入口读了任何一个都会被数到。
  env.RAINDOWN_ROLE_TOKEN = roleSecret(AA)
  env.RAINDOWN_HUB_TOKEN_FILE = credFile
  const h = await startEntryHub(roots)
  try {
    const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const id = created.body.data.task.id as string
    reset()
    const results: boolean[] = []
    const init = await h.rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'p', version: '0' },
      },
    })
    results.push(init.status === 200)
    results.push((await h.rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).status === 200)
    for (const [name, args] of [
      ['task_list', {}],
      ['task_show', { id }],
      ['task_claim', { id }],
      ['kb_search', { query: '周报' }],
      ['kb_get', { id: 'concepts/none' }],
    ] as const) {
      const r = toolDoc((await h.rpc(callMsg(name, args))).json())
      results.push(name === 'kb_get' ? r.body.error.code === 'not_found' : !r.isError)
    }
    expect(results).toEqual([true, true, true, true, true, true, true])
    expect(h.internal.length > 0).toBe(true)
    // 网络入口：一次也没读，也没有另开账本。检索索引的连接是中枢自己的知识检索接口开的（经 /v1 的正常业务），
    // 不是客户端改走本地；被拒时连它也不许有，见下一个测试。
    const net = snapshot()
    expect([
      net.env,
      net.files,
      net.db.ledger ?? 0,
      Object.keys(net.db).filter((k) => k !== 'index.db'),
    ]).toEqual([{}, {}, 0, []])

    // 正向对照：同一进程里的本机角色会话（不带通道）读凭据文件变量、凭据文件和中枢配置；也不读 RAINDOWN_ROLE_TOKEN。
    const clientHome = join(dir, 'client')
    mkdirSync(join(clientHome, 'config'), { recursive: true })
    writeFileSync(join(clientHome, 'config', 'hub.yaml'), `port: ${h.hub.port}\n`)
    reset()
    const local = await new HubClient({
      home: clientHome,
      actor: 'role:aa',
      binding: { kind: 'role', role: 'aa' },
    }).listRoleTasks()
    expect(local.ok ? 'ok' : local.error.code).toBe('ok')
    const seen = snapshot()
    expect([
      (seen.env.RAINDOWN_HUB_TOKEN_FILE ?? 0) > 0,
      (seen.files.credential ?? 0) > 0,
      (seen.files['hub.yaml'] ?? 0) > 0,
      seen.env.RAINDOWN_ROLE_TOKEN ?? 0,
    ]).toEqual([true, true, true, 0])
  } finally {
    await h.hub.stop()
    cleanRoots(roots)
  }
}, 30_000)

test('网络通道被拒时不改走本地：注入固定 403，读、上报、建单各一次请求、原错误码，读取与新开连接都是 0', async () => {
  const { HubClient, openDatabase } = await import('@raindown/core')
  const { cleanRoots } = await import('../roles-fixtures.ts')
  const { AA, roleSecret, startEntryHub } = await import('../mcp-entry-fixtures.ts')
  const roots: string[] = []
  const dir = mkdtempSync(join(tmpdir(), 'raindown-entry-refused-'))
  roots.push(dir)
  credFile = join(dir, 'aa.token')
  writeFileSync(credFile, `${roleSecret(AA)}\n`, { mode: 0o600 })
  env.RAINDOWN_ROLE_TOKEN = roleSecret(AA)
  env.RAINDOWN_HUB_TOKEN_FILE = credFile
  // 真实中枢与它的数据目录（账本、使用者令牌都在）：客户端要是改走本地，这些都读得到。
  const h = await startEntryHub(roots)
  try {
    const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const id = created.body.data.task.id as string
    writeFileSync(join(h.home, 'config', 'hub.yaml'), `port: ${h.hub.port}\n`)
    const sent: string[] = []
    // 同一个客户端（同一份绑定与通道）连发三次：通道每次都回固定 403。
    const client = new HubClient({
      home: h.home,
      actor: 'role:aa',
      binding: {
        kind: 'role',
        role: 'aa',
        channel: {
          kind: 'network',
          bearer: roleSecret(AA),
          fetch: async (request: Request) => {
            sent.push(`${request.method} ${new URL(request.url).pathname}`)
            return Response.json(
              {
                ok: false,
                error: { kind: 'failure', code: 'forbidden', message: '不行', retryable: false },
              },
              { status: 403 },
            )
          },
        },
      },
    })
    reset()
    const read = await client.listRoleTasks()
    const report = await client.request(
      'tasks-report',
      { claim_id: 'c-none', status: 'ready', summary: '整理好了', fields: { output: '周报' } },
      id,
    )
    const create = await client.createRoleDeliveryTask({ goal: '再整理一份', workspace: 'ws/demo' })
    const codes = [read, report, create].map((r) => (r.ok ? 'ok' : r.error.code))
    expect(codes).toEqual(['forbidden', 'forbidden', 'forbidden'])
    expect(sent).toEqual([
      'GET /v1/tasks',
      `POST /v1/tasks/${id}/report`,
      'POST /v1/delivery-tasks',
    ])
    expect(snapshot()).toEqual({ env: {}, files: {}, db: {} })

    // 正向对照一：同一份数据目录、不带通道的本机客户端，能数到凭据文件变量、凭据文件与中枢配置。
    reset()
    const local = await new HubClient({
      home: h.home,
      actor: 'role:aa',
      binding: { kind: 'role', role: 'aa' },
    }).listRoleTasks()
    const seen = snapshot()
    expect([
      local.ok,
      (seen.env.RAINDOWN_HUB_TOKEN_FILE ?? 0) > 0,
      (seen.files.credential ?? 0) > 0,
      (seen.files['hub.yaml'] ?? 0) > 0,
    ]).toEqual([true, true, true, true])
    // 正向对照二：另开一份独立的临时账本，数据库连接计数能数到。
    reset()
    const db = await openDatabase(join(dir, 'ledger-control.db'))
    db.close()
    expect(snapshot().db).toEqual({ ledger: 1 })
  } finally {
    await h.hub.stop()
    cleanRoots(roots)
  }
}, 30_000)
