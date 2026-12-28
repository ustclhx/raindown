import { expect, test } from 'bun:test'
import type { FlowDefinition, FlowStep } from '@raindown/core'
import type { DeliveryHooks } from '../src/delivery/hooks.ts'
import {
  createdSteps as created,
  filledIn,
  flowBench,
  HOUR,
  stepStates as states,
  threeDrafts,
} from './flow-hub-fixtures.ts'

/**
 * 一步交了就推进到下一步（add-flows 4.2、4.3、4.5、4.7）：真实中枢。各种 20 次的在 `flow-twenty.test.ts`。
 */

const APP = 'ws/demo-app'
const MORE = 'ws/demo-more'
const fresh = flowBench([APP, MORE])

// ---------- 一次写入 ----------

/** 推进算到最后多出一条写不进去的，等于写到一半出错。 */
const poisoned = (real: DeliveryHooks, on: () => boolean): DeliveryHooks => ({
  ...real,
  async prepareSettle(task) {
    const settle = await real.prepareSettle(task)
    if (settle === null || !on()) return settle
    return (outcome, at) => {
      const r = settle(outcome, at)
      if (!r.ok) return r
      const bad = {
        type: 'flow.ended',
        workspace: APP,
        payload: { run_id: `r-${'f'.repeat(16)}`, how: 'done' },
      }
      return { ok: true, data: [...r.data, bad as never] }
    }
  },
})

for (const kind of ['交结果', '报失败'] as const)
  test(`推进写到一半出错：${kind}也没写；重发以后恰好推进一次`, async () => {
    let on = false
    const h = await fresh({ hooks: (real) => poisoned(real, () => on) })
    const run = await h.start(APP, threeDrafts())
    for (const n of [1, 2]) await h.submit(run, 'draft', n)
    const { task, claim } = await h.claim(run, 'draft', 3)
    const body =
      kind === '交结果'
        ? { ...h.readyBody(run, 'draft', 'cc'), idempotency_key: 'k' }
        : { status: 'failed', summary: '不成', reason: '额度用完', idempotency_key: 'k' }
    const [seq, view] = [h.store.seq(), h.view(run)]
    on = true
    expect((await h.report('cc', task, body, claim)).status).not.toBe(200)
    expect(h.store.seq()).toBe(seq)
    expect(h.view(run)).toEqual(view)
    on = false
    await h.good(h.report('cc', task, body, claim))
    expect(created(h, run)).toEqual({ draft: 3, merge: 1 })
    const after = h.store.seq()
    await h.good(h.report('cc', task, body, claim))
    expect(h.store.seq()).toBe(after)
    // 交结果和它带出来的下一步紧挨着，中间没有别的。
    const events = h.store.eventsAfter(seq, {}, 50).map((e) => e.type)
    expect(events).toEqual(
      kind === '交结果'
        ? ['task.submitted', 'task.checked', 'task.auto_accepted', 'task.created']
        : ['task.failed', 'task.created'],
    )
  })

test('点了决定、跟着的那一步写不进去：决定也没写', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  const [seq, v] = [h.store.seq(), h.view(run)]
  const real = h.store.flowFacts
  // 决定写下之后再算时，事实里多一张账本没有的任务，要停掉的就包括它。
  h.store.flowFacts = (id, pending) => {
    const facts = real.call(h.store, id, pending)
    const last = facts?.facts.at(-1)
    if (facts === null || last?.kind !== 'decided') return facts
    const ghost = { kind: 'created', step: 'review', seat: 1, round: 1, role: 'bb' } as const
    const { seq: s, at } = last
    return {
      ...facts,
      facts: [
        ...facts.facts.slice(0, -1),
        { ...ghost, task_id: 't-20261228-010000-ffffff', inputs: [], missing: [], seq: s, at },
        last,
      ] as typeof facts.facts,
    }
  }
  const r = await h.service.decide(run, { op: 'stop' }, v.seq)
  h.store.flowFacts = real
  expect(r.ok).toBe(false)
  expect(h.store.seq()).toBe(seq)
  expect(h.view(run)).toEqual(v)
})

