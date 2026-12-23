import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { INSUFFICIENT_NEXT_TEXT, type OutcomeJudged, outcomeView } from '@raindown/core'
import { plannedRuns } from '../src/reports/daily.ts'
import { localDayStart } from '../src/reports/outcomes.ts'
import { at, dec, failRate, MIN, type OutcomeEnv, outcomeEnv } from './outcomes-fixtures.ts'

/**
 * 决策成效第 5 节（add-decision-outcomes tasks 5.1–5.4；design D3–D6、D8）：日报那一批里定下、补记、
 * 到期判定、中途截断、收件箱条目。真实账本、采样库与 `brain` 仓库，假时钟。
 */

const envs: OutcomeEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function env(opts: Parameters<typeof outcomeEnv>[0] = {}) {
  const e = await outcomeEnv(opts)
  envs.push(e)
  return e
}

const judgedOf = (e: OutcomeEnv, record: string) =>
  e.ofType('outcome.judged').filter((x) => (x.payload as OutcomeJudged).record === record)

/** 一整天每 10 分钟推一条（含前一天 23:00 起与次日 00:30 前，空档找得到两端）。 */
function pushDays(e: OutcomeEnv, first: number, last: number, bad = (_t: number) => false) {
  e.push('site', at(first - 1, 23), at(last + 1, 0, 30), 10 * MIN, (_i, t) => bad(t))
}

describe('生效', () => {
  test('批准后下一次算日报时定下：观察期从再下一天起，定下内容取当时的提交与时区', async () => {
    const e = await env()
    e.pushSource('site', 10)
    // 20 日早上那一批在批准之前，没有可定下的。
    expect(await e.fire(20)).toBe(true)
    expect(e.ofType('outcome.fixed')).toHaveLength(0)
    await e.decision('internal/decisions/a', {
      judge_on: dec(24),
      measure: failRate({ observe_days: 2 }),
      sources: ['docs/readme.md', 'task:t-000000000001'],
    })
    expect(await e.fire(21)).toBe(true)
    const [p] = e.store.pendingOutcomes()
    expect([p?.decision, p?.fixed.fixed_on, p?.fixed.first_day, p?.fixed.last_day]).toEqual([
      'internal/decisions/a',
      dec(21),
      dec(22),
      dec(23),
    ])
    expect(p?.fixed.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
    expect(p?.fixed.tasks).toEqual(['t-000000000001'])
    expect(p?.fixed.commit).toMatch(/^[0-9a-f]{40,64}$/)
    // 定下的事件排在日报之前，且同一批。
    const all = e.store.eventsAfter(0, undefined, 100_000)
    const fixedSeq = all.find((x) => x.type === 'outcome.fixed')?.seq ?? 0
    const reportSeq = all.find(
      (x) => x.type === 'report.daily' && (x.payload as { date: string }).date === dec(20),
    )?.seq
    expect(reportSeq).toBe(fixedSeq + 1)
    expect(e.outcomeItems()).toEqual([])
  })

  test('观察期第一天就是今天：不定下，"没能生效"写明最早可改到哪天', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(22) })
    await e.fire(21)
    expect(e.fixedOf('internal/decisions/a')).toHaveLength(0)
    const items = e.outcomeItems()
    expect(items.map((i) => [i.id.startsWith('ocx.'), i.level, i.state])).toEqual([
      [true, 'decide', 'open'],
    ])
    expect(items[0]?.title).toBe('成效目标没能生效：决策 internal/decisions/a')
    expect(items[0]?.body).toContain(
      '最早从生效后的第二天开始观察（下一次算日报时生效）；请把判定日改到 12 月 24 日或以后',
    )
    expect(items[0]?.body).toContain('/ui/projects/product-res')
  })

  test('探测次数注定不够：每 15 分钟、1 天最多 96 次，凑不够 100 次', async () => {
    const e = await env()
    e.probeSource('site', 15)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    expect(e.fixedOf('internal/decisions/a')).toHaveLength(0)
    expect(e.outcomeItems()[0]?.body).toContain(
      '每 15 分钟探测一次，1 天最多 96 次，凑不够 100 次；请增加观察天数、缩短探测间隔，或调小最少次数',
    )
  })

  test('推送类没登记间隔：发一条；补上间隔后下一批定下并关闭条目（resolved）', async () => {
    const e = await env()
    e.writeSource('site', {})
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.fire(21)
    expect(
      e.outcomeItems().map((i) => [i.state, i.body.includes('没填“预期多久收到一次”')]),
    ).toEqual([['open', true]])
    e.pushSource('site', 60)
    await e.fire(22)
    expect(e.fixedOf('internal/decisions/a')).toHaveLength(1)
    expect(e.outcomeItems().map((i) => [i.state, i.reason])).toEqual([['closed', 'resolved']])
  })

  test('度量没生效后修好：数据源不存在 → 建好后下一批定下，条目关闭', async () => {
    const e = await env()
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.fire(21)
    expect(e.outcomeItems()[0]?.body).toContain('数据源 site 不存在')
    e.pushSource('site', 30)
    await e.fire(22)
    expect(e.fixedOf('internal/decisions/a')).toHaveLength(1)
    expect(e.outcomeItems().map((i) => i.reason)).toEqual(['resolved'])
  })

  test('手改进来的外部数据源：不生效，条目说明只能用这个项目的内部数据源', async () => {
    const e = await env()
    e.pushSource('site', 10, { origin: 'external' })
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.fire(21)
    expect(e.fixedOf('internal/decisions/a')).toHaveLength(0)
    expect(e.outcomeItems()[0]?.body).toContain(
      '是外部数据源，不能用来判成效；请改用这个项目里的内部数据源',
    )
  })

  test('同一写法只发一次：关闭后改回同一写法也不再发', async () => {
    const e = await env()
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.fire(21)
    const [first] = e.outcomeItems()
    // 换一种写法：旧条目关闭、新写法一条新的。
    await e.decision('internal/decisions/a', { judge_on: dec(31) })
    await e.fire(22)
    expect(e.outcomeItems().map((i) => [i.id === first?.id, i.state])).toEqual([
      [true, 'closed'],
      [false, 'open'],
    ])
    // 改回原来的写法：编号已发过，不再生成。
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.fire(23)
    expect(e.outcomeItems()).toHaveLength(2)
    expect(e.outcomeItems().filter((i) => i.state === 'open')).toHaveLength(0)
  })

  test('在测上限 20：第 21 份当批不定下，"没能生效"写明已有 20 项', async () => {
    const e = await env()
    e.pushSource('site', 10)
    for (let i = 0; i < 21; i++) {
      e.writeDecision(`internal/decisions/d${String(i).padStart(2, '0')}`, { judge_on: dec(30) })
    }
    await e.commit()
    await e.fire(21)
    expect(e.store.pendingOutcomes()).toHaveLength(20)
    const items = e.outcomeItems()
    expect(items).toHaveLength(1)
    expect(items[0]?.title).toBe('成效目标没能生效：决策 internal/decisions/d20')
    expect(items[0]?.body).toContain('所有项目合计已有 20 项在观察')
  })
})

