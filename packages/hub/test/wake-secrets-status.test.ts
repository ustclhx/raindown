import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type DoctorReport,
  fail,
  HubClient,
  hubStatusData,
  ok,
  type Result,
  raindownPaths,
  runDoctor,
} from '@raindown/core'
import { type RunningHub, runHub } from '../src/index.ts'
import {
  boundRecord,
  boundSecret,
  cleanRoots,
  commitPrincipals,
  roleHome,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * 叫醒引用的密钥诊断（add-bot-access 1B.5，D17；role-wake "叫醒引用的密钥诊断"）：
 * 只在本人的中枢状态顶层多一个 `wake_secrets`；共享的 `secrets` 对所有调用方不变；
 * 降级身份、普通绑定看不到只被角色引用的路径。刷新一律等可观察的结果（下一次查询、加载完成回调），不用固定睡眠。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

/** 只被角色 aa 引用的独立路径：别的配置都不引用它。 */
const ONLY_ROLE = 'bots/only-aa'
/** 原来就因为别的配置（channels.yaml）出现在共享缺失清单里的路径，角色 bb 也引用它。 */
const SHARED = 'bots/shared'
const URL = 'https://bot.example/hook'
const BOUND = 1

interface StartOptions {
  library?: boolean
  channels?: boolean
  load?: () => Promise<Result<Map<string, string>>>
}

async function start(o: StartOptions = {}) {
  const home = await roleHome(roots, 'raindown-wake-secrets-')
  const config = raindownPaths(home).config
  if (o.library) writeFileSync(join(config, 'secrets.sops.yaml'), 'sops: {}\n')
  if (o.channels) {
    writeFileSync(
      join(config, 'channels.yaml'),
      `telegram:\n  enabled: false\n  bot_token: secret://${SHARED}\n`,
    )
  }
  writePrincipal(home, 'aa', { name: '甲', kind: 'automated' })
  writePrincipal(home, 'bb', { name: '乙', kind: 'automated' })
  commitPrincipals(home)
  writeRegistry(home, [boundRecord(BOUND, 'codex')])
  let reloads = 0
  const waiters: (() => void)[] = []
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    inbox: { watch: false },
    secrets: {
      load: o.load ?? (async () => ok(new Map())),
      watch: true,
      debounceMs: 10,
      onChange: () => {
        reloads++
        for (const w of waiters.splice(0)) w()
      },
    },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub: RunningHub = started.data
  cleanups.push(() => hub.stop())
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const get = async (token: string, actor?: string) => {
    const res = await fetch(`${hub.url}/v1/hub/status`, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(actor ? { 'X-Raindown-Actor': actor } : {}),
      },
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    // biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
    return { text, data: (JSON.parse(text) as any).data as Record<string, any> }
  }
  const callers = {
    user: () => get(userToken),
    downgraded: () => get(userToken, 'claude'),
    bound: () => get(boundSecret(BOUND)),
  }
  /** 触发一次真实的重新加载（改动 config 下的 YAML，监听去抖后重新解密），等加载完成回调。 */
  const reload = async () => {
    const before = reloads
    const done = new Promise<void>((resolve) => waiters.push(resolve))
    const lib = join(config, 'secrets.sops.yaml')
    const now = new Date()
    writeFileSync(lib, 'sops: {}\n')
    utimesSync(lib, now, now)
    await done
    expect(reloads).toBeGreaterThan(before)
  }
  const setWake = (id: string, authorization?: string) =>
    writePrincipal(home, id, {
      name: id,
      kind: 'automated',
      wake: { url: URL, ...(authorization ? { authorization } : {}) },
    })
  return { home, hub, callers, reload, setWake, userToken }
}

/** 去掉随时间变化的字段后比较整个响应。 */
const stable = (data: Record<string, unknown>) => {
  const { uptime: _uptime, ...rest } = data
  return rest
}

describe('别人看不到（D17）', () => {
  test('降级身份、普通绑定的状态没有 wake_secrets，没有只被角色引用的路径，与登记引用之前相同；本人作正对照', async () => {
    const h = await start({ library: true, channels: true })
    const before = { downgraded: await h.callers.downgraded(), bound: await h.callers.bound() }
    // 登记前：本人也有这一项（库已初始化、没有缺失）。
    const userBefore = await h.callers.user()
    expect(userBefore.data.wake_secrets).toEqual({
      library: 'initialized',
      last_load: 'ok',
      missing: [],
    })

    h.setWake('aa', `secret://${ONLY_ROLE}`)
    h.setWake('bb', `secret://${SHARED}`)

    const user = await h.callers.user()
    expect(hubStatusData.parse(user.data).wake_secrets).toEqual({
      library: 'initialized',
      last_load: 'ok',
      missing: [
        { role: 'aa', path: ONLY_ROLE },
        { role: 'bb', path: SHARED },
      ],
    })
    expect('wake_secrets' in user.data.secrets).toBe(false)
    // 共享部分：原来就因 channels.yaml 缺的路径照旧出现，只被角色引用的不并进来。
    expect(user.data.secrets.missing).toEqual([{ path: SHARED, file: 'channels.yaml' }])

    for (const name of ['downgraded', 'bound'] as const) {
      const after = await h.callers[name]()
      expect('wake_secrets' in after.data).toBe(false)
      const leaked = after.text.includes(ONLY_ROLE)
      expect(leaked).toBe(false)
      expect(stable(after.data)).toEqual(stable(before[name].data))
      expect(after.data.secrets).toEqual(user.data.secrets)
    }
    // 正向对照：本人的响应里确实有这个路径。
    expect(user.text.includes(ONLY_ROLE)).toBe(true)
  })
})

describe('只有角色引用、没有密钥库（D17）', () => {
  test('本人状态报告未初始化、路径缺失；raindown doctor 报"密钥库未初始化"', async () => {
    const h = await start({ library: false })
    h.setWake('aa', `secret://${ONLY_ROLE}`)
    const user = await h.callers.user()
    expect(user.data.wake_secrets).toEqual({
      library: 'not_initialized',
      last_load: 'never',
      missing: [{ role: 'aa', path: ONLY_ROLE }],
    })
    // 共享部分照旧：config/ 顶层没有引用，所以没有 secrets_not_initialized。
    expect(user.data.secrets).toEqual({ loaded: 0, missing: [], error: null })

    // 中枢监听随机端口：把客户端按配置算出的地址换成实际地址。
    const client = new HubClient({
      home: h.home,
      actor: 'user',
      fetch: (req) => fetch(new Request(req.url.replace(/^https?:\/\/[^/]+/, h.hub.url), req)),
    })
    const report = await runDoctor(h.home, 'RAINDOWN_HOME', {
      launchAgentsDir: join(h.home, 'LaunchAgents'),
      userHome: h.home,
      isolationNodes: async () => fail('retryable', 'hub_unavailable', '测试不读节点'),
      inspectClaudeSdk: async () => null,
      hubStatus: () => client.status(),
    })
    const checks = (report.ok ? report.data : (report.error.details as DoctorReport)).checks
    const check = checks.find((c) => c.id === 'wake.secrets')
    expect(check?.message).toContain('密钥库未初始化')
    expect(check?.message).toContain(`secret://${ONLY_ROLE}（角色 aa）`)

    // 中枢没运行：未知，不报缺失。
    await h.hub.stop()
    const stopped = await runDoctor(h.home, 'RAINDOWN_HOME', {
      launchAgentsDir: join(h.home, 'LaunchAgents'),
      userHome: h.home,
      isolationNodes: async () => fail('retryable', 'hub_unavailable', '测试不读节点'),
      inspectClaudeSdk: async () => null,
      hubStatus: () => client.status(),
    })
    const unknown = (
      stopped.ok ? stopped.data : (stopped.error.details as DoctorReport)
    ).checks.find((c) => c.id === 'wake.secrets')
    expect(unknown?.message).toBe('叫醒用的密钥：未知：中枢没有运行')
  })
})

describe('引用的变化与加载结果（D17）', () => {
  test('没有引用 → 登记不存在的引用 → 写入这个密钥 → 改回自己来：缺失清单为空、含该路径、空、空', async () => {
    let values = new Map<string, string>()
    const h = await start({ library: true, load: async () => ok(values) })
    const missing = async () => (await h.callers.user()).data.wake_secrets.missing
    expect(await missing()).toEqual([])
    h.setWake('aa', `secret://${ONLY_ROLE}`)
    expect(await missing()).toEqual([{ role: 'aa', path: ONLY_ROLE }])
    values = new Map([[ONLY_ROLE, `v-${crypto.randomUUID()}`]])
    await h.reload()
    expect(await missing()).toEqual([])
    writePrincipal(h.home, 'aa', { name: 'aa', kind: 'automated' })
    expect(await missing()).toEqual([])
    // 命令参数里像引用的文字不算引用。
    writePrincipal(h.home, 'bb', {
      name: 'bb',
      kind: 'automated',
      wake: { command: ['/bin/echo', `secret://${ONLY_ROLE}-x`] },
    })
    expect(await missing()).toEqual([])
  })

  test('首次加载就失败：没有旧值，引用全算缺失；之后成功再失败：沿用上次成功的值', async () => {
    let next: Result<Map<string, string>> = fail('failure', 'sops_failed', '解密失败')
    const h = await start({ library: true, load: async () => next })
    h.setWake('aa', `secret://${ONLY_ROLE}`)
    expect((await h.callers.user()).data.wake_secrets).toEqual({
      library: 'initialized',
      last_load: 'failed',
      missing: [{ role: 'aa', path: ONLY_ROLE }],
    })
    next = ok(new Map([[ONLY_ROLE, `v-${crypto.randomUUID()}`]]))
    await h.reload()
    expect((await h.callers.user()).data.wake_secrets).toEqual({
      library: 'initialized',
      last_load: 'ok',
      missing: [],
    })
    next = fail('failure', 'sops_failed', '解密失败')
    await h.reload()
    expect((await h.callers.user()).data.wake_secrets).toEqual({
      library: 'initialized',
      last_load: 'failed',
      missing: [],
    })
    // 共享部分不受角色引用影响。
    expect((await h.callers.user()).data.secrets.missing).toEqual([])
  })

  test('密钥库文件被删掉：现看文件，报未初始化', async () => {
    const h = await start({ library: true })
    h.setWake('aa', `secret://${ONLY_ROLE}`)
    rmSync(join(raindownPaths(h.home).config, 'secrets.sops.yaml'))
    expect((await h.callers.user()).data.wake_secrets.library).toBe('not_initialized')
  })
})
