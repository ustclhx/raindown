import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { pageText } from './flow-page-fixtures.ts'
import {
  APP,
  broken,
  daily,
  local,
  OTHER,
  savePageAt,
  scheduleBench,
  turn,
} from './flow-schedule-fixtures.ts'

/** 自己开始：什么时候登记、时钟跳过和重复的钟点、登记不上怎么说（add-playbook-flows F5、2.1）。 */

setDefaultTimeout(30_000)
const zone = process.env.TZ
const inZone = (tz: string) => {
  process.env.TZ = tz
}
afterEach(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})
const fresh = scheduleBench()
const iso = (time: string) => new Date(local(time)).toISOString()

test('打开之前不会自己开：甲项目打开了，乙项目没有，第二天只有甲开了一次', async () => {
  const b = await fresh('2026-12-28T10:00')
  await b.open(daily(), '2026-12-28T10:00')
  await b.boot()
  expect(b.state()).toEqual({ next: iso('2026-12-29T09:00'), unregistered: null, last: null })
  expect(b.state('daily-check', OTHER)).toBeNull()
  expect(b.state('nowhere')).toBeNull()
  b.clock.time = local('2026-12-29T08:59')
  await b.until('2026-12-29T09:02')
  expect(b.records()).toEqual([['2026-12-29T09:00', 'started']])
  expect(b.runs().map((r) => r.workspace)).toEqual([APP])
  expect(b.state()).toEqual({
    ...{ next: iso('2026-12-30T09:00'), unregistered: null },
    last: { planned: '2026-12-29T09:00', state: 'started', run_id: b.runs()[0]?.run_id as string },
  })
})

test('三种写法都照点开始：每隔几分钟、每天、每周', async () => {
  const b = await fresh('2026-12-28T08:00')
  await b.open(daily({ every_minutes: 120 }, 'two-hours'), '2026-12-28T08:00')
  await b.open(daily({ daily_at: '10:00' }, 'each-day'), '2026-12-28T08:00')
  await b.open(daily({ weekly: { day: 'mon', at: '10:00' } }, 'each-week'), '2026-12-28T08:00')
  await b.open(daily({ weekly: { day: 'sun', at: '10:00' } }, 'sunday'), '2026-12-28T08:00')
  await b.boot()
  expect(b.state('two-hours')?.next).toBe(iso('2026-12-28T10:00'))
  expect(b.state('sunday')?.next).toBe(iso('2027-01-03T10:00'))
  b.clock.time = local('2026-12-28T09:59')
  await b.until('2026-12-28T10:01')
  for (const page of ['two-hours', 'each-day', 'each-week'])
    expect(b.records(page)).toEqual([['2026-12-28T10:00', 'started']])
  expect(b.records('sunday')).toEqual([])
  expect(b.state('each-week')?.next).toBe(iso('2027-01-04T10:00'))
})

test('时钟跳过 02:30 的那天记一条没开成，第二天照常；停着过去的也一样', async () => {
  inZone('America/New_York')
  for (const down of [false, true]) {
    const b = await fresh('2026-03-07T12:00')
    await b.open(daily({ daily_at: '02:30' }), '2026-03-07T12:00')
    await b.boot()
    // 2026-03-08 02:00 直接跳到 03:00；下一次写真会开的那天。
    expect(b.state()?.next).toBe(iso('2026-03-09T02:30'))
    if (down) await b.down('2026-03-08T12:00')
    else {
      b.clock.time = local('2026-03-08T01:59')
      await b.until('2026-03-08T04:00')
    }
    expect(b.records()).toEqual([['2026-03-08T02:30', 'not_on_time']])
    expect(b.state()?.last).toMatchObject({ state: 'missed', why: '那天的时钟跳过了 02:30' })
    b.clock.time = local('2026-03-09T02:29')
    await b.until('2026-03-09T02:32')
    expect(b.records()[1]).toEqual(['2026-03-09T02:30', 'started'])
  }
})

test('有两次 01:30 的那天只开一次', async () => {
  inZone('America/New_York')
  const b = await fresh('2026-10-31T12:00')
  await b.open(daily({ daily_at: '01:30' }), '2026-10-31T12:00')
  await b.boot()
  b.clock.time = local('2026-11-01T00:59')
  // 走过整个重复的一小时。
  await b.until('2026-11-01T03:00')
  expect(b.records()).toEqual([['2026-11-01T01:30', 'started']])
  expect(b.runs()).toHaveLength(1)
  expect(b.state()?.next).toBe(iso('2026-11-02T01:30'))
})

test('每隔几分钟的，隔的是真实时间：跳过的整点不算没开成，接着的照常开', async () => {
  inZone('America/New_York')
  for (const [minutes, planned] of [
    [60, ['2026-03-08T01:00', '2026-03-08T03:00', '2026-03-08T04:00']],
    [120, ['2026-03-08T03:00', '2026-03-08T04:00']],
  ] as const) {
    const b = await fresh('2026-03-08T00:30')
    await b.open(daily({ every_minutes: minutes }), '2026-03-08T00:30')
    await b.boot()
    for (const at of planned) {
      const run = b.runs().find((r) => r.state === 'running')
      if (run) await b.h.submit(run.run_id, 'look', 1, { verdict: '正常' })
      b.clock.time = local(at) - 60_000
      await b.until(`${at}:40`)
    }
    expect(b.records()).toEqual(planned.map((at) => [at, 'started']))
  }
})

