import { afterAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AA, ACCEPT } from './mcp-entry-fixtures.ts'
import {
  cleanRoots,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * 只有一个监听（add-bot-access D1；role-network-entry "只有一个监听"）：在子进程里启动中枢，用 lsof 列出这个进程
 * 正在监听的 TCP 地址，只有 127.0.0.1:<端口> 一个；网络入口就在这个端口上可用。
 */
const roots: string[] = []
afterAll(() => cleanRoots(roots))

test('启动中枢后只有 127.0.0.1:<端口> 一个监听，网络入口在它上面可用', async () => {
  const home = await roleHome(roots, 'raindown-entry-listen-')
  writePrincipal(home, 'aa', { name: '甲', kind: 'automated', workspaces: ['ws/demo'] })
  writeRegistry(home, [roleRecord(AA, 'aa', 'automated')])
  const out = join(home, '..', 'port.txt')
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'fixtures', 'listen-probe-hub.ts')],
    {
      env: { ...process.env, RAINDOWN_HOME: home, RAINDOWN_LISTEN_PROBE_OUT: out },
      stdout: 'ignore',
      stderr: 'ignore',
    },
  )
  try {
    for (let i = 0; i < 200 && !existsSync(out); i++) await Bun.sleep(25)
    const port = Number(readFileSync(out, 'utf8'))
    expect(port > 0).toBe(true)
    const listing = execFileSync(
      'lsof',
      ['-a', '-p', String(child.pid), '-iTCP', '-sTCP:LISTEN', '-P', '-n'],
      {
        encoding: 'utf8',
      },
    )
    const addresses = listing
      .split('\n')
      .slice(1)
      .filter((l) => l.trim() !== '')
      .map((l) => /TCP (\S+) \(LISTEN\)/.exec(l)?.[1])
    expect(addresses).toEqual([`127.0.0.1:${port}`])
    const res = await fetch(`http://127.0.0.1:${port}/v1/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${roleSecret(AA)}`,
        'Content-Type': 'application/json',
        Accept: ACCEPT,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const body = (await res.json()) as { result?: { tools?: unknown[] } }
    expect([res.status, (body.result?.tools?.length ?? 0) > 0]).toEqual([200, true])
  } finally {
    child.kill('SIGTERM')
    await child.exited
  }
}, 30_000)
