import { expect, setDefaultTimeout, test } from 'bun:test'
import { type DailyReport, renderDailyReport } from '@raindown/core'
import { createElement } from 'react'
import type { ProjectNames } from '../src/ui/project-names.ts'
import { fragment } from '../src/ui/render.ts'
import { ReportPage } from '../src/ui/report-views.tsx'
import { inShell } from './bare-page.ts'
import { APP, daily, local, type ScheduleBench, scheduleBench } from './flow-schedule-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 日报不把没开成的、和预期不同的写成正常，看的是账本，不看收件箱里收没收起（add-playbook-flows F5、F6）。 */

setDefaultTimeout(30_000)
const fresh = scheduleBench([APP])
async function opened(every?: unknown) {
  const b = await fresh('2026-12-28T08:00')
  await b.open(daily(every), '2026-12-28T08:00')
  await b.boot()
  return b
}
async function dismiss(b: ScheduleBench) {
  for (const i of await b.items())
    must(
      b.h.store.append(
        {
          type: 'inbox.item_closed',
          workspace: APP,
          payload: { item_id: i.id, reason: 'dismissed' },
        },
        { actor: 'user', at: b.clock.now() },
      ),
    )
}
/** 这天早上 08:30 出的那份，写的是前一天。 */
async function reportAt(b: ScheduleBench, day: string): Promise<{ r: DailyReport; text: string }> {
  b.clock.time = local(`${day}T08:30`)
  expect(await b.h.reports.fire(b.clock.time)).toBe(true)
  const r = b.h.reports.latest() as DailyReport
  return { r, text: renderDailyReport(r) }
}
const bad = ['一切正常', '没有要特别处理']
const notFine = (text: string) => {
  for (const words of bad) expect(text).not.toContain(words)
}

test('没开成的收起以后，日报仍写是哪一页、几点、为什么，不写一切正常；第二天不重复写', async () => {
  const b = await opened()
  await b.down('2026-12-28T10:00')
  await dismiss(b)
  const now = renderDailyReport(await b.h.reports.today())
  notFine(now)
  expect(now).toContain('09:00')
  const { r, text } = await reportAt(b, '2026-12-29')
  notFine(text)
  expect(text).toContain('daily-check')
  expect(text).toContain('09:00')
  expect(text).toContain('那时 Raindown 没在运行')
  // 收件箱已经提醒过，不为它再进一次。
  expect(r.attention).toBe(false)
  // 没有绑定角色的旧工具看不到带工作流内容的日报。
  expect(r.basis_kinds).toContain('flow')
  const next = await reportAt(b, '2026-12-30')
  expect(next.text).not.toContain('没开成')
  expect(next.text).toContain('一切正常')
})

test('夜里没开成、第二天早上启动才记下：算在计划的那一天，只写一次', async () => {
  const b = await opened({ daily_at: '23:00' })
  await b.down('2026-12-29T07:00')
  await dismiss(b)
  const first = await reportAt(b, '2026-12-29')
  expect(first.r.date).toBe('2026-12-28')
  expect(first.text).toContain('23:00')
  notFine(first.text)
  expect((await reportAt(b, '2026-12-30')).text).not.toContain('没开成')
})

test('出过日报以后才记下的，写进下一份，写明是哪一天的', async () => {
  const b = await opened({ daily_at: '23:00' })
  const early = await reportAt(b, '2026-12-29')
  expect(early.text).not.toContain('没开成')
  await b.schedule.sync()
  await dismiss(b)
  const { text } = await reportAt(b, '2026-12-30')
  notFine(text)
  expect(text).toContain('2026-12-28 23:00')
})

