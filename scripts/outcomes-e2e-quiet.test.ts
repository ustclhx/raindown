import { afterAll, describe, expect, test } from 'bun:test'
import { reportOutcomeLine } from '../packages/core/src/reports/daily.ts'
import {
  addRole,
  controlDispatchAndSupervisor,
  controlFakePrograms,
  inboxIdle,
  modelCounters,
  noModelCalls,
  type Target,
  target,
  type World,
  waitFor,
} from './observations-e2e-fixtures.ts'
import {
  addDays,
  at,
  checkedDetail,
  createdItems,
  dayOfTally,
  daysAgo,
  deliveries,
  keepHome,
  MIN,
  outcomeWorld,
  probeSource,
  reportOf,
  singleOutcome,
  WS,
  writeDecision,
} from './outcomes-e2e-fixtures.ts'

/**
 * 决策成效不开模型的端到端总验收（add-decision-outcomes 第 9 节）：9.6 整天正常零打扰。
 *
 * 子进程中枢（`outcomes-e2e-hub.ts`，同一个 `runHub`，只多传假时钟）、真实命令行与接口、本机靶子。
 * 观察日 O 前一天 F 的 08:30 定下；F 23:00 到 O+1 00:30 逐个计划时刻推进（观察日前后各留一段，避免边缘空档）；
 * O+1 08:30 那一批记下 O 的计数并到期判定。断言只比较计数、结论、原因码、标识与布尔值。
 */

const STEP = 5 * MIN
const count = <T>(xs: T[], p: (x: T) => boolean) => xs.filter(p).length