describe('没能生效的提醒有上限', () => {
  test('一次改坏 25 条：这一批开 20 条、下一批开 5 条；读知识库失败时条目保持打开、日报照常写成', async () => {
    const e = await env()
    for (let i = 0; i < 25; i++) {
      e.writeDecision(`internal/decisions/d${String(i).padStart(2, '0')}`, {
        judge_on: dec(30),
        measure: failRate({ source: 'nowhere' }),
      })
    }
    await e.commit()
    await e.fire(21)
    const first = e.outcomeItems()
    expect(first).toHaveLength(20)
    // 按决策标识排序取前 20 个。
    expect(first.map((i) => i.title).at(-1)).toBe('成效目标没能生效：决策 internal/decisions/d19')
    await e.fire(22)
    expect(e.outcomeItems()).toHaveLength(25)
    // 读失败：brain 不再是仓库。
    renameSync(join(e.brain, '.git'), join(e.brain, '.git-away'))
    expect(await e.fire(23)).toBe(true)
    expect(e.store.dailyReport(dec(22))).not.toBeNull()
    expect(e.outcomeItems().filter((i) => i.state === 'open')).toHaveLength(25)
    renameSync(join(e.brain, '.git-away'), join(e.brain, '.git'))
    // 正向对照：读得到时去掉度量，条目全部关闭。
    for (let i = 0; i < 25; i++) {
      e.writeDecision(`internal/decisions/d${String(i).padStart(2, '0')}`, { measure: null })
    }
    await e.commit()
    await e.fire(24)
    expect(e.outcomeItems().filter((i) => i.state === 'open')).toHaveLength(0)
  })

  test('单条条目的格式坏了：条目保持打开，不让日报写不出来', async () => {
    const e = await env()
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.fire(21)
    expect(e.outcomeItems().map((i) => i.state)).toEqual(['open'])
    writeFileSync(join(e.brain, 'internal/decisions/a.md'), '---\ntype: decision\n---\n坏了\n')
    await e.commit()
    expect(await e.fire(22)).toBe(true)
    expect(e.outcomeItems().map((i) => i.state)).toEqual(['open'])
    // 正向对照：删掉这条决策（确认不在了）就关闭。
    await e.removeDecision('internal/decisions/a')
    await e.fire(23)
    expect(e.outcomeItems().map((i) => i.reason)).toEqual(['resolved'])
  })
})

