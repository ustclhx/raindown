/**
 * 故意失败的夹具（add-bot-access 1B.5，由 wake-secrets-status.test.ts 在子进程里运行）：角色的叫醒鉴权
 * 引用一个密钥路径，密钥服务加载出含标记的值；拿本人的中枢状态和 doctor 报告，按密钥测试的写法
 * （先算布尔值再断言）做一次用到这个值的比较，并故意写错期望。父进程断言它确实失败，且两路输出里没有标记。
 * 不是测试文件，不会被 bun test 收集。
 */
import { expect } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HubClient, ok, raindownPaths, runDoctor } from '@raindown/core'
import { runHub } from '../../src/index.ts'
import { cleanRoots, commitPrincipals, roleHome, writePrincipal } from '../roles-fixtures.ts'

const marker = process.env.RAINDOWN_LEAK_PROBE_MARKER ?? ''
if (marker === '') throw new Error('缺少标记')
const value = `v-${marker}`
const path = 'bots/probe'
const roots: string[] = []
try {
  const home = await roleHome(roots, 'raindown-wake-leak-probe-')
  const config = raindownPaths(home).config
  writeFileSync(join(config, 'secrets.sops.yaml'), 'sops: {}\n')
  writePrincipal(home, 'aa', {
    name: 'aa',
    kind: 'automated',
    wake: { url: 'https://bot.example/hook', authorization: `secret://${path}` },
  })
  commitPrincipals(home)
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    inbox: { watch: false },
    secrets: { load: async () => ok(new Map([[path, value]])), watch: false },
  })
  if (!started.ok) throw new Error(started.error.code)
  const hub = started.data
  try {
    const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
    const res = await fetch(`${hub.url}/v1/hub/status`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const status = await res.text()
    const client = new HubClient({
      home,
      actor: 'user',
      fetch: (req) => fetch(new Request(req.url.replace(/^https?:\/\/[^/]+/, hub.url), req)),
    })
    const report = await runDoctor(home, 'RAINDOWN_HOME', {
      launchAgentsDir: join(home, 'LaunchAgents'),
      userHome: home,
      inspectClaudeSdk: async () => null,
      hubStatus: () => client.status(),
    })
    const doctor = JSON.stringify(report)
    // 故意写错：状态和报告里本来就没有这个值，期望"有"一定失败。
    expect([status.includes(value), doctor.includes(value)]).toEqual([true, true])
  } finally {
    await hub.stop()
  }
} finally {
  cleanRoots(roots)
}
