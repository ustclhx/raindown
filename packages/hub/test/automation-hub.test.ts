import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { READONLY_TASK_NOTE, raindownPaths } from '@raindown/core'
import { stringify } from 'yaml'
import { openLedger } from '../src/ledger/store.ts'
import { MIN, triageRule } from './automation-fixtures.ts'
import { staleNote } from './brain-pages.ts'
import { startTarget } from './probe-target.ts'
import { cleanRoots, roleSecret, writePrincipal } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import {
  finished,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  WS,
} from './wake-hub-fixtures.ts'

/**
 * 自动化规则在真实中枢里（add-observations-and-triage 第 4 节）：经真实的收数据口开任务并叫醒规则主人
 * （role-wake"自动化开的任务"），上限与配置不当不叫醒；定时规则停机错过的不补（scheduler）。
 */

const roots: string[] = []
const hubs: WakeHub[] = []
const receivers: WakeReceiver[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop()
  for (const r of receivers.splice(0)) r.stop()
  cleanRoots(roots)
})

function writeSource(home: string, id: string, body: Record<string, unknown>) {
  mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
  writeFileSync(
    join(raindownPaths(home).config, 'sources', `${id}.yaml`),
    stringify(
      Object.fromEntries(
        Object.entries({ name: id, workspace: WS, writers: [], ...body }).filter(
          ([, v]) => v !== undefined,
        ),
      ),
    ),
  )
}

/** 给角色写上叫醒方式与规则（像手改文件一样，下一批数据即生效）。 */
function withRules(home: string, id: string, wake: Record<string, unknown>, rules: unknown[]) {
  writePrincipal(home, id, {
    name: `角色 ${id}`,
    kind: 'automated',
    workspaces: [WS],
    can: [],
    wake,
    automation: rules,
  })
}

test('自动化开的任务：100 次失败只开一张、恰好叫醒一次；到上限与配置不当都不叫醒', async () => {
  const rx = startReceiver()
  receivers.push(rx)
  const h = await startWakeHub(roots, [
    { id: 'aa', n: 2, wake: { url: rx.url('aa') } },
    { id: 'bb', n: 3, wake: { url: rx.url('bb') } },
  ])
  hubs.push(h)
  writeSource(h.home, 'site', { origin: 'internal' })
  writeSource(h.home, 'feed', { origin: 'external' })
  withRules(h.home, 'aa', { url: rx.url('aa') }, [triageRule({ per_day: 1 })])
  // bb 不能读外部内容，却给外部数据源写了规则：配置不当。
  withRules(h.home, 'bb', { url: rx.url('bb') }, [
    triageRule({ when: { on: 'data', source: 'feed' } }),
  ])
  const put = (source: string, status: 'fail' | 'ok') =>
    h.call('POST', `/v1/data/${source}`, h.userToken, { samples: [{ status }] })

  for (let i = 0; i < 100; i++) {
    const r = await put('site', 'fail')
    expect([r.status, r.body.data.judged]).toEqual([200, true])
  }
  const events = await h.events()
  const created = events.filter((e) => e.type === 'task.created')
  expect(created.length).toBe(1)
  const task = created[0]?.task_id as string
  expect(created[0]?.payload.wake_plan?.role).toBe('aa')
  expect(created[0]?.payload.readonly).toBe(true)
  expect(events.filter((e) => e.type.startsWith('observation.')).length).toBe(1)
  expect(await finished(h, task, 'aa')).toBe('ok')
  expect(rx.count('aa')).toBe(1)

  // 已有任务时的复发只附加观察，即使额度已用完也不再叫醒。
  for (let i = 0; i < 3; i++) await put('site', 'ok')
  for (let i = 0; i < 3; i++) await put('site', 'fail')
  expect(
    (await h.events())
      .filter((e) => e.type === 'observation.crossed')
      .map((e) => e.payload.outcome),
  ).toEqual(['opened', 'attached'])

  // 结束这张、恢复、再坏：今天已开 1 张（per_day 1），只记上限，不开任务、不叫醒。
  expect((await h.call('POST', `/v1/tasks/${task}/cancel`, h.userToken, {})).status).toBe(200)
  for (let i = 0; i < 3; i++) await put('site', 'ok')
  for (let i = 0; i < 3; i++) await put('site', 'fail')
  const after = await h.events()
  const fired = after.filter((e) => e.type === 'automation.fired')
  expect(fired.map((e) => [e.payload.role, e.payload.outcome])).toEqual([['aa', 'limit_reached']])
  expect(after.filter((e) => e.type === 'task.created').length).toBe(1)

  // 配置不当的 bb：外部数据源连续失败，只记原因，不开任务、不叫醒。
  for (let i = 0; i < 3; i++) await put('feed', 'fail')
  const last = await h.events()
  const bb = last.filter((e) => e.type === 'automation.fired' && e.payload.role === 'bb')
  expect(bb.map((e) => [e.payload.outcome, e.payload.detail_code])).toEqual([
    ['misconfigured', 'external_reader_required'],
  ])
  expect(last.filter((e) => e.type === 'task.created').length).toBe(1)
  // 收件箱：两个受阻条目（每条规则每天一个）。
  const items = last.filter(
    (e) => e.type === 'inbox.item_created' && e.payload.source === 'automation',
  )
  expect(items.length).toBe(2)
  await Bun.sleep(100)
  expect([rx.count('aa'), rx.count('bb')]).toEqual([1, 0])
}, 30_000)

