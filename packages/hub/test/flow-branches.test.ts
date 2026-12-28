import { expect, test } from 'bun:test'
import type { FlowDefinition, FlowStep } from '@raindown/core'
import type { DeliveryHooks } from '../src/delivery/hooks.ts'
import {
  createdSteps,
  type FlowHub,
  flowBench,
  HOUR,
  PEOPLE,
  stepStates,
  threeDrafts,
} from './flow-hub-fixtures.ts'
import { must } from './ledger-helpers.ts'

/** 汇合、跳过、候补、外部内容、改了定义，和不是工作流的任务（add-flows 4.3–4.6、4.8）：真实中枢。 */

const APP = 'ws/demo-app'
const fresh = flowBench([APP], {
  ...PEOPLE,
  ee: { name: '示例戊', model: 'model-e' },
  'out-1': { name: '能读外部甲', model: 'model-x', reads_external: true },
  'out-2': { name: '能读外部乙', model: 'model-y', reads_external: true },
  'out-3': { name: '能读外部丙', model: 'model-z', reads_external: true },
})
const LIMITS = { hours: 24, parallel: 3 }
const gives = { text: 'doc' } as const
const flowOf = (
  places: Record<string, string[] | { who: string[]; backup: string[] }>,
  steps: FlowStep[],
): FlowDefinition => ({
  ...{ id: 'demo', name: '示例', use_when: '测试', limits: LIMITS, steps },
  places: Object.fromEntries(
    Object.entries(places).map(([k, p]) => [k, Array.isArray(p) ? { who: p } : p]),
  ),
})
const fail = (h: Pick<FlowHub, 'lose'>, run: string, step: string, n = 1) =>
  h.lose(run, step, n, '额度用完')

test('有一支按条件跳过：汇合照开，不写成缺席，也不停下', async () => {
  const h = await fresh()
  const def = flowOf({ sort: ['aa'], long: ['bb'], end: ['cc'] }, [
    { id: 'sort', by: 'sort', goal: '分路', gives: { kind: ['x', 'y'] } },
    { id: 'long', by: 'long', goal: '走长的', gives, after: ['sort'], when: { 'sort.kind': 'x' } },
    { id: 'end', by: 'end', goal: '收尾', gives, after: ['sort', 'long'] },
  ])
  const run = await h.start(APP, def)
  await h.submit(run, 'sort', 1, { fields: { kind: 'y' } })
  const v = h.view(run)
  expect([v.status, v.pauses]).toEqual(['running', []])
  expect(stepStates(h, run)).toEqual([
    ['sort', 'done'],
    ['long', 'skipped'],
    ['end', 'running'],
  ])
  const { data } = await h.claim(run, 'end')
  expect(data.brief.flow.missing ?? []).toEqual([])
  await h.submit(run, 'end')
  expect(h.view(run).status).toBe('done')
})

test('工作流的一步全是只读的：来问点头被拒，交的时候带做了什么不收；什么都没记，任务照常', async () => {
  const h = await fresh()
  const def = flowOf({ make: ['aa'] }, [{ id: 'make', by: 'make', goal: '做出来', gives }])
  const run = await h.start(APP, def)
  const { task } = await h.claim(run, 'make')
  const seq = h.store.seq()
  const thing = { action: 'publish', target: 'demo-app', detail: '构建号 1' }
  const ask = { status: 'approval', summary: '想发布', did: [thing] }
  const no = await h.report('aa', task, ask)
  expect([no.body.error.code, no.body.error.message]).toEqual([
    'readonly_task',
    expect.stringContaining('只读'),
  ])
  for (const did of [[], [thing]]) {
    const r = await h.report('aa', task, { ...h.readyBody(run, 'make', 'aa'), did })
    expect([did.length, r.status]).toEqual([did.length, 400])
  }
  expect(h.store.seq()).toBe(seq)
  await h.submit(run, 'make')
  expect(h.view(run).status).toBe('done')
})

const gated = () =>
  flowOf({ make: ['aa'], check: ['bb'], ship: ['cc'] }, [
    { id: 'make', by: 'make', goal: '做出来', gives },
    {
      ...{ id: 'check', by: 'check', goal: '核一遍', after: ['make'], not_by: ['make'] },
      ...{ gives: { verdict: ['ok', 'fix'], 'reason?': 'list' } },
      back: { when: { verdict: 'fix' }, max: 1 },
    },
    {
      id: 'ship',
      by: 'ship',
      goal: '发出去',
      gives,
      after: ['check'],
      when: { 'check.verdict': 'ok' },
    },
  ])