describe('计划探测次数（纽约时区的夏令时两天）', () => {
  const zone = process.env.TZ
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  test('3 月 8 日与 11 月 1 日每 5、15、60、120、1440 分钟的计划次数', () => {
    process.env.TZ = 'America/New_York'
    const runs = (every: number, date: string) => {
      const start = localDayStart(date)
      return plannedRuns(every, start, new Date(start).setDate(new Date(start).getDate() + 1))
    }
    expect(
      [5, 15, 60, 120, 1440].map((n) => [runs(n, '2026-03-08'), runs(n, '2026-11-01')]),
    ).toEqual([
      [276, 288],
      [92, 96],
      [23, 24],
      [12, 12],
      [1, 1],
    ])
  })

  test('定下时按逐天计划次数核对：最少 276 次可定、277 次凑不够', async () => {
    process.env.TZ = 'America/New_York'
    const e = await env()
    e.probeSource('site', 5)
    e.probeSource('site2', 5)
    await e.decision('internal/decisions/a', {
      judge_on: '2026-03-09',
      decided_on: '2026-03-01',
      measure: failRate({ min_samples: 276 }),
    })
    await e.decision('internal/decisions/b', {
      judge_on: '2026-03-09',
      decided_on: '2026-03-01',
      measure: failRate({ min_samples: 277, source: 'site2' }),
    })
    await e.fire(7, { month: 3 })
    expect(e.fixedOf('internal/decisions/a')).toHaveLength(1)
    expect(e.store.pendingOutcomes()[0]?.fixed.timezone).toBe('America/New_York')
    expect(e.fixedOf('internal/decisions/b')).toHaveLength(0)
    expect(e.outcomeItems()[0]?.body).toContain('1 天最多 276 次，凑不够 277 次')
  })

  test('夏令时那天：每 5 分钟不中断，这一天按 23 小时算，完整、不报空档', async () => {
    process.env.TZ = 'America/New_York'
    const e = await env()
    e.probeSource('site', 5)
    await e.decision('internal/decisions/a', {
      judge_on: '2026-03-09',
      decided_on: '2026-03-01',
      measure: failRate({ min_samples: 276 }),
    })
    await e.fire(7, { month: 3 })
    e.probe('site', at(7, 23, 0, 3), at(9, 1, 0, 3), 5)
    await e.fire(9, { month: 3 })
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(e.tallies(p?.record ?? '').map((t) => [t.date, t.complete, t.counted, t.gaps])).toEqual([
      ['2026-03-08', true, 276, []],
    ])
    expect(p?.judged?.verdict).toBe('met')
  })
})