test('停掉：没做完的先全部取消再记结束，在同一次写入里；三个人再交都说领取已经失效', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  const mine = [1, 2, 3].map((n) => h.claim(run, 'draft', n))
  const held = await Promise.all(mine)
  const seq = h.store.seq()
  await h.decide(run, { op: 'stop' })
  const wrote = h.store.eventsAfter(seq, {}, 50).filter((e) => !e.type.startsWith('inbox.'))
  expect(wrote.map((e) => [e.type, e.actor])).toEqual([
    ['flow.decided', 'user'],
    ['task.cancelled', 'hub'],
    ['task.cancelled', 'hub'],
    ['task.cancelled', 'hub'],
    ['flow.ended', 'hub'],
  ])
  for (const { role, task, claim } of held) {
    const r = await h.report(role, task, h.readyBody(run, 'draft', role), claim)
    expect(r.body.error.code).toBe('claim_inactive')
  }
  expect(h.view(run).status).toBe('stopped')
})

// ---------- 开跑 ----------

test('开跑的重发号：一样的给回原来那次；有一样不同就报冲突，带上原来那次，什么也不写', async () => {
  const h = await fresh()
  const def = threeDrafts()
  await h.service.save(APP, def, null)
  const got = await h.service.get(APP, def.id)
  const version = got.ok ? got.data.version : ''
  const input = { workspace: APP, flow: def.id, version, ask: '写一份', key: 'k-1' }
  // 同时来两次，也只开一次。
  const both = await Promise.all([h.service.start(input), h.service.start(input)])
  const ids = both.map((r) => (r.ok ? r.data.run_id : r.error.code))
  expect(ids[0]).toBe(ids[1] as string)
  const run_id = ids[0] as string
  // 前后的空白不算；原来那次开完，定义改了、人变了、到上限了，重发也认得。
  await h.service.save(APP, { ...def, name: '改过' }, version)
  h.edit('bb', { workspaces: [MORE] })
  const seq = h.store.seq()
  expect(await h.service.start({ ...input, ask: ' 写一份\n' })).toEqual({
    ok: true,
    data: { run_id },
  })
  for (const over of [{ ask: '写两份' }, { version: 'f'.repeat(16) }, { flow: 'another' }])
    expect(await h.service.start({ ...input, ...over })).toMatchObject({
      ok: false,
      error: { code: 'idempotency_conflict', details: { run_id } },
    })
  expect(h.store.seq()).toBe(seq)
  // 别的项目用同一个号，不相干。
  h.edit('bb', { workspaces: [APP, MORE] })
  await h.service.save(MORE, def, null)
  const other = await h.service.get(MORE, def.id)
  const r = await h.service.start({
    ...input,
    workspace: MORE,
    version: other.ok ? other.data.version : '',
  })
  expect(r.ok && r.data.run_id !== run_id).toBe(true)
})

test('开跑：事件和第一批任务在同一次写入；保存之后人变了不开，写明是谁', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  const wrote = h.store.eventsAfter(0, {}, 50)
  expect(wrote.map((e) => [e.type, e.actor])).toEqual([
    ['flow.started', 'user'],
    ['task.created', 'hub'],
    ['task.created', 'hub'],
    ['task.created', 'hub'],
  ])
  expect(new Set(wrote.map((e) => e.ts)).size).toBe(1)
  for (const e of wrote.slice(1))
    expect(e.payload).toMatchObject({ readonly: true, basis: { kind: 'flow', run_id: run } })
  h.edit('cc', { workspaces: [MORE] })
  const seq = h.store.seq()
  await expect(h.start(APP, threeDrafts())).rejects.toThrow()
  const got = await h.service.get(APP, 'three-drafts')
  const problem = got.ok ? got.data.problems[0] : undefined
  expect(problem).toMatchObject({ at: 'places.writer.who', who: ['cc'] })
  expect(problem?.message).toContain('示例丙')
  expect(h.store.seq()).toBe(seq)
})

