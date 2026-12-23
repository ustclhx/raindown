import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome, raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '../src/index.ts'
import { must } from './ledger-helpers.ts'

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