test('复核没成、下一步写着"通过才做"：停下等换人，不当成条件不满足跳过', async () => {
  const h = await fresh()
  const run = await h.start(APP, gated())
  await h.submit(run, 'make')
  await fail(h, run, 'check')
  expect(h.view(run).pauses.map((p) => p.pause.reason)).toEqual(['not_enough'])
  expect(stepStates(h, run).at(-1)).toEqual(['ship', 'waiting'])
  await h.decide(run, { op: 'swap', step: 'check', seat: 1, to: 'ee' })
  await h.submit(run, 'check')
  await h.submit(run, 'ship')
  expect(h.view(run).status).toBe('done')
})

test('退回用完，点了就用这一版：写着"通过才做"的下一步照做', async () => {
  const h = await fresh()
  const run = await h.start(APP, gated())
  for (let i = 0; i < 2; i++) {
    await h.submit(run, 'make')
    await h.submit(run, 'check', 1, { verdict: 'fix' })
  }
  expect(h.view(run).pauses.map((p) => p.pause.reason)).toEqual(['back_exhausted'])
  await h.decide(run, { op: 'use_as_is', step: 'check' })
  await h.submit(run, 'ship')
  expect(h.view(run).status).toBe('done')
})

for (const [backup, states] of [
  [['cc'], ['failed', 'open']],
  [
    ['cc', 'dd'],
    ['open', 'open'],
  ],
] as const)
  test(`独立的两份都没成，共用候补 ${backup.join('、')}：一个人只顶一份`, async () => {
    const h = await fresh()
    const def = flowOf({ draft: { who: ['aa', 'bb'], backup: [...backup] }, end: ['demo-bot'] }, [
      { id: 'draft', by: 'draft', goal: '各写一份', gives, separate: true },
      { id: 'end', by: 'end', goal: '合起来', gives, after: ['draft'] },
    ])
    const run = await h.start(APP, def)
    await fail(h, run, 'draft', 1)
    await fail(h, run, 'draft', 2)
    const seats = [1, 2].map((n) => h.seatOf(run, 'draft', n))
    expect(seats.map((s) => s.state).toSorted()).toEqual(states.toSorted())
    const taken = seats.filter((s) => s.state === 'open').map((s) => s.who.id)
    expect(taken.toSorted()).toEqual([...backup])
    expect(h.view(run).status).toBe(backup.length === 1 ? 'paused' : 'running')
  })

test('候补的模型改成和合稿的一样：不换上他，停下，写明原因', async () => {
  const h = await fresh()
  const def = threeDrafts()
  Object.assign(def.places.reviewer as object, { backup: ['ee'] })
  const run = await h.start(APP, def)
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  await h.submit(run, 'merge')
  h.edit('ee', { model: 'model-d' })
  await fail(h, run, 'review')
  const v = h.view(run)
  expect(v.status).toBe('paused')
  expect(h.seatOf(run, 'review').who.id).toBe('bb')
  const ee = v.pauses[0]?.offers[0]?.people?.find((p) => p.id === 'ee')
  expect(ee?.blocked).toContain('示例戊')
  expect(ee?.blocked).toContain('同一个模型')
})

test('提问时带来外部内容：换不了读不了的，重启以后也换不了；自动换候补也跳过他', async () => {
  const h = await fresh()
  const def = flowOf({ make: { who: ['out-1'], backup: ['bb', 'out-2'] }, end: ['out-3'] }, [
    { id: 'make', by: 'make', goal: '写一份', gives },
    { id: 'end', by: 'end', goal: '收尾', gives, after: ['make'] },
  ])
  const run = await h.start(APP, def)
  const { task, claim } = await h.claim(run, 'make')
  await h.good(h.report('out-1', task, h.question))
  const swap = { op: 'swap', step: 'make', seat: 1, to: 'bb', stopped_claim: claim } as const
  const no = async (hub: FlowHub) => {
    const before = hub.store.seq()
    const r = await hub.service.decide(run, swap, hub.view(run).seq)
    expect(r.ok ? '' : r.error.code).toBe('flow_not_allowed')
    if (!r.ok) expect(r.error.message).toContain('外部内容')
    expect(hub.store.seq()).toBe(before)
  }
  await no(h)
  const back = await h.restart()
  await no(back)
  await back.good(
    back.report('out-1', task, { status: 'failed', summary: '不成', reason: '额度用完' }, claim),
  )
  expect(back.seatOf(run, 'make').who.id).toBe('out-2')
})

