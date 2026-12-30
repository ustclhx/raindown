import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { renderDailyReport, reportShowOp } from '@raindown/core'
import type { Person } from './flow-hub-fixtures.ts'
import { type FlowPage, flowPage, pageStep, pageText } from './flow-page-fixtures.ts'
import { canvasAsLedger, runLines } from './playbook-e2e-canvas.ts'
import {
  APP,
  committedAt,
  type E2eHub,
  ENTRY,
  e2eHub,
  readText,
  reportLines,
} from './playbook-e2e-rig.ts'

/**
 * 做法页自己开始、几步配合的端到端（add-playbook-flows 6.2）：真实中枢按天走，bot 只用网络入口上的工具，总入口也是；
 * 本人只看收件箱、日报、网页，只批准一条建议。
 */

setDefaultTimeout(30_000)
let h: E2eHub | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const PAGE = 'daily-check'
const POINTS = 'internal/check-points'
const daily: FlowPage = flowPage(
  PAGE,
  { checker: ['aa'] },
  [
    pageStep(
      'look',
      '看一遍昨天的数据',
      { state: ['正常', '有异常', '没读到数据'] },
      { post: 'checker' },
    ),
  ],
  { top: { reads: [POINTS], every: { daily_at: '09:00' }, expect: { state: '正常' } } },
)
const everyDay = () =>
  e2eHub({
    start: '2026-12-28T08:55',
    people: { aa: { name: '示例甲', can: ['kb_propose'] } },
    pages: [{ ...daily, text: pageText(daily), auto: true }],
    reads: { [POINTS]: readText('看哪几处', '第一版：看注册和付费') },
  })
const open = async (hub: E2eHub) => (await hub.inbox()).filter((i) => i.state === 'open')
const show = async (hub: E2eHub, id: string) =>
  hub.live.good(await hub.live.tool(ENTRY, 'task_show', { id }))
/** 此刻运行页上的图和账本逐项一样，写成一行一步。 */
const drawn = async (hub: E2eHub, run_id: string) => runLines(await canvasAsLedger(hub, run_id))
const listed = async (hub: E2eHub): Promise<string[]> =>
  hub.live.good(await hub.live.tool(ENTRY, 'task_list')).runs

test('按天走：正常的一天不打扰；没读到数据、没开成各一条，收件箱、日报、总入口都写着', async () => {
  h = await everyDay()
  // 28 日：正常。
  const first = await h.due(PAGE, '2026-12-28T09:00')
  const first_id = first.payload.run_id as string
  expect(await drawn(h, first_id)).toEqual(['look：aa 待领'])
  const doing = await h.live.claim('aa')
  expect(await drawn(h, first_id)).toEqual(['look：aa 进行中'])
  await h.live.submit(doing, '都正常', { state: '正常' })
  expect(await drawn(h, first_id)).toEqual(['look：aa 已交', '终点：as_expected'])
  await h.rx.nth(ENTRY, 1)
  expect(await h.inbox()).toEqual([])
  expect(await listed(h)).toEqual([`${first.payload.run_id} ${PAGE}：走完了，符合预期`])

  // 29 日：没读到数据；日报先出 28 日的，没有这一段。
  await h.restartAt('2026-12-29T08:29')
  await h.to('2026-12-29T08:31')
  const fine = await h.report('2026-12-28')
  expect([fine.every, reportLines(fine, PAGE)]).toEqual([undefined, []])
  expect(await h.inbox()).toEqual([])
  const second = await h.due(PAGE, '2026-12-29T09:00')
  await h.live.submit(await h.live.claim('aa'), '后台打不开', { state: '没读到数据' })
  await h.rx.nth(ENTRY, 2)
  const [differs, ...more] = await h.inbox()
  expect(more).toEqual([])
  expect(differs?.title).toContain('和预期不同')
  expect(differs?.body).toContain('交来的选项是“没读到数据”，预期是“正常”')
  const second_id = second.payload.run_id as string
  expect(await drawn(h, second_id)).toEqual(['look：aa 已交', '终点：differs'])
  expect((await listed(h))[0]).toBe(`${second_id} ${PAGE}：走完了，和预期不同`)
  expect(await show(h, second_id)).toMatchObject({
    status: '走完了，和预期不同',
    result: { summary: '后台打不开', fields: [{ name: 'state', text: '没读到数据' }] },
  })

  // 30 日：本人前一天晚些又开了一次，还没走完（也没到 24 小时），09:00 就没开成。
  await h.to('2026-12-29T09:20')
  await h.live.start({ workspace: APP, playbook: PAGE }, '修好了再看一遍')
  const held = await h.live.claim('aa')
  await h.restartAt('2026-12-30T08:29')
  await h.to('2026-12-30T08:31')
  const bad = await h.report('2026-12-29')
  expect(reportLines(bad, PAGE)).toEqual([
    expect.stringMatching(/09:00 那次和预期不同，.*没读到数据/),
  ])
  expect(renderDailyReport(bad)).not.toContain('一切正常')
  const missed = await h.due(PAGE, '2026-12-30T09:00')
  expect([missed.type, missed.payload.reason]).toEqual(['flow.missed', 'still_running'])
  await h.rx.nth(ENTRY, 3)
  const [now] = (await open(h)).filter((i) => i.id !== differs?.id)
  expect(await open(h)).toHaveLength(2)
  expect(now?.body).toContain('2026-12-30 09:00 那次没开成：上一次还没走完')
  const miss_id = `miss-${missed.seq}`
  expect((await listed(h))[0]).toBe(`${miss_id} ${PAGE}：没开成，上一次还没走完`)
  expect((await show(h, miss_id)).status).toBe('没开成，上一次还没走完')
  await h.live.submit(held, '都正常', { state: '正常' })

  // 31 日：日报写着没开成；照常开以后那条自动关掉。
  await h.restartAt('2026-12-31T08:29')
  await h.to('2026-12-31T08:31')
  expect(reportLines(await h.report('2026-12-30'), PAGE)).toEqual([
    expect.stringMatching(/09:00 那次没开成，上一次还没走完/),
  ])
  expect((await h.due(PAGE, '2026-12-31T09:00')).type).toBe('flow.started')
  expect((await open(h)).map((i) => i.id)).toEqual([differs?.id])
  // 三次例行的各叫总入口一次，本人自己开的那次没叫。
  expect(h.rx.count(ENTRY)).toBe(3)
})

