import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome, openDatabase, raindownPaths } from '@raindown/core'
import { type EventInput, openLedger, type RunningHub, runHub } from '../src/index.ts'
import { createDelivery, must, startTask } from './ledger-helpers.ts'

/**
 * 旧主管去掉之后（remove-supervisor 第 8、10、11 节）：旧接口没有了；
 * 不认识的旧事件跳过；带旧前缀的令牌不认识；代答的判断正文不进收件箱；没人能替本人写回复。
 */
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function tempHome() {
  const root = mkdtempSync(join(tmpdir(), 'raindown-removed-sup-'))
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
    ['POST', '/v1/supervisor/wake'],
    ['GET', '/v1/supervisor/status'],
    ['GET', '/v1/supervisor/report'],
    ['POST', '/v1/supervisor/questions'],
    ['POST', '/v1/supervisor/patrol-report'],
    ['POST', '/v1/supervisor/respond'],
    ['POST', '/v1/task-proposals'],
    ['POST', '/v1/decisions/review'],
    ['POST', '/v1/merge-requests'],
  ] as const) {
    const r = await fetch(`${hub.url}${path}`, {
      method,
      headers: auth,
      ...(method === 'POST' ? { body: '{"workspace":"ws/demo"}' } : {}),
    })
    const body = (await r.json()) as { error?: { code: string } }
    expect([path, r.status, body.error?.code]).toEqual([path, 404, 'not_found'])
  }
  expect(await seq()).toBe(before)
})

/** 主管当时的判断正文：只该本人看的内容，任何非本人的读取里都不能出现。 */
const JUDGED = '主管判断：选 A，因为 B 已废弃'

/** 旧版中枢写下的历史：一次委托又转交的卡住，和代答的判断正文；另有一张没做成的任务。 */
async function seedOldHistory(home: string) {
  const path = raindownPaths(home).ledgerDb
  const ledger = await openLedger(path)
  const WS = 'ws/demo'
  createDelivery(ledger, 't-stuck', WS)
  const block_seq = must(
    ledger.append(startTask(ledger, 't-stuck', { ws: WS })['task.blocked:question'], {
      actor: 'user',
    }),
  ).seq
  createDelivery(ledger, 't-failed', WS)
  must(ledger.append(startTask(ledger, 't-failed', { ws: WS })['task.failed'], { actor: 'user' }))
  // 现在的写入接口不收旧类型，历史直接写进事件表再重建投影。
  const db = await openDatabase(path)
  const append = (type: string, task_id: string, payload: object) =>
    db
      .prepare(
        'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('2026-11-06T00:00:00.000Z', type, WS, task_id, 'hub', JSON.stringify(payload))
  append('supervisor.wake_started', 't-stuck', {
    task_id: 't-stuck',
    workspace: WS,
    origin: 'instruction',
    events: [],
    generation: 1,
  })
  append('task.reply_delegated', 't-stuck', {
    task_id: 't-stuck',
    block_seq,
    kind: 'question',
    deadline: '2026-11-06T01:00:00Z',
  })
  append('task.reply_observed', 't-stuck', {
    task_id: 't-stuck',
    block_seq,
    delegation_seq: ledger.seq(),
    kind: 'question',
    decision: 'answer',
    text: JUDGED,
    reason: JUDGED,
  })
  append('task.reply_escalated', 't-stuck', { block_seq, reason: 'timeout' })
  db.close()
  must(ledger.rebuild())
  ledger.close()
}

test('代答的判断正文是不认识的旧事件：不进收件箱，谁读收件箱都只看到原问题', async () => {
  const home = await tempHome()
  await seedOldHistory(home)
  const { hub, auth } = await start(home)
  for (const headers of [auth, { ...auth, 'X-Raindown-Actor': 'codex' }]) {
    const r = await fetch(`${hub.url}/v1/inbox`, { headers })
    const text = await r.text()
    expect([r.status, text.includes('要对比哪几家'), text.includes(JUDGED)]).toEqual([
      200,
      true,
      false,
    ])
  }
})

test('带旧前缀的令牌不认识，不能建任务、不能重试任务', async () => {
  const home = await tempHome()
  await seedOldHistory(home)
  const { hub, auth } = await start(home)
  const post = async (path: string, body: unknown, headers: Record<string, string> = auth) => {
    const r = await fetch(`${hub.url}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    const doc = (await r.json()) as { error?: { code: string } }
    return { status: r.status, code: doc.error?.code }
  }
  const unknown = { ...auth, Authorization: `Bearer ${['fwk', 'x'.repeat(43)].join('_')}` }
  const seq = async () =>
    ((await (await fetch(`${hub.url}/v1/health`)).json()) as { data: { ledger_seq: number } }).data
      .ledger_seq
  const before = await seq()
  const attempts: [Record<string, string>, number, string][] = [
    [{ ...auth, 'X-Raindown-Actor': 'supervisor' }, 403, 'user_only'],
    [{ ...auth, 'X-Raindown-Actor': 'hub' }, 403, 'reserved_actor'],
    [unknown, 401, 'unauthorized'],
  ]
  for (const [headers, status, code] of attempts)
    for (const [path, body] of [
      ['/v1/delivery-tasks', { goal: '顺手建一张', workspace: 'ws/demo' }],
      ['/v1/tasks/t-failed/retry', { reason: '再试一次' }],
    ] as const)
      expect([path, await post(path, body, headers)]).toMatchObject([path, { status, code }])
  expect(await seq()).toBe(before)
  // 正向对照：本人照常能重试同一张任务。
  expect((await post('/v1/tasks/t-failed/retry', { reason: '再试一次' })).status).toBe(200)
})

test('没有人能替本人写回复：账本只接受本人写的，别的作者一律拒绝、不留记录', async () => {
  const home = await tempHome()
  await seedOldHistory(home)
  const ledger = await openLedger(raindownPaths(home).ledgerDb)
  cleanups.push(() => ledger.close())
  const before = ledger.seq()
  const reply = {
    type: 'task.replied',
    task_id: 't-stuck',
    workspace: 'ws/demo',
    payload: { reply_id: 'r-1', kind: 'text', text: 'A' },
  } as EventInput
  for (const actor of ['supervisor', 'hub', 'node:n1', 'codex'])
    expect([actor, ledger.append(reply, { actor }).ok]).toEqual([actor, false])
  expect(ledger.seq()).toBe(before)
  expect(ledger.taskReplies('t-stuck')).toEqual([])
  must(ledger.append(reply, { actor: 'user' }))
  expect(ledger.taskReplies('t-stuck')).toMatchObject([{ by: 'user' }])
})