describe('9.6 整天正常零打扰', () => {
  const F = daysAgo(30)
  const O = addDays(F, 1)
  const J = addDays(F, 2)
  const DECISION = 'internal/decisions/quiet-site'
  let w: World
  let site: Target

  afterAll(async () => {
    await site?.close()
    await w?.close()
  }, 60_000)

  test('一份在测度量下跑满一天 288 次正常探测：0 新任务、0 模型调用、0 收件箱条目、0 推送、0 叫醒；次日那一批只新增一份日报、一条计数、一条到期判定，判达标、仍 0 条条目，日报成效一节一行达标；各计数器各有一次正向对照', async () => {
    // 从 F 前一天 23:59:59 起连续推进（与第 4 步 observations-e2e-quiet 同一做法）：F、O 两整天都有正常探测，
    // F 的日报也是"一切正常"，整段不该有任何打扰。
    w = await outcomeWorld(at(F) - 1000)
    site = await target(200)
    await w.start({ notify: true })
    await probeSource(w, 'site', site.url(), 5)
    // 叫醒计数器：指给 watcher 的任务会叫醒它；没有任务就一次也不叫。
    await addRole(w, 'watcher', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      `--wake-url=${w.rx.url('watcher')}`,
      '--wake-no-auth',
      '--pickup-minutes',
      '1',
    ])
    await writeDecision(w, DECISION, {
      title: '官网保持可用',
      decided_on: addDays(F, -1),
      measure: { source: 'site' },
      judge_on: J,
    })
    const runStart = await w.seq()
    // F 08:30 那一批定下：观察期就是 O 这一天。
    await w.runTo(at(F, 8, 31), STEP, 1)
    await reportOf(w, addDays(F, -1))
    const fixed = await singleOutcome(w, DECISION)
    expect([fixed?.fixed.fixed_on, fixed?.fixed.first_day, fixed?.fixed.last_day]).toEqual([
      F,
      O,
      O,
    ])
    // 一直走到 O+1 08:25（判定那一批之前）。
    await w.runTo(at(J, 8, 25), STEP, 1)
    await reportOf(w, F)
    await inboxIdle(w)
    const quiet = (await w.events(runStart)).filter((e) => e.type !== 'outcome.fixed')
    // O 这一天 288 次计划探测，全部正常。
    const onO = (await w.samples('site')).filter(
      (s) => s.received_at >= at(O) && s.received_at < at(J),
    )
    expect([
      onO.length,
      onO.every((s, i) => s.status === 'ok' && s.received_at === at(O) + i * STEP),
    ]).toEqual([288, true])
    // 整段（F、O 两整天与 O+1 早上）：新任务、收件箱条目、推送（账本与渠道实收）、叫醒、成效事件（定下除外）都是 0。
    expect({
      tasks: count(quiet, (e) => e.type === 'task.created'),
      items: count(quiet, (e) => e.type === 'inbox.item_created'),
      pushed: count(quiet, (e) => e.type === 'inbox.pushed'),
      outcomes: count(quiet, (e) => e.type.startsWith('outcome.')),
      delivered: await deliveries(w),
      woken: w.rx.count('watcher'),
    }).toEqual({ tasks: 0, items: 0, pushed: 0, outcomes: 0, delivered: 0, woken: 0 })
    expect(await noModelCalls(w)).toBe(true)

    // O+1 08:30 那一批：只新增一份日报、一条计数、一条到期判定。
    const batchStart = await w.seq()
    await w.runTo(at(J, 8, 31), STEP, 1)
    const report = await reportOf(w, O)
    await inboxIdle(w)
    const batch = await w.events(batchStart)
    expect(batch.map((e) => e.type).sort()).toEqual([
      'outcome.judged',
      'outcome.tallied',
      'report.daily',
    ])
    const o = await singleOutcome(w, DECISION)

    expect(dayOfTally(o.tallies[0])).toEqual({
      date: O,
      complete: true,
      reasons: [],
      counted: 288,
      bad: 0,
      unknown: 0,
      gaps: [],
    })
    expect([o.judged?.verdict, o.judged?.judged_on, o.judged?.cut, o.judged?.missing]).toEqual([
      'met',
      J,
      undefined,
      undefined,
    ])
    // 日报成效一节恰好一行达标；日报不需要看一眼，不进收件箱。
    expect(report.payload.outcomes).toEqual([
      { record: o.record, decision: DECISION, title: '官网保持可用', verdict: 'met' },
    ])
    expect(report.payload.attention).toBe(false)
    const shown = await w.rd(['report', 'show', '--date', O], { json: false })
    expect(shown.code).toBe(0)
    expect(shown.out.includes(reportOutcomeLine(report.payload.outcomes[0]))).toBe(true)
    await checkedDetail(w, o)
    expect({
      items: (await createdItems(w, batchStart)).length,
      delivered: await deliveries(w),
      woken: w.rx.count('watcher'),
    }).toEqual({ items: 0, delivered: 0, woken: 0 })
    expect(await noModelCalls(w)).toBe(true)

    // 正向对照：同一中枢、同一渠道、同一接收端——指给 watcher 的任务叫醒它一次；到时没人领，开一条条目、推送一次。
    const ctl = await w.seq()
    const t = await w.api('POST', '/v1/delivery-tasks', {
      workspace: WS,
      goal: '看一眼',
      assignee: 'watcher',
    })
    expect(t.status).toBe(201)
    expect(t.body?.data?.task?.id).toMatch(/.+/)
    await waitFor('watcher 被叫醒', () => (w.rx.count('watcher') === 1 ? true : undefined))
    await w.advance(91_000)
    await waitFor('没人领取的提醒已推送', async () =>
      (await deliveries(w)) === 1 ? true : undefined,
    )
    await inboxIdle(w)
    expect({
      tasks: count(await w.events(ctl), (e) => e.type === 'task.created'),
      items: (await createdItems(w, ctl)).length,
      delivered: await deliveries(w),
      woken: w.rx.count('watcher'),
    }).toEqual({ tasks: 1, items: 1, delivered: 1, woken: 1 })
    expect(
      (await w.events(ctl)).filter((e) => e.type === 'task.created').map((e) => e.task_id),
    ).toEqual([t.body.data.task.id])
    // 两个假程序各被一张任务触发一次；主管唤醒与派工各一次。
    await controlFakePrograms(w)
    await controlDispatchAndSupervisor(w)
    expect(await modelCounters(w)).toEqual({ claude: 1, codex: 1, dispatch: 1, supervisor: 1 })
    await w.stop()
    await keepHome(w, {
      dir: '9.6-quiet',
      title: '整天正常零打扰：观察日 288 次正常探测，次日判达标，没有成效条目',
      observe_days: [O],
      judge_day: J,
      timezone: 'Asia/Shanghai',
      timeline: `${F} 成效目标生效；观察日到判定时没有任务、条目、推送和叫醒。判完另建对照任务，验证提醒能送达`,
      pages: [
        { page: `/ui/reports/${O}`, shows: '日报写一切正常，成效判定一行达标' },
        { page: `/ui/outcomes/${o.record}`, shows: `达标，${O} 有效 288 次，其中异常 0 次` },
        { page: '/ui/projects/demo', shows: '“最近判定的”一条达标' },
        { page: '/ui/inbox', shows: '只有正向对照建的几张任务的“没人来领”，没有成效提醒' },
      ],
    })
  }, 300_000)
})