test('同一次没开成：收件箱、推送、网页日报、命令行都写做法叫什么；从提醒去得了那一页，也回得来', async () => {
  const hourly = {
    ...daily,
    description: '每小时看一遍注册',
    top: { ...daily.top, every: { every_minutes: 60 } },
  }
  h = await e2eHub({
    start: '2026-12-28T08:55',
    people: { aa: { name: '示例甲' } },
    pages: [{ ...hourly, text: pageText(hourly), auto: true }],
    reads: { [POINTS]: readText('看哪几处', '看注册和付费') },
  })
  const { live } = h
  // 09:00 那次报了失败、停着等本人，10:00 就没开成；有失败的任务，日报才会推送。
  await h.due(PAGE, '2026-12-28T09:00')
  const held = await live.claim('aa')
  live.good(await live.report(held, { status: 'failed', summary: '后台打不开', reason: 'error' }))
  expect((await h.due(PAGE, '2026-12-28T10:00')).type).toBe('flow.missed')
  const every = `every:${APP}:${PAGE}`
  const mine = await h.until('没开成的提醒', async () =>
    (await open(h as E2eHub)).find((i) => i.source_ref === every),
  )
  expect(mine.title).toBe(`[${APP}] 该自己开始的没开成：每小时看一遍注册`)

  const go = `/ui/projects/demo-app#playbook-${PAGE}`
  const inbox = (await live.page('/ui/inbox')).html
  expect(inbox).toContain(`href="${go}"`)
  expect(inbox).toContain(`id="item-${mine.id}"`)
  const project = (await live.page('/ui/projects/demo-app')).html
  expect(project).toContain(`id="playbook-${PAGE}"`)
  expect(project).toContain(`href="/ui/inbox#item-${mine.id}"`)

  await h.restartAt('2026-12-29T08:29')
  await h.to('2026-12-29T08:31')
  await h.report('2026-12-28')
  const line = '的“每小时看一遍注册”：10:00 那次没开成，上一次还没走完。'
  const pushed = await h.until('日报的提醒', async () =>
    (await open(h as E2eHub)).find((i) => i.source === 'digest'),
  )
  expect(pushed.body).toContain(`${APP} ${line}`)
  expect((await h.live.page('/ui/reports/2026-12-28')).text).toContain(line)
  const said = await h.live.user('GET', '/v1/reports/daily?date=2026-12-28')
  expect(reportShowOp.human?.(said.body.data)).toContain(`${APP} ${line}`)
})

