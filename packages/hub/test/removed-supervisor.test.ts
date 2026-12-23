import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome, raindownPaths } from '@raindown/core'
import { type EventInput, openLedger, type RunningHub, runHub } from '../src/index.ts'
import { contract, drafts, must } from './ledger-helpers.ts'

/** 旧主管去掉之后（remove-supervisor 第 8 节）：旧接口没有了；旧账本里主管留下的条目仍能看、能忽略。 */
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

/** 旧版中枢写下的历史：一张唤醒任务、一次委托又转交的卡住，和主管留下的三种条目。 */
async function seedOldHistory(home: string) {
  const ledger = await openLedger(raindownPaths(home).ledgerDb)
  const WS = 'ws/demo'
  const append = (actor: string, ...events: unknown[]) =>
    must(ledger.appendMany(events as EventInput[], { actor }))
  append(
    'hub',
    {
      type: 'task.created',
      task_id: 't-wake',
      workspace: WS,
      payload: {
        contract: contract({ goal: '处理唤醒', role: 'supervisor' }),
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
  append('hub', {
    type: 'task.reply_delegated',
    task_id: 't-stuck',
    workspace: WS,
    payload: { task_id: 't-stuck', block_seq, kind: 'question', deadline: '2026-11-06T01:00:00Z' },
  })
  append('hub', {
    type: 'task.reply_escalated',
    task_id: 't-stuck',
    workspace: WS,
    payload: { block_seq, reason: 'timeout' },
  })
  for (const [item_id, source, title, actions] of [
    ['ask.old', 'supervisor', '旧提问：先做哪个？', ['reply']],
    ['tp.old', 'task_proposal', '旧提案：换一个日志库', ['accept', 'reject']],
    ['mr.old', 'merge_request', '旧合并请求：第 7 号', ['approve', 'deny']],
  ] as const)
    append('hub', {
      type: 'inbox.item_created',
      workspace: WS,
      payload: { item_id, source, source_ref: item_id, level: 'decide', title, actions },
    })
  ledger.close()
}

test('旧账本里主管留下的条目和历史：页面照常打开，条目看得到、能忽略，别的操作说明不支持', async () => {
  const home = await tempHome()
  await seedOldHistory(home)
  const { hub, auth } = await start(home)
  const code = (await (
    await fetch(`${hub.url}/v1/ui/login-code`, { method: 'POST', headers: auth, body: '{}' })
  ).json()) as { data: { login_path: string } }
  const login = await fetch(`${hub.url}${code.data.login_path}`, { redirect: 'manual' })
  const Cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const page = async (path: string) => {
    const r = await fetch(`${hub.url}${path}`, { headers: { Cookie } })
    expect([path, r.status]).toEqual([path, 200])
    return r.text()
  }
  const inbox = await page('/ui/inbox')
  for (const title of [
    '旧提问：先做哪个？',
    '旧提案：换一个日志库',
    '旧合并请求：第 7 号',
    '用哪个分支？',
  ])
    expect(inbox).toContain(title)
  expect(inbox).not.toMatch(/supervisor 处理中|主管/)
  await page('/ui/board')
  await page('/ui/tasks/t-stuck')
  await page('/ui/tasks/t-wake')

  const act = async (id: string, action: string) => {
    const r = await fetch(`${hub.url}/v1/inbox/${id}/act`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ action, ...(action === 'reply' ? { text: '先做第一个' } : {}) }),
    })
    const body = (await r.json()) as { ok: boolean; error?: { code: string } }
    return body.ok ? 'ok' : body.error?.code
  }
  for (const [id, action] of [
    ['ask.old', 'reply'],
    ['tp.old', 'accept'],
    ['mr.old', 'approve'],
  ] as const) {
    expect([id, await act(id, action)]).toEqual([id, 'action_not_available'])
    expect([id, await act(id, 'dismiss')]).toEqual([id, 'ok'])
  }
  const left = await page('/ui/inbox')
  expect(left).not.toContain('旧提问：先做哪个？')
  expect(left).toContain('用哪个分支？')
})
