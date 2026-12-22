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
import {
  cleanRoots,
  commitPrincipals,
  roleHome,
  roleRecord,
  roleSecret,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * "还没打开"的断言（add-observations-and-triage tasks"还没打开"；1B 建立，之后只追加、不放宽）。
 *
 * 数据段（第 4 节已反转）：带规则（连续失败 1 次 → 分诊）的角色有有效凭据、数据源在，经真实的
 * `POST /v1/data/:source` 或计划探测写一条 fail，恰好开出一张任务、一条 `observation.crossed{ opened }`，
 * 没有别的自动化事件。
 *
 * 审查段（第 7 节已反转）：有 `when: delivered` 规则的角色存在时，一份 `general` 结果单经真实接口交上来，恰好开出
 * 一张审查任务、一条 `automation.fired{ trigger: delivered, outcome: opened }`；审查任务交了合格结果单，回执成功、
 * 检查已入账，并在同一批里有 `task.auto_closed{ review_submitted }`。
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

/** 规则主人有一份有效的角色凭据（夹具写进登记表）；没有凭据的规则只记"配置有问题"。 */
function ruleOwner(home: string) {
  writePrincipal(home, 'triage-bot', { name: '分诊', kind: 'automated', automation: [RULE] })
  writeRegistry(home, [roleRecord(1, 'triage-bot', 'automated')])
  writeCredentialFile(home, 1)
}

/** 自动化相关的事件：恰好一张任务、紧跟一条开单的越线。 */
const AUTOMATION_TYPES = (types: { type: string; payload: unknown }[]) =>
  types
    .filter(
      (e) =>
        e.type === 'task.created' ||
        e.type.startsWith('observation.') ||
        e.type === 'automation.fired' ||
        e.type === 'task.observed',
    )
    .map((e) =>
      e.type === 'observation.crossed'
        ? `${e.type}:${(e.payload as { outcome: string }).outcome}`
        : e.type,
    )

test('数据段：写一条 fail 恰好开一张分诊任务、一条开单的越线；判定函数本身也判越线', async () => {
  const home = await roleHome(roots)
  ruleOwner(home)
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
  expect([put.status, putBody.data.judged]).toEqual([200, true])
  await Bun.sleep(200)
  expect(await tasks()).toBe(before + 1)
  await hub.stop()
  hub = null
  const store = await openObservations(observationsPath(home))
  const window = store.read(snapshotOf(source.data))
  store.close()
  expect(window.map((s) => [s.status, s.writer])).toEqual([['fail', 'user']])

  const ledger = await openLedger(raindownPaths(home).ledgerDb)
  const types = ledger.eventsAfter(0, {}, 10_000)
  ledger.close()
  expect(AUTOMATION_TYPES(types)).toEqual(['task.created', 'observation.crossed:opened'])

  // 判定函数本身：同样这条采样，1A 的判定函数判越线。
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

test('探测段（第 3 节）：计划探测写下一条 fail，恰好开一张分诊任务、一条开单的越线', async () => {
  const home = await roleHome(roots)
  ruleOwner(home)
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
    const types = ledger.eventsAfter(0, {}, 10_000)
    ledger.close()
    expect(AUTOMATION_TYPES(types)).toEqual(['task.created', 'observation.crossed:opened'])
  } finally {
    await target.close()
    expect(await portReleased(target.port)).toBe(true)
  }
})

test('审查段（第 7 节）：交一份 general 结果单恰好开一张审查任务；审查任务交了合格结果单在同一批里自动结束', async () => {
  const home = await roleHome(roots)
  writePrincipal(home, 'aa', { name: '干活', kind: 'automated' })
  writePrincipal(home, 'reviewer', {
    name: '审查',
    kind: 'automated',
    automation: [
      {
        id: 'audit',
        when: { on: 'delivered' },
        if: { check: 'deliverable_is', names: ['general'] },
        // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
        then: { open: 'review', goal: '看一下 {task}' },
      },
    ],
  })
  commitPrincipals(home)
  writeRegistry(home, [roleRecord(1, 'aa', 'automated'), roleRecord(2, 'reviewer', 'automated')])
  writeCredentialFile(home, 1)
  writeCredentialFile(home, 2)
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
  const call = async (path: string, token: string, body: unknown) => {
    const res = await fetch(`${hub?.url}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    // biome-ignore lint/suspicious/noExplicitAny: 测试里读任意 JSON
    return { status: res.status, body: (await res.json()) as any }
  }
  const created = await call('/v1/delivery-tasks', userToken, {
    goal: '整理周报',
    workspace: 'ws/demo',
  })
  const t = created.body.data.task.id as string
  const claimed = await call(`/v1/tasks/${t}/claim`, roleSecret(1), {})
  const sent = await call(`/v1/tasks/${t}/report`, roleSecret(1), {
    claim_id: claimed.body.data.claim.claim_id,
    status: 'ready',
    summary: '整理好了',
    fields: { output: '见第三节' },
  })
  expect(sent.status).toBe(200)
  // 审查判定在提交之后延后执行：等账本里出现开单。
  const ledgerEvents = async () => {
    const ledger = await openLedger(raindownPaths(home).ledgerDb)
    try {
      return ledger.eventsAfter(0, {}, 10_000)
    } finally {
      ledger.close()
    }
  }
  let events = await ledgerEvents()
  for (let i = 0; i < 100 && !events.some((e) => e.type === 'automation.fired'); i++) {
    await Bun.sleep(20)
    events = await ledgerEvents()
  }
  const reviews = events.filter(
    (e) => e.type === 'task.created' && (e.payload as { review_of?: unknown }).review_of,
  )
  expect(reviews.length).toBe(1)
  expect(
    events
      .filter((e) => e.type === 'automation.fired')
      .map((e) => {
        const p = e.payload as { trigger: string; outcome: string }
        return `${p.trigger}:${p.outcome}`
      }),
  ).toEqual(['delivered:opened'])
  // 审查任务交合格结果单：回执成功、检查已入账，同一批里自动结束。
  const r = reviews[0]?.task_id as string
  const rc = await call(`/v1/tasks/${r}/claim`, roleSecret(2), {})
  const rs = await call(`/v1/tasks/${r}/report`, roleSecret(2), {
    claim_id: rc.body.data.claim.claim_id,
    status: 'ready',
    summary: '看过了',
    fields: { conclusion: '没发现问题', comments: '看了第三节' },
  })
  expect(rs.status).toBe(200)
  await hub.stop()
  hub = null
  const tail = (await ledgerEvents()).filter((e) => e.task_id === r).slice(-3)
  expect(tail.map((e) => e.type)).toEqual(['task.submitted', 'task.checked', 'task.auto_closed'])
  expect((tail[2]?.payload as { reason?: string } | undefined)?.reason).toBe('review_submitted')
})