test('外部内容里拆开写的密钥：摘要、长文、提问、缺席的原因给出去时都遮住', async () => {
  const h = await fresh({ inbox: true })
  const def = flowOf({ make: ['out-1', 'out-2'], end: ['out-3'] }, [
    { id: 'make', by: 'make', goal: '写一份', gives },
    { id: 'end', by: 'end', goal: '收尾', gives, after: ['make'], at_least: 1 },
  ])
  const key = ['AKIA', '0123456789ABCDEF'].join('')
  const split = `${key.slice(0, 8)}\u200b${key.slice(8)}`
  // 截断处正好落在密钥中间，也不能露出前半截。
  const reason = `${'长'.repeat(55)}原因 ${split}`
  const run = await h.start(APP, def)
  await h.lose(run, 'make', 1, reason)
  await h.submit(run, 'make', 2, { summary: `摘要 ${split}`, fields: { text: `长文 ${split}` } })
  const { task, claim, data } = await h.claim(run, 'end')
  const sheet = JSON.stringify(data.brief.flow).match(/s-[0-9a-f]{16}/)?.[0]
  const doc = await h.as('out-3', 'GET', `/v1/tasks/${task}?doc=${sheet}&claim_id=${claim}&part=1`)
  expect(doc.text).toContain('长文')
  await h.good(h.report('out-3', task, { ...h.question, question: `问一句 ${split}` }))
  const asking = JSON.stringify(h.view(run))
  expect(asking).toContain('问一句')
  await h.good(
    h.report('out-3', task, { status: 'failed', summary: '不成', reason: `停下 ${split}` }),
  )
  await h.reactor?.idle()
  const inbox = await h.user('GET', '/v1/inbox')
  for (const [where, said] of Object.entries({
    brief: JSON.stringify(data),
    doc: doc.text,
    asking,
    view: JSON.stringify(h.view(run)),
    inbox: inbox.text,
  })) {
    const text = said.replaceAll('\\u200b', '').replaceAll('\u200b', '')
    expect([where, text.match(/AKIA\w*/g)]).toEqual([where, null])
  }
})

test('开跑后写稿的改成能读外部内容：后面两步轮到谁就停下换谁，走得完', async () => {
  const h = await fresh()
  const def = flowOf({ make: ['out-1'], mid: ['out-2'], end: ['out-3'] }, [
    { id: 'make', by: 'make', goal: '写一份', gives },
    { id: 'mid', by: 'mid', goal: '改一遍', gives, after: ['make'] },
    { id: 'end', by: 'end', goal: '收尾', gives, after: ['mid'] },
  ])
  const run = await h.start(APP, def)
  // 后面两步的人开跑以后都改成读不了的。
  h.edit('out-2', { reads_external: false })
  h.edit('out-3', { reads_external: false })
  await h.submit(run, 'make')
  for (const step of ['mid', 'end']) {
    const [pause] = h.view(run).pauses
    expect(pause?.pause).toMatchObject({ reason: 'person_unfit', step })
    expect(pause?.message).toContain('外部内容')
    await h.decide(run, { op: 'swap', step, seat: 1, to: 'out-1' })
    await h.submit(run, step)
  }
  expect(h.view(run).status).toBe('done')
})

test('跑到一半改了定义、删了工作流：正在跑的照开跑时的走完，下一次用新的', async () => {
  const h = await fresh()
  const def = threeDrafts()
  const run = await h.start(APP, def)
  const { version } = await must(await h.service.get(APP, def.id))
  const changed = threeDrafts({ name: '改过的' })
  ;(changed.steps.find((s) => s.id === 'merge') as { goal: string }).goal = '按新的写法合'
  const saved = await must(await h.service.save(APP, changed, version))
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  const { data } = await h.claim(run, 'merge')
  expect(data.brief.goal).not.toContain('按新的写法合')
  expect(h.view(run).name).not.toBe('改过的')
  await must(await h.service.remove(APP, def.id, saved.version))
  await h.submit(run, 'merge')
  await h.submit(run, 'review')
  expect(h.view(run).status).toBe('your_turn')
  const next = await h.start(APP, changed)
  expect(h.view(next).name).toBe('改过的')
})

test('缺席以后再重试那张：不收，已经按缺席处理', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  await fail(h, run, 'draft', 3)
  await h.submit(run, 'draft', 1)
  await h.submit(run, 'draft', 2)
  const task = h.taskOf(run, 'draft', 3)
  const before = h.store.seq()
  const r = await h.user('POST', `/v1/tasks/${task}/retry`, {})
  expect(r.body.ok).toBe(false)
  expect(h.store.seq()).toBe(before)
  expect(createdSteps(h, run)).toEqual({ draft: 3, merge: 1 })
})