test('停机错过定时规则：每天 09:00 的规则在 08:00–10:00 停机，启动后不补开，次日 09:00 照常开', async () => {
  const day = new Date(2026, 11, 21, 8, 0, 0).getTime()
  const clock = new FakeClock(day)
  const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }], { clock })
  hubs.push(h)
  writePrincipal(h.home, 'aa', {
    name: '角色 aa',
    kind: 'automated',
    workspaces: [WS],
    can: [],
    automation: [
      {
        id: 'morning',
        when: { on: 'schedule', daily_at: '09:00', workspace: WS },
        if: { check: 'knowledge_signals' },
        // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
        then: { open: 'task', goal: '整理昨天的情况' },
      },
    ],
  })
  staleNote(h.home, 'old', WS)
  // 等一次核对（30 秒清扫）把 auto: 规则登记上，再停机。
  await clock.advance(60_000)
  await h.hub.stop()
  clock.time = new Date(2026, 11, 21, 10, 0, 0).getTime()
  await h.restart()
  await clock.advance(60_000)
  const created = async () => (await h.events()).filter((e) => e.type === 'task.created').length
  expect(await created()).toBe(0)
  // 次日 09:00 开一张。
  await clock.advance(new Date(2026, 11, 22, 9, 0, 30).getTime() - clock.time)
  // 到点回调先异步取知识库快照再写账（add-reviewed-knowledge D15）：等它写完。
  let events = await h.events()
  for (let i = 0; i < 100 && !events.some((e) => e.type === 'automation.fired'); i++) {
    await Bun.sleep(20)
    events = await h.events()
  }
  const fired = events.filter((e) => e.type === 'automation.fired')
  expect(fired.map((e) => [e.payload.outcome, e.payload.planned_at])).toEqual([
    ['opened', new Date(2026, 11, 22, 9, 0, 0).toISOString()],
  ])
  expect(await created()).toBe(1)
}, 60_000)

test('分诊任务的样子：探测连续 3 次 503 开出分诊任务，领取后的说明有目标、只读那一句、观察一节，不超过 8192 字节', async () => {
  const target = await startTarget((_q, res) => {
    res.statusCode = 503
    res.end()
  })
  try {
    const clock = new FakeClock(Math.floor(Date.now() / MIN) * MIN + 30_000)
    let probes: { inflight(): number } | undefined
    const h = await startWakeHub(roots, [{ id: 'aa', n: 2, can: ['data_query'] }], {
      clock,
      probe: {
        onReady: (s) => {
          probes = s.probes
        },
      },
    })
    hubs.push(h)
    writeSource(h.home, 'site-health', {
      origin: 'internal',
      writers: undefined,
      probe: { url: target.url(), every_minutes: 1 },
    })
    writePrincipal(h.home, 'aa', {
      name: '角色 aa',
      kind: 'automated',
      workspaces: [WS],
      can: ['data_query'],
      automation: [triageRule({ when: { on: 'data', source: 'site-health' } })],
    })
    // 等核对登记上探测，再推进三分钟：探测三次。
    for (let i = 1; i <= 4; i++) {
      await clock.advance(MIN)
      for (let k = 0; k < 200 && (probes?.inflight() ?? 0) > 0; k++) await Bun.sleep(10)
    }
    // 探测写采样在读完数据源文件之后（异步），等账本里出现开单。
    let created = (await h.events()).filter((e) => e.type === 'task.created')
    for (let k = 0; k < 200 && created.length === 0; k++) {
      await Bun.sleep(10)
      created = (await h.events()).filter((e) => e.type === 'task.created')
    }
    expect(created.length).toBe(1)
    const id = created[0]?.task_id as string
    const claimed = await h.call('POST', `/v1/tasks/${id}/claim`, roleSecret(2), {})
    expect(claimed.status).toBe(200)
    const brief = claimed.body.data.brief
    expect(brief.goal).toBe('看一下 site-health')
    expect(brief.readonly).toBe(READONLY_TASK_NOTE)
    expect(brief.observation.items.map((x: { kind: string }) => x.kind)).toEqual(['crossed'])
    const samples: { status?: string; code?: string; value?: number }[] = brief.observation.samples
    expect(samples.length).toBe(3)
    expect(
      samples.every(
        (s) => s.status === 'fail' && typeof s.code === 'string' && typeof s.value === 'number',
      ),
    ).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(brief)) <= 8192).toBe(true)
  } finally {
    await target.close()
  }
}, 60_000)

test('跨零点重启时即使启动备份先写了事件，也关掉昨日受阻条目', async () => {
  const clock = new FakeClock(new Date(2026, 11, 21, 23, 50).getTime())
  const h = await startWakeHub(roots, [{ id: 'aa', n: 2 }], { clock })
  hubs.push(h)
  writeSource(h.home, 'site', { origin: 'external' })
  writePrincipal(h.home, 'aa', { kind: 'automated', automation: [triageRule()] })
  await h.call('POST', '/v1/data/site', h.userToken, {
    samples: Array.from({ length: 3 }, () => ({ status: 'fail' })),
  })
  expect(
    (await h.events()).filter(
      (e) => e.type === 'inbox.item_created' && e.payload.source === 'automation',
    ),
  ).toHaveLength(1)
  await h.hub.stop()
  clock.time += 20 * MIN
  // 模拟启动时在调度器初始化前已补做备份。
  const ledger = await openLedger(raindownPaths(h.home).ledgerDb)
  try {
    expect(
      ledger.append(
        {
          type: 'hub.backup_done',
          payload: { path: 'state/backups/x.db', size_bytes: 1, duration_ms: 1 },
        },
        { actor: 'hub', at: clock.now() },
      ).ok,
    ).toBe(true)
  } finally {
    ledger.close()
  }
  await h.restart()
  expect(
    (await h.events()).filter(
      (e) => e.type === 'inbox.item_closed' && e.payload.reason === 'day_over',
    ),
  ).toHaveLength(1)
}, 30000)
