import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hubStatusData, initRaindownHome, raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '../src/index.ts'

let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
})

async function setupHome(): Promise<string> {
  const home = join(mkdtempSync(join(tmpdir(), 'raindown-run-hub-')), 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    'id: demo\nkind: product\nname: Demo\ndescription: 测试\nrepos: []\n',
  )
  return home
}

const quiet = { info() {}, warn() {}, error() {} }

/** 启动时若已过当天的备份时刻，会补做一次备份并写入 hub.backup_done。 */
const backupEvents = (home: string) => {
  const dir = raindownPaths(home).backups
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.db')).length : 0
}

test('runHub：打开账本、挂载任务路由、写入 hub.started，认证生效，第二个实例被拒绝', async () => {
  const home = await setupHome()
  const started = await runHub({ home, port: 0, logger: quiet as never })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const auth = { Authorization: `Bearer ${token}`, 'X-Raindown-Actor': 'user' }

  expect((await fetch(`${hub.url}/v1/tasks`)).status).toBe(401)

  const created = await fetch(`${hub.url}/v1/delivery-tasks`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ goal: '端到端', workspace: 'ws/demo' }),
  })
  expect(created.status).toBe(201)
  const { data } = (await created.json()) as { data: { task: { id: string; status: string } } }
  expect(data.task.status).toBe('queued')

  const listed = (await (await fetch(`${hub.url}/v1/tasks`, { headers: auth })).json()) as {
    data: { tasks: Array<{ id: string }> }
  }
  expect(listed.data.tasks.map((t) => t.id)).toEqual([data.task.id])

  const health = (await (await fetch(`${hub.url}/v1/health`)).json()) as {
    data: { ledger_seq: number }
  }
  // hub.started、task.created，以及可能的启动补做备份
  expect(health.data.ledger_seq).toBe(2 + backupEvents(home))

  const second = await runHub({ home, port: 0, logger: quiet as never })
  expect(second.ok).toBe(false)
  if (!second.ok) expect(second.error.code).toBe('hub_already_running')
})

test('runHub：停止后重启，账本保留并追加新的 hub.started', async () => {
  const home = await setupHome()
  const first = await runHub({ home, port: 0, logger: quiet as never })
  if (!first.ok) throw new Error(first.error.message)
  await first.data.stop()
  const second = await runHub({ home, port: 0, logger: quiet as never })
  if (!second.ok) throw new Error(second.error.message)
  hub = second.data
  const health = (await (await fetch(`${hub.url}/v1/health`)).json()) as {
    data: { ledger_seq: number }
  }
  // 两次 hub.started，加上可能的一次补做备份（同一天只做一次）
  expect(health.data.ledger_seq).toBe(2 + backupEvents(home))
})

test('早先版本留下的执行配置、节点配置与策略文件：中枢照常启动，不改不删，也不为它们报错', async () => {
  const home = await setupHome()
  const old: Record<string, string> = {
    'roles/dev.yaml': 'name: dev\nexecutor: codex-orca\nprompt: 开发\n',
    'node.yaml': 'concurrency: 2\nisolation:\n  enforce: true\n',
    'policies.yaml': '- scope: dev\n  action: tool:mcp__flow__kb_search\n  level: notify\n',
  }
  mkdirSync(join(home, 'config', 'roles'), { recursive: true })
  for (const [file, text] of Object.entries(old)) writeFileSync(join(home, 'config', file), text)
  const warned: unknown[][] = []
  const started = await runHub({
    home,
    port: 0,
    logger: { ...quiet, warn: (...a: unknown[]) => warned.push(a) } as never,
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const response = await fetch(`${hub.url}/v1/hub/status`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const body = (await response.json()) as { data: Record<string, unknown> }
  expect(hubStatusData.safeParse(body.data).success).toBe(true)
  expect(Object.keys(body.data)).not.toContain('policies')
  expect(JSON.stringify(warned)).not.toMatch(/roles|node\.yaml|policies/)
  for (const [file, text] of Object.entries(old))
    expect(readFileSync(join(home, 'config', file), 'utf8')).toBe(text)
})
