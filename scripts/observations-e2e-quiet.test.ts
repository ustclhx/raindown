import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'
import {
  addRole,
  controlDispatch,
  controlFakePrograms,
  createWorld,
  DAY,
  deliveries,
  inboxIdle,
  local,
  localDate,
  MIN,
  modelCounters,
  noModelCalls,
  type Target,
  target,
  tempFile,
  type World,
  WS,
  waitFor,
  webSession,
} from './observations-e2e-fixtures.ts'

/**
 * 监测与分诊不开模型的端到端测试（add-observations-and-triage 第 11 节）：验收 1 与验收 7。
 *
 * 子进程中枢（`observations-e2e-hub.ts`，同一个 `runHub`，只多传假时钟）、真实命令行与接口、本机靶子。
 * 推进规则：从目标日前两日 23:59:59 起逐个计划时刻推进，每步等探测写完采样、延后的取证与审查执行完再走下一步。
 * 断言只比较计数、状态码、错误码和布尔值。
 */

const STEP = 5 * MIN

const count = <T>(xs: T[], p: (x: T) => boolean) => xs.filter(p).length

/** 打扰计数：任务、观察、自动化、收件箱新条目、推送。 */
const disturbances = (events: { type: string; payload: { op?: string } }[]) => ({
  tasks: count(events, (e) => e.type === 'task.created'),
  observations: count(events, (e) => e.type.startsWith('observation.')),
  automation: count(events, (e) => e.type === 'automation.fired'),
  items: count(events, (e) => e.type === 'inbox.item_created'),
  pushed: count(events, (e) => e.type === 'inbox.pushed'),
})
const ZERO = { tasks: 0, observations: 0, automation: 0, items: 0, pushed: 0 }

