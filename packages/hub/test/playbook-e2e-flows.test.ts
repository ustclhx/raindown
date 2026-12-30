import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { renderDailyReport } from '@raindown/core'
import type { Person } from './flow-hub-fixtures.ts'
import { type FlowPage, flowPage, pageStep, pageText } from './flow-page-fixtures.ts'
import { ledgerSteps, stepLines } from './playbook-e2e-canvas.ts'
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
const listed = async (hub: E2eHub): Promise<string[]> =>
  hub.live.good(await hub.live.tool(ENTRY, 'task_list')).runs

test('按天走：正常的一天不打扰；没读到数据、没开成各一条，收件箱、日报、总入口都写着', async () => {
  h = await everyDay()
  // 28 日：正常。
  const first = await h.due(PAGE, '2026-12-28T09:00')
  await h.live.submit(await h.live.claim('aa'), '都正常', { state: '正常' })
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

test('bot 提议改这一页，本人看过影响才批得准；正在走的照旧版做完，下一次按新版', async () => {
  h = await everyDay()
  const { live } = h
  await h.due(PAGE, '2026-12-28T09:00')
  const held = live.good(await live.tool('aa', 'task_claim'))
  const task = held.brief.id as string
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

  // 批准以后才读、才交，读到的仍是旧的那一版。
  const still = live.good(await live.tool('aa', 'kb_get', { id: `skills/${PAGE}`, task }))
  expect(still).toEqual(old)
  expect(JSON.stringify(still)).not.toContain('看两遍')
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
}

test('两份独立稿、合稿、复核退回一次再过：谁也看不到对方的，结果取第 2 轮的合稿；每一步和账本一致', async () => {
  h = await e2eHub({
    start: '2026-12-28T10:00',
    people: WRITERS,
    pages: [
      {
        id: PLAN,
        posts: { writer: ['aa', 'bb'], lead: ['cc'], reviewer: ['dd'] },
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
  const hub = h
  const { live } = h
  const asked = { workspace: APP, goal: '给导出功能出一份方案', playbook: PLAN }
  const { run_id } = live.good(
    await live.tool(ENTRY, 'task_create', { ...asked, idempotency_key: 'plan-1' }),
  )
  const steps = async () => ledgerSteps(await hub.events(), run_id)
  const lines = async () => stepLines(await steps())
  expect(await lines()).toEqual([
    'draft：aa 第1轮 todo；bb 第1轮 todo',
    'merge：cc not_yet',
    'check：dd not_yet',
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
    'draft：aa 第1轮 handed_in；bb 第1轮 doing',
    'merge：cc not_yet',
    'check：dd not_yet',
  ])
  await live.submit(bb, '乙写好了', { plan: '# 乙的方案\n\n先做定时。' })

  const merge = await live.claim('cc')
  await live.submit(merge, '合稿第一轮', { plan: '# 合稿第一轮', choices: '取了甲的' })
  const check = await live.claim('dd')
  await live.submit(check, '有一处', { verdict: '要改', must: '没写费用' })
  expect(await lines()).toEqual([
    'draft：aa 第1轮 handed_in；bb 第1轮 handed_in',
    'merge：cc 第2轮 todo',
    'check：dd 第1轮 handed_in',
  ])

  const again = await live.claim('cc')
  expect([again.id, again.brief.flow.round]).toEqual([merge.id, 2])
  expect(again.brief.flow.back).toContain('没写费用')
  await live.submit(again, '合稿第二轮', { plan: '# 合稿第二轮\n\n费用一百元。', choices: '补了' })
  await live.submit(await live.claim('dd'), '可以了', { verdict: '通过' })
  await h.rx.nth(ENTRY, 1)

  expect(await steps()).toEqual([
    {
      ...{ id: 'draft', after: [] },
      pages: [`skills/${PLAN} 第1版`, 'internal/product-scope 第1版'],
      seats: ['aa', 'bb'].map((who) => ({
        ...{ who, round: 1, state: 'handed_in' as const },
        read: [`skills/${PLAN} 第1版`, 'internal/product-scope 第1版'],
      })),
    },
    {
      ...{ id: 'merge', after: ['draft'] },
      pages: [`skills/${PLAN} 第1版`, 'internal/product-scope 第1版'],
      seats: [
        {
          ...{ who: 'cc', round: 2, state: 'handed_in' },
          read: [`skills/${PLAN} 第1版`, 'internal/product-scope 第1版'],
        },
      ],
    },
    {
      ...{ id: 'check', after: ['merge'] },
      pages: [
        `skills/${PLAN} 第1版`,
        'internal/product-scope 第1版',
        'internal/review-points 第1版',
      ],
      seats: [
        {
          ...{ who: 'dd', round: 2, state: 'handed_in' },
          read: [
            `skills/${PLAN} 第1版`,
            'internal/product-scope 第1版',
            'internal/review-points 第1版',
          ],
        },
      ],
    },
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