test('和预期不同的收起以后，日报仍写；符合的不写', async () => {
  const b = await opened()
  b.clock.time = local('2026-12-28T08:59')
  await b.until('2026-12-28T09:01')
  await b.h.submit(b.runs()[0]?.run_id as string, 'look', 1, { verdict: '没读到数据' })
  await b.items()
  await dismiss(b)
  const { text } = await reportAt(b, '2026-12-29')
  notFine(text)
  expect(text).toContain('09:00')
  expect(text).toContain('没读到数据')
  b.clock.time = local('2026-12-29T08:59')
  await b.until('2026-12-29T09:01')
  const second = b.runs().find((x) => x.state === 'running')?.run_id as string
  await b.h.submit(second, 'look', 1, { verdict: '正常' })
  expect((await reportAt(b, '2026-12-30')).text).not.toContain('预期')
})

test('同一页一天里没开成很多次：同样的原因合成一行，写几次', async () => {
  const b = await opened({ every_minutes: 60 })
  await b.until('2026-12-28T09:01')
  for (const h of ['10', '11', '12', '13', '14', '15', '16']) {
    b.clock.time = local(`2026-12-28T${Number(h) - 1}:59`.replace('T9:', 'T09:'))
    await b.until(`2026-12-28T${h}:01`)
  }
  const { text } = await reportAt(b, '2026-12-29')
  const lines = text.split('\n').filter((l) => l.includes('上一次还没走完'))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('7 次')
  expect(lines[0]).toContain('16:00')
})

test('写了预期、走完却找不到有效的提交：收件箱该有一条，日报也写', async () => {
  const b = await opened()
  b.clock.time = local('2026-12-28T08:59')
  await b.until('2026-12-28T09:01')
  const run = b.runs()[0]?.run_id as string
  await b.h.submit(run, 'look', 1, { verdict: '正常' })
  expect(b.h.runtime.unexpected(run)).toBeNull()
  // 现在的走法每一步都要交齐才算走完，走不到这里：直接把那次提交拿掉。
  const real = b.h.store.flowFacts
  b.h.store.flowFacts = (...args) => {
    const read = real(...args)
    return read && { ...read, facts: read.facts.filter((f) => f.kind !== 'submitted') }
  }
  // 账本往前走了一条，才会重新读这次运行。
  must(b.h.store.append({ type: 'hub.resumed', payload: { slept_ms: 1 } }, { actor: 'hub' }))
  expect(b.h.view(run).verdict).toBe('no_result')
  const item = b.h.runtime.unexpected(run)
  expect(item?.title).toContain('没有结果')
  expect(item?.body).toContain('最后没有交来结果，预期是“正常”')
  const { text } = await reportAt(b, '2026-12-29')
  notFine(text)
  expect(text).toContain('没有结果')
})

test('日报页：单列一节，写项目的名字、哪一页、几点和原因；都正常时没有这一节', async () => {
  const b = await opened()
  const page = (r: DailyReport, pages = new Map<string, string>()) =>
    fragment(
      inShell(
        createElement(ReportPage, {
          model: {
            ...{ date: r.date, today: false, report: r, prev: null, next: null, latest: null },
            ...{
              reportTime: '08:30',
              projects: { of: () => '示例项目' } as unknown as ProjectNames,
            },
            ...{ names: new Map(), titles: new Map(), questions: new Map() },
            ...{ changes: new Map(), pages, outcomes: new Map() },
          },
        }),
      ),
    )
  await b.down('2026-12-28T10:00')
  await dismiss(b)
  const html = page((await reportAt(b, '2026-12-29')).r)
  expect(webWordingProblems(html)).toEqual([])
  expect(html).not.toContain('data-all-clear')
  expect(visibleText(html)).toContain(
    '示例项目 的 daily-check：09:00 那次没开成，那时 Raindown 没在运行。',
  )
  const last = b.h.reports.latest() as DailyReport
  const titles = await b.h.reports.playbookTitles(last)
  expect(titles).toEqual({ 'daily-check': '测试用的做法' })
  expect(visibleText(page(last, new Map(Object.entries(titles))))).toContain(
    '示例项目 的“测试用的做法”：09:00 那次没开成，那时 Raindown 没在运行。',
  )
  expect(page((await reportAt(b, '2026-12-30')).r)).not.toContain('data-section="every"')
})
