/**
 * 读取计数（add-bot-access 2.2、D2；role-onboarding "中枢不读客户端变量"的网络通道部分），由
 * `mcp-entry-reads.test.ts` 用 `bun test <本文件>` 在子进程里运行（替换 `node:fs` 的读取函数只影响这个进程）。
 * 不是测试文件名，不会被 bun test 收集。
 *
 * 计数的对象：凭据相关的环境变量（含客户端用的 `RAINDOWN_ROLE_TOKEN`）、凭据文件、任何 `config/hub.yaml`、
 * `state/hub.token`。网络入口的每次工具调用都要为 0；同一进程里的本机角色会话（不带通道）作正向对照，能数到非零。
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
}
const snapshot = () => ({
  env: Object.fromEntries([...counts.env].sort()),
  files: Object.fromEntries([...counts.files].sort()),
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
    // 网络入口：一次也没读。
    expect(snapshot()).toEqual({ env: {}, files: {} })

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