test('一天的位置数先占上：再开就超过 120 个的不开；第二天又能开', async () => {
  const h = await fresh()
  // 每次 5 个位置，跑完一次再开下一次。
  for (let i = 0; i < 24; i++) await h.decide(await h.start(APP, threeDrafts()), { op: 'stop' })
  const got = await h.service.get(APP, 'three-drafts')
  const version = got.ok ? got.data.version : ''
  const start = (key: string) =>
    h.service.start({ workspace: APP, flow: 'three-drafts', version, ask: '写', key })
  const r = await start('over')
  expect(r).toMatchObject({ ok: false, error: { code: 'flow_limit' } })
  expect(r.ok ? '' : r.error.message).toContain('明天再开')
  h.clock.time += 24 * HOUR
  expect((await start('next-day')).ok).toBe(true)
}, 30_000)

// ---------- 先后失效 ----------

/** 甲写 → 乙改 → 丙核 → 使用者看。 */
const chain = (over: (steps: FlowStep[]) => void = () => {}): FlowDefinition => {
  const def = filledIn('make-and-check', { maker: ['aa'], checker: ['bb'] })
  const steps: FlowStep[] = [
    { id: 'one', by: 'a', goal: '先写', gives: { plan: 'doc' } },
    { id: 'two', by: 'b', after: ['one'], goal: '再改', gives: { plan: 'doc' } },
    { id: 'three', by: 'c', after: ['two'], goal: '最后核', gives: { note: 'line' } },
    { id: 'read', by: 'owner', after: ['three'], shows: 'two.plan' },
  ]
  over(steps)
  return {
    ...def,
    id: 'chain',
    name: '一条线',
    places: { a: { who: ['aa'] }, b: { who: ['bb'] }, c: { who: ['cc'] } },
    steps,
  }
}

test('上游的上游重做以后，中间那份虽然没被退回，也不能当上游', async () => {
  const h = await fresh()
  const run = await h.start(APP, chain())
  for (const step of ['one', 'two', 'three']) await h.submit(run, step)
  const [old] = h.sheetsOf(run, 'two')
  await h.decide(run, { op: 'rework', step: 'one', seat: 1, note: '方向换一下' })
  // 中间那份账本里还是交过、没退回的，但不算数了：后面两步都在等。
  expect(states(h, run)).toEqual([
    ['one', 'running'],
    ['two', 'waiting'],
    ['three', 'waiting'],
    ['read', 'waiting'],
  ])
  await h.submit(run, 'one')
  expect(h.seatOf(run, 'three').state).toBe('waiting')
  const two = await h.claim(run, 'two')
  expect(two.data.brief.flow.from[0]).toContain(h.sheetsOf(run, 'one').at(-1))
  await h.submit(run, 'two')
  const three = await h.claim(run, 'three')
  const fresh2 = h.sheetsOf(run, 'two').at(-1) as string
  expect(fresh2).not.toBe(old as string)
  expect(three.data.brief.flow.from).toHaveLength(1)
  expect(three.data.brief.flow.from[0]).toContain(fresh2)
  const page = (sheet: string) =>
    h.as('cc', 'GET', `/v1/tasks/${three.task}?doc=${sheet}&claim_id=${three.claim}&part=1`)
  expect((await page(fresh2)).status).toBe(200)
  expect((await page(old as string)).status).toBe(404)
})

test('退回正在做的后面那步：那张停掉，它的 bot 再报得到领取失效；重来后是新的一张', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  await h.submit(run, 'merge')
  const old = await h.claim(run, 'review')
  await h.decide(run, { op: 'rework', step: 'merge', seat: 1, note: '第二节的数字要有出处' })
  const r = await h.report('bb', old.task, h.readyBody(run, 'review', 'bb'), old.claim)
  expect(r.body.error.code).toBe('claim_inactive')
  const merge = await h.claim(run, 'merge')
  expect(merge.data.brief.flow.back).toBe('使用者：第二节的数字要有出处')
  await h.submit(run, 'merge')
  expect(h.taskOf(run, 'review')).not.toBe(old.task)
})

