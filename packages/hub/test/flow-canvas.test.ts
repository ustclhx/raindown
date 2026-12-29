import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { type Status, StatusBadge } from '@raindown/ui'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { knownSecretRedactor } from '../src/ledger/scrub.ts'
import { canvasOfRun } from '../src/ui/canvas-model.ts'
import { runBadge } from '../src/ui/flow-words.ts'
import { loadProjectNames } from '../src/ui/project-names.ts'
import { runFacts } from '../src/ui/run-facts.ts'
import { approveEdit, noteOf, suggestEdit } from './flow-edits.ts'
import type { FlowHub } from './flow-hub-fixtures.ts'
import { savePages } from './flow-page-fixtures.ts'
import {
  DRAFTS,
  dropStates,
  type FlowStates,
  flowStates,
  OUTLINE,
  openStates,
  POINTS,
  RUN_STATES,
  type RunState,
  STATES_NOW,
} from './flow-states.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/** 运行页的图（add-playbook-flows playbook-canvas）：进度和下面的列表一样，资料怎么进来、怎么回去。 */

let ready: FlowStates
beforeAll(async () => {
  ready = await flowStates()
}, 60_000)
afterAll(() => dropStates(ready))
const open: { h: FlowHub; u?: UiEnv }[] = []
afterEach(async () => {
  for (const { h, u } of open.splice(0)) {
    u?.cleanup()
    await h.drop()
  }
})

const factsOf = (h: FlowHub, ledger: Parameters<typeof runFacts>[0]['ledger'] = h.store) =>
  runFacts({ home: h.home, ledger, registeredSecrets: knownSecretRedactor((t) => t) })
async function hub() {
  const h = await openStates(ready)
  open.push({ h })
  const draw = async (state: RunState, facts = factsOf(h)) => {
    const id = ready.runs[state]
    const { titleOf } = await facts.pages()
    const names = await loadProjectNames(h.home, (t) => t)
    const model = canvasOfRun(h.view(id), {
      titleOf,
      edits: await facts.show(facts.edits(id), names),
    })
    const step = (name: string) => {
      const found = model.steps.flat().find((s) => s.id === name)
      if (found === undefined) throw new Error(`图上没有 ${name}`)
      return found
    }
    return { model, step }
  }
  return { h, draw }
}
/** 浏览器里打开运行页，拿回图那一节。 */
async function page(state: RunState, query = '') {
  const h = await openStates(ready)
  const u = await uiEnv({
    roles: true,
    ui: () => ({ now: () => STATES_NOW, flows: { flows: h.service, facts: factsOf(h) } }),
  })
  open.push({ h, u })
  const { html } = await u.get(`/ui/runs/${ready.runs[state]}${query}`)
  const from = html.indexOf('data-section="canvas"')
  const canvas = html.slice(from, html.indexOf('data-section="steps"', from))
  const phone = canvas.slice(canvas.indexOf('data-canvas-list'))
  return { html, canvas, phone, wide: canvas.slice(0, canvas.length - phone.length) }
}