describe('每天记下计数与到期判定', () => {
  test('三种结论：完整的 100 次坏 1 次达标、坏 3 次未达标、只到 20 条证据不足；达标不发条目', async () => {
    const e = await env()
    e.pushSource('met', 15)
    e.pushSource('missed', 15)
    e.pushSource('few', 60)
    for (const id of ['met', 'missed', 'few']) {
      await e.decision(`internal/decisions/${id}`, {
        judge_on: dec(23),
        measure: failRate({ source: id }),
      })
    }
    await e.fire(21)
    expect(e.store.pendingOutcomes()).toHaveLength(3)
    // 观察日 22 日：100 条（每 864 秒一条）坏 1 / 坏 3；20 条（每 72 分钟一条）。从 22 日零点对齐往前后各多写 5 条。
    const day = at(22)
    for (const [id, step, badAt] of [
      ['met', 864_000, [5]],
      ['missed', 864_000, [5, 50, 90]],
      ['few', 72 * MIN, []],
    ] as const) {
      e.push(id, day - 5 * step, at(23) + 5 * step, step, (_i, t) =>
        (badAt as readonly number[]).some((k) => t === day + k * step),
      )
    }
    await e.fire(23)
    const pending = e.store.outcomesByWorkspace('ws/product-res', { state: 'judged' })
    const byDecision = Object.fromEntries(
      pending.map((p) => [p.decision.split('/').at(-1), p.judged?.verdict]),
    )
    expect(byDecision).toEqual({ met: 'met', missed: 'missed', few: 'insufficient' })
    const counts = Object.fromEntries(
      pending.map((p) => [
        p.decision.split('/').at(-1),
        e.tallies(p.record).map((t) => [t.date, t.complete, t.counted, t.bad]),
      ]),
    )
    expect(counts).toEqual({
      met: [[dec(22), true, 100, 1]],
      missed: [[dec(22), true, 100, 3]],
      few: [[dec(22), true, 20, 0]],
    })
    const report = e.store.dailyReport(dec(22))
    expect(report?.outcomes?.map((r) => [r.decision.split('/').at(-1), r.verdict])).toEqual([
      ['few', 'insufficient'],
      ['met', 'met'],
      ['missed', 'missed'],
    ])
    const items = e.outcomeItems()
    expect(items.map((i) => i.title).sort()).toEqual([
      '成效未达标：决策 internal/decisions/missed',
      '成效证据不足：决策 internal/decisions/few',
    ])
    const missed = items.find((i) => i.title.startsWith('成效未达标'))
    expect(missed?.body).toContain('未达标：实测 3.0%（100 次里 3 次），目标不超过 2%。')
    expect(missed?.body).toContain('要不要调整做法、改目标或撤回这条决策，由你决定。')
    expect(missed?.body).toMatch(/\/ui\/outcomes\/oc-[0-9a-f]{12}/)
    const few = items.find((i) => i.title.startsWith('成效证据不足'))
    expect(few?.body).toContain('只有 20 次，至少要 100 次')
    expect(few?.body).toContain(INSUFFICIENT_NEXT_TEXT)
    // 没有自动开任务。
    expect(e.types().filter((t) => t === 'task.created')).toEqual([])
    // 同样的写法判过了：下一批不再定下第二份。
    await e.fire(24)
    expect(e.ofType('outcome.fixed')).toHaveLength(3)
  })

  test('完整的一天：288 次计划探测坏 3 次；本人"再探一次"的 50 次不算', async () => {
    const e = await env()
    e.probeSource('site', 5)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    const day = at(22)
    const bad = (_i: number, t: number) =>
      [day + 60 * MIN, day + 600 * MIN, day + 1200 * MIN].includes(t)
    // 计划探测每 5 分钟一次；22 日 10:00 起的 50 个间隔里本人各"再探一次"（全部正常，按时间先后写入）。
    for (let t = at(21, 23); t < at(23, 1); t += 5 * MIN) {
      e.probe('site', t, t + 1, 5, { bad })
      if (t >= at(22, 10) && t < at(22, 10) + 50 * 5 * MIN) {
        e.probe('site', t + MIN, t + MIN + 1, 5, { manual: true })
      }
    }
    // 正向对照：再探一次的结果写进了采样库。
    const manual = e.obs
      .read(e.sourceOf('site'), { limit: -1 })
      .filter((r) => r.probe?.manual === true)
    expect(manual).toHaveLength(50)
    await e.fire(23)
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(
      e.tallies(p?.record ?? '').map((t) => [t.complete, t.counted, t.bad, t.unknown]),
    ).toEqual([[true, 288, 3, 0]])
    expect(p?.judged?.verdict).toBe('met')
  })

  test('观察日中途改了探测地址：这一天不完整（口径改过），到期证据不足而不是未达标', async () => {
    const e = await env()
    e.probeSource('site', 5)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    // 12:00 本人改了探测地址，之后的探测按新地址的判据记。
    e.probe('site', at(21, 23), at(22, 12), 5)
    e.probeSource('site', 5, 'http://127.0.0.1:2/health')
    e.probe('site', at(22, 12), at(23, 1), 5)
    await e.fire(23)
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(e.tallies(p?.record ?? '').map((t) => t.reasons)).toEqual([['source_changed']])
    expect(p?.judged?.verdict).toBe('insufficient')
    expect(e.outcomeItems()[0]?.body).toContain('数据源的采集方式、探测地址或探测条件改过')
  })

  test('采样文件没打开：不记这一天（不记成没有数据）；打开后下一批补记', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', {
      judge_on: dec(24),
      measure: failRate({ observe_days: 2 }),
    })
    await e.fire(21)
    pushDays(e, 22, 23)
    e.setOpen(false)
    await e.fire(23)
    const [p] = e.store.pendingOutcomes()
    expect(e.tallies(p?.record ?? '')).toEqual([])
    // 正向对照：日报照常写成。
    expect(e.store.dailyReport(dec(22))).not.toBeNull()
    e.setOpen(true)
    await e.fire(24)
    expect(
      e.tallies(p?.record ?? '').map((t) => [t.date, t.complete, t.counted, t.reasons]),
    ).toEqual([
      [dec(22), true, 144, []],
      [dec(23), true, 144, []],
    ])
    expect(e.store.outcomeById(p?.record ?? '')?.judged?.verdict).toBe('met')
  })

  test('中枢停了几天：启动后那一批一次补记，停机的几天不完整，到期证据不足、算补判', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', {
      judge_on: dec(27),
      measure: failRate({ observe_days: 5 }),
    })
    await e.fire(21)
    // 22 日照常，23–25 日停机，26 日 10:00 起恢复。
    pushDays(e, 22, 22)
    e.push('site', at(26, 10), at(27, 0, 30), 10 * MIN)
    await e.fire(23, { clock: at(23, 8, 30) })
    await e.fire(28, { clock: at(28, 9) })
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(e.tallies(p?.record ?? '').map((t) => [t.date, t.complete])).toEqual([
      [dec(22), true],
      [dec(23), false],
      [dec(24), false],
      [dec(25), false],
      [dec(26), false],
    ])
    expect(p?.judged?.verdict).toBe('insufficient')
    expect(p?.judged?.judged_on).toBe(dec(28))
    expect(outcomeView(p?.fixed as never, e.tallies(p?.record ?? ''), p?.judged ?? null).late).toBe(
      true,
    )
  })

  test('到期那天早上中枢关着、10:00 启动：照常判，不算补判', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    pushDays(e, 22, 22)
    await e.fire(23, { clock: at(23, 10) })
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect([p?.judged?.verdict, p?.judged?.judged_on]).toEqual(['met', dec(23)])
    expect(outcomeView(p?.fixed as never, e.tallies(p?.record ?? ''), p?.judged ?? null).late).toBe(
      false,
    )
  })

  test('22 日那次补发到 23 日 07:00 才跑、23 日到期：按实际日期 23 日照常判', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    pushDays(e, 22, 22)
    expect(await e.fire(22, { clock: at(23, 7) })).toBe(true)
    // 日报日期仍是计划时刻的前一天。
    expect(e.store.dailyReport(dec(21))?.outcomes?.map((r) => r.verdict)).toEqual(['met'])
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(p?.judged?.judged_on).toBe(dec(23))
  })

  test('重启与重复触发、时钟回拨：只有一条判定，已记的计数不重算', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    pushDays(e, 22, 22)
    expect(await e.fire(23)).toBe(true)
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(judgedOf(e, p?.record ?? '')).toHaveLength(1)
    const before = e.tallies(p?.record ?? '')
    // 同一次重复触发、新的日报对象（重启）补发同一次：不写。
    expect(await e.fire(23)).toBe(false)
    const { createDailyReports } = await import('../src/reports/daily.ts')
    const again = createDailyReports({
      ledger: e.store,
      clock: { now: () => at(23, 9) },
      home: e.home,
      observations: () => e.obs,
    })
    expect(await again.fire(at(23, 8, 30))).toBe(false)
    // 时钟拨回判定日之前，补出还没有的 21 日日报：照写日报，不再判、不重算。
    e.setNow(at(22, 12))
    e.push('site', at(22, 12), at(22, 13), 10 * MIN, () => true)
    expect(await e.fire(22, { clock: at(22, 13) })).toBe(true)
    expect(judgedOf(e, p?.record ?? '')).toHaveLength(1)
    expect(e.tallies(p?.record ?? '')).toEqual(before)
    expect(e.outcomeItems()).toEqual([])
  })

  test('判定那一批写入失败：日报、计数、判定都不在；下一次新日报时补算，只有一条判定', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    pushDays(e, 22, 22)
    const append = e.store.appendMany.bind(e.store)
    let broken = true
    e.store.appendMany = ((drafts, opts) =>
      broken
        ? { ok: false, error: { kind: 'failure', code: 'internal', message: '注入失败' } }
        : append(drafts, opts)) as typeof e.store.appendMany
    expect(await e.fire(23)).toBe(false)
    broken = false
    const [p] = e.store.pendingOutcomes()
    expect([e.store.dailyReport(dec(22)), e.tallies(p?.record ?? ''), p?.state]).toEqual([
      null,
      [],
      'pending',
    ])
    expect(await e.fire(24)).toBe(true)
    expect(judgedOf(e, p?.record ?? '')).toHaveLength(1)
    expect(e.store.outcomeById(p?.record ?? '')?.judged?.judged_on).toBe(dec(24))
  })
})

