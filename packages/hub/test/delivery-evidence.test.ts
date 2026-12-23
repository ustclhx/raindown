import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { EventInput } from '../src/index.ts'
import { WS } from './delivery-fixtures.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'
import { type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { webWordingProblems } from './web-wording.ts'

/**
 * 中枢取证与签收确认（add-observations-and-triage 第 3 节 3.10–3.12，D22）：交付服务、取证服务、读取器和
 * 网页都是真实的，靶子是本机临时服务器。覆盖 delivery-tasks"中枢取证""取证没通过时签收要另外确认"、
 * deliverable-spec"中枢取证指向外部数据源"、task-board-web"自动检查没通过的签收"。
 * 命令行入口与真实重启在 evidence-e2e.test.ts。
 */

const SOURCE = 'site'
const DELIVERABLE = 'probe-check'
/** 响应里的标记串：只用来断言它没有出现在任何地方（运行时拼出）。 */
const MARK = ['zq', 'mark', 'body'].join('-')

const envs: UiEnv[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) e.cleanup()
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
})

/** 靶子按状态码回，响应里带标记串。 */
async function target(status = 200): Promise<ProbeTarget & { status(n: number): void }> {
  let code = status
  const t = await startTarget((_q, res) => {
    res.statusCode = code
    res.end(`${MARK} ok`)
  })
  targets.push(t)
  return Object.assign(t, {
    status(n: number) {
      code = n
    },
  })
}

function writeSource(e: UiEnv, id: string, url: string, over: Record<string, string> = {}) {
  const lines = [
    `name: 测试站点`,
    `workspace: ${over.workspace ?? WS}`,
    `origin: ${over.origin ?? 'internal'}`,
    ...(over.noProbe ? [] : ['probe:', `  url: ${url}`, '  every_minutes: 5']),
    '',
  ]
  writeFileSync(join(e.home, 'config', 'sources', `${id}.yaml`), lines.join('\n'))
}

function writeDeliverable(e: UiEnv, name = DELIVERABLE, source = SOURCE) {
  writeFileSync(
    join(e.home, 'config', 'deliverables', `${name}.yaml`),
    [
      'title: 修好官网',
      'fields:',
      '  - { name: output, label: 产出, type: text }',
      'checks:',
      '  - { checker: required_fields, params: { fields: [output] } }',
      `  - { checker: hub_probe, params: { source: ${source} } }`,
      '',
    ].join('\n'),
  )
}

/** 延后的第 1 次：收起来由测试决定什么时候跑（或不跑）。 */
function heldDefer() {
  const queued: (() => void)[] = []
  return {
    defer: (fn: () => void) => {
      queued.push(fn)
    },
    runAll() {
      for (const fn of queued.splice(0)) fn()
    },
    queued,
  }
}

async function setup(
  o: { status?: number; defer?: (fn: () => void) => void } = {},
): Promise<{ e: UiEnv; t: Awaited<ReturnType<typeof target>> }> {
  const t = await target(o.status ?? 200)
  const e = await uiEnv({ probe: { timeoutMs: 5_000, ...(o.defer ? { defer: o.defer } : {}) } })
  envs.push(e)
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(e.home, 'config', 'sources'), { recursive: true })
  writeSource(e, SOURCE, t.url())
  writeDeliverable(e)
  return { e, t }
}

const finishedOf = (e: UiEnv, id: string) =>
  e.store
    .taskEvents(id)
    .filter((ev) => ev.type === 'task.evidence_checked')
    .map((ev) => ev.payload as Record<string, unknown>)
    .filter((p) => p.phase === 'finished')
const startedOf = (e: UiEnv, id: string) =>
  e.store
    .taskEvents(id)
    .filter((ev) => ev.type === 'task.evidence_checked')
    .map((ev) => ev.payload as Record<string, unknown>)
    .filter((p) => p.phase === 'started')
