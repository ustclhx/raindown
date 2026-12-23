import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome, raindownPaths } from '@raindown/core'
import {
  createScheduler,
  type HubClock,
  type InternalRule,
  type LedgerStore,
  openLedger,
  runHub,
} from '../src/index.ts'
import { must } from './ledger-helpers.ts'

/** 正常运行时逐个触发定时器；睡眠时只推进墙钟，恢复回调可按任意顺序执行。 */
class Clock implements HubClock {
  time = Date.parse('2026-10-24T08:59:00Z')
  mono = 0
  timers = new Map<number, { at: number; callback: () => void | Promise<void> }>()
  nextId = 0
  now = () => this.time
  monotonic = () => this.mono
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
      this.mono += next[1].at - this.time
      this.time = next[1].at
      this.timers.delete(next[0])
      await next[1].callback()
    }
    this.mono += until - this.time
    this.time = until
  }
  async wake(ms: number, latestFirst = false) {
    this.time += ms
    const due = [...this.timers]
      .filter(([, timer]) => timer.at <= this.time)
      .sort((a, b) => (latestFirst ? b[1].at - a[1].at : a[1].at - b[1].at))
    for (const [id, timer] of due) {
      if (!this.timers.delete(id)) continue
      await timer.callback()
    }
  }
}
const quiet = { info() {}, warn() {} }
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'raindown-scheduler-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  must(await initRaindownHome(home))
  const clock = new Clock()
  const ledger = await openLedger(raindownPaths(home).ledgerDb, { now: clock.now })
  cleanups.push(() => ledger.close())
  /** 触发记录：[规则 id, 计划时间, 是否补发]。 */
  const fires: [string, string, boolean][] = []
  const rule = (id = 'inbox:hourly', cron = '0 * * * *'): InternalRule => ({
    id,
    cron,
    onFire: (planned, missed) => void fires.push([id, planned.toISOString(), missed]),
  })
  const start = (rules: InternalRule[] = [rule()]) => {
    const scheduler = createScheduler({ ledger, clock, logger: quiet })
    cleanups.push(() => scheduler.stop())
    must(scheduler.setInternalRules('inbox:', rules))
    return scheduler
  }
  /** 停机前写一条事件：停机期间错过的触发从账本最后一条事件算起。 */
  const mark = () =>
    must(
      ledger.append(
        { type: 'hub.rebuilt', payload: { events_replayed: 0, duration_ms: 0 } },
        { actor: 'hub' },
      ),
    )
  return { home, clock, ledger, fires, rule, start, mark }
}

describe('内部定时规则（add-m1-inbox D8）', () => {
  test('准点触发；停机后马上重启不重复，停机八小时只补发最近一次，后续准点', async () => {
    const f = await fixture()
    const first = f.start()
    await f.clock.advance(60_000)
    expect(f.fires).toEqual([['inbox:hourly', '2026-10-24T09:00:00.000Z', false]])
    f.mark()
    first.stop()
    await f.clock.advance(30_000)
    const second = f.start()
    second.resume()
    expect(f.fires).toHaveLength(1)
    f.mark()
    second.stop()
    await f.clock.advance(8 * 3600_000)
    f.start().resume()
    await f.clock.advance(3600_000)
    expect(f.fires.slice(1)).toEqual([
      ['inbox:hourly', '2026-10-24T17:00:00.000Z', true],
      ['inbox:hourly', '2026-10-24T18:00:00.000Z', false],
    ])
  })

  test.each([false, true])('睡眠八小时只补发一次；唤醒通知先执行=%s', async (notifyFirst) => {
    const f = await fixture()
    const scheduler = f.start()
    await f.clock.advance(60_000)
    if (notifyFirst) {
      f.clock.time += 8 * 3600_000
      scheduler.resume()
    } else {
      await f.clock.wake(8 * 3600_000)
      scheduler.resume()
    }
    scheduler.resume()
    expect(f.fires).toEqual([
      ['inbox:hourly', '2026-10-24T09:00:00.000Z', false],
      ['inbox:hourly', '2026-10-24T17:00:00.000Z', true],
    ])
    expect(f.clock.timers.size).toBe(1)
  })

  test('按本机时区计算每日时刻', async () => {
    const f = await fixture()
    f.clock.time = new Date(2026, 9, 24, 8, 59).getTime()
    f.start([f.rule('inbox:daily', '0 9 * * *')])
    await f.clock.advance(60_000)
    expect(f.fires).toEqual([['inbox:daily', new Date(2026, 9, 24, 9).toISOString(), false]])
  })

  test('长定时器分段等待、时钟回拨后继续按绝对计划时间触发', async () => {
    const f = await fixture()
    f.clock.time = new Date(2026, 9, 24).getTime()
    f.start([f.rule('inbox:yearly', '0 0 1 1 *')])
    expect([...f.clock.timers.values()][0]?.at).toBe(f.clock.time + 2_147_483_647)
    await f.clock.advance(2_147_483_647)
    expect(f.fires).toHaveLength(0)
    f.clock.time -= 3600_000
    const newYear = new Date(2027, 0, 1)
    await f.clock.advance(newYear.getTime() - f.clock.time)
    expect(f.fires).toEqual([['inbox:yearly', newYear.toISOString(), false]])
  })

  test('id 必须带命名空间、cron 写错时整组不生效；替换后旧规则不再触发，停止后没有定时器', async () => {
    const f = await fixture()
    const scheduler = f.start()
    for (const rules of [[f.rule('digest')], [f.rule('inbox:x', '61 * * * *')]]) {
      const r = scheduler.setInternalRules('inbox:', rules)
      expect(!r.ok && r.error.code).toBe('invalid_rule')
    }
    expect(scheduler.setInternalRules('inbox', []).ok).toBe(false)
    await f.clock.advance(60_000)
    expect(f.fires).toHaveLength(1)
    must(scheduler.setInternalRules('inbox:', []))
    await f.clock.advance(3600_000)
    expect(f.fires).toHaveLength(1)
    must(scheduler.setInternalRules('inbox:', [f.rule()]))
    expect(f.clock.timers.size).toBe(1)
    scheduler.stop()
    expect(f.clock.timers.size).toBe(0)
  })
})