describe('每天记下计数：经日报那一批的读取', () => {
  const iso = (t: number) => new Date(t).toISOString()
  /** 每 5 分钟计划探测，`skip(t)` 为真的时刻中枢停着没探。 */
  function probes(e: OutcomeEnv, from: number, to: number, skip: (t: number) => boolean) {
    for (let t = from; t < to; t += 5 * MIN) if (!skip(t)) e.probe('site', t, t + 1, 5)
  }

  test('断了两小时：14:00 到 16:00 停机 → gap，空档写明 14:00–16:00', async () => {
    const e = await env()
    e.probeSource('site', 5)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    probes(e, at(21, 23), at(23, 1), (t) => t > at(22, 14) && t < at(22, 16))
    await e.fire(23)
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(e.tallies(p?.record ?? '').map((t) => [t.complete, t.reasons, t.gaps])).toEqual([
      [false, ['gap'], [{ from: iso(at(22, 14)), to: iso(at(22, 16)) }]],
    ])
    expect(p?.judged?.verdict).toBe('insufficient')
  })

  test('跨 0 点的空档：23:50 正常、23:55 与 00:00 没测、00:05 正常 → 两天各一段；停机跨过 0 点 → 这一天也有空档', async () => {
    const e = await env()
    e.probeSource('site', 5)
    await e.decision('internal/decisions/a', {
      judge_on: dec(24),
      measure: failRate({ observe_days: 2 }),
    })
    await e.fire(21)
    probes(e, at(21, 23), at(24, 1), (t) => t === at(22, 23, 55) || t === at(23))
    await e.fire(24)
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(e.tallies(p?.record ?? '').map((t) => [t.date, t.reasons, t.gaps])).toEqual([
      [dec(22), ['gap'], [{ from: iso(at(22, 23, 50)), to: iso(at(23)) }]],
      [dec(23), ['gap'], [{ from: iso(at(23)), to: iso(at(23, 0, 5)) }]],
    ])
    // 停机跨过 0 点：前一天 23:00 之后停到 00:10。
    const f = await env()
    f.probeSource('site', 5)
    await f.decision('internal/decisions/a', { judge_on: dec(23) })
    await f.fire(21)
    probes(f, at(21, 20), at(23, 1), (t) => t > at(21, 23) && t < at(22, 0, 10))
    await f.fire(23)
    const [q] = f.store.outcomesByWorkspace('ws/product-res')
    expect(f.tallies(q?.record ?? '').map((t) => [t.reasons, t.gaps])).toEqual([
      [['gap'], [{ from: iso(at(22)), to: iso(at(22, 0, 10)) }]],
    ])
  })

  test('每天一次的推送漂过 0 点：第一天 23:58、第三天 00:03 → 第二天 no_samples，到期证据不足', async () => {
    const e = await env()
    e.pushSource('site', 1440)
    await e.decision('internal/decisions/a', {
      judge_on: dec(25),
      measure: failRate({ observe_days: 3, min_samples: 1 }),
    })
    await e.fire(21)
    for (const t of [at(21, 23, 58), at(22, 23, 58), at(24, 0, 3), at(24, 23, 50)]) {
      e.push('site', t, t + 1, MIN)
    }
    await e.fire(25)
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect(e.tallies(p?.record ?? '').map((t) => [t.date, t.complete, t.reasons])).toEqual([
      [dec(22), true, []],
      [dec(23), false, ['no_samples']],
      [dec(24), true, []],
    ])
    expect(p?.judged?.verdict).toBe('insufficient')
  })
})