const seq = (e: UiEnv) => e.store.latestEvent()?.seq ?? 0
const sampleRows = (e: UiEnv) =>
  e.observations?.read({ id: SOURCE, workspace: WS, origin: 'internal' }).length ?? -1

async function verifyingProbe(e: UiEnv, extra: Record<string, unknown> = {}) {
  const task = await e.create({ deliverable: DELIVERABLE })
  const claimId = await e.claim(task.id)
  const r = await e.submit(task.id, claimId, extra)
  expect(r.status).toBe(200)
  return { task, claimId, submissionId: r.body.data.submission.submission_id as string, receipt: r }
}

describe('建任务时检查取证（deliverable-spec）', () => {
  test('中枢取证指向外部数据源：invalid_deliverable，指出取证的数据源必须是同项目内部带探测的', async () => {
    const { e } = await setup()
    writeSource(e, 'demo-feed', '', { origin: 'external', noProbe: 'yes' })
    writeDeliverable(e, 'ext-check', 'demo-feed')
    const before = seq(e)
    const r = await e.e.post('/v1/delivery-tasks', {
      goal: '修好官网',
      workspace: WS,
      deliverable: 'ext-check',
    })
    expect(r.status).toBe(422)
    expect(r.body.error.code).toBe('invalid_deliverable')
    const text = JSON.stringify(r.body.error)
    expect(text.includes('内部') && text.includes('探测')).toBe(true)
    expect(seq(e)).toBe(before)
    // 正向对照：同项目内部、带探测的数据源可以。
    expect((await e.create({ deliverable: DELIVERABLE })).status).toBe('queued')
  })

  test('别的项目的数据源同样拒绝', async () => {
    const { e, t } = await setup()
    writeSource(e, 'other-site', t.url(), { workspace: 'ws/xuanxue-saas' })
    writeDeliverable(e, 'other-check', 'other-site')
    const r = await e.e.post('/v1/delivery-tasks', {
      goal: '修好官网',
      workspace: WS,
      deliverable: 'other-check',
    })
    expect(r.body.error.code).toBe('invalid_deliverable')
  })
})

