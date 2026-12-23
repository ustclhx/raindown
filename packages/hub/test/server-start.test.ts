import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fail, healthData, okBody, raindownPaths } from '@raindown/core'
import { Hono } from 'hono'
import { acquireHubLock, type RunningHub, startHub } from '../src/index.ts'
import { event, FakeClock, MemoryLedger, sseReader } from './server-fixtures.ts'

let home: string
let previousHome: string | undefined
let hub: RunningHub | undefined
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'raindown-hub-start-'))
  previousHome = process.env.RAINDOWN_HOME
  process.env.RAINDOWN_HOME = home
})
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  if (previousHome === undefined) delete process.env.RAINDOWN_HOME
  else process.env.RAINDOWN_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

test.each(['bun', 'node'] as const)(
  'startHub %s：锁后打开账本，组合认证/路由/SSE，stop 完整清理',
  async (runtime) => {
    const clock = new FakeClock(new Date(2026, 9, 24, 1).getTime())
    const ledger = new MemoryLedger()
    ledger.append(event(10))
    let closed = 0
    let opens = 0
    const child = new Hono()
    child.get('/actor', (c) => c.json({ actor: c.get('actor') }))
    const options = {
      home,
      port: 0,
      runtime,
      clock,
      mount: [{ path: '/v1', app: child }],
      openLedger: async () => {
        opens++
        expect(await acquireHubLock(home)).toMatchObject({
          ok: false,
          error: { code: 'hub_already_running' },
        })
        return Object.assign(ledger, {
          close: () => {
            closed++
          },
          backupTo: () => {},
        })
      },
    }
    const result = await startHub(options)
    if (!result.ok) throw new Error(result.error.message)
    hub = result.data
    const token = (await readFile(raindownPaths(home).hubToken, 'utf8')).trim()
    const headers = { Authorization: `Bearer ${token}` }
    expect(
      okBody(healthData).parse(await (await fetch(`${hub.url}/v1/health`)).json()).data.ledger_seq,
    ).toBe(10)
    expect((await fetch(`${hub.url}/v1/actor`)).status).toBe(401)
    expect(await (await fetch(`${hub.url}/v1/actor`, { headers })).json()).toEqual({
      actor: 'user',
    })
    expect(await startHub(options)).toMatchObject({
      ok: false,
      error: { code: 'hub_already_running', details: { pid: process.pid } },
    })
    expect(opens).toBe(1)
    const stream = sseReader(await fetch(`${hub.url}/v1/events?after=9`, { headers }))
    expect((await stream.next()).split('\n')).toContain('id: 10')
    await Promise.all([hub.stop(), hub.stop()])
    expect(closed).toBe(1)
    expect(ledger.listeners.size).toBe(0)
    expect(clock.pending).toBe(0)
    await stream.cancel()
    await expect(stat(raindownPaths(home).hubPid)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fetch(`${hub.url}/v1/health`)).rejects.toThrow()
  },
)

