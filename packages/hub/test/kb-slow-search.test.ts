import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { initRaindownHome, kbSearchOp, type OpContext, ok } from '@raindown/core'
import { internalHeaderOf, tempHome, writeKbFile } from '../../core/test/helpers.ts'
import { createHubApp } from '../src/app.ts'
import { createKbRoutes } from '../src/kb/index.ts'
import type { HubTokenStore } from '../src/server/tokens.ts'
import { roleSecret } from './roles-fixtures.ts'

/** 第一次检索要先算向量，会超过别的请求默认的 5 秒：派工会话和角色会话都要等到结果。 */

const TASK = 'fls_fixture-slow'
const KEYS = ['RAINDOWN_LEASE_TOKEN_FILE', 'RAINDOWN_HUB_TOKEN_FILE', 'RAINDOWN_HUB_URL'] as const
const saved = KEYS.map((k) => [k, process.env[k]] as const)
let home: string
let server: ReturnType<typeof Bun.serve>

beforeAll(async () => {
  home = tempHome('raindown-slow-')
  const r = await initRaindownHome(home)
  if (!r.ok) throw new Error(r.error.message)
  writeKbFile(home, 'internal/renew.md', internalHeaderOf('note', { title: '域名续费' }))
  const identity = {
    id: 'tok_000000000002',
    actor: 'role:bot',
    role: { id: 'bot', kind: 'automated' as const, delegate: false },
  }
  const app = createHubApp({
    tokens: {
      authenticate: (t: string) => (t === roleSecret(2) ? identity : null),
      active: () => identity,
    } as unknown as HubTokenStore,
    principals: async () =>
      ok({
        id: 'bot',
        name: '自动评审',
        kind: 'automated',
        owner: 'user',
        workspaces: ['ws/global'],
        can: [],
        reads_external: false,
        claim_minutes: 120,
      }),
    taskTokens: {
      authenticate: (t) =>
        t === TASK
          ? { actor: 'dev', task_id: 't1', workspace: 'ws/demo', lease_id: 'l1', attempt: 1 }
          : null,
    },
    mount: [{ path: '/', app: createKbRoutes({ home }) }],
  })
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    async fetch(req) {
      await Bun.sleep(5500)
      return app.fetch(req)
    },
  })
  mkdirSync(join(home, 'config'), { recursive: true })
  writeFileSync(join(home, 'config/hub.yaml'), `port: ${server.port}\n`)
  for (const k of KEYS) delete process.env[k]
  for (const [k, secret] of [
    ['RAINDOWN_LEASE_TOKEN_FILE', TASK],
    ['RAINDOWN_HUB_TOKEN_FILE', roleSecret(2)],
  ] as const) {
    const file = join(dirname(home), k)
    writeFileSync(file, secret, { mode: 0o600 })
    process.env[k] = file
  }
})
afterAll(async () => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await server.stop(true)
  rmSync(dirname(home), { recursive: true, force: true })
})

test('超过 5 秒才算完的检索，派工会话和角色会话都拿得到结果', async () => {
  const sessions: OpContext[] = [
    { home, actor: 'dev', via: 'mcp', binding: { kind: 'task', workspace: 'ws/demo', task: 't1' } },
    { home, actor: 'role:bot', via: 'mcp', binding: { kind: 'role', role: 'bot' } },
  ]
  const started = Date.now()
  const found = await Promise.all(sessions.map((ctx) => kbSearchOp.run({ query: '续费' }, ctx)))
  expect(Date.now() - started).toBeGreaterThan(5000)
  expect(found.map((r) => (r.ok ? r.data.results.map((x) => x.id) : r.error))).toEqual([
    ['internal/renew'],
    ['internal/renew'],
  ])
}, 30_000)
