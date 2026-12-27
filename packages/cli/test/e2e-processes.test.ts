import { afterAll, beforeAll, expect, test } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freePort } from '../../../scripts/free-port.ts'

/**
 * add-m1-ledger-daemon 7.1：真实的中枢进程，只经 CLI 交互（不在测试进程内 import 中枢）。
 * 覆盖完成、提问、取消，以及中枢被杀后重启时账本完整。
 */

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts')
const home = join(mkdtempSync(join(tmpdir(), 'raindown-e2e-proc-')), 'home')
const env = { ...process.env, RAINDOWN_HOME: home }
let hub: ChildProcess | undefined

function raindown(...args: string[]) {
  const r = spawnSync(process.execPath, [MAIN, ...args, '--json'], { env, encoding: 'utf8' })
  const body = r.stdout.trim() ? JSON.parse(r.stdout) : null
  return { code: r.status, body }
}

const start = (...args: string[]) =>
  spawn(process.execPath, [MAIN, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] })

let port = 0
const healthy = async () => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/v1/health`)).ok
  } catch {
    return false
  }
}

async function startHub() {
  hub = start('hub', 'start')
  for (const deadline = Date.now() + 15_000; !(await healthy()); ) {
    if (Date.now() > deadline) throw new Error('中枢没有就绪')
    await new Promise((r) => setTimeout(r, 200))
  }
}

/** 建一张任务并领取，返回编号与领取编号。 */
function claimed(goal: string) {
  const made = raindown('task', 'new', goal, '--workspace', 'ws/demo', '--sign-off')
  expect(made.code).toBe(0)
  const id = made.body.data.task.id as string
  const claim = raindown('task', 'claim', id)
  expect(claim.code).toBe(0)
  return { id, claim_id: claim.body.data.claim.claim_id as string }
}

function report(sheet: Record<string, unknown>) {
  const file = join(home, 'sheet.json')
  writeFileSync(file, JSON.stringify(sheet))
  expect(raindown('report', '--file', file).code).toBe(0)
}

const shown = (id: string) => raindown('task', 'show', id).body.data
const status = (id: string) => shown(id).task.status as string

beforeAll(async () => {
  expect(raindown('init').code).toBe(0)
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    'id: demo\nkind: product\nname: Demo\ndescription: 端到端\nrepos: []\n',
  )
  port = await freePort()
  writeFileSync(join(home, 'config', 'hub.yaml'), `port: ${port}\n`)
  await startHub()
}, 60_000)

afterAll(() => {
  hub?.kill('SIGKILL')
})

test('完成、提问、取消', () => {
  const done = claimed('done')
  report({ ...done, status: 'ready', summary: '做好了', fields: { output: 'docs/a.md' } })
  expect(status(done.id)).toBe('verifying')
  const submission = shown(done.id).delivery.submissions.at(-1).submission_id as string
  expect(raindown('task', 'accept', done.id, '--submission-id', submission).code).toBe(0)
  expect(status(done.id)).toBe('done')

  const asked = claimed('blocked')
  report({
    ...asked,
    status: 'question',
    summary: '拿不准',
    question: '用方案 A 还是 B？',
    options: [
      { label: 'A', description: '甲' },
      { label: 'B', description: '乙' },
    ],
    recommended: 'A',
  })
  const { task } = shown(asked.id)
  expect([task.status, task.blocked?.reason]).toEqual(['blocked', 'question'])

  const long = claimed('cancel')
  expect(status(long.id)).toBe('running')
  expect(raindown('task', 'cancel', long.id).code).toBe(0)
  expect(status(long.id)).toBe('cancelled')
}, 60_000)

test('中枢被 kill -9 后重启，账本完整', async () => {
  const before = raindown('task', 'list')
    .body.data.tasks.map((t: { id: string }) => t.id)
    .sort()
  expect(before.length).toBeGreaterThanOrEqual(3)
  hub?.kill('SIGKILL')
  for (const deadline = Date.now() + 10_000; await healthy(); ) {
    if (Date.now() > deadline) throw new Error('中枢没有退出')
    await new Promise((r) => setTimeout(r, 200))
  }
  await startHub()
  const after = raindown('task', 'list')
    .body.data.tasks.map((t: { id: string }) => t.id)
    .sort()
  expect(after).toEqual(before)
}, 60_000)