describe('中枢取证（delivery-tasks）', () => {
  test('回执不等探测：靶子挂着时就拿到回执，放行后才多一条完成；不写采样，正向对照计划探测写一行', async () => {
    const { e, t } = await setup()
    t.hold()
    const { task, receipt } = await verifyingProbe(e)
    expect(receipt.body.ok).toBe(true)
    await t.waitRequests(1)
    expect(t.held()).toBe(1)
    expect(finishedOf(e, task.id)).toHaveLength(0)
    // 第 1 次的开始由同批 task.checked 里的 pending 代表。
    const checked = e.store.latestTaskEvent(task.id, 'task.checked')?.payload as {
      results: { checker: string; outcome: string }[]
    }
    expect(checked.results.find((r) => r.checker === 'hub_probe')?.outcome).toBe('pending')
    const rows = sampleRows(e)
    t.release()
    await e.evidence?.idle()
    const done = finishedOf(e, task.id)
    expect(done).toHaveLength(1)
    expect(done[0]).toMatchObject({ attempt: 1, outcome: 'pass', code: 'ok', http_status: 200 })
    // 不写采样、不含响应内容。
    expect(sampleRows(e)).toBe(rows)
    const ledgerText = JSON.stringify(e.store.eventsAfter(0, {}, 100_000))
    expect(ledgerText.includes(MARK)).toBe(false)
    // 正向对照：同一靶子的计划探测会多一行采样。
    const planned = await e.probes?.probe(SOURCE, 'planned')
    expect(planned?.ok).toBe(true)
    expect(sampleRows(e)).toBe(rows + 1)
  })

  test('手动查过后自动的不再发：返回第 1 次正在查，不写第 2 次开始；延后订阅只发一次请求', async () => {
    const held = heldDefer()
    const { e, t } = await setup({ defer: held.defer })
    t.hold()
    const { task } = await verifyingProbe(e)
    expect(held.queued).toHaveLength(1)
    const r = await e.e.post(`/v1/tasks/${task.id}/evidence`)
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({
      reused: true,
      evidence: { attempt: 1, state: 'running' },
    })
    expect(startedOf(e, task.id)).toHaveLength(0)
    await t.waitRequests(1)
    // 延后订阅随后到达：复用同一次，不再发请求。
    held.runAll()
    t.release()
    await e.evidence?.idle()
    expect(t.requests).toHaveLength(1)
    expect(finishedOf(e, task.id).map((p) => p.attempt)).toEqual([1])
    // 再调用一次旧的延后回调（第 1 次已完成）：不再发。
    held.defer(() => {})
    expect(t.requests).toHaveLength(1)
  })

  test('第 1 次因重启作废后手动开始第 2 次，再调用旧的自动回调，不重复发出第 1 次', async () => {
    const held = heldDefer()
    const { e, t } = await setup({ defer: held.defer })
    const { task } = await verifyingProbe(e)
    // 中枢重启：开始了没完成的第 1 次（还没出发）作废。
    e.store.append(
      {
        type: 'hub.started',
        payload: { version: '0.0.0', pid: 1, runtime: 'bun', port: 7000 },
      } as EventInput,
      { actor: 'hub' },
    )
    expect(e.store.taskObservation(task.id)?.evidence).toMatchObject({
      attempt: 1,
      outcome: 'unknown',
    })
    // 任务页：没测成（Raindown 检查中途停了）和"再查一次"按钮。
    const page = await e.get(`/ui/tasks/${task.id}`)
    const html = unescapeHtml(page.html)
    expect(html.includes('没测成（Raindown 检查中途停了）')).toBe(true)
    expect(html.includes('data-form="evidence"') && html.includes('再查一次')).toBe(true)
    // 没有自动补查。
    expect(t.requests).toHaveLength(0)
    const r = await e.e.post(`/v1/tasks/${task.id}/evidence`)
    expect(r.body.data).toMatchObject({ reused: false, evidence: { attempt: 2, state: 'pass' } })
    expect(t.requests).toHaveLength(1)
    held.runAll()
    await e.evidence?.idle()
    expect(t.requests).toHaveLength(1)
    expect(finishedOf(e, task.id).map((p) => p.attempt)).toEqual([2])
  })

  test('旧尝试晚到：S1 的请求挂住，退回、重交 S2 并通过，再放 S1 的"没通过"；当前仍是 S2 通过，普通签收成功', async () => {
    const { e, t } = await setup()
    let first: ServerResponse | null = null
    t.respond((_q, res) => {
      if (first === null) {
        first = res
        return
      }
      res.end('ok')
    })
    const s1 = await verifyingProbe(e)
    await t.waitRequests(1)
    const ret = await e.e.post(`/v1/tasks/${s1.task.id}/return`, {
      submission_id: s1.submissionId,
      reason: '再看看',
    })
    expect(ret.status).toBe(200)
    const s2 = await e.submitted(s1.task.id, s1.claimId, { summary: '改好了' })
    await t.waitRequests(2)
    // 等 S2 的完成写下（S1 的仍挂着，idle 会等它，所以按事件轮询）。
    for (let i = 0; i < 200 && finishedOf(e, s1.task.id).length === 0; i++) await Bun.sleep(10)
    expect(finishedOf(e, s1.task.id)).toEqual([
      expect.objectContaining({ submission_id: s2, attempt: 1, outcome: 'pass' }),
    ])
    const late = first as ServerResponse | null
    if (!late) throw new Error('S1 的请求没到')
    late.statusCode = 503
    late.end()
    await e.evidence?.idle()
    const all = finishedOf(e, s1.task.id)
    expect(all.find((p) => p.submission_id === s1.submissionId)).toMatchObject({
      attempt: 1,
      outcome: 'fail',
    })
    expect(e.store.taskObservation(s1.task.id)?.evidence).toMatchObject({
      submission_id: s2,
      outcome: 'pass',
    })
    const acc = await e.e.post(`/v1/tasks/${s1.task.id}/accept`, { submission_id: s2 })
    expect(acc.status).toBe(200)
  })

  test('再查一次：只限本人；不是等验收时 409 not_verifying；约定没有取证时 409', async () => {
    const { e } = await setup()
    const { task } = await verifyingProbe(e)
    await e.evidence?.idle()
    const role = await e.e.post(`/v1/tasks/${task.id}/evidence`, {}, 'role:helper')
    expect(role.status).toBe(403)
    const plain = await e.verifying()
    const none = await e.e.post(`/v1/tasks/${plain.task.id}/evidence`)
    expect(none.body.error.code).toBe('invalid_transition')
    const queued = await e.create({ deliverable: DELIVERABLE })
    const nv = await e.e.post(`/v1/tasks/${queued.id}/evidence`)
    expect(nv.status).toBe(409)
    expect(nv.body.error.code).toBe('not_verifying')
  })
})