test('bot 提议改这一页，本人看过影响才批得准；正在走的照旧版做完，下一次按新版', async () => {
  h = await everyDay()
  const { live } = h
  const { run_id } = (await h.due(PAGE, '2026-12-28T09:00')).payload
  const held = live.good(await live.tool('aa', 'task_claim'))
  const task = held.brief.id as string
  const [unread] = (await canvasAsLedger(h, run_id)).steps
  expect(unread?.reads).toEqual([`skills/${PAGE} 第 1 版：还没读`, `${POINTS} 第 1 版：还没读`])
  expect(held.brief.playbook).toContain(`skills/${PAGE} 第1版`)
  const proposed = await live.tool('aa', 'kb_propose', {
    path: `skills/${PAGE}`,
    edits: [
      { find: '看一遍昨天的数据', replace: '看两遍昨天的数据' },
      { find: '"没读到数据"', replace: '"没读到数据",\n      "只读到一部分"' },
    ],
    why: '只读到一半时没有合适的选项',
    from_task: task,
  })
  const { id } = live.good(proposed).suggestion
  const edits = async (hub: E2eHub) => (await canvasAsLedger(hub, run_id)).steps[0]?.edits
  expect(await edits(h)).toEqual([`skills/${PAGE}：waiting`])
  expect(proposed.text).not.toContain(APP)

  const approve = `/v1/suggestions/${id}/approve`
  const { fingerprint, impact } = (await h.user('GET', `/v1/suggestions/${id}`)).kb_review
  expect(impact.projects).toMatchObject([{ workspace: APP, uses: ['auto'] }])
  const blind = await live.user('POST', approve, { fingerprint })
  expect(blind.body.error.code).toBe('impact_changed')
  const old = live.good(await live.tool('aa', 'kb_get', { id: `skills/${PAGE}`, task }))
  const hub = h
  await committedAt(h.clock.now(), () =>
    hub.user('POST', approve, { fingerprint, impact: impact.seen }),
  )

  expect(await edits(h)).toEqual([`skills/${PAGE}：approved`])

  // 批准以后才读、才交，读到的仍是旧的那一版。
  const still = live.good(await live.tool('aa', 'kb_get', { id: `skills/${PAGE}`, task }))
  expect(still).toEqual(old)
  expect(JSON.stringify(still)).not.toContain('看两遍')
  // 图上写的是开始时的第 1 版，读了哪页写哪页。
  expect((await canvasAsLedger(h, run_id)).steps[0]?.reads).toEqual([
    `skills/${PAGE} 第 1 版：读过`,
    `${POINTS} 第 1 版：还没读`,
  ])
  live.good(await live.tool('aa', 'kb_get', { id: POINTS, task }))
  const at = { role: 'aa', id: task, claim: held.claim.claim_id as string }
  const refused = await live.report(at, {
    ...{ status: 'ready', summary: '一半' },
    fields: { state: '只读到一部分' },
  })
  expect(refused.body.error.code).toBe('submission_rejected')
  await live.submit(at, '都正常', { state: '正常' })

  await h.restartAt('2026-12-29T08:55')
  await h.due(PAGE, '2026-12-29T09:00')
  const next = await h.live.claim('aa')
  expect(next.brief.playbook).toContain(`skills/${PAGE} 第2版`)
  expect(next.brief.goal).toBe('看两遍昨天的数据')
  await h.live.submit(next, '只有一半', { state: '只读到一部分' })
  expect((await open(h)).map((i) => i.body)).toEqual([
    expect.stringContaining('交来的选项是“只读到一部分”'),
  ])
})

const PLAN = 'feature-plan'
const WRITERS: Record<string, Person> = {
  aa: { name: '示例甲', model: 'model-a' },
  bb: { name: '示例乙', model: 'model-b' },
  cc: { name: '示例丙', model: 'model-c' },
  dd: { name: '示例丁', model: 'model-d' },
  ee: { name: '示例戊', model: 'model-e' },
}

const planHub = (writer: string[]) =>
  e2eHub({
    start: '2026-12-28T10:00',
    people: WRITERS,
    pages: [
      {
        id: PLAN,
        posts: { writer, lead: ['cc'], reviewer: ['dd'] },
        text: readFileSync(
          new URL('../../core/test/fixtures/playbook-plan.md', import.meta.url),
          'utf8',
        ),
        entry: true,
      },
    ],
    reads: {
      'internal/product-scope': readText('产品范围', '只做导出'),
      'internal/review-points': readText('复核要点', '费用要写明'),
    },
  })
