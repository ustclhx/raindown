import { expect, test } from 'bun:test'
import { join } from 'node:path'

/**
 * 网络入口与 `HubClient` 的网络通道不读凭据文件、凭据环境变量（含 `RAINDOWN_ROLE_TOKEN`）、`config/hub.yaml`
 * （add-bot-access 2.2；role-onboarding "中枢不读客户端变量"、role-network-entry "工具调用重走现有接口"）。
 * 读取计数要替换 `node:fs` 的读取函数，只能在单独的进程里做：用 `bun test` 跑 `fixtures/network-reads-probe.ts`，
 * 它在同一进程里另跑本机角色会话作正向对照（能数到非零）。这里只看子进程的结果，不打印它的输出。
 */
test('读取计数：网络入口为 0，本机角色会话非零（子进程）', async () => {
  const probe = join(import.meta.dir, 'fixtures', 'network-reads-probe.ts')
  const child = Bun.spawn([process.execPath, 'test', probe], {
    cwd: join(import.meta.dir, '..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = `${stdout}\n${stderr}`
  expect([code, / 1 pass\b/.test(output), / 0 fail\b/.test(output)]).toEqual([0, true, true])
}, 60_000)