/** 中枢自己登记的日报规则（每天 08:30）写下的日报日期。 */
const reports = (ledger: LedgerStore) =>
  ledger.eventsAfter(0).flatMap((e) => (e.type === 'report.daily' ? [e.payload.date] : []))

/** 停机、睡眠都从 10 月 24 日 08:00 开始，跨过当天 08:30。 */
async function hubFixture() {
  const f = await fixture()
  f.clock.time = new Date(2026, 9, 24, 8).getTime()
  f.ledger.close()
  // fixture 中的连接已关闭；只在中枢停止后才重新打开账本。
  cleanups.pop()
  const run = async (o: Partial<Parameters<typeof runHub>[0]> = {}) =>
    must(await runHub({ home: f.home, port: 0, clock: f.clock, logger: quiet, ...o }))
  const read = async <T>(use: (ledger: LedgerStore) => T) => {
    const ledger = await openLedger(raindownPaths(f.home).ledgerDb)
    try {
      return use(ledger)
    } finally {
      ledger.close()
    }
  }
  return { ...f, run, read }
}

test('runHub：停机后重启，启动过程先写了别的事件（备份、到期清扫）也照样补发错过的那次', async () => {
  const f = await hubFixture()
  await (await f.run()).stop()
  expect(await f.read(reports)).toEqual([])
  await f.clock.advance(8 * 3600_000)
  let wrote = false
  const restarted = await f.run({
    wake: {
      // 启动清扫在 `hub.started` 之后、调度器建好之前同步执行：在这里写一条时间是"现在"的事件。
      pickupOverdue: (ledger: unknown) => {
        if (wrote) return 0
        wrote = true
        must(
          (ledger as LedgerStore).append(
            { type: 'hub.rebuilt', payload: { events_replayed: 0, duration_ms: 0 } },
            { actor: 'hub' },
          ),
        )
        return 0
      },
    },
  })
  await restarted.stop()
  expect(wrote).toBe(true)
  expect(await f.read(reports)).toEqual(['2026-10-23'])
})

test.each([false, true])(
  'runHub：真实睡眠检测通知补发；旧调度回调先执行=%s',
  async (latestFirst) => {
    const f = await hubFixture()
    const hub = await f.run()
    cleanups.push(() => hub.stop())
    await f.clock.wake(8 * 3600_000, latestFirst)
    await hub.stop()
    await f.read((ledger) => {
      expect(ledger.eventsAfter(0).filter((e) => e.type === 'hub.resumed')).toHaveLength(1)
      expect(reports(ledger)).toEqual(['2026-10-23'])
    })
    expect(f.clock.timers.size).toBe(0)
  },
)