/** 总入口用这一页开一次。 */
const openPlan = async (hub: E2eHub): Promise<string> => {
  const asked = { workspace: APP, goal: '给导出功能出一份方案', playbook: PLAN }
  const r = await hub.live.tool(ENTRY, 'task_create', { ...asked, idempotency_key: 'plan-1' })
  return hub.live.good(r).run_id
}

test('两份独立稿、合稿、复核退回一次再过：谁也看不到对方的，结果取第 2 轮的合稿；每一步和账本一致', async () => {
  h = await planHub(['aa', 'bb'])
  const hub = h
  const { live } = h
  const run_id = await openPlan(h)
  const lines = () => drawn(hub, run_id)
  expect(await lines()).toEqual([
    'draft：aa 待领；bb 待领',
    'merge：cc 还没轮到',
    'check：dd 还没轮到',
  ])

  const aa = await live.claim('aa')
  const mine = await live.submit(aa, '甲写好了', { plan: '# 甲的方案\n\n先做按钮。' })
  // 乙开始之前，甲已经交了：乙看不到有这一份，也读不到。
  const bb = await live.claim('bb')
  expect(JSON.stringify(bb.brief)).not.toContain('甲')
  expect(JSON.stringify(bb.brief)).not.toContain(aa.id)
  const gone = await live.tool('bb', 'task_show', { id: 't-20261228-100000-000000' })
  for (const [who, other] of [
    ['bb', aa],
    ['aa', bb],
  ] as const) {
    const r = await live.tool(who, 'task_show', { id: other.id })
    expect(r.text.replaceAll(other.id, 't-20261228-100000-000000')).toBe(gone.text)
  }
  const peek = await live.readPart(bb, mine.submission.submission_id, 1)
  expect(peek.body.error.code).toBe('not_found')
  expect(await lines()).toEqual([
    'draft：aa 已交；bb 进行中',
    'merge：cc 还没轮到',
    'check：dd 还没轮到',
  ])
  await live.submit(bb, '乙写好了', { plan: '# 乙的方案\n\n先做定时。' })

  const merge = await live.claim('cc')
  await live.submit(merge, '合稿第一轮', { plan: '# 合稿第一轮', choices: '取了甲的' })
  const check = await live.claim('dd')
  await live.submit(check, '有一处', { verdict: '要改', must: '没写费用' })
  expect(await lines()).toEqual([
    'draft：aa 已交；bb 已交',
    'merge：cc 第 2 轮 待领',
    // 上一稿退回了，复核的那次不再算数，等新的一稿。
    'check：dd 还没轮到',
  ])

  const again = await live.claim('cc')
  expect([again.id, again.brief.flow.round]).toEqual([merge.id, 2])
  expect(again.brief.flow.back).toContain('没写费用')
  await live.submit(again, '合稿第二轮', { plan: '# 合稿第二轮\n\n费用一百元。', choices: '补了' })
  await live.submit(await live.claim('dd'), '可以了', { verdict: '通过' })
  await h.rx.nth(ENTRY, 1)

  const read = (...pages: string[]) => pages.map((page) => `${page} 第 1 版：读过`)
  const both = read(`skills/${PLAN}`, 'internal/product-scope')
  const { steps } = await canvasAsLedger(h, run_id)
  expect(steps.map((s) => [s.id, s.after, s.reads])).toEqual([
    ['draft', [], both],
    ['merge', ['draft'], both],
    ['check', ['merge'], [...both, ...read('internal/review-points')]],
  ])
  expect(await lines()).toEqual([
    'draft：aa 已交；bb 已交',
    'merge：cc 第 2 轮 已交',
    'check：dd 第 2 轮 已交',
    '终点：finished',
  ])
  const { result, status } = await show(h, run_id)
  expect([status, result.who, result.summary]).toEqual(['走完了，没写预期', 'cc', '合稿第二轮'])
  const { html } = await live.runPage(run_id)
  const final = html.split('data-section="final"')[1]?.split('</section>')[0] ?? ''
  expect(final).toContain('费用一百元')
  expect(final).not.toContain('合稿第一轮')
  // 从头到尾没有找过本人，总入口只在走完时被叫了一次。
  expect(await h.inbox()).toEqual([])
  expect(h.rx.count(ENTRY)).toBe(1)
})

