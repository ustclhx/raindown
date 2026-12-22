import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome, ok, raindownPaths, sourceListOp, sourceShowOp } from '@raindown/core'
import { type HubClock, type RunningHub, runHub } from '../src/index.ts'
import { createProbeService, type ProbeService, probeCron } from '../src/probe/service.ts'
import type { InternalRule } from '../src/scheduler/index.ts'
import { createConfigSync } from '../src/scheduling/config-sync.ts'
import { createEvery, EVERY_CALLERS } from '../src/scheduling/every.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'

/**
 * 探测的定时（add-observations-and-triage 第 3 节 3.6、3.7）：`probe:` 规则由配置核对从数据源文件同步进
 * 现有调度器；手改文件后约半分钟内生效，没变化时不重新登记、不多出重复计时；`every()` 只给名单里的调用方。
 * 覆盖 scheduler"手改探测间隔"和"四个命名空间都登记并真实触发"中本节的 `probe:` 部分（另外三个归 4、8）。
 */

/** 假时钟：逐个触发到期的定时器；统计创建过的定时器个数。 */
class Clock implements HubClock {
  time: number
  timers = new Map<number, { at: number; callback: () => void | Promise<void> }>()
  nextId = 0
  constructor(start: string) {
    this.time = Date.parse(start)
  }
  now = () => this.time
  setTimeout(callback: () => void | Promise<void>, delay: number) {
    const id = ++this.nextId
    this.timers.set(id, { at: this.time + delay, callback })
    return () => {
      this.timers.delete(id)
    }
  }
  async advance(ms: number) {
    const until = this.time + ms
    for (;;) {
      const next = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0]
      if (!next || next[1].at > until) break
      this.time = next[1].at
      this.timers.delete(next[0])
      await next[1].callback()
    }
    this.time = until
  }
}

const WS = 'ws/global'
const quiet = { info() {}, warn() {}, error() {} } as never
const roots: string[] = []
const targets: ProbeTarget[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

async function home(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'raindown-probe-sched-'))
  roots.push(root)
  const h = join(root, 'home')
  const init = await initRaindownHome(h)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(raindownPaths(h).config, 'sources'), { recursive: true })
  return h
}

const writeSource = (h: string, id: string, url: string, every: number) =>
  writeFileSync(
    join(raindownPaths(h).config, 'sources', `${id}.yaml`),
    `name: 站点\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${url}\n  every_minutes: ${every}\n`,
  )

async function target() {
  const t = await startTarget()
  targets.push(t)
  return t
}

/** 等真实网络上的探测写完。 */
async function settle(probes: () => ProbeService | undefined, t: ProbeTarget, n: number) {
  const deadline = Date.now() + 10_000
  while (t.requests.length < n || (probes()?.inflight() ?? 0) > 0) {
    if (Date.now() > deadline) throw new Error(`等待超时：靶子只收到 ${t.requests.length} 个请求`)
    await Bun.sleep(10)
  }
}