test('每种样子：图上的步骤、人、状态和列表用的是同一份', async () => {
  const { h, draw } = await hub()
  for (const state of RUN_STATES) {
    const { model } = await draw(state)
    const rows = h.view(ready.runs[state]).rows
    expect(model.steps.map((c) => c.map((s) => s.id))).toEqual(rows.map((r) => r.map((s) => s.id)))
    for (const [i, seat] of rows
      .flat()
      .flatMap((s) => s.seats)
      .entries()) {
      const drawn = model.steps.flat().flatMap((s) => s.seats)[i]
      expect(drawn?.who.startsWith(seat.who.name)).toBe(true)
      expect(drawn?.href ?? '').toMatch(/^(#|$)/)
      if (seat.why !== null) expect(drawn?.notes).toContain(seat.why)
    }
  }
})

test('第几轮、谁接替谁、停在哪一步、少了谁，都写在那一步上', async () => {
  const { draw } = await hub()
  expect((await draw('round2')).step('merge').note).toBe('第 2 轮')
  expect((await draw('swapped')).step('review').seats[0]?.notes).toContain('接替 示例乙')
  expect((await draw('not_enough')).step('merge').status?.status).toBe('paused')
  expect((await draw('missing')).step('merge').lines[0]).toStartWith('少了 示例丙 这一份：')
  expect((await draw('your_turn')).step('confirm')).toMatchObject({
    now: true,
    status: { status: 'waiting' },
  })
})

test('读过没有按此刻这次领取：换了人、自己重领都从没读算起，交了的看有效那次', async () => {
  const { h, draw } = await hub()
  const id = ready.runs.round2
  const merge = async () => (await draw('round2')).step('merge').reads.map((r) => r.state)
  expect(await merge()).toEqual(['读过', '读过'])
  // 读过又放下，换一个人来：从还没开始、还没读算起。
  const { offers } = h.seatOf(id, 'merge')
  const stopped = offers.find((o) => o.op === 'swap')?.confirm_stopped?.claim_id
  await h.decide(id, {
    ...{ op: 'swap', step: 'merge', seat: 1, to: 'cc' },
    ...(stopped === undefined ? {} : { stopped_claim: stopped }),
  } as Parameters<FlowHub['decide']>[1])
  const task = h.taskOf(id, 'merge')
  expect(await merge()).toEqual(['还没开始', '还没开始'])
  const claim = () => h.good(h.as('cc', 'POST', `/v1/tasks/${task}/claim`, {}))
  await claim()
  expect(await merge()).toEqual(['还没读', '还没读'])
  await h.readPages('cc', task)
  expect(await merge()).toEqual(['读过', '读过'])
  // 自己重新领，也要重读。
  await claim()
  expect(await merge()).toEqual(['还没读', '还没读'])
  await h.readPages('cc', task)
  await h.submit(id, 'merge')
  expect(await merge()).toEqual(['读过', '读过'])
})

test('提议改哪一页：待批、没采纳、被取代、已批准，成了第几版和现在第几版分开', async () => {
  const { h, draw } = await hub()
  const edits = async (state: RunState) =>
    (await draw(state)).step('review').edits.map((e): unknown[] => [e.page, e.status])
  expect(await edits('your_turn')).toEqual([[POINTS, { status: 'waiting', detail: '还没批准' }]])
  const done = [
    [OUTLINE, { status: 'rejected' }],
    [POINTS, { status: 'approved', detail: '成了第 2 版' }],
    [POINTS, { status: 'superseded' }],
  ]
  expect(await edits('done')).toEqual(done)

  // 后来又改了一次：图上仍写成了第 2 版，这次运行读的仍是第 1 版；自动生效的照写。
  const task = h.taskOf(ready.runs.back_exhausted, 'review')
  const after = noteOf('复核看什么', '再补一条。\n')
  const id = suggestEdit(h, { task, role: 'bb', path: POINTS, after })
  await approveEdit(h, id)
  expect(await edits('done')).toEqual(done)
  const became = { detail: '成了第 3 版' }
  expect(await edits('back_exhausted')).toEqual([[POINTS, { status: 'approved', ...became }]])
  // 同一条要是没经过他、自动生效的，写自动生效。
  const byHub = factsOf(h, {
    ...{ getTask: h.store.getTask, flowTasks: h.store.flowTasks },
    listSuggestions: () =>
      h.store.listSuggestions().map((s) => ({ ...s, decided_by: s.decided_by && 'hub' })),
  })
  expect((await draw('back_exhausted', byHub)).step('review').edits.map((e) => e.status)).toEqual([
    { status: 'auto_applied', ...became },
  ])
  const { model } = await draw('done')
  expect(model.pages.find((p) => p.id === POINTS)?.version).toBe('第 1 版')
})

test('知识库历史读不到：写版本未知，流程照画', async () => {
  const { h, draw } = await hub()
  const gone = {
    ...{ getTask: h.store.getTask, flowTasks: h.store.flowTasks },
    listSuggestions: () =>
      h.store.listSuggestions().map((s) => ({
        ...s,
        effect: s.effect === null ? null : { ...s.effect, commit: '0'.repeat(40) },
      })),
  } as unknown as FlowHub['store']
  const { model, step } = await draw('done', factsOf(h, gone))
  expect(step('review').edits.map((e) => e.status.detail)).toContain('版本未知')
  expect(model.steps).toHaveLength(4)

  const view = h.view(ready.runs.done)
  const pinned = view.pinned.pages.map((p) => ({ ...p, version: null }))
  const old = { ...view, pinned: { ...view.pinned, pages: pinned } }
  const { pages } = canvasOfRun(old, { titleOf: () => null, edits: [] })
  expect(pages.map((p) => p.version)).toEqual(['第 1 版', '版本未知', '版本未知'])
})

test('运行途中做法页改了：图还是原来那几步，写着按第几版、已有新版', async () => {
  const { h, draw } = await hub()
  const before = (await draw('running')).model.steps.map((c) => c.map((s) => s.id))
  const [first] = DRAFTS.steps
  await savePages(h.home, [
    { ...DRAFTS, steps: [{ ...(first as (typeof DRAFTS.steps)[0]), copies: 1 }], top: {} },
  ])
  expect((await draw('running')).model.steps.map((c) => c.map((s) => s.id))).toEqual(before)
  const run = h.view(ready.runs.running)
  expect((await factsOf(h).pages()).now(run.pinned.playbook)).toBe('newer')
})

test('页面上：没有按钮、行内样式和脚本；点步骤到本页下面那一步、几份的到那一份，任务页从那里去，点资料到那一页', async () => {
  const { html, canvas, wide, phone } = await page('running')
  expect(canvas).not.toMatch(/<(button|form|script|input)|\sstyle=/)
  for (const part of [wide, phone]) {
    expect(part).not.toContain('href="/ui/tasks/')
    for (const at of ['seat-draft-2', 'step-merge']) {
      expect(part).toContain(`href="#${at}"`)
      expect(html).toContain(`id="${at}"`)
    }
    expect(part).toContain(`href="/ui/knowledge/entry/${POINTS}"`)
  }
  const second = html.slice(html.indexOf('id="seat-draft-2"'))
  expect(second.slice(0, second.indexOf('id="seat-draft-3"'))).toContain('href="/ui/tasks/')
  expect(visibleText(wide)).toContain('还没开始')
  expect(canvas).not.toContain('照着做了')
})

test('走完以后：终点写和预期比得怎样，没写预期的只写走完；最后的结果标在哪一步、第几轮', async () => {
  const { h, draw } = await hub()
  const { model, step } = await draw('done')
  expect(model.end.status).toEqual({ status: 'finished' })
  expect(step('merge').lines).toContain('最后的结果')
  expect(step('review').lines).not.toContain('最后的结果')
  const view = h.view(ready.runs.done)
  const drawn = (over: Partial<typeof view>) =>
    canvasOfRun({ ...view, ...over }, { titleOf: () => null, edits: [] })
  const again = drawn({ final: { ...(view.final as NonNullable<typeof view.final>), round: 2 } })
  expect(again.steps.flat().find((s) => s.id === 'merge')?.lines).toContain('最后的结果，第 2 轮')
  for (const [verdict, status] of [
    ['as_expected', 'as_expected'],
    ['differs', 'differs'],
    ['no_result', 'no_result'],
  ] as const) {
    expect(runBadge({ status: 'done', verdict })).toBe(status)
    expect(drawn({ verdict }).end.status).toEqual({ status })
  }
  // 只有符合预期用成功的颜色。
  const look = (status: Status) => renderToStaticMarkup(StatusBadge({ status }) as ReactElement)
  expect(look('as_expected')).toContain('text-done')
  for (const status of ['differs', 'finished', 'no_result'] as const)
    expect(look(status)).not.toContain('text-done')
  expect(visibleText(look(runBadge({ status: 'done', verdict: 'no_expectation' })))).toContain(
    '走完',
  )
  expect(visibleText(look('no_result'))).toContain('没有结果')
})

test('不看线也读得到：每一步接在哪几步后面、读哪几页第几版、读没读、谁提议改', async () => {
  const { html } = await page('done')
  const said = (step: string) => {
    const at = html.indexOf(`data-canvas-spoken="${step}"`)
    return visibleText(html.slice(at, html.indexOf('</ul>', at)))
  }
  const review = said('review')
  for (const part of [
    '接在第 2 步后面',
    '没过退回，最多 2 次，退回第 2 步',
    '资料：方案怎么写 第 1 版，读过',
    '资料：复核看什么 第 1 版，读过',
    '示例乙提议改“复核看什么”：已批准，成了第 2 版',
  ])
    expect(review).toContain(part)
  expect(said('merge')).not.toContain('复核看什么')
})

test('手机上资料默认收着，点开和桌面一样；桌面能收起', async () => {
  const { phone, wide } = await page('done')
  expect(phone).not.toMatch(/<details[^>]* open/)
  for (const part of [phone, wide])
    for (const text of [
      ...['第 1 版', '读过', '提议改', '成了第 2 版', '最后的结果'],
      '只显示注明出自这次运行的修改',
    ])
      expect(visibleText(part)).toContain(text)
  const off = await page('done', '?pages=off')
  expect(off.wide).not.toContain('data-canvas-page')
  expect(off.wide).not.toContain('data-canvas-line="page"')
  expect(off.phone).toContain('data-canvas-page')
})