describe('取证没通过时签收要另外确认（delivery-tasks，接口入口）', () => {
  test('交付方说已恢复，中枢查的没通过：不带确认 409、账本不变；带确认签收成功并记下', async () => {
    const { e } = await setup({ status: 503 })
    const { task, submissionId } = await verifyingProbe(e, { summary: '已恢复' })
    await e.evidence?.idle()
    expect(finishedOf(e, task.id)[0]).toMatchObject({ outcome: 'fail', code: 'http_503' })
    const before = seq(e)
    const bare = await e.e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId })
    expect(bare.status).toBe(409)
    expect(bare.body.error.code).toBe('evidence_not_passed')
    expect(bare.body.error.details).toEqual({ attempt: 1, outcome: 'fail' })
    expect(seq(e)).toBe(before)
    // 只带编号不带状态：请求格式不对，被拒。
    const half = await e.e.post(`/v1/tasks/${task.id}/accept`, {
      submission_id: submissionId,
      evidence_ack: { attempt: 1 },
    })
    expect(half.status).toBe(400)
    expect(seq(e)).toBe(before)
    const ok = await e.e.post(`/v1/tasks/${task.id}/accept`, {
      submission_id: submissionId,
      evidence_ack: { attempt: 1, outcome: 'fail' },
    })
    expect(ok.status).toBe(200)
    expect(e.store.latestTaskEvent(task.id, 'task.accepted')?.payload).toMatchObject({
      evidence_ack: { attempt: 1, outcome: 'fail' },
    })
  })

  test('没有取证检查器的任务带确认：400 invalid_arguments，账本不变', async () => {
    const { e } = await setup()
    const { task, submissionId } = await e.verifying()
    const before = seq(e)
    const r = await e.e.post(`/v1/tasks/${task.id}/accept`, {
      submission_id: submissionId,
      evidence_ack: { attempt: 1, outcome: 'fail' },
    })
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('invalid_arguments')
    expect(seq(e)).toBe(before)
  })

  test('确认之后状态变了：按"正在查/2"确认时第 2 次已写成没通过，409"请刷新后再确认"；按新状态确认成功', async () => {
    const { e, t } = await setup({ status: 503 })
    const { task, submissionId } = await verifyingProbe(e)
    await e.evidence?.idle()
    t.hold()
    const recheck = e.e.post(`/v1/tasks/${task.id}/evidence`)
    await t.waitRequests(2)
    expect(e.store.taskObservation(task.id)?.evidence).toMatchObject({
      attempt: 2,
      outcome: 'pending',
    })
    t.release()
    await recheck
    const before = seq(e)
    const stale = await e.e.post(`/v1/tasks/${task.id}/accept`, {
      submission_id: submissionId,
      evidence_ack: { attempt: 2, outcome: 'pending' },
    })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('evidence_not_passed')
    expect(String(stale.body.error.message).includes('请刷新后再确认')).toBe(true)
    expect(seq(e)).toBe(before)
    const ok = await e.e.post(`/v1/tasks/${task.id}/accept`, {
      submission_id: submissionId,
      evidence_ack: { attempt: 2, outcome: 'fail' },
    })
    expect(ok.status).toBe(200)
  })

  test('非标准状态码也要完成取证，允许下一次再查', async () => {
    const { e, t } = await setup({ status: 700 })
    const { task } = await verifyingProbe(e)
    await e.evidence?.idle()
    expect(finishedOf(e, task.id)[0]?.code).toBe('unreachable')
    t.status(200)
    expect((await e.post(`/ui/tasks/${task.id}/evidence`, {})).status).toBe(303)
    expect(finishedOf(e, task.id)[1]?.outcome).toBe('pass')
  })

  test('再查一次后通过：靶子恢复 200，再查一次记通过，不带确认签收成功', async () => {
    const { e, t } = await setup({ status: 503 })
    const { task, submissionId } = await verifyingProbe(e)
    await e.evidence?.idle()
    t.status(200)
    const r = await e.e.post(`/v1/tasks/${task.id}/evidence`)
    expect(r.body.data).toMatchObject({ reused: false, evidence: { attempt: 2, state: 'pass' } })
    const ok = await e.e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId })
    expect(ok.status).toBe(200)
  })

  test('在途时确认签收，之后结果才到：签收成功，签收记录仍是"正在查/2"', async () => {
    const { e, t } = await setup()
    const { task, submissionId } = await verifyingProbe(e)
    await e.evidence?.idle()
    t.status(503)
    t.hold()
    const recheck = e.e.post(`/v1/tasks/${task.id}/evidence`)
    await t.waitRequests(2)
    const ok = await e.e.post(`/v1/tasks/${task.id}/accept`, {
      submission_id: submissionId,
      evidence_ack: { attempt: 2, outcome: 'pending' },
    })
    expect(ok.status).toBe(200)
    t.release()
    await recheck
    await e.evidence?.idle()
    expect(finishedOf(e, task.id).map((p) => p.outcome)).toEqual(['pass', 'fail'])
    expect(e.store.latestTaskEvent(task.id, 'task.accepted')?.payload).toMatchObject({
      evidence_ack: { attempt: 2, outcome: 'pending' },
    })
    const page = unescapeHtml((await e.get(`/ui/tasks/${task.id}`)).html)
    expect(page.includes('签收时自动检查：正在查（已确认）· 第 2 次')).toBe(true)
  })
})