describe('验收 1：纯探测的正常一天', () => {
  // D = 2031-03-05（本地）。从 D 前两日 23:59:59 开始，先运行满前一整天再取 D。
  const D = local(2031, 3, 5)
  const DATE = localDate(D)
  let w: World
  let site: Target

  afterAll(async () => {
    await site?.close()
    await w?.close()
  }, 60_000)

  test('D 日 288 次计划探测，零打扰、零模型调用；次日 08:30 恰好一份"一切正常"的日报；正向对照：靶子回 503 三次出现 1 张任务', async () => {
    w = await createWorld(D - 2 * DAY + DAY - 1000)
    site = await target(200)
    await w.start({ notify: true })
    // 只有一个每 5 分钟探测的数据源和 triage-bot 的分诊规则；没有定时规则和遗留条目。
    const add = await w.rd([
      'source',
      'add',
      'site',
      '--name',
      '官网',
      '--workspace',
      WS,
      '--origin',
      'internal',
      `--probe-url=${site.url()}`,
      '--every',
      '5',
    ])
    expect(add.code).toBe(0)
    const rules = tempFile(
      w,
      'triage-rules.yaml',
      [
        '- id: site-down',
        '  when: { on: data, source: site }',
        '  if: { check: consecutive_failures, n: 3 }',
        '  then: { open: triage, goal: "{source} 连续 3 次没探通：查原因并交结果单" }',
        '',
      ].join('\n'),
    )
    await addRole(w, 'triage-bot', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--can',
      'data_query',
      '--automation-file',
      rules,
      `--wake-url=${w.rx.url('triage-bot')}`,
      '--wake-no-auth',
      '--pickup-minutes',
      '1',
    ])
    const startSeq = await w.seq()

    // 走到 D+1 08:31（跨过 D+1 08:30 的日报）。每步恰好一条计划探测。
    await w.runTo(D + DAY + 8 * 60 * MIN + 31 * MIN, STEP, 1)

    // 日报要读文件和知识库（git），与假时钟不同步：等 D 的日报入账再读数。
    await waitFor('D 的日报入账', async () =>
      (await w.events()).some((e) => e.type === 'report.daily' && e.payload?.date === DATE)
        ? true
        : undefined,
    )
    await inboxIdle(w)
    const all = await w.events()
    const after = all.filter((e) => e.seq > startSeq)
    // D 日计划采样 288 条，全部正常。
    const samples = await w.samples('site')
    const onD = samples.filter((s) => s.received_at >= D && s.received_at < D + DAY)
    expect([
      onD.length,
      onD.every((s, i) => s.status === 'ok' && s.received_at === D + i * STEP),
    ]).toEqual([288, true])
    const planned = await w.sampleRows(
      "SELECT id FROM samples WHERE source='site' AND writer='hub' AND json_extract(probe,'$.manual')=0 AND received_at>=? AND received_at<?",
      D,
      D + DAY,
    )
    expect(planned.length).toBe(288)
    // 整段（含前一天与 D+1 早上）新任务、观察、自动化、收件箱新条目、推送、模型调用、叫醒都是 0。
    expect(disturbances(after)).toEqual(ZERO)
    expect(await deliveries(w)).toBe(0)
    expect(await noModelCalls(w)).toBe(true)
    expect(w.rx.count('triage-bot')).toBe(0)
    // D 日账本里只有前一天的日报与每日备份（逐类列出）。
    const inD = all.filter((e) => Date.parse(e.ts) >= D && Date.parse(e.ts) < D + DAY)
    expect(inD.map((e) => e.type).sort()).toEqual(['hub.backup_done', 'report.daily'])
    const reportInD = inD.find((e) => e.type === 'report.daily')
    expect(reportInD?.payload?.date).toBe(localDate(D - DAY))
    // D+1 08:30 后，D 的日报恰好 1 条、不需要看一眼；命令行看日报写"这一天一切正常"。
    const reportsOfD = all.filter((e) => e.type === 'report.daily' && e.payload?.date === DATE)
    expect(
      reportsOfD.map((e) => [
        e.payload.attention,
        Date.parse(e.ts) >= D + DAY + (8 * 60 + 30) * MIN,
      ]),
    ).toEqual([[false, true]])
    const shown = await w.rd(['report', 'show', '--date', DATE], { json: false })
    expect([shown.code, shown.out.includes('这一天一切正常')]).toEqual([0, true])
    // 日报页的标题已写日期，总的一句写"一切正常"；对照：装好之前的日子没有日报，页面不写这句。
    const web = await webSession(w)
    const pageD = await web.get(`/ui/reports/${DATE}`)
    const pageBefore = await web.get(`/ui/reports/${localDate(D - 10 * DAY)}`)
    expect([
      pageD.status,
      pageD.html.includes('一切正常：监测了'),
      pageBefore.status,
      pageBefore.html.includes('这一天没有日报'),
      pageBefore.html.includes('一切正常：监测了'),
    ]).toEqual([200, true, 200, true, false])

    // 正向对照：次日让靶子回 503 三次，出现 1 张任务、1 次越线，叫醒接收端收到 1 次。
    const before = await w.seq()
    site.status(503)
    await w.steps(STEP, 3, 1)
    await waitFor('triage-bot 被叫醒', () => (w.rx.count('triage-bot') === 1 ? true : undefined))
    const control = await w.events(before)
    expect([
      count(control, (e) => e.type === 'task.created'),
      count(control, (e) => e.type === 'observation.crossed' && e.payload.outcome === 'opened'),
      w.rx.count('triage-bot'),
    ]).toEqual([1, 1, 1])

    // 同一中枢、同一通知渠道。让这张任务到期没人领，确实能开条目、发推送。
    await w.advance(91_000)
    await waitFor(
      '已推送没人领取的提醒',
      async () =>
        (await w.events(before)).some(
          (e) => e.type === 'inbox.pushed' && e.payload.op === 'send',
        ) || undefined,
    )
    const alerts = disturbances(await w.events(before))
    expect([alerts.items, alerts.pushed, await deliveries(w)]).toEqual([1, 1, 1])
    // 计数器的正向对照：两个假程序各被一张任务触发一次；派工一次。
    // 先只派工，避免假程序的标记掩盖派工漏计。
    await controlDispatch(w)
    expect(await modelCounters(w)).toEqual({ claude: 0, codex: 0, dispatch: 1 })
    expect(await noModelCalls(w)).toBe(false)
    await controlFakePrograms(w)
    expect(await modelCounters(w)).toEqual({ claude: 1, codex: 1, dispatch: 1 })
    expect(await noModelCalls(w)).toBe(false)
    await w.stop()
  }, 120_000)
})

