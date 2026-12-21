import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '../src/index.ts'
import { cleanRoots, commitPrincipals, roleHome, writePrincipal } from './roles-fixtures.ts'
import { startReceiver, type TestServer } from './wake-test-servers.ts'

/**
 * 中枢停止时在途的试一次叫醒（add-bot-access D11、D12；3B 验收甲第 3 项）：用生产接线的发送器、真实停止中枢。
 * 被停机取消的试发回 503 hub_busy，说明"无法确认这次试发的结果"，不说对方超时、不建议重发；
 * 对照：正常超时仍是 200 加超时提示。
 */

const roots: string[] = []
const closers: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  cleanRoots(roots)
})

const STOPPED_TEXT = '中枢正在停止，无法确认这次试发的结果。请先检查接收端或命令的执行情况'

async function start(
  wake: Record<string, unknown>,
  httpTimeoutMs?: number,
  commandTimeoutMs?: number,
) {
  const home = await roleHome(roots, 'raindown-wake-stop-')
  writePrincipal(home, 'aa', { kind: 'automated', wake: { pickup_minutes: 15, ...wake } })
  commitPrincipals(home)
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
    wake: {
      ...(httpTimeoutMs === undefined ? {} : { httpTimeoutMs }),
      ...(commandTimeoutMs === undefined ? {} : { commandTimeoutMs }),
    },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub: RunningHub = started.data
  closers.push(() => hub.stop())
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const wakeTest = async () => {
    const res = await fetch(`${hub.url}/v1/roles/aa/wake-test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    })
    const body = (await res.json()) as {
      data?: { result: string; hint: string }
      error?: { code: string; message: string }
    }
    return { status: res.status, body }
  }
  return { hub, wakeTest }
}

/** 等到条件成立（有上限，不按固定时长判断成功）。 */
async function until(cond: () => boolean, limitMs = 5000) {
  const deadline = Date.now() + limitMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('地址方式：接收端收到后不回，真实停止中枢，试发回 503 hub_busy 和"无法确认"的说明', async () => {
  const silent: TestServer = await startReceiver(() => {})
  closers.push(() => silent.close())
  const { hub, wakeTest } = await start({ url: silent.url() })
  const pending = wakeTest()
  await until(() => silent.received.length === 1)
  const stopping = hub.stop()
  const r = await pending
  await stopping
  expect(r.status).toBe(503)
  expect(r.body.error?.code).toBe('hub_busy')
  expect(r.body.error?.message === STOPPED_TEXT).toBe(true)
  expect(r.body.error?.message.includes('10 秒')).toBe(false)
  expect(silent.received.length).toBe(1)
})

test('命令方式：命令还在运行时真实停止中枢，试发同样回 503 hub_busy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-wake-stop-bin-'))
  roots.push(dir)
  const mark = join(dir, 'started')
  const script = join(dir, 'slow')
  writeFileSync(script, `#!/bin/sh\n: > '${mark}'\nexec sleep 30\n`)
  chmodSync(script, 0o755)
  const { hub, wakeTest } = await start({ command: [script] })
  const pending = wakeTest()
  await until(() => existsSync(mark))
  const stopping = hub.stop()
  const r = await pending
  await stopping
  expect(r.status).toBe(503)
  expect(r.body.error?.code).toBe('hub_busy')
  expect(r.body.error?.message === STOPPED_TEXT).toBe(true)
}, 15_000)

test('对照：正常超时（没有停止）仍是 200 和超时提示；已拿到对方结果后再停止，照常返回结果', async () => {
  const silent: TestServer = await startReceiver(() => {})
  closers.push(() => silent.close())
  const timedOut = await start({ url: silent.url() }, 200)
  const r = await timedOut.wakeTest()
  expect(r.status).toBe(200)
  expect(r.body.data?.result).toBe('timeout')
  expect(r.body.data?.hint.startsWith('地址 10 秒内没有回应')).toBe(true)

  const fail500: TestServer = await startReceiver((_req, res) => {
    res.statusCode = 500
    res.end()
  })
  closers.push(() => fail500.close())
  const answered = await start({ url: fail500.url() })
  const done = await answered.wakeTest()
  await answered.hub.stop()
  expect(done.status).toBe(200)
  expect(done.body.data?.result).toBe('http_500')
})

test('命令已超时并收到终止信号，在回收期间停机仍应返回超时', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-wake-timeout-'))
  roots.push(dir)
  const mark = join(dir, 'term')
  const script = join(dir, 'ignore-term.ts')
  writeFileSync(
    script,
    [
      "import { writeFileSync } from 'node:fs'",
      "process.on('SIGTERM', () => writeFileSync(process.argv[2], 'term'))",
      'setInterval(() => {}, 100)',
    ].join('\n'),
  )
  const { hub, wakeTest } = await start(
    { command: [process.execPath, script, mark] },
    undefined,
    1000,
  )
  const pending = wakeTest()
  await until(() => existsSync(mark))
  const stopping = hub.stop()
  const r = await pending
  await stopping
  expect(r.status).toBe(200)
  expect(r.body.data?.result).toBe('timeout')
}, 15_000)