describe('任务页（task-board-web"自动检查没通过的签收"，网页入口）', () => {
  test('不勾确认点签收：页面写明要先勾选，任务仍等验收；勾上再签收成功，签收记录写"没通过（已确认）"', async () => {
    const { e } = await setup({ status: 503 })
    const { task, submissionId } = await verifyingProbe(e)
    await e.evidence?.idle()
    const page = await e.get(`/ui/tasks/${task.id}`)
    const html = unescapeHtml(page.html)
    expect(html.includes('中枢正在查')).toBe(false)
    expect(html.includes(`数据源 ${SOURCE} 登记的地址`)).toBe(true)
    expect(html.includes('自动检查：没通过（第 1 次）')).toBe(true)
    expect(html.includes('自动检查结果是没通过，我仍然签收')).toBe(true)
    expect(e.hidden(page.html, '_evidence_attempt')).toBe('1')
    expect(e.hidden(page.html, '_evidence_outcome')).toBe('fail')
    // 看板上这张卡片带"自动检查没通过"小标（9B）；任务页和看板都过网页用语守卫（不写"中枢""取证"）。
    const board = (await e.get('/ui/board')).html
    const at = board.indexOf(`data-task-id="${task.id}"`)
    const card = at < 0 ? '' : board.slice(at, board.indexOf('</article>', at))
    expect(card.includes('data-badge="evidence-failed"') && card.includes('自动检查没通过')).toBe(
      true,
    )
    expect(webWordingProblems(page.html).map((p) => p.word)).toEqual([])
    expect(webWordingProblems(board).map((p) => p.word)).toEqual([])
    const before = e.eventCount()
    const bare = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: submissionId,
      _note: '',
      _evidence_attempt: '1',
      _evidence_outcome: 'fail',
    })
    expect(bare.status).toBe(409)
    expect(unescapeHtml(bare.html).includes('自动检查结果没通过，要签收请先勾选确认')).toBe(true)
    expect(e.eventCount()).toBe(before)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
    const ok = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: submissionId,
      _note: '',
      _evidence_ack: 'yes',
      _evidence_attempt: '1',
      _evidence_outcome: 'fail',
    })
    expect(ok.status).toBe(303)
    const done = unescapeHtml((await e.get(`/ui/tasks/${task.id}`)).html)
    expect(done.includes('签收时自动检查：没通过（已确认）')).toBe(true)
  })

  test('没测成时必须明确确认状态，缺失或无效都不能代填', async () => {
    const q = heldDefer()
    const { e, t } = await setup({ defer: q.defer })
    const { task, submissionId } = await verifyingProbe(e)
    writeSource(e, SOURCE, t.url('/changed'))
    q.runAll()
    await e.evidence?.idle()
    const before = e.eventCount()
    const post = (state?: string) =>
      e.post(`/ui/tasks/${task.id}/accept`, {
        _submission: submissionId,
        _evidence_ack: 'yes',
        _evidence_attempt: '1',
        ...(state ? { _evidence_outcome: state } : {}),
      })
    expect((await post()).status).toBe(400)
    expect((await post('invalid')).status).toBe(400)
    expect(e.eventCount()).toBe(before)
    expect((await post('unknown')).status).toBe(303)
  })

  test('勾选时页面所见的状态已经变了：页面说明结果变了，不签收', async () => {
    const { e } = await setup({ status: 503 })
    const { task, submissionId } = await verifyingProbe(e)
    await e.evidence?.idle()
    const before = e.eventCount()
    const r = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: submissionId,
      _evidence_ack: 'yes',
      _evidence_attempt: '1',
      _evidence_outcome: 'pending',
    })
    expect(r.status).toBe(409)
    expect(unescapeHtml(r.html).includes('自动检查结果变了，现在是没通过')).toBe(true)
    expect(e.eventCount()).toBe(before)
  })

  test('"再查一次"按钮：查完回到任务页，状态变成第 2 次', async () => {
    const { e, t } = await setup({ status: 503 })
    const { task, submissionId } = await verifyingProbe(e)
    await e.evidence?.idle()
    t.status(200)
    const r = await e.post(`/ui/tasks/${task.id}/evidence`, {})
    expect(r.status).toBe(303)
    const html = unescapeHtml((await e.get(`/ui/tasks/${task.id}`)).html)
    expect(html.includes('自动检查：通过（第 2 次）')).toBe(true)
    // 只显示最新状态：有了结果就不再并排写"提交时已安排检查"。
    expect(html.includes('提交时已安排检查')).toBe(false)
    // 通过时签收区没有确认勾选。
    expect(html.includes('我仍然签收')).toBe(false)
    const stale = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: submissionId,
      _note: '同意',
      _evidence_ack: 'yes',
      _evidence_attempt: '1',
      _evidence_outcome: 'fail',
    })
    expect(stale.status).toBe(400)
    expect(webWordingProblems(stale.html)).toEqual([])
    expect(stale.html.includes('自动检查已经通过')).toBe(true)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
  })
})