test('往西换了时区：旧时区记下的更晚的钟点不算数，照样核漏开，不显示将来的', async () => {
  inZone('Asia/Tokyo')
  const b = await fresh('2026-12-28T08:00')
  await b.open(daily({ every_minutes: 60 }), '2026-12-28T08:00')
  await b.boot()
  await b.down('2026-12-28T12:30')
  expect(b.records()).toEqual([['2026-12-28T12:00', 'not_on_time']])
  // 同一刻，上海是 11:30。
  inZone('Asia/Shanghai')
  await b.schedule.sync()
  expect(b.state()?.last).toMatchObject({ planned: '2026-12-28T11:00', state: 'missed' })
  expect(b.records()[1]).toEqual(['2026-12-28T11:00', 'not_on_time'])
})

test('换了时区：半分钟内按新的时区重新排', async () => {
  inZone('Asia/Shanghai')
  const b = await fresh('2026-12-28T10:00')
  await b.open(daily(), '2026-12-28T10:00')
  await b.boot()
  expect(b.state()?.next).toBe('2026-12-29T01:00:00.000Z')
  inZone('Asia/Tokyo')
  await b.schedule.sync()
  expect(b.state()?.next).toBe('2026-12-29T00:00:00.000Z')
  b.clock.time = Date.parse('2026-12-28T23:59:00Z')
  await b.until('2026-12-29T09:01')
  expect(b.records()).toEqual([['2026-12-29T09:00', 'started']])
})

test('删了又用同名重建：当作没打开，到点不开；重新打开才开', async () => {
  const b = await fresh('2026-12-28T10:00')
  await b.open(daily(), '2026-12-28T10:00')
  await b.boot()
  const path = join(raindownPaths(b.home).brain, 'skills', 'daily-check')
  rmSync(path, { recursive: true })
  await savePageAt(b.home, 'other', '占位\n', local('2026-12-28T11:00'))
  await b.schedule.sync()
  expect(b.state()?.unregistered).toBeTruthy()
  await savePageAt(b.home, 'daily-check', pageText(daily()), local('2026-12-28T12:00'))
  await b.schedule.sync()
  expect(b.state()).toBeNull()
  b.clock.time = local('2026-12-29T08:59')
  await b.until('2026-12-29T09:02')
  expect(b.records()).toEqual([])
  turn(b.home, 'daily-check', b.clock.now())
  await b.schedule.sync()
  expect(b.state()?.next).toBe(iso('2026-12-30T09:00'))
})

test('关掉、去掉几点、改几点：核对一次就照新的', async () => {
  const b = await fresh('2026-12-28T10:00')
  await b.open(daily(), '2026-12-28T10:00')
  await b.boot()
  await savePageAt(
    ...([b.home, 'daily-check'] as const),
    ...([pageText(daily({ daily_at: '11:00' })), local('2026-12-28T10:05')] as const),
  )
  await b.schedule.sync()
  expect(b.state()?.next).toBe(iso('2026-12-28T11:00'))
  const { every: _every, ...top } = daily().top
  await savePageAt(
    ...([b.home, 'daily-check'] as const),
    ...([pageText({ ...daily(), top }), local('2026-12-28T10:10')] as const),
  )
  await b.schedule.sync()
  expect(b.state()).toBeNull()
  await savePageAt(b.home, 'daily-check', pageText(daily()), local('2026-12-28T10:15'))
  await b.schedule.sync()
  expect(b.state()?.next).toBe(iso('2026-12-29T09:00'))
  turn(b.home, 'daily-check', null)
  await b.schedule.sync()
  expect(b.state()).toBeNull()
  b.clock.time = local('2026-12-29T08:59')
  await b.until('2026-12-29T09:02')
  expect(b.records()).toEqual([])
})

test('启动时页面是坏的：写明没登记上和哪里坏了；修好以后登记上，那句话消失', async () => {
  const b = await fresh('2026-12-28T08:00')
  await b.open(daily(), '2026-12-28T08:00')
  await savePageAt(b.home, 'daily-check', broken(daily()), local('2026-12-28T08:01'))
  await b.boot()
  expect(b.state()).toMatchObject({ next: null, last: null })
  expect(b.state()?.unregistered).toContain('evry')
  await savePageAt(b.home, 'daily-check', pageText(daily()), local('2026-12-28T08:30'))
  await b.schedule.sync()
  expect(b.state()).toEqual({ next: iso('2026-12-28T09:00'), unregistered: null, last: null })
})

test('核对时才坏：写没登记上，到点记没开成和哪里坏了，不会开', async () => {
  const b = await fresh('2026-12-28T08:00')
  await b.open(daily(), '2026-12-28T08:00')
  await b.boot()
  await savePageAt(b.home, 'daily-check', broken(daily()), local('2026-12-28T08:30'))
  await b.schedule.sync()
  expect(b.state()?.unregistered).toContain('evry')
  b.clock.time = local('2026-12-28T08:59')
  await b.until('2026-12-28T09:02')
  expect(b.records()).toEqual([['2026-12-28T09:00', 'page_or_post']])
  expect(b.runs()).toEqual([])
  const last = b.state()?.last
  expect(last).toMatchObject({ state: 'missed' })
  expect(last?.state === 'missed' && last.why).toContain('evry')
})

test('正在开始的时候坏了：照样记没开成', async () => {
  const b = await fresh('2026-12-28T08:00')
  await b.open(daily(), '2026-12-28T08:00')
  await b.boot()
  // 核对之后、到点之前坏的，没有再核对过。
  await savePageAt(b.home, 'daily-check', broken(daily()), local('2026-12-28T08:59'))
  b.clock.time = local('2026-12-28T08:59')
  await b.clock.advance(60_000)
  await b.quiet()
  expect(b.records()).toEqual([['2026-12-28T09:00', 'page_or_post']])
  expect(b.runs()).toEqual([])
})