describe('观察期里改口径就截断', () => {
  test('改松目标：第二天早上截断为证据不足、不发成效条目；新写法判定日没挪，收到一条"没能生效"', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', {
      judge_on: dec(25),
      measure: failRate({ observe_days: 3 }),
    })
    await e.fire(21)
    pushDays(e, 22, 23)
    await e.fire(23)
    await e.decision('internal/decisions/a', {
      judge_on: dec(25),
      measure: failRate({ observe_days: 3, target: 5 }),
    })
    await e.fire(24)
    const [old] = e.store.outcomesByWorkspace('ws/product-res', { state: 'judged' })
    expect([old?.judged?.verdict, old?.judged?.cut, old?.fixed.measure.target]).toEqual([
      'insufficient',
      'measure_changed',
      2,
    ])
    // 截断前先补记了 23 日。
    expect(e.tallies(old?.record ?? '').map((t) => t.date)).toEqual([dec(22), dec(23)])
    expect(e.store.dailyReport(dec(23))?.outcomes).toEqual([
      {
        record: old?.record ?? '',
        decision: 'internal/decisions/a',
        title: '决策 internal/decisions/a',
        verdict: 'insufficient',
        cut: 'measure_changed',
      },
    ])
    const items = e.outcomeItems()
    expect(items.map((i) => [i.id.startsWith('ocx.'), i.state])).toEqual([[true, 'open']])
    expect(items[0]?.body).toContain('请把判定日改到 12 月 29 日或以后')
  })

  test('写错了马上重来：旧的截断，新写法同一批定下', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', {
      judge_on: dec(30),
      measure: failRate({ observe_days: 8 }),
    })
    await e.fire(21)
    await e.decision('internal/decisions/a', {
      judge_on: dec(31),
      measure: failRate({ observe_days: 7 }),
    })
    await e.fire(22)
    const all = e.store.outcomesByWorkspace('ws/product-res')
    expect(all.map((o) => [o.state, o.judged?.cut ?? null, o.fixed.measure.observe_days])).toEqual([
      ['pending', null, 7],
      ['judged', 'measure_changed', 8],
    ])
    // 次序：截断在定下之前、都在日报之前。
    const seq = e.store
      .eventsAfter(0, undefined, 100_000)
      .filter((x) => x.type.startsWith('outcome.') || x.type === 'report.daily')
      .slice(-3)
      .map((x) => x.type)
    expect(seq).toEqual(['outcome.judged', 'outcome.fixed', 'report.daily'])
    expect(e.outcomeItems()).toEqual([])
  })

  test('决策撤回、删掉：分别截断为"决策已撤回""决策被删掉"', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.decision('internal/decisions/b', { judge_on: dec(30) })
    await e.fire(21)
    await e.decision('internal/decisions/a', { judge_on: dec(30), status: 'superseded' })
    await e.removeDecision('internal/decisions/b')
    await e.fire(22)
    const cut = Object.fromEntries(
      e.store
        .outcomesByWorkspace('ws/product-res', { state: 'judged' })
        .map((o) => [o.decision, o.judged?.cut]),
    )
    expect(cut).toEqual({
      'internal/decisions/a': 'decision_withdrawn',
      'internal/decisions/b': 'decision_removed',
    })
    expect(e.outcomeItems()).toEqual([])
  })

  test('观察期结束后才改目标：按定下的口径照判', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    // 22 日 144 条坏 3 条（2.08%），目标 2：未达标；改成 5 也照原口径判。
    const day = at(22)
    pushDays(e, 22, 22, (t) => [day, day + 600 * MIN, day + 1200 * MIN].includes(t))
    await e.decision('internal/decisions/a', {
      judge_on: dec(23),
      measure: failRate({ target: 5 }),
    })
    await e.fire(23)
    const [p] = e.store.outcomesByWorkspace('ws/product-res')
    expect([p?.judged?.verdict, p?.judged?.cut]).toEqual(['missed', undefined])
  })

  test('知识库读不出来、条目格式坏了：不截断；恢复后内容没变照旧在测', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.fire(21)
    renameSync(join(e.brain, '.git'), join(e.brain, '.git-away'))
    expect(await e.fire(22)).toBe(true)
    renameSync(join(e.brain, '.git-away'), join(e.brain, '.git'))
    writeFileSync(join(e.brain, 'internal/decisions/a.md'), '---\ntype: decision\n---\n坏了\n')
    await e.commit()
    expect(await e.fire(23)).toBe(true)
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    await e.fire(24)
    expect(e.store.pendingOutcomes().map((p) => p.decision)).toEqual(['internal/decisions/a'])
    expect(e.ofType('outcome.judged')).toEqual([])
    // 正向对照：真的改了目标就截断。
    await e.decision('internal/decisions/a', {
      judge_on: dec(30),
      measure: failRate({ target: 3 }),
    })
    await e.fire(25)
    expect(e.ofType('outcome.judged')).toHaveLength(1)
  })
})