describe('配置核对', () => {
  test('同一配置反复核对 10 次只登记一次；改了才重新登记；读错只记日志', async () => {
    const h = await home()
    writeSource(h, 'demo-site', 'http://127.0.0.1:1/healthz', 5)
    const calls: { prefix: string; rules: InternalRule[] }[] = []
    const scheduler = {
      setInternalRules(prefix: string, rules: readonly InternalRule[]) {
        calls.push({ prefix, rules: [...rules] })
        return ok({ loaded: rules.length })
      },
    }
    const probes = createProbeService({
      home: h,
      observations: () => null,
      secret: () => undefined,
    })
    const sync = createConfigSync({ scheduler, groups: [probes.rules] })
    for (let i = 0; i < 10; i++) sync.sync()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.rules.map((r) => [r.id, r.cron])).toEqual([['probe:demo-site', '*/5 * * * *']])
    writeSource(h, 'demo-site', 'http://127.0.0.1:1/healthz', 1)
    expect(sync.sync()).toBe(1)
    expect(calls.at(-1)?.rules.map((r) => r.cron)).toEqual(['* * * * *'])
    // 只改地址（间隔不变）：规则不变，不重新登记。
    writeSource(h, 'demo-site', 'http://127.0.0.1:2/healthz', 1)
    expect(sync.sync()).toBe(0)
    // 坏文件：这一个不登记，其余照常。
    writeFileSync(join(raindownPaths(h).config, 'sources', 'broken.yaml'), 'probe: [\n')
    expect(sync.sync()).toBe(0)
    expect(calls).toHaveLength(2)
  })

  test('探测间隔换成 cron：都能整除一天', () => {
    expect(probeCron(1)).toBe('* * * * *')
    expect(probeCron(15)).toBe('*/15 * * * *')
    expect(probeCron(60)).toBe('0 * * * *')
    expect(probeCron(360)).toBe('0 */6 * * *')
    expect(probeCron(1440)).toBe('0 0 * * *')
  })

  test('every() 调用方名单：不在名单里的调用方直接失败并写明怎么改', () => {
    const timers = createEvery({ setTimeout: () => () => {} })
    for (const name of EVERY_CALLERS) expect(() => timers.every(1000, name, () => {})).not.toThrow()
    expect(() => timers.every(1000, '探测', () => {})).toThrow('EVERY_CALLERS')
    expect([...EVERY_CALLERS]).toEqual(['租约过期扫描', '睡眠检测', '到期清扫'])
  })
})

describe('真实中枢里的探测定时（scheduler）', () => {
  test('两个探测都登记并真实触发；手改间隔 30 秒内生效；反复核对不多出计时、触发次数不变；停机错过的不补', async () => {
    const h = await home()
    const a = await target()
    const b = await target()
    writeSource(h, 'demo-site', a.url(), 5)
    writeSource(h, 'other-site', b.url(), 5)
    const clock = new Clock('2026-12-01T09:01:10Z')
    let probes: ProbeService | undefined
    const started = await runHub({
      home: h,
      port: 0,
      clock,
      logger: quiet,
      secrets: { watch: false },
      inbox: { watch: false },
      probe: {
        onReady: (s) => {
          probes = s.probes
        },
      },
    })
    if (!started.ok) throw new Error(started.error.message)
    hub = started.data
    // 推进到 09:05：两个探测各触发一次。
    await clock.advance(4 * 60_000)
    await settle(() => probes, a, 1)
    await settle(() => probes, b, 1)
    expect([a.requests.length, b.requests.length]).toEqual([1, 1])

    // 手改：demo-site 改成每 1 分钟。推进 30 秒后核对过，再推进 1 分钟有一次探测。
    writeSource(h, 'demo-site', a.url(), 1)
    await clock.advance(30_000)
    const timers = clock.timers.size
    await clock.advance(60_000)
    await settle(() => probes, a, 2)
    expect(a.requests.length).toBe(2)
    expect(b.requests.length).toBe(1)

    // 同一配置又核对 10 次（每 30 秒一次）：重复计时个数不变，触发按每分钟一次。
    const before = a.requests.length
    for (let i = 0; i < 10; i++) await clock.advance(30_000)
    await settle(() => probes, a, before + 5)
    expect(a.requests.length).toBe(before + 5)
    expect(clock.timers.size).toBe(timers)

    // 停机错过的不补：停 10 分钟再启动，启动时不补探。
    const atStop = a.requests.length
    await hub.stop()
    hub = undefined
    await clock.advance(10 * 60_000)
    const again = await runHub({
      home: h,
      port: 0,
      clock,
      logger: quiet,
      secrets: { watch: false },
      inbox: { watch: false },
      probe: {
        onReady: (s) => {
          probes = s.probes
        },
      },
    })
    if (!again.ok) throw new Error(again.error.message)
    hub = again.data
    await Bun.sleep(200)
    expect(a.requests.length).toBe(atStop)
  })
})

