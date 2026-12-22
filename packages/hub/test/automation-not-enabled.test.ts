import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  automationRule,
  judge,
  loadSource,
  raindownPaths,
  snapshotOf,
  subjectKey,
} from '@raindown/core'
import { stringify } from 'yaml'
import { observationsPath, openObservations } from '../src/data/observations.ts'
import { openLedger, type RunningHub, runHub } from '../src/index.ts'
import { portReleased, startTarget } from './probe-target.ts'
import { cleanRoots, roleHome, writePrincipal } from './roles-fixtures.ts'

/**
 * "还没打开"的断言（add-observations-and-triage tasks"还没打开"；1B 建立，之后只追加、不放宽）。
 *
 * 1B：带规则（连续失败 1 次 → 分诊）的角色文件和一个数据源都在，经生产路径写一条 fail
 * （1B 时是采样文件的写入函数，第 2 节起是真实的 `POST /v1/data/:source`），账本里没有
 * `observation.*`、`automation.fired`，任务数不变。正向对照：直接调用 1A 的判定函数，结果是越线。
 */

const roots: string[] = []
let hub: RunningHub | null = null
afterEach(async () => {
  await hub?.stop()
  hub = null
  cleanRoots(roots)
})

const RULE = {
  id: 'site-down',
  when: { on: 'data', source: 'site' },
  if: { check: 'consecutive_failures', n: 1 },
  // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
  then: { open: 'triage', goal: '看一下 {source}' },
}

test('数据段：写一条 fail 不产生任何监测或自动化事件，任务数不变；判定函数本身会判越线', async () => {
  const home = await roleHome(roots)
  writePrincipal(home, 'triage-bot', { name: '分诊', kind: 'automated', automation: [RULE] })
  mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
  writeFileSync(
    join(raindownPaths(home).config, 'sources', 'site.yaml'),
    stringify({ name: '官网', workspace: 'ws/demo', origin: 'internal', writers: [] }),
  )
  const source = await loadSource(home, 'site')
  if (!source.ok) throw new Error(source.error.message)
  const rule = automationRule.parse(RULE)

  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  const userToken = (await Bun.file(raindownPaths(home).hubToken).text()).trim()
  const tasks = async () =>
    (
      (await (
        await fetch(`${hub?.url}/v1/tasks`, { headers: { Authorization: `Bearer ${userToken}` } })
      ).json()) as { data: { tasks: unknown[] } }
    ).data.tasks.length
  const before = await tasks()

  // 经真实的收数据口写（本人是能触发规则的写入者）。
  const put = await fetch(`${hub.url}/v1/data/site`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ samples: [{ subject: 'home', status: 'fail' }] }),
  })
  const putBody = (await put.json()) as { data: { judged: boolean } }
  expect([put.status, putBody.data.judged]).toEqual([200, false])
  // 给后台一点时间：即使有监听者也来得及写。
  await Bun.sleep(200)
  expect(await tasks()).toBe(before)
  await hub.stop()
  hub = null
  const store = await openObservations(observationsPath(home))
  const window = store.read(snapshotOf(source.data))
  store.close()
  expect(window.map((s) => [s.status, s.writer])).toEqual([['fail', 'user']])

  const ledger = await openLedger(raindownPaths(home).ledgerDb)
  const types = ledger.eventsAfter(0, {}, 10_000).map((e) => e.type)
  ledger.close()
  expect(
    types.filter(
      (t) =>
        t === 'task.created' ||
        t.startsWith('observation.') ||
        t === 'automation.fired' ||
        t === 'task.observed',
    ),
  ).toEqual([])

  // 正向对照：同样这条采样，1A 的判定函数判越线。
  if (rule.if.check !== 'consecutive_failures') throw new Error('夹具规则应是连续失败')
  const verdict = judge({
    check: rule.if,
    source: snapshotOf(source.data),
    subject_key: subjectKey('home'),
    state: 'normal',
    bound: null,
    bound_observed_at: null,
    interval_ms: null,
    samples: window.map((s) => ({
      lib: store.libraryId,
      row: s.row,
      received_at: s.received_at,
      observed_at: s.observed_at,
      writer: s.writer,
      source: s.source,
      workspace: s.workspace,
      origin: s.origin,
      subject_key: s.subject_key,
      status: s.status,
      value: s.value,
      fields: s.fields,
    })),
  })
  expect(verdict.verdict).toBe('crossed')
})

test('探测段（第 3 节）：计划探测写下一条 fail，不产生任何监测或自动化事件，任务数不变', async () => {
  const home = await roleHome(roots)
  writePrincipal(home, 'triage-bot', { name: '分诊', kind: 'automated', automation: [RULE] })
  const target = await startTarget((_q, res) => {
    res.statusCode = 503
    res.end()
  })
  try {
    mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
    writeFileSync(
      join(raindownPaths(home).config, 'sources', 'site.yaml'),
      stringify({
        name: '官网',
        workspace: 'ws/demo',
        origin: 'internal',
        probe: { url: target.url(), every_minutes: 1 },
      }),
    )
    const clock = {
      // 从此刻附近起（采样按真实时间判断有没有过期），停在某分钟的第 30 秒。
      t: Math.floor(Date.now() / 60_000) * 60_000 + 30_000,
      timers: new Map<number, { at: number; fn: () => void | Promise<void> }>(),
      id: 0,
    }
    const hubClock = {
      now: () => clock.t,
      setTimeout(fn: () => void | Promise<void>, ms: number) {
        const id = ++clock.id
        clock.timers.set(id, { at: clock.t + ms, fn })
        return () => {
          clock.timers.delete(id)
        }
      },
    }
    let probes: { inflight(): number } | undefined
    const started = await runHub({
      home,
      port: 0,
      clock: hubClock,
      logger: { info() {}, warn() {} },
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
    // 推进到下一分钟：探测触发一次。
    const until = clock.t + 60_000
    for (;;) {
      const next = [...clock.timers].sort((a, b) => a[1].at - b[1].at)[0]
      if (!next || next[1].at > until) break
      clock.t = next[1].at
      clock.timers.delete(next[0])
      await next[1].fn()
    }
    clock.t = until
    await target.waitRequests(1)
    for (let i = 0; i < 200 && (probes?.inflight() ?? 0) > 0; i++) await Bun.sleep(10)
    await Bun.sleep(200)
    await hub.stop()
    hub = null

    const store = await openObservations(observationsPath(home))
    const window = store.read({ id: 'site', workspace: 'ws/demo', origin: 'internal' })
    store.close()
    expect(window.map((s) => [s.status, s.writer])).toEqual([['fail', 'hub']])
    const ledger = await openLedger(raindownPaths(home).ledgerDb)
    const types = ledger.eventsAfter(0, {}, 10_000).map((e) => e.type)
    ledger.close()
    expect(
      types.filter(
        (t) =>
          t === 'task.created' ||
          t.startsWith('observation.') ||
          t === 'automation.fired' ||
          t === 'task.observed',
      ),
    ).toEqual([])
  } finally {
    await target.close()
    expect(await portReleased(target.port)).toBe(true)
  }
})
