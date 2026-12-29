import { expect, setDefaultTimeout, test } from 'bun:test'
import { writeKnowledge } from '@raindown/core'
import { normHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { createdSteps, type FlowHub, flowBench, threeDrafts } from './flow-hub-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { normText, reviewedBy } from './norm-review-fixtures.ts'
import { commitAll } from './playbook-fixtures.ts'

/** 工作流的步骤之间不能复核（add-playbook-pages P8）：开始前就拦；途中才出现的，那一步交了停下来等使用者。 */

setDefaultTimeout(60_000)
const APP = 'ws/demo-app'
const bench = flowBench([APP])
// 知识库在用例里会变，每次现取。
const fresh = () => bench({ knowledge: undefined, inbox: true })

const save = async (h: FlowHub, over: Record<string, unknown>, id = 'norms/tidy') =>
  must(await writeKnowledge(h.home, { id, content: normText(over) }, { actor: 'user' }))
/** 三份初稿都交了，合稿还没开始之前改知识库：合稿在第三份交的同一批里建。 */
async function toMerge(h: FlowHub, change: () => Promise<unknown>) {
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2]) await h.submit(run, 'draft', n)
  await change()
  await h.submit(run, 'draft', 3)
  return run
}
const paused = (h: FlowHub, run: string) => h.view(run).pauses
const waiting = async (h: FlowHub) => {
  await h.reactor?.idle()
  return h.store.listInboxItems({ state: 'open', limit: -1 })
}

test('开始时有一步适用要由角色核的规范：拒绝，写明哪一步、哪条、谁核；什么都没写', async () => {
  const h = await fresh()
  const def = threeDrafts()
  const { version } = must(await h.service.save(APP, def, null))
  await save(h, reviewedBy('bb'))
  const seq = h.store.seq()
  const go = (key: string) =>
    h.service.start({ workspace: APP, flow: def.id, version, ask: '写一份方案', key })
  const r = await go('one')
  expect(r).toMatchObject({ ok: false, error: { code: 'invalid_flow' } })
  const { message } = (r as { error: { message: string } }).error
  const [draft] = def.steps as { goal: string }[]
  expect(message).toContain(`「${draft?.goal}」这一步适用规范 norms/tidy，要由 bb 核`)
  expect(message).toContain('这一版工作流还不能让角色复核，没有开跑')
  expect(h.store.seq()).toBe(seq)

  // 说不清的也不开；改成只提醒就能开。
  writeKbFile(h.home, 'norms/tidy.md', normHeaderOf({ check: '看情况' }), '正文\n')
  await commitAll(h.home)
  const unclear = await go('two')
  expect(unclear).toMatchObject({ ok: false, error: { code: 'norms_unclear' } })
  expect((unclear as { error: { message: string } }).error.message).toContain(`「${draft?.goal}」`)
  expect(h.store.seq()).toBe(seq)
  writeKbFile(h.home, 'norms/tidy.md', normHeaderOf(), '正文\n')
  await commitAll(h.home)
  expect((await go('three')).ok).toBe(true)
})

test('途中才批准：下一步没有开始，“等你”里写明哪一步的哪条；就用这一版以后继续', async () => {
  const h = await fresh()
  const run = await toMerge(h, () => save(h, reviewedBy('cc')))
  expect(paused(h, run)).toEqual([])
  await h.submit(run, 'merge')
  expect(createdSteps(h, run)).toEqual({ draft: 3, merge: 1 })
  // 步骤照样自动完成，也不开复核。
  const merge = h.taskOf(run, 'merge')
  expect(h.store.getTask(merge)?.status).toBe('done')
  expect(h.store.openNormReviews(merge)).toEqual([])

  const [pause] = paused(h, run)
  const goal = h.stepOf(run, 'merge').goal
  expect(pause?.pause).toEqual({ reason: 'back_exhausted', step: 'merge' })
  expect(pause?.message).toBe(
    `「${goal}」交了，有规范没核过：规范 norms/tidy 要由 cc 核，这一版工作流还不能复核`,
  )
  expect(pause?.offers).toEqual([{ op: 'use_as_is', step: 'merge', blocked: null }])
  expect(h.seatOf(run, 'merge').offers).toEqual([{ op: 'rework', blocked: null }])
  const items = await waiting(h)
  expect(items).toHaveLength(1)
  expect(items[0]?.body).toContain('norms/tidy')
  const refused = await h.service.decide(run, { op: 'once_more', step: 'merge' }, h.view(run).seq)
  expect(refused).toMatchObject({ ok: false, error: { code: 'flow_not_allowed' } })

  await h.decide(run, { op: 'use_as_is', step: 'merge' })
  expect(paused(h, run)).toEqual([])
  expect(createdSteps(h, run)).toEqual({ draft: 3, merge: 1, review: 1 })
})

