import { afterEach, expect, test } from 'bun:test'
import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import type { EventInput } from '../src/index.ts'
import type { WakeTransport } from '../src/wake/sender.ts'
import { type FlowHub, flowHome, HOUR, openFlowHub } from './flow-hub-fixtures.ts'
import { LEGACY_RUNS, LEGACY_WS } from './flow-states.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * 升级前开始的运行（add-playbook-flows 1.6）：账本是上一版程序走出来的（`fixtures/flows-v1`）。
 * 走完的只看，没走完的只能停掉。
 */

const MIN = 60_000
let h: FlowHub
let called: string[]
/** `held` 领走最后一份以后几分钟打开。 */
async function upgraded() {
  const at = await flowHome([LEGACY_WS])
  copyFileSync(
    join(import.meta.dir, 'fixtures', 'flows-v1', 'ledger.db'),
    raindownPaths(at.home).ledgerDb,
  )
  called = []
  const clock = new FakeClock(Date.parse('2026-12-25T18:00:00Z'))
  const wake: WakeTransport = {
    async url({ url, onSent }) {
      called.push(url.pathname)
      onSent?.()
      return 'ok'
    },
    command: () => {
      throw new Error('不该在本机起命令')
    },
  }
  h = await openFlowHub(at, { clock, inbox: true, wake })
  for (const id of ['aa', 'bb', 'cc', 'demo-bot'])
    h.edit(id, { wake: { url: `http://127.0.0.1:9/${id}` } })
  return h
}
afterEach(() => h?.drop())

const legacy = (id: string) => {
  const r = h.service.run(id)
  if (!r.ok || !r.data.legacy) throw new Error('不是升级前的运行')
  return r.data
}
/** 全部投影逐行。 */
const rows = () =>
  Object.values(LEGACY_RUNS).map((id) => [
    h.store.flowRun(id),
    h.store.flowRunSeq(id),
    h.store.flowTasks(id).map((t) => [h.store.getTask(t), h.store.taskClaims(t)]),
  ])

test('打开以前走完的：每件活和它的结果都在，没有能改变它的；重建两次相同，当天的份数没变', async () => {
  await upgraded()
  const day = ['2026-12-25T00:00:00Z', '2026-12-26T00:00:00Z'] as const
  const [before, seats] = [rows(), h.store.flowSeatsBetween(LEGACY_WS, ...day)]
  const run = legacy(LEGACY_RUNS.done)
  expect(run).toMatchObject({ name: '先分路再写', status: 'done', offers: [] })
  expect([run.started_at < (run.ended_at ?? ''), run.ask.length > 0]).toEqual([true, true])
  // 跳过的那一步没有任务；退回重做的在原来那张上，不另多一张。
  expect(run.tasks.map((t) => [t.goal, t.who?.id, t.status])).toEqual([
    ['先看要不要写长的', 'aa', 'done'],
    ['写成一稿', 'demo-bot', 'done'],
    ['复核这一稿', 'bb', 'done'],
  ])
  for (const t of run.tasks) expect(h.store.taskSubmissions(t.id).length).toBeGreaterThan(0)
  expect(legacy(LEGACY_RUNS.stopped)).toMatchObject({ status: 'stopped', offers: [] })
  for (let i = 0; i < 2; i++) {
    expect(h.store.rebuild().ok).toBe(true)
    expect([rows(), h.store.flowSeatsBetween(LEGACY_WS, ...day)]).toEqual([before, seats])
  }
})

test('没走完就升级：没领的领不到，手上的照收但不推进；只能停掉，停掉以后都取消、不再等你', async () => {
  await upgraded()
  const open = ['paused', 'held', 'partway'] as const
  await h.runtime.sweep()
  await h.reactor?.idle()
  expect(
    h.service
      .waitingForYou(null)
      .map((w) => w.run_id)
      .sort(),
  ).toEqual(open.map((k) => LEGACY_RUNS[k]).sort())
  const box = async () => (await h.good(h.user('GET', '/v1/inbox'))).items as { body: string }[]
  const mine = await box()
  expect(mine).toHaveLength(3)
  for (const { body } of mine) expect(body).toContain('升级前开始的')
  for (const k of open)
    expect(legacy(LEGACY_RUNS[k]).offers).toEqual([{ op: 'stop', blocked: null }])

  const id = LEGACY_RUNS.partway
  const [first, second] = h.store.flowTasks(id) as [string, string]
  const tasks = () => h.store.flowTasks(id).length
  const made = tasks()
  const refused = await h.as('bb', 'POST', `/v1/tasks/${second}/claim`, {})
  expect([refused.status, refused.body.error.code]).toEqual([409, 'flow_paused'])
  await h.good(
    h.report('aa', first, {
      status: 'ready',
      summary: '写好了',
      fields: { plan: '# 一稿\n\n写清楚要做什么。', unsure: '费用没核实' },
    }),
  )
  expect(h.store.getTask(first)?.status).toBe('done')
  // 合稿那位领着返工的一份，也照收。
  const redo = h.store.flowTasks(LEGACY_RUNS.held).find((t) => h.store.activeClaim(t)) as string
  await h.good(
    h.report('demo-bot', redo, {
      status: 'ready',
      summary: '改好了',
      fields: { plan: '# 第二稿\n\n补了出处。', choices: '补了出处' },
    }),
  )
  h.clock.time += HOUR
  await h.runtime.sweep()
  await h.clock.advance(20 * MIN)
  expect(tasks()).toBe(made)
  expect(h.store.flowTasks(LEGACY_RUNS.held)).toHaveLength(5)
  expect(called).toEqual([])
  expect(h.store.getTask(second)).toMatchObject({ status: 'queued', contract: { assignee: 'bb' } })

  const seq = legacy(id).seq
  for (const op of [
    { op: 'more_time', hours: 1 },
    { op: 'swap', step: 'draft', seat: 2, to: 'cc' },
  ] as const)
    expect((await h.service.decide(id, op, seq)).ok).toBe(false)
  for (const k of open) {
    const r = await h.service.decide(LEGACY_RUNS[k], { op: 'stop' }, legacy(LEGACY_RUNS[k]).seq)
    expect(r.ok).toBe(true)
    expect(legacy(LEGACY_RUNS[k])).toMatchObject({ status: 'stopped', offers: [] })
    for (const t of legacy(LEGACY_RUNS[k]).tasks)
      expect(['done', 'failed', 'cancelled']).toContain(t.status)
  }
  await h.reactor?.idle()
  expect([h.service.waitingForYou(null), await box()]).toEqual([[], []])
  const after = rows()
  for (let i = 0; i < 2; i++) {
    expect(h.store.rebuild().ok).toBe(true)
    expect(rows()).toEqual(after)
  }
})

test('旧的写法只读得回来，不能再写：没有固定版本的开始，账本不收', async () => {
  await upgraded()
  const old = h.store.eventsByPayload('flow.started', 'run_id', LEGACY_RUNS.done)[0]
  if (old === undefined) throw new Error('旧账本里没有这次运行')
  const payload = { ...old.payload, run_id: 'r-0123456789abcdef', key: 'other' }
  const r = h.store.append({ type: 'flow.started', workspace: LEGACY_WS, payload } as EventInput, {
    actor: 'user',
  })
  expect(r.ok ? '' : r.error.message).toBe('开始一次运行要带固定下来的做法、页和规范')
})
