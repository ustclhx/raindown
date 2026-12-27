import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubClient } from '../src/daemon/client.ts'
import type { ShowTaskData } from '../src/ledger/protocol.ts'
import { taskContract } from '../src/ledger/task.ts'
import { PINNED_GENERAL } from './helpers.ts'

const keys = [
  'RAINDOWN_HUB_TOKEN',
  'FLOW_HUB_TOKEN',
  'RAINDOWN_HUB_TOKEN_FILE',
  'FLOW_HUB_TOKEN_FILE',
] as const
const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
const roots: string[] = []
afterEach(async () => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

test('只查本目录的中枢时，不用终端里的凭据', async () => {
  const home = await mkdtemp(join(tmpdir(), 'raindown-client-'))
  roots.push(home)
  await mkdir(join(home, 'config'))
  await mkdir(join(home, 'state'))
  await writeFile(join(home, 'config', 'hub.yaml'), 'port: 7499\n')
  await writeFile(join(home, 'state', 'hub.token'), 'own')
  for (const key of keys) delete process.env[key]
  process.env.RAINDOWN_HUB_TOKEN = 'other'
  const seen: string[] = []
  for (const localUser of [true, false])
    await new HubClient({
      home,
      actor: 'user',
      localUser,
      fetch: async (request) => {
        seen.push(`${new URL(request.url).port} ${request.headers.get('authorization')}`)
        return new Response('x')
      },
    }).request('hub-status')
  expect(seen).toEqual(['7499 Bearer own', '7499 Bearer other'])
})

test('HubClient token 新名优先、空白回退旧名，只发送新身份头', async () => {
  const home = await mkdtemp(join(tmpdir(), 'raindown-client-'))
  roots.push(home)
  for (const key of keys) delete process.env[key]
  let received: Headers | undefined
  const client = new HubClient({
    home,
    actor: 'codex',
    fetch: async (request) => {
      received = request.headers
      return Response.json({
        ok: false,
        error: { kind: 'failure', code: 'fixture', message: 'fixture' },
      })
    },
  })
  process.env.FLOW_HUB_TOKEN = 'legacy'
  process.env.RAINDOWN_HUB_TOKEN = 'new'
  await client.listTasks()
  expect(received?.get('authorization')).toBe('Bearer new')
  expect(received?.get('x-raindown-actor')).toBe('codex')
  expect(received?.has('x-flow-actor')).toBe(false)
  process.env.RAINDOWN_HUB_TOKEN = ' '
  await client.listTasks()
  expect(received?.get('authorization')).toBe('Bearer legacy')
  const file = join(home, 'legacy.token')
  await writeFile(file, 'file-token')
  process.env.FLOW_HUB_TOKEN_FILE = file
  process.env.RAINDOWN_HUB_TOKEN_FILE = ' '
  await client.listTasks()
  expect(received?.get('authorization')).toBe('Bearer file-token')
  process.env.RAINDOWN_HUB_TOKEN_FILE = join(home, 'missing.token')
  expect(await client.listTasks()).toMatchObject({
    ok: false,
    error: { code: 'token_file_missing' },
  })
})

test('以前派工用的凭据和地址变量还留在环境里：不读，也不影响取别的凭据', async () => {
  const home = await mkdtemp(join(tmpdir(), 'raindown-client-old-env-'))
  roots.push(home)
  for (const key of keys) delete process.env[key]
  const old = { RAINDOWN_LEASE_TOKEN_FILE: '/nonexistent', RAINDOWN_HUB_URL: 'http://127.0.0.1:1' }
  const before = Object.keys(old).map((k) => [k, process.env[k]] as const)
  Object.assign(process.env, old)
  process.env.RAINDOWN_HUB_TOKEN = 'user-fixture'
  try {
    const seen: string[] = []
    const client = new HubClient({
      home,
      actor: 'developer',
      fetch: async (req) => {
        seen.push(`${new URL(req.url).port} ${req.headers.get('authorization')}`)
        return Response.json({ ok: true, data: { tasks: [] } })
      },
    })
    expect((await client.listTasks()).ok).toBe(true)
    expect(seen).toEqual(['7477 Bearer user-fixture'])
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

const timestamp = '2026-10-24T00:00:00.000Z'
const contract = taskContract.parse({
  kind: 'delivery',
  goal: '读取任务',
  workspace: 'ws/demo',
  owner: 'user',
  deliverable: 'general',
})
const known = {
  seq: 1,
  ts: timestamp,
  type: 'task.created',
  task_id: 't1',
  workspace: 'ws/demo',
  actor: 'hub',
  payload: { contract },
} satisfies ShowTaskData['events'][number]

async function taskClient(events: unknown[]) {
  const home = await mkdtemp(join(tmpdir(), 'raindown-client-show-'))
  roots.push(home)
  return new HubClient({
    home,
    actor: 'user',
    token: 'fixture',
    fetch: async () =>
      Response.json({
        ok: true,
        data: {
          task: {
            id: 't1',
            workspace: 'ws/demo',
            status: 'queued',
            contract,
            deliverable: PINNED_GENERAL,
            claim: null,
            created_at: timestamp,
            updated_at: timestamp,
            started_at: null,
            finished_at: null,
            blocked: null,
            created_by: 'hub',
            origin: null,
          },
          events,
          replies: [],
          delivery: {
            deliverable: PINNED_GENERAL,
            claims: [],
            submissions: [],
            record: {
              handled_by: null,
              handled_active: false,
              submitted: null,
              signed: null,
              auto_accepted: false,
            },
            handoff: null,
            rejected: [],
            evidence: null,
          },
        },
      }),
  })
}

test('CLI HubClient 任务详情忽略未知事件，保留已知事件', async () => {
  const client = await taskClient([
    known,
    { ...known, seq: 2, type: 'task.future_event', payload: { future: true } },
  ])
  const response = await client.showTask('t1')
  expect(response.ok).toBe(true)
  if (response.ok) expect(response.data.events).toEqual([known])
})

test('CLI HubClient 任务详情仍拒绝已知事件的错误载荷', async () => {
  const client = await taskClient([
    { ...known, seq: 2, type: 'task.future_event', payload: {} },
    { ...known, payload: { contract: null } },
  ])
  expect(await client.showTask('t1')).toMatchObject({
    ok: false,
    error: { code: 'invalid_hub_response' },
  })
})

test('HubClient 路径参数：省略编号照旧请求并返回失败；对象形式缺参返回用法错误、不发请求（add-role-claims 0A.6）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'raindown-client-'))
  roots.push(home)
  const urls: string[] = []
  const client = new HubClient({
    home,
    actor: 'user',
    token: 'fixture',
    fetch: async (request) => {
      urls.push(new URL(request.url).pathname)
      return Response.json(
        {
          ok: false,
          error: { kind: 'failure', code: 'not_found', message: '没有这个接口', retryable: false },
        },
        { status: 404 },
      )
    },
  })
  // 省略编号：与原来一样请求空路径段，返回中枢的失败而不是抛异常。
  const omitted = await client.request('tasks-show')
  expect(omitted).toMatchObject({ ok: false, error: { code: 'not_found' } })
  expect(urls).toEqual(['/v1/tasks/'])
  // 字符串与对象两种写法请求同一路径，参数值做 URL 编码。
  await client.request('tasks-show', undefined, 'a b')
  await client.request('tasks-show', undefined, { id: 'a b' })
  expect(urls.slice(1)).toEqual(['/v1/tasks/a%20b', '/v1/tasks/a%20b'])
  // 对象形式缺少模板参数：用法错误，不发请求，也不误报中枢离线。
  const missing = await client.request('tasks-show', undefined, { task: 't_1' })
  expect(missing).toMatchObject({
    ok: false,
    error: { kind: 'usage', code: 'invalid_arguments', message: '接口路径缺少参数：id' },
  })
  expect(urls).toHaveLength(3)
})