// ---------- 停下、时限、名额 ----------

test('到了时限：停下，在做的没被取消、交了照收，下一步不建；延长后继续', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2]) await h.submit(run, 'draft', n)
  await h.claim(run, 'draft', 3)
  h.clock.time += 23 * HOUR
  await h.runtime.sweep()
  expect(h.view(run).status).toBe('running')
  h.clock.time += HOUR
  const seq = h.store.seq()
  await h.runtime.sweep()
  await h.runtime.sweep()
  expect(h.store.eventsAfter(seq, {}, 50).map((e) => e.type)).toEqual(['flow.paused'])
  expect(h.seatOf(run, 'draft', 3).state).toBe('working')
  await h.submit(run, 'draft', 3)
  expect(created(h, run)).toEqual({ draft: 3 })
  await h.decide(run, { op: 'more_time', hours: 5 })
  expect(created(h, run)).toEqual({ draft: 3, merge: 1 })
})

test('停下时没开始的领不到，在做的照常；换了人恢复以后领得到', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  await h.lose(run, 'draft', 1, '额度用完')
  await h.lose(run, 'draft', 2, '连不上')
  const waiting = h.taskOf(run, 'draft', 3)
  const no = await h.claimTask('cc', waiting)
  expect(no.body.error).toMatchObject({
    code: 'flow_paused',
    message: '这次运行停下了，恢复以后会再通知你',
  })
  expect((await h.as('cc', 'POST', '/v1/tasks/claim-next', {})).body.data.kind).toBe('none')
  h.edit('dd', { model: 'model-e' })
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
  expect(h.view(run).status).toBe('running')
  expect((await h.claimTask('cc', waiting)).status).toBe(200)
})

test('角色改过、能接着走的，清扫时补上；没有可做的一条也不写', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  const all = h.people.bb?.workspaces ?? []
  h.edit('bb', { workspaces: [MORE] })
  await h.submit(run, 'merge')
  expect(h.view(run).pauses.map((p) => p.pause.reason)).toEqual(['person_unfit'])
  const seq = h.store.seq()
  await h.runtime.sweep()
  expect(h.store.seq()).toBe(seq)
  h.edit('bb', { workspaces: all })
  await h.runtime.sweep()
  expect(h.view(run)).toMatchObject({ status: 'running', pauses: [] })
  expect(h.seatOf(run, 'review').state).toBe('open')
})

test('会凑不够的"不要"点不了，写明可以换人；还没交的可以不要', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  await h.decide(run, { op: 'drop', step: 'draft', seat: 3 })
  expect(h.seatOf(run, 'draft', 3).state).toBe('absent')
  const r = await h.service.decide(run, { op: 'drop', step: 'draft', seat: 2 }, h.view(run).seq)
  expect(r).toMatchObject({ ok: false, error: { code: 'flow_not_allowed' } })
  expect(r.ok ? '' : r.error.message).toContain('换人')
  for (const n of [1, 2]) await h.submit(run, 'draft', n)
  const { data } = await h.claim(run, 'merge')
  expect(data.brief.flow.missing[0]).toMatch(/^cc \S/)
})

test('看稿页旧了：重做又轮到时，拿原来那张点"可以"不收', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  await h.submit(run, 'merge')
  await h.submit(run, 'review')
  const old = h.view(run)
  await h.decide(run, { op: 'rework', step: 'merge', seat: 1, note: '再短一点' })
  await h.submit(run, 'merge')
  await h.submit(run, 'review')
  expect(h.view(run).status).toBe('your_turn')
  const r = await h.service.decide(run, { op: 'seen', step: 'read' }, old.seq)
  expect(r).toMatchObject({ ok: false, error: { code: 'flow_run_changed' } })
  expect(h.view(run).status).toBe('your_turn')
})

test('重建投影以后，运行、任务和页面都和原来一样', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  await h.submit(run, 'merge')
  await h.submit(run, 'review', 1, { verdict: 'fix' })
  const before = h.view(run)
  h.store.rebuild()
  expect(h.view(run)).toEqual(before)
})