describe('官方写入后立即核对，数据源列表与详情显示监测状态（scheduler、monitoring）', () => {
  async function start(h: string, clock: Clock) {
    let probes: ProbeService | undefined
    const started = await runHub({
      home: h,
      port: 0,
      clock,
      logger: quiet,
      secrets: { watch: false },
      inbox: { watch: false },
      probe: {
        onReady: (s) => {
          probes = s.probes
        },
      },
    })
    if (!started.ok) throw new Error(started.error.message)
    hub = started.data
    const token = (await Bun.file(raindownPaths(h).hubToken).text()).trim()
    const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const res = await fetch(`${hub?.url}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      // biome-ignore lint/suspicious/noExplicitAny: 接口的 JSON 形状随接口而变，测试里逐层读取并断言
      return { status: res.status, body: (await res.json()) as Record<string, any> }
    }
    return { call, probes: () => probes }
  }

  test('新建、修改、删除数据源后不等 30 秒清扫，探测定时立即跟着变', async () => {
    const h = await home()
    const t = await target()
    // 从此刻附近起，采样按中枢时钟判断有没有过期。
    const clock = new Clock(
      new Date(Math.floor(Date.now() / 60_000) * 60_000 + 5_000).toISOString(),
    )
    const { call, probes } = await start(h, clock)
    const before = clock.timers.size
    const added = await call('POST', '/v1/sources', {
      id: 'demo-site',
      name: '官网',
      workspace: WS,
      origin: 'internal',
      probe: { url: t.url(), every_minutes: 5 },
    })
    expect(added.status).toBe(201)
    // 写入返回时 probe:demo-site 已登记（多了它的计时），没有推进时钟。
    expect(clock.timers.size).toBe(before + 1)
    // 改成每 1 分钟：推进 1 分钟（不到 30 秒清扫前就该触发的那一分钟）就有一次探测。
    const edited = await call('POST', '/v1/sources/demo-site', {
      name: '官网',
      workspace: WS,
      origin: 'internal',
      probe: { url: t.url(), every_minutes: 1 },
    })
    expect(edited.status).toBe(200)
    await clock.advance(55_000)
    await settle(probes, t, 1)
    expect(t.requests.length).toBe(1)
    const removed = await call('POST', '/v1/sources/demo-site/remove', {})
    expect(removed.status).toBe(200)
    expect(clock.timers.size).toBe(before)
    await clock.advance(120_000)
    await Bun.sleep(100)
    expect(t.requests.length).toBe(1)
  })

  test('中枢停了两小时：列表与详情写"自 <时间> 起没收到新数据"、不写原因；密钥缺失写原因；探测成功后正常', async () => {
    const h = await home()
    const t = await target()
    writeSource(h, 'demo-site', t.url(), 5)
    writeFileSync(
      join(raindownPaths(h).config, 'sources', 'locked-site.yaml'),
      `name: 带密钥\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${t.url()}\n  every_minutes: 5\n  authorization: secret://probe/missing\n`,
    )
    const clock = new Clock(
      new Date(Math.floor(Date.now() / 60_000) * 60_000 + 5_000).toISOString(),
    )
    const first = await start(h, clock)
    const ok1 = await first.call('POST', '/v1/sources/demo-site/probe', {})
    expect(ok1.body.data.code).toBe('ok')
    const last = new Date(clock.time).toISOString()
    const locked = await first.call('POST', '/v1/sources/locked-site/probe', {})
    expect(locked.body.data.code).toBe('secret_missing')
    await hub?.stop()
    hub = undefined
    clock.time += 2 * 60 * 60_000
    const again = await start(h, clock)
    const shown = await again.call('GET', '/v1/sources/demo-site')
    expect(shown.body.data.status).toEqual({
      state: 'interrupted',
      since: last,
      last_received_at: last,
    })
    const text = sourceShowOp.human?.(shown.body.data as never) ?? ''
    expect(text.includes(`状态：监测中断（自 ${last} 起没收到新数据）`)).toBe(true)
    expect(text.includes('原因')).toBe(false)
    const list = await again.call('GET', '/v1/sources')
    const listed = sourceListOp.human?.(list.body.data as never) ?? ''
    expect(listed.includes(`监测中断（自 ${last} 起没收到新数据）`)).toBe(true)
    expect(listed.includes('原因：取不到登记的密钥')).toBe(true)
    // 下一次探测成功后正常。
    expect((await again.call('POST', '/v1/sources/demo-site/probe', {})).body.data.code).toBe('ok')
    expect((await again.call('GET', '/v1/sources/demo-site')).body.data.status.state).toBe('ok')
  })
})