test('换人、退回用完停下、本人停掉：图上每一处都跟着账本变', async () => {
  h = await planHub(['aa', 'bb', 'ee'])
  const { live } = h
  const run_id = await openPlan(h)
  await live.submit(await live.claim('aa'), '甲写好了', { plan: '# 甲的方案' })
  await live.decide(run_id, 'swap', { step: 'draft', seat: 2 }, { to: 'ee' })
  expect((await drawn(h, run_id))[0]).toBe('draft：aa 已交；ee 接替 bb 待领')
  const { brief, claim } = live.good(await live.tool('ee', 'task_claim'))
  const reads = async (hub: E2eHub) => (await canvasAsLedger(hub, run_id)).steps[0]?.reads
  const [book, scope] = [`skills/${PLAN}`, 'internal/product-scope']
  expect(await reads(h)).toEqual([book, scope].map((page) => `${page} 第 1 版：2 份里 1 份读过`))
  live.good(await live.tool('ee', 'kb_get', { id: book, task: brief.id }))
  expect(await reads(h)).toEqual([`${book} 第 1 版：读过`, `${scope} 第 1 版：2 份里 1 份读过`])
  live.good(await live.tool('ee', 'kb_get', { id: scope, task: brief.id }))
  const swapped = { role: 'ee', id: brief.id as string, claim: claim.claim_id as string }
  await live.submit(swapped, '戊写好了', { plan: '# 戊的方案' })

  for (const round of [1, 2, 3]) {
    await live.submit(await live.claim('cc'), `合稿${round}`, { plan: `# 合稿${round}` })
    await live.submit(await live.claim('dd'), '还不行', { verdict: '要改', must: '没写费用' })
  }
  expect(await drawn(h, run_id)).toEqual([
    'draft：aa 已交；ee 接替 bb 已交',
    'merge：cc 第 3 轮 已交',
    'check：dd 第 3 轮 已交（停在这里）',
  ])
  await live.decide(run_id, 'stop')
  expect(await drawn(h, run_id)).toEqual([
    'draft：aa 已交；ee 接替 bb 已交',
    'merge：cc 第 3 轮 已交',
    'check：dd 第 3 轮 已交',
    '终点：halted',
  ])
})

test('换了人还没领就停掉：不把上一个人读过的算给他', async () => {
  h = await planHub(['aa', 'bb', 'ee'])
  const { live } = h
  const run_id = await openPlan(h)
  const { brief, claim } = live.good(await live.tool('bb', 'task_claim'))
  live.good(await live.tool('bb', 'kb_get', { id: `skills/${PLAN}`, task: brief.id }))
  const stopped_claim = claim.claim_id as string
  await live.decide(run_id, 'swap', { step: 'draft', seat: 2 }, { to: 'ee', stopped_claim })
  await live.decide(run_id, 'stop')
  const { steps } = await canvasAsLedger(h, run_id)
  expect(steps[0]?.reads[0]).toBe(`skills/${PLAN} 第 1 版：还没开始`)
  expect((await drawn(h, run_id))[0]).toBe('draft：aa 已取消；ee 接替 bb 已取消')
})

test('做到一半停掉：在做的、没轮到的都写已取消，交了的照样写已交', async () => {
  h = await planHub(['aa', 'bb'])
  const { live } = h
  const run_id = await openPlan(h)
  await live.submit(await live.claim('aa'), '甲写好了', { plan: '# 甲的方案' })
  const { brief } = live.good(await live.tool('bb', 'task_claim'))
  const [book, scope] = [`skills/${PLAN}`, 'internal/product-scope']
  live.good(await live.tool('bb', 'kb_get', { id: book, task: brief.id }))
  await live.decide(run_id, 'stop')
  // 停掉的那份读过什么照样写着；没轮到的才写还没开始。
  const { steps } = await canvasAsLedger(h, run_id)
  expect(steps[0]?.reads).toEqual([`${book} 第 1 版：读过`, `${scope} 第 1 版：2 份里 1 份读过`])
  expect(steps[1]?.reads).toEqual([`${book} 第 1 版：还没开始`, `${scope} 第 1 版：还没开始`])
  expect(await drawn(h, run_id)).toEqual([
    'draft：aa 已交；bb 已取消',
    'merge：cc 已取消',
    'check：dd 已取消',
    '终点：halted',
  ])
})