test('配置不合法时返回 failure 并释放锁，不打开账本', async () => {
  await mkdir(raindownPaths(home).config, { recursive: true })
  await writeFile(raindownPaths(home).hubConfig, 'port: broken')
  let opened = false
  const result = await startHub({
    home,
    openLedger: () => {
      opened = true
      throw new Error('不应打开')
    },
  })
  expect(result).toMatchObject({ ok: false, error: { code: 'invalid_config' } })
  expect(opened).toBe(false)
  await expect(stat(raindownPaths(home).hubPid)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('配置不合法时不生成使用者令牌，也不清理凭据文件、不改登记表权限', async () => {
  const paths = raindownPaths(home)
  await mkdir(paths.config, { recursive: true })
  await writeFile(paths.hubConfig, 'port: broken')
  // 只恢复了一部分数据目录：凭据文件在，登记表里没有对应记录。
  const credentials = join(paths.state, 'credentials')
  await mkdir(credentials, { recursive: true })
  const orphan = join(credentials, `tok_${'ab'.repeat(6)}.token`)
  await writeFile(orphan, 'x', { mode: 0o600 })
  const registry = join(paths.state, 'hub-tokens.json')
  await writeFile(registry, JSON.stringify({ version: 1, tokens: [] }), { mode: 0o644 })
  // 创建时指定的权限会被 umask 收紧，显式设成 0644，才能验出"提前收紧权限"的回归。
  await chmod(registry, 0o644)
  const before = await readFile(registry)

  const result = await startHub({ home })
  expect(result).toMatchObject({ ok: false, error: { code: 'invalid_config' } })
  await expect(stat(join(paths.state, 'hub.token'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await stat(orphan)).isFile()).toBe(true)
  expect((await readFile(registry)).equals(before)).toBe(true)
  expect((await stat(registry)).mode & 0o777).toBe(0o644)
})

test('监听失败时关闭已打开账本并释放该 home 的锁', async () => {
  const result = await startHub({ home, port: 0 })
  if (!result.ok) throw new Error(result.error.message)
  hub = result.data
  const secondHome = join(home, 'second')
  let closed = false
  const failed = await startHub({
    home: secondHome,
    port: hub.port,
    ledger: Object.assign(new MemoryLedger(), {
      backupTo: () => {},
      close: () => {
        closed = true
      },
    }),
  })
  expect(failed).toMatchObject({ ok: false, error: { code: 'hub_start_failed' } })
  expect(closed).toBe(true)
  await expect(stat(raindownPaths(secondHome).hubPid)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('只有旧 flow.db 时拒绝启动：提示换新数据目录、不给改名步骤，旧文件不动，不打开也不新建账本', async () => {
  const paths = raindownPaths(home)
  await mkdir(paths.state, { recursive: true })
  for (const suffix of ['', '-wal', '-shm'])
    await writeFile(join(paths.state, `flow.db${suffix}`), `old${suffix}`)
  let opened = false
  const result = await startHub({
    home,
    openLedger: () => {
      opened = true
      throw new Error('不应打开')
    },
  })
  expect(result).toMatchObject({ ok: false, error: { code: 'ledger_incompatible' } })
  if (result.ok) throw new Error('应该拒绝启动')
  expect(result.error.message).toContain('RAINDOWN_HOME')
  expect(result.error.message).toContain('flow.db、flow.db-shm、flow.db-wal')
  expect(result.error.message).not.toContain('mv ')
  expect(opened).toBe(false)
  await expect(stat(paths.ledgerDb)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(paths.hubPid)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(paths.hubToken)).rejects.toMatchObject({ code: 'ENOENT' })
  for (const suffix of ['', '-wal', '-shm'])
    expect(await readFile(join(paths.state, `flow.db${suffix}`), 'utf8')).toBe(`old${suffix}`)
})

test('state 是普通文件时，启动仍返回拿锁失败', async () => {
  await writeFile(raindownPaths(home).state, 'x')
  const result = await startHub({ home, port: 0 })
  expect(result).toMatchObject({ ok: false, error: { code: 'hub_lock_failed' } })
})

test('监听后启动被拒，保留原错误并释放端口、账本、定时器与信号处理函数', async () => {
  const clock = new FakeClock(new Date(2026, 9, 24, 1).getTime())
  const before = process.listenerCount('SIGTERM')
  const denied = fail('failure', 'marker_failed', '无法登记启动事件')
  let closed = 0
  let url = ''
  const result = await startHub({
    home,
    clock,
    port: 0,
    openLedger: () =>
      Object.assign(new MemoryLedger(), {
        backupTo() {},
        close() {
          closed++
        },
      }),
    onListening: async (port) => {
      url = `http://127.0.0.1:${port}/v1/health`
      expect((await fetch(url)).status).toBe(200)
      return denied
    },
  })
  if (result.ok) hub = result.data
  expect(result).toEqual(denied)
  expect(closed).toBe(1)
  expect(clock.pending).toBe(0)
  expect(process.listenerCount('SIGTERM')).toBe(before)
  await expect(fetch(url)).rejects.toThrow()
  await expect(stat(raindownPaths(home).hubPid)).rejects.toMatchObject({ code: 'ENOENT' })
})