test('退回重做：重交的一版照样没核过，再停一次；重建投影以后一样', async () => {
  const h = await fresh()
  const run = await toMerge(h, () => save(h, reviewedBy('cc')))
  await h.submit(run, 'merge')
  await h.decide(run, { op: 'rework', step: 'merge', seat: 1, note: '补上来源' })
  expect(paused(h, run)).toEqual([])
  await h.submit(run, 'merge')
  expect(paused(h, run).map((p) => p.pause)).toEqual([{ reason: 'back_exhausted', step: 'merge' }])
  expect(createdSteps(h, run)).toEqual({ draft: 3, merge: 1 })
  const before = h.view(run)
  expect((await h.restart()).view(run)).toEqual(before)
})

test('复核说要改、又有规范没核过：照样先自动退回；次数用完以后两样都写，再改一次也能选', async () => {
  const h = await fresh()
  const run = await toMerge(h, async () => {})
  await save(h, reviewedBy('cc'))
  for (const _ of [1, 2]) {
    await h.submit(run, 'merge')
    await h.submit(run, 'review', 1, { verdict: 'fix' })
    expect(paused(h, run)).toEqual([])
  }
  await h.submit(run, 'merge')
  await h.submit(run, 'review', 1, { verdict: 'fix' })
  const [pause] = paused(h, run)
  expect(pause?.message).toContain('有规范没核过：规范 norms/tidy')
  expect(pause?.message).toContain('已经退回改过 2 次')
  expect(pause?.offers.map((o) => o.op)).toEqual(['once_more', 'use_as_is'])
})

test('途中规范写坏：那一步照常做，交了停下来，写明哪一条', async () => {
  const h = await fresh()
  const run = await toMerge(h, async () => {
    writeKbFile(h.home, 'norms/tidy.md', normHeaderOf({ check: '看情况' }), '正文\n')
    await commitAll(h.home)
  })
  await h.submit(run, 'merge')
  expect(paused(h, run)[0]?.pause).toEqual({ reason: 'back_exhausted', step: 'merge' })
  expect(paused(h, run)[0]?.message).toContain('规范 norms/tidy 没带上：')
  expect(createdSteps(h, run)).toEqual({ draft: 3, merge: 1 })
})

test('停下来以后选停止：整次运行停了，没有再开下一步，也没有还开着的提醒', async () => {
  const h = await fresh()
  const run = await toMerge(h, () => save(h, reviewedBy('cc')))
  await h.submit(run, 'merge')
  expect(paused(h, run)).toHaveLength(1)
  expect(await waiting(h)).toHaveLength(1)
  await h.decide(run, { op: 'stop' })
  expect([h.view(run).status, paused(h, run)]).toEqual(['stopped', []])
  expect(createdSteps(h, run)).toEqual({ draft: 3, merge: 1 })
  expect(await waiting(h)).toEqual([])
})

test('几份同时做的：前两份交了不停，最后一份交了才停一次，每一份没核过的都写出来', async () => {
  const h = await fresh()
  const def = threeDrafts()
  const [draft, merge] = def.steps
  const steps = [
    { ...draft, id: 'open', by: 'lead', separate: undefined },
    { ...draft, after: ['open'] },
    merge,
  ]
  const run = await h.start(APP, {
    ...def,
    places: { writer: def.places.writer, lead: def.places.lead },
    steps: JSON.parse(JSON.stringify(steps)),
  } as typeof def)
  await save(h, reviewedBy('cc'))
  await h.submit(run, 'open')
  for (const n of [1, 2]) {
    await h.submit(run, 'draft', n)
    expect([n, paused(h, run)]).toEqual([n, []])
  }
  await h.submit(run, 'draft', 3)
  expect(paused(h, run).map((p) => p.pause)).toEqual([{ reason: 'back_exhausted', step: 'draft' }])
  expect(paused(h, run)[0]?.message).toContain('规范 norms/tidy 要由 cc 核')
  expect(createdSteps(h, run)).toEqual({ open: 1, draft: 3 })
  expect(await waiting(h)).toHaveLength(1)
})
