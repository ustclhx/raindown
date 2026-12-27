import { afterEach, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome, openDatabase, raindownPaths } from '@raindown/core'
import { type EventInput, openLedger, type RunningHub, runHub } from '../src/index.ts'
import { createDelivery, must, startTask, WS } from './ledger-helpers.ts'

/**
 * 自动派活去掉之后（remove-managed-dispatch）：旧接口没有了；使用中的账本里留下的 `node.registered`
 * 照常读过，任务、收件箱、网页和重建的结果都不受影响；这类旧事件也不能再写。
 */
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function tempHome() {
  const root = mkdtempSync(join(tmpdir(), 'raindown-removed-managed-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  must(await initRaindownHome(home))
  return home
}

async function start(home: string): Promise<{ hub: RunningHub; auth: Record<string, string> }> {
  const hub = must(
    await runHub({
      home,
      port: 0,
      logger: { info() {}, warn() {}, error() {} } as never,
      secrets: { watch: false },
      inbox: { watch: false, channels: [] },
    }),
  )
  cleanups.push(() => hub.stop())
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  return { hub, auth: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
}

test('删掉的接口：本人带着合法令牌请求也是没有这个接口，不写事件', async () => {
  const { hub, auth } = await start(await tempHome())
  const seq = async () =>
    ((await (await fetch(`${hub.url}/v1/health`)).json()) as { data: { ledger_seq: number } }).data
      .ledger_seq
  const before = await seq()
  for (const [method, path] of [
    ['POST', '/v1/tasks'],
    ['POST', '/v1/tasks/t-1/unsubscribe'],
    ['POST', '/v1/nodes'],
    ['GET', '/v1/nodes'],
    ['POST', '/v1/nodes/n1/isolation-notices'],
    ['POST', '/v1/leases'],
    ['POST', '/v1/leases/l-1/renew'],
    ['POST', '/v1/leases/l-1/complete'],
    ['POST', '/v1/leases/l-1/ack-reply'],
    ['POST', '/v1/policy/check'],
    ['POST', '/v1/hub/tokens'],
    ['POST', '/v1/kb/query'],
  ] as const) {
    const r = await fetch(`${hub.url}${path}`, {
      method,
      headers: auth,
      ...(method === 'POST' ? { body: '{"workspace":"ws/demo"}' } : {}),
    })
    const body = (await r.json()) as { error?: { code: string } }
    expect([method, path, r.status, body.error?.code]).toEqual([method, path, 404, 'not_found'])
  }
  expect(await seq()).toBe(before)
})

const REGISTERED = {
  node_id: 'mini',
  hostname: 'mini.local',
  version: '0.1.0',
  capabilities: ['executor:codex-orca'],
  executors: [{ name: 'codex-orca', version: '1' }],
  concurrency: 1,
  isolation_probe: { ok: false, summary: '隔离没有生效', codex_versions: ['0.1'] },
}

test('账本里有以前的节点登记：任务、收件箱、网页照常，重建结果一致，事件原样还在', async () => {
  const home = await tempHome()
  const path = raindownPaths(home).ledgerDb
  const ledger = await openLedger(path)
  createDelivery(ledger, 't-1', WS)
  const d = startTask(ledger, 't-1', { ws: WS })
  must(ledger.append(d['task.blocked:question'], { actor: 'user' }))
  const clean = ledger.snapshot()
  const db = await openDatabase(path)
  for (let i = 0; i < 30; i++)
    db.prepare(
      'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      '2026-12-23T00:00:00.000Z',
      'node.registered',
      null,
      null,
      'node:mini',
      JSON.stringify(REGISTERED),
    )
  db.close()
  must(ledger.rebuild())
  expect(ledger.snapshot()).toEqual(clean)
  const refused = ledger.append(
    { type: 'node.registered', payload: REGISTERED } as unknown as EventInput,
    { actor: 'hub' },
  )
  expect(refused).toMatchObject({ ok: false, error: { code: 'invalid_event' } })
  ledger.close()

  const { hub, auth } = await start(home)
  const get = async (path: string) => {
    const r = await fetch(`${hub.url}${path}`, { headers: auth })
    return { status: r.status, text: await r.text() }
  }
  const items = await get('/v1/inbox')
  expect(items.text).toContain('要对比哪几家')
  expect(items.text).not.toContain('隔离')
  expect((await get('/v1/tasks/t-1')).status).toBe(200)
  // 本人按序号还读得到原文；事件流从头补发时照常经过它们。
  const all = await openLedger(path)
  const seqs = all
    .eventsAfter(0, {}, 1000)
    .filter((e) => (e.type as string) === 'node.registered')
    .map((e) => e.seq)
  all.close()
  expect(seqs).toHaveLength(30)
  const raw = await get(`/v1/events/${seqs[0]}`)
  expect([raw.status, raw.text.includes('node.registered')]).toEqual([200, true])
  const stream = await fetch(`${hub.url}/v1/events?after=0`, { headers: auth })
  const reader = stream.body?.getReader()
  let text = ''
  while (reader && !text.includes('hub.started')) {
    const { value, done } = await reader.read()
    if (done) break
    text += new TextDecoder().decode(value)
  }
  await reader?.cancel()
  expect(text.match(/node\.registered/g)?.length ?? 0).toBeGreaterThanOrEqual(30)
  const rebuilt = await fetch(`${hub.url}/v1/hub/rebuild`, {
    method: 'POST',
    headers: auth,
    body: '{}',
  })
  expect(rebuilt.status).toBe(200)
  expect((await get('/v1/tasks/t-1')).status).toBe(200)
})

describe('带旧表的账本（上一版代码真实建出的夹具）', () => {
  const FIXTURE = join(import.meta.dir, 'fixtures', 'role-named-wake', 'ledger-v2.db')
  const copy = () => {
    const root = mkdtempSync(join(tmpdir(), 'raindown-removed-tables-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const path = join(root, 'ledger-v2.db')
    copyFileSync(FIXTURE, path)
    return path
  }
  const dump = async (path: string) => {
    const db = await openDatabase(path)
    const ddl = db
      .prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
      .all() as { type: string; name: string }[]
    const rows = Object.fromEntries(
      ddl
        .filter((o) => o.type === 'table')
        .map((o) => [o.name, db.prepare(`SELECT * FROM "${o.name}"`).all()]),
    )
    db.close()
    return { ddl, rows }
  }
  const names = (d: Awaited<ReturnType<typeof dump>>) => d.ddl.map((o) => o.name)

  test('升级去掉旧表，事件逐条不变；再打开一次什么都不变', async () => {
    const path = copy()
    const before = await dump(path)
    expect(names(before)).toEqual(expect.arrayContaining(['nodes', 'leases']))
    ;(await openLedger(path)).close()
    const after = await dump(path)
    for (const gone of ['nodes', 'leases']) expect(names(after)).not.toContain(gone)
    expect(after.rows.events).toEqual(before.rows.events as unknown[])
    ;(await openLedger(path)).close()
    expect(await dump(path)).toEqual(after)
  })

  test('账本里有托管任务：打不开，表结构、事件和投影都与打开前相同', async () => {
    const path = copy()
    const db = await openDatabase(path)
    db.prepare(
      'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      '2026-12-23T00:00:00.000Z',
      'task.created',
      WS,
      't-managed',
      'user',
      JSON.stringify({ contract: { kind: 'managed', goal: 'g', workspace: WS, role: 'dev' } }),
    )
    db.close()
    const before = await dump(path)
    await expect(openLedger(path)).rejects.toThrow('账本升级失败，已整体回滚、保留原数据')
    expect(await dump(path)).toEqual(before)
  })
})