describe('日报里的成效', () => {
  test('达标只写进日报、不发条目也不让日报要看一眼；要看一眼时日报条目里也列出这一份', async () => {
    const e = await env()
    e.pushSource('site', 10)
    await e.decision('internal/decisions/a', { judge_on: dec(23) })
    await e.fire(21)
    pushDays(e, 22, 22)
    await e.fire(23)
    const report = e.store.dailyReport(dec(22))
    expect([report?.outcomes?.map((r) => r.verdict), report?.attention]).toEqual([['met'], false])
    expect(e.store.listInboxItems({ limit: -1 }).map((i) => i.id)).toEqual([])
    // 正向对照：同样达标，但这一天有坏掉的数据源，日报条目里列出成效一段。
    const f = await env()
    f.pushSource('site', 10)
    await f.decision('internal/decisions/a', { judge_on: dec(23) })
    await f.fire(21)
    pushDays(f, 22, 22)
    f.breakSource()
    await f.fire(23)
    const [p] = f.store.outcomesByWorkspace('ws/product-res')
    const body = f.store.getInboxItem(`rpt.${dec(22)}`)?.body ?? ''
    expect(body).toContain('\n\n成效判定：\n- 决策 internal/decisions/a：达标：')
    expect(body).toContain(`/ui/outcomes/${p?.record}`)
    expect(f.outcomeItems()).toEqual([])
  })

  test('同一天判了 20 份长标题：日报条目不超过 4000 字，写不下的说还有几份、指向日报页', async () => {
    const e = await env()
    e.pushSource('site', 10)
    for (let i = 0; i < 20; i++) {
      e.writeDecision(`internal/decisions/d${String(i).padStart(2, '0')}`, {
        judge_on: dec(23),
        title: `${'很长的决策标题'.repeat(20)}${i}`,
      })
    }
    await e.commit()
    await e.fire(21)
    pushDays(e, 22, 22)
    e.breakSource()
    await e.fire(23)
    expect(e.store.dailyReport(dec(22))?.outcomes).toHaveLength(20)
    const body = e.store.getInboxItem(`rpt.${dec(22)}`)?.body ?? ''
    expect(body.length).toBeLessThanOrEqual(4000)
    const listed = body.split('\n').filter((l) => l.startsWith('- 很长的决策标题')).length
    expect(listed).toBeGreaterThan(0)
    expect(body).toContain(`- 还有 ${20 - listed} 份没写下，见日报页 /ui/reports/${dec(22)}`)
  })

  test('没有成效的日报：载荷里没有 outcomes 这一项，正文没有成效一段', async () => {
    const e = await env()
    e.pushSource('site', 10)
    e.breakSource()
    await e.fire(21)
    const event = e.ofType('report.daily')[0]
    expect(event?.payload).not.toHaveProperty('outcomes')
    expect(e.store.getInboxItem(`rpt.${dec(20)}`)?.body).not.toContain('成效')
  })

  test('整个过程不调用任何 AI：PATH 上假的 claude、codex 一次都没被调用', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'raindown-fake-ai-'))
    const count = join(bin, 'calls')
    for (const name of ['claude', 'codex']) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> "${count}"\n`, { mode: 0o755 })
    }
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      const e = await env({ reactor: true })
      e.pushSource('site', 10)
      await e.decision('internal/decisions/a', { judge_on: dec(23) })
      await e.decision('internal/decisions/x', {
        judge_on: dec(30),
        measure: failRate({ source: 'nowhere' }),
      })
      await e.fire(21)
      pushDays(e, 22, 22, () => true)
      await e.fire(23)
      expect(
        e
          .outcomeItems()
          .map((i) => i.title)
          .sort(),
      ).toEqual(
        [
          '成效未达标：决策 internal/decisions/a',
          '成效目标没能生效：决策 internal/decisions/x',
        ].sort(),
      )
      expect(existsSync(count)).toBe(false)
      // 正向对照：假的 claude 被调用时会留下记录。
      expect(Bun.spawnSync(['sh', '-c', 'claude'], { env: { ...process.env } }).exitCode).toBe(0)
      expect(readFileSync(count, 'utf8')).toBe('claude\n')
    } finally {
      process.env.PATH = path
      rmSync(bin, { recursive: true, force: true })
    }
  })
})
