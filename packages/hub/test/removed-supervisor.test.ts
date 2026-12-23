import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome, openDatabase, raindownPaths } from '@raindown/core'
import { type EventInput, openLedger, type RunningHub, runHub } from '../src/index.ts'
import { contract, drafts, must } from './ledger-helpers.ts'

/**
 * 旧主管去掉之后（remove-supervisor 第 8、10、11 节）：旧接口没有了；
 * 不认识的旧事件跳过；旧的唤醒任务领不到主管凭据、建不了也重试不了任务；代答的判断正文不进收件箱；没人能替本人写回复。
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

/** 旧版中枢写下的历史：一张唤醒任务、一次委托又转交的卡住，和代答的判断正文。 */
async function seedOldHistory(home: string) {
  const path = raindownPaths(home).ledgerDb
  const ledger = await openLedger(path)
  const WS = 'ws/demo'
  // 现在的写入接口不收旧类型、旧字段和旧来源，历史直接写进事件表再重建投影。
  const db = await openDatabase(path)
  const insert = db.prepare(
    'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
  )
  const append = (actor: string, ...events: unknown[]) => {
    for (const e of events as { [k: string]: unknown }[])
      insert.run(
        '2026-11-06T00:00:00.000Z',
        e.type as string,
        (e.workspace as string) ?? null,
        (e.task_id as string) ?? null,
        actor,
        JSON.stringify(e.payload),
      )
  }
  append(
    'hub',
    {
      type: 'task.created',
      task_id: 't-wake',
      workspace: WS,
      payload: {
        contract: contract({ goal: '处理唤醒', role: 'dev' }),
        origin: 'instruction',
      },
    },
    {
      type: 'supervisor.wake_started',
      task_id: 't-wake',
      workspace: WS,
      payload: {
        task_id: 't-wake',
        workspace: WS,
        origin: 'instruction',
        events: [],
        generation: 1,
      },
    },
  )
  const d = drafts('t-stuck', { ws: WS })
  append('user', d['task.created'])
  append('node:n1', d['task.started'], {
    type: 'task.blocked',
    task_id: 't-stuck',
    workspace: WS,
    payload: {
      reason: 'question',
      basis: 'reported',
      message: '用哪个分支？',
      question: {
        text: '用哪个分支？',
        options: [
          { label: 'A', description: '主分支' },
          { label: 'B', description: '新分支' },
        ],
        recommended: 'A',
      },
    },
  })
  const block_seq = ledger.seq()
  const crash = drafts('t-crash', { ws: WS })
  append('user', crash['task.created'])
  append('node:n1', crash['task.started'], {
    type: 'task.blocked',
    task_id: 't-crash',
    workspace: WS,
    payload: { reason: 'crashed', message: '执行器退出' },
  })
  append('hub', {
    type: 'task.reply_delegated',
    task_id: 't-stuck',
    workspace: WS,
    payload: { task_id: 't-stuck', block_seq, kind: 'question', deadline: '2026-11-06T01:00:00Z' },
  })
  append('hub', {
    type: 'task.reply_observed',
    task_id: 't-stuck',
    workspace: WS,
    payload: {
      task_id: 't-stuck',
      block_seq,
      delegation_seq: ledger.seq(),
      kind: 'question',
      decision: 'answer',
      text: JUDGED,
      reason: JUDGED,
    },
  })
  append('hub', {
    type: 'task.reply_escalated',
    task_id: 't-stuck',
    workspace: WS,
    payload: { block_seq, reason: 'timeout' },
  })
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
    expect([r.status, text.includes('用哪个分支？'), text.includes(JUDGED)]).toEqual([
      200,
      true,
      false,
    ])
  }
})

test('旧的唤醒任务：领到的只是普通派工凭证，不能建任务、不能重试任务；带旧前缀的令牌不认识', async () => {
  const home = await tempHome()
  writeFileSync(
    join(home, 'config', 'roles', 'dev.yaml'),
    'name: dev\nexecutor: fake\nprompt: 测试\n',
  )
  await seedOldHistory(home)
  const { hub, auth } = await start(home)
  const post = async (path: string, body: unknown, headers: Record<string, string> = auth) => {
    const r = await fetch(`${hub.url}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    // biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
    const doc = (await r.json()) as any
    return { status: r.status, code: doc.error?.code as string | undefined, data: doc.data }
  }
  const node = { node_id: 'n-old', capabilities: ['executor:fake'] }
  expect((await post('/v1/nodes', { ...node, hostname: 'h', version: '0' })).status).toBe(200)
  const { lease } = (await post('/v1/leases', { ...node, wait_s: 0 })).data
  expect(lease.task_id).toBe('t-wake')
  expect(lease).not.toHaveProperty('wake_token')
  const held = { ...auth, Authorization: `Bearer ${lease.dispatch_token}` }
  const unknown = { ...auth, Authorization: `Bearer ${['fwk', 'x'.repeat(43)].join('_')}` }
  const seq = async () =>
    ((await (await fetch(`${hub.url}/v1/health`)).json()) as { data: { ledger_seq: number } }).data
      .ledger_seq
  const before = await seq()
  const task = { goal: '顺手建一张', workspace: 'ws/demo', role: 'dev', executor: 'fake' }
  const attempts: [Record<string, string>, number, string][] = [
    [held, 403, 'forbidden'],
    [{ ...held, 'X-Raindown-Actor': 'supervisor' }, 403, 'actor_mismatch'],
    [{ ...auth, 'X-Raindown-Actor': 'hub' }, 403, 'reserved_actor'],
    [unknown, 401, 'unauthorized'],
  ]
  for (const [headers, status, code] of attempts)
    for (const [path, body] of [
      ['/v1/tasks', task],
      ['/v1/tasks', { ...task, parent: 't-wake' }],
      ['/v1/delivery-tasks', { goal: '顺手建一张', workspace: 'ws/demo' }],
      ['/v1/tasks/t-crash/retry', { reason: '再试一次' }],
    ] as const)
      expect([path, await post(path, body, headers)]).toMatchObject([path, { status, code }])
  expect(await seq()).toBe(before)
  // 正向对照：本人照常能重试同一张任务。
  expect((await post('/v1/tasks/t-crash/retry', { reason: '再试一次' })).status).toBe(200)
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
  expect(ledger.pendingReply('t-stuck')).toBeNull()
  must(ledger.append(reply, { actor: 'user' }))
  expect(ledger.pendingReply('t-stuck')).toMatchObject({ by: 'user' })
})