describe('验收 7：监测中断不开"对方挂了"的任务', () => {
  // X = 2031-04-10：密钥缺失组与推送组；X+1：中枢停机 2 小时组；X+2："失败 2、停机 1 小时、失败 1"组与正向对照。
  const X = local(2031, 4, 10)
  const at = (day: number, h: number, m = 0, s = 0) =>
    X + day * DAY + ((h * 60 + m) * 60 + s) * 1000
  const hhmm = (t: number) => new Date(t + 8 * 3_600_000).toISOString().slice(11, 16)
  let w: World
  const targets: Target[] = []
  /** 推送组的下一次写入时刻；null 表示暂停写入。 */
  let nextPut: number | null = null
  let pausedUntil = 0

  afterAll(async () => {
    for (const t of targets) await t.close()
    await w?.close()
  }, 60_000)

  const sourceRow = async (id: string) =>
    ((await w.api('GET', '/v1/sources')).body?.data?.sources ?? []).find(
      (s: { id: string }) => s.id === id,
    )
  const listText = async () => (await w.rd(['source', 'list'], { json: false })).out

  /** 推一条正常的数据给推送组（本人身份的接口）。 */
  const put = async () => {
    const r = await w.api('POST', '/v1/data/feed-c', { samples: [{ status: 'ok' }] })
    expect(r.status).toBe(200)
  }

  /** 推进到 `t`：三个探测数据源每步各一条；推送组按 3.5 小时一次写入（暂停期间不写）。 */
  const runTo = async (t: number) => {
    while (w.now < t) {
      const due = nextPut !== null && nextPut > w.now && nextPut <= t ? nextPut : t
      await w.runTo(due, STEP, 3)
      if (nextPut !== null && w.now === nextPut) {
        if (w.now >= pausedUntil) await put()
        nextPut += 210 * MIN
        if (nextPut < pausedUntil) nextPut = pausedUntil
      }
    }
  }

  /** 等这一天的日报入账（日报要读文件和知识库，与假时钟不同步）再取。 */
  const reportOf = (date: string) =>
    waitFor(`${date} 的日报入账`, async () => {
      const r = (await w.events()).filter(
        (e) => e.type === 'report.daily' && e.payload.date === date,
      )
      return r.length > 0 ? r : undefined
    })

  test('停机 2 小时、密钥缺失 4 次、推送超过 2.5 倍没收到：都写"监测中断"，不越线、不开任务、不叫醒；次日日报要看一眼、各一条条目；"失败 2、停机 1 小时、失败 1"不越线，再失败 2 次越线', async () => {
    w = await createWorld(X - 1000)
    const register = async () => {
      const t = await target(200)
      targets.push(t)
      return t
    }
    const [ta, tb, td] = [await register(), await register(), await register()]
    await w.start()
    for (const [id, t] of [
      ['site-a', ta],
      ['site-b', tb],
      ['site-d', td],
    ] as const) {
      const r = await w.rd([
        'source',
        'add',
        id,
        '--name',
        id,
        '--workspace',
        WS,
        '--origin',
        'internal',
        `--probe-url=${t.url()}`,
        '--every',
        '5',
      ])
      expect(r.code).toBe(0)
    }
    const feed = await w.rd([
      'source',
      'add',
      'feed-c',
      '--name',
      '推送',
      '--workspace',
      WS,
      '--origin',
      'internal',
      '--expect-every-minutes',
      '240',
    ])
    expect(feed.code).toBe(0)
    const rule = (id: string) =>
      [
        `- id: ${id}-down`,
        `  when: { on: data, source: ${id} }`,
        '  if: { check: consecutive_failures, n: 3 }',
        '  then: { open: triage, goal: "{source} 连续 3 次失败：查原因" }',
      ].join('\n')
    await addRole(w, 'triage-bot', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--can',
      'data_query',
      '--automation-file',
      tempFile(
        w,
        'rules-7.yaml',
        `${['site-a', 'site-b', 'site-d', 'feed-c'].map(rule).join('\n')}\n`,
      ),
      `--wake-url=${w.rx.url('triage-bot')}`,
      '--wake-no-auth',
    ])
    const startSeq = await w.seq()

    // —— X 日：推送组 00:10 写一条后停写到 11:00；密钥缺失组 03:05–03:20 连续 4 次。
    await w.runTo(at(0, 0, 10), STEP, 3)
    await put()
    nextPut = at(0, 11)
    pausedUntil = at(0, 11)
    await runTo(at(0, 3))
    const edited = await w.rd([
      'source',
      'edit',
      'site-b',
      '--probe-auth',
      'secret://e2e/missing-key',
    ])
    expect(edited.code).toBe(0)
    const lastOkB = (await w.samples('site-b')).at(-1)?.received_at ?? 0
    await runTo(at(0, 3, 20))
    const b = await w.samples('site-b')
    expect(b.slice(-4).map((s) => s.status)).toEqual(['unknown', 'unknown', 'unknown', 'unknown'])
    const rowB = await sourceRow('site-b')
    const sinceB = new Date(lastOkB).toISOString()
    expect([rowB?.status?.state, rowB?.status?.since, rowB?.status?.reason]).toEqual([
      'interrupted',
      sinceB,
      'secret_missing',
    ])
    expect(
      (await listText()).includes(
        `监测中断（自 ${sinceB} 起没收到新数据；原因：取不到登记的密钥）`,
      ),
    ).toBe(true)
    // 手改文件去掉鉴权（命令行没有清除鉴权的选项）：下一次计划探测起恢复。
    const bFile = join(raindownPaths(w.home).config, 'sources', 'site-b.yaml')
    writeFileSync(
      bFile,
      readFileSync(bFile, 'utf8')
        .split('\n')
        .filter((l) => !l.includes('authorization:'))
        .join('\n'),
    )
    await runTo(at(0, 10, 45))
    const rowC = await sourceRow('feed-c')
    const sinceC = new Date(at(0, 0, 10)).toISOString()
    expect([rowC?.status?.state, rowC?.status?.since, rowC?.status?.reason]).toEqual([
      'interrupted',
      sinceC,
      undefined,
    ])
    expect((await listText()).includes(`监测中断（自 ${sinceC} 起没收到新数据）`)).toBe(true)

    // —— X+1 日 10:00 后停机 2 小时，期间靶子回 503；重启后先看状态，再恢复靶子。
    await runTo(at(1, 10))
    const lastA = (await w.samples('site-a')).at(-1)?.received_at ?? 0
    await w.stop()
    ta.status(503)
    w.now = at(1, 12, 0, 30)
    await w.start()
    expect((await w.samples('site-a')).at(-1)?.received_at).toBe(lastA)
    const rowA = await sourceRow('site-a')
    const sinceA = new Date(lastA).toISOString()
    expect([rowA?.status?.state, rowA?.status?.since, rowA?.status?.reason]).toEqual([
      'interrupted',
      sinceA,
      undefined,
    ])
    expect((await listText()).includes(`监测中断（自 ${sinceA} 起没收到新数据）`)).toBe(true)
    ta.status(200)
    await runTo(at(2, 8, 31))
    const firstAfterA =
      (await w.samples('site-a')).find((s) => s.received_at > lastA)?.received_at ?? 0

    // 到这里：没有越线、没有新任务、没有叫醒、没有自动化记录，也没有模型调用。
    await inboxIdle(w)
    const quiet = await w.events(startSeq)
    expect([
      count(quiet, (e) => e.type.startsWith('observation.')),
      count(quiet, (e) => e.type === 'task.created'),
      count(quiet, (e) => e.type === 'automation.fired'),
      w.rx.count('triage-bot'),
    ]).toEqual([0, 0, 0, 0])
    expect(await noModelCalls(w)).toBe(true)

    // X 日的日报：要看一眼；推送组写真实空档"几点到几点没有数据"；密钥缺失组只列没测成的次数和原因、没有空档。
    const dayReports = await reportOf(localDate(at(0, 0)))
    expect(dayReports.length).toBe(1)
    const [repX] = dayReports
    const srcX = (id: string) => repX?.payload.sources.find((s: { id: string }) => s.id === id)
    expect([
      repX?.payload.attention,
      srcX('site-b')?.gaps,
      srcX('site-b')?.unknown_reasons,
    ]).toEqual([true, [], [{ code: 'secret_missing', count: 4 }]])
    expect(srcX('feed-c')?.gaps).toEqual([{ from: sinceC, to: new Date(at(0, 11)).toISOString() }])
    const textX = (await w.rd(['report', 'show', '--date', localDate(at(0, 0))], { json: false }))
      .out
    expect([
      textX.includes('00:10 到 11:00 没有数据'),
      textX.includes('取不到登记的密钥 4 次'),
    ]).toEqual([true, true])
    // X+1 日的日报：停机那 2 小时写成空档。
    const dayReports1 = await reportOf(localDate(at(1, 0)))
    expect(dayReports1.length).toBe(1)
    const [repX1] = dayReports1
    const gapA = repX1?.payload.sources.find((s: { id: string }) => s.id === 'site-a')?.gaps
    expect([repX1?.payload.attention, gapA]).toEqual([
      true,
      [{ from: sinceA, to: new Date(firstAfterA).toISOString() }],
    ])
    const textX1 = (await w.rd(['report', 'show', '--date', localDate(at(1, 0))], { json: false }))
      .out
    expect(textX1.includes(`${hhmm(lastA)} 到 ${hhmm(firstAfterA)} 没有数据`)).toBe(true)
    // 两天各恰好一条日报条目。
    const items = (await w.events(startSeq))
      .filter((e) => e.type === 'inbox.item_created')
      .map((e) => e.payload.item_id)
    expect(items).toEqual([`rpt.${localDate(at(0, 0))}`, `rpt.${localDate(at(1, 0))}`])

    // —— X+2 日："失败 2、停机 1 小时、失败 1"不越线。
    await runTo(at(2, 9, 55))
    td.status(503)
    await runTo(at(2, 10, 5))
    await w.stop()
    w.now = at(2, 11, 5, 30)
    await w.start()
    await runTo(at(2, 11, 10))
    const d = await w.samples('site-d')
    expect(d.slice(-3).map((s) => s.status)).toEqual(['fail', 'fail', 'fail'])
    const mid = (await w.events(startSeq)).filter((e) => e.seq > startSeq)
    expect([
      count(mid, (e) => e.type.startsWith('observation.')),
      count(mid, (e) => e.type === 'task.created'),
      w.rx.count('triage-bot'),
    ]).toEqual([0, 0, 0])
    // 正向对照：再失败 2 次越线，开 1 张任务，叫醒 1 次。
    await runTo(at(2, 11, 20))
    await waitFor('triage-bot 被叫醒', () => (w.rx.count('triage-bot') === 1 ? true : undefined))
    const crossed = (await w.events(startSeq)).filter((e) => e.seq > startSeq)
    expect([
      count(crossed, (e) => e.type === 'observation.crossed' && e.payload.outcome === 'opened'),
      count(crossed, (e) => e.type === 'task.created'),
      w.rx.count('triage-bot'),
    ]).toEqual([1, 1, 1])
    await w.stop()
  }, 120_000)
})