test('同时在做最多一个：提问后别人领走，回答了照常接着做，没等回答直接交也收；等着的没有提前领到', async () => {
  for (const straight of [false, true]) {
    const h = await fresh()
    const run = await h.start(APP, threeDrafts({ limits: { hours: 24, parallel: 1 } }))
    const mine = await h.claim(run, 'draft', 1)
    await h.good(h.report('aa', mine.task, h.question))
    await h.claim(run, 'draft', 2)
    const refused = async () => {
      const r = await h.claimTask('cc', h.taskOf(run, 'draft', 3))
      expect(r.body.error?.code).toBe('flow_full')
      expect(r.text).not.toMatch(/aa|bb|示例甲|示例乙/)
    }
    await refused()
    if (!straight) {
      const block_seq = h.store
        .taskEvents(mine.task)
        .findLast((e) => e.type === 'task.blocked')?.seq
      await h.good(h.user('POST', `/v1/tasks/${mine.task}/reply`, { text: '不包括', block_seq }))
      await h.claim(run, 'draft', 1)
    }
    await refused()
    await h.submit(run, 'draft', 1)
    expect(h.seatOf(run, 'draft', 1).state).toBe('submitted')
    await refused()
    await h.submit(run, 'draft', 2)
    await h.claim(run, 'draft', 3)
  }
})

test('日报只给使用者；没有绑定角色的旧工具从日报、列表、详情、事件里都看不到这次运行', async () => {
  const h = await fresh({ inbox: true })
  const run = await h.start(APP, threeDrafts())
  await h.submit(run, 'draft', 1, { summary: '甲的主张：先不做' })
  h.clock.time += 26 * HOUR
  await h.runtime.sweep()
  await h.reactor?.idle()
  const task = h.taskOf(run, 'draft', 1)
  for (const path of [
    '/v1/reports/daily',
    '/v1/tasks',
    '/v1/tasks?status=done',
    `/v1/tasks/${task}`,
    '/v1/events?after=0&limit=500',
    '/v1/inbox',
  ]) {
    const r = await h.unbound(path)
    for (const m of ['甲的主张', task, run, '多方独立出方案'])
      expect([path, r.text.replaceAll(path.includes(task) ? task : '-', '').includes(m)]).toEqual([
        path,
        false,
      ])
  }
})

test('不是工作流的任务：接上工作流前后，领取、说明、交、退回、重发的返回一字不差', async () => {
  const none: Partial<DeliveryHooks> = {
    refuse: () => null,
    briefExtra: () => null,
    prepareSettle: async () => null,
  }
  const said = await Promise.all(
    [false, true].map(async (off) => {
      const h = await fresh(off ? { hooks: (real) => ({ ...real, ...none }) } : {})
      const { body } = await h.user('POST', '/v1/delivery-tasks', {
        workspace: APP,
        goal: '普通的一件',
        assignee: 'aa',
      })
      const id = body.data.task.id as string
      const out = [
        await h.claimTask('aa', id),
        await h.as('aa', 'GET', `/v1/tasks/${id}`),
        await h.as('aa', 'GET', `/v1/tasks/${id}?section=contract`),
        await h.as('aa', 'GET', `/v1/tasks/${id}?doc=s-0000000000000000&claim_id=x&part=1`),
      ]
      const ready = {
        ...{ status: 'ready', summary: '好了', idempotency_key: 'k-1' },
        fields: { output: '见文档' },
      }
      const claim = h.claimOf(id)
      out.push(await h.report('aa', id, ready, claim))
      out.push(await h.report('aa', id, ready, claim))
      out.push(await h.as('aa', 'GET', `/v1/tasks/${id}?section=history`))
      out.push(await h.as('bb', 'GET', '/v1/tasks'))
      return out.map((r) => {
        // 编号每次都不同，按出现的次序换成一样的。
        const seen: string[] = []
        const text = r.text.replaceAll(/\b(?:t|c|s)-[0-9a-f-]{16,}/g, (x) => {
          if (!seen.includes(x)) seen.push(x)
          return `#${seen.indexOf(x)}`
        })
        return [r.status, text]
      })
    }),
  )
  expect(said[0]?.map(([s]) => s)).toEqual([200, 200, 200, 400, 200, 200, 200, 200])
  expect(said[0]).toEqual(said[1])
})
