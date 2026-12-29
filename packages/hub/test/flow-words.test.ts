import { expect, spyOn, test } from 'bun:test'
import { inOrder } from '../src/flows/order.ts'
import { flowBench, HOUR, threeDrafts } from './flow-hub-fixtures.ts'
import { flowDef } from './flow-ledger-fixtures.ts'
import { must } from './ledger-helpers.ts'

/** 开始时写的话：密钥、重发；步骤的先后；以及一次写入读几次账本（add-flows D3、D12）。 */

const APP = 'ws/demo-app'
const fresh = flowBench([APP])
/** 运行时拼出来的样例，不是真的。 */
const KEY = ['AKIA', '0123456789ABCDEF'].join('')

test('开始时、退回时写的话里有密钥就不收，什么都没写；去掉就收', async () => {
  const h = await fresh()
  const go = (ask: string, key = 'k') => h.tryStart(APP, threeDrafts(), ask, key)
  const refused = await go(`按这个来 ${KEY}`)
  expect(refused).toMatchObject({
    ok: false,
    error: { code: 'secret_detected', details: { field: '开始时写的话' } },
  })
  expect(JSON.stringify(refused)).not.toContain(KEY)
  expect(h.store.flowRuns()).toEqual([])
  const { run_id } = must(await go('按这个来'))
  await h.submit(run_id, 'draft', 1)
  const seq = h.store.seq()
  const back = await h.service.decide(
    run_id,
    { op: 'rework', step: 'draft', seat: 1, note: `用 ${KEY}` },
    h.view(run_id).seq,
  )
  expect(back).toMatchObject({ ok: false, error: { code: 'secret_detected' } })
  expect(h.store.seq()).toBe(seq)
})

test('同一个重发号：按去掉首尾空白的原文比，只差一个字也是另一次', async () => {
  const h = await fresh()
  const go = (ask: string) => h.tryStart(APP, threeDrafts(), ask, 'same')
  // 不算密钥、但像是在赋值的一段：以前遮完再比，两段成了同一段。
  const said = (n: number) => `生成样例 token=${'x'.repeat(20)}${n}`
  const first = must(await go(said(1)))
  expect(h.view(first.run_id).ask).toBe(said(1))
  expect(must(await go(`  ${said(1)}\n`))).toEqual({ ...first, created: false })
  expect(await go(said(2))).toMatchObject({
    ok: false,
    error: { code: 'idempotency_conflict', details: { run_id: first.run_id } },
  })
})

test('步骤在文件里怎么排都一样：先后、最后的结果、叫人的次序只看依赖', async () => {
  const h = await fresh()
  const def = { ...threeDrafts(), steps: threeDrafts().steps.toReversed() }
  const run = await h.start(APP, def)
  expect(h.runtime.waiting(run).seats.map((s) => s.who)).toEqual(['aa', 'bb', 'cc'])
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  await h.submit(run, 'merge')
  await h.submit(run, 'review')
  const { doc } = h.view(run).turns[0] as { doc: { step: string } }
  expect(doc.step).toBe('merge')
  await h.decide(run, { op: 'seen', step: 'confirm' })
  const { status, final } = h.view(run)
  expect([status, final?.step]).toEqual(['done', 'merge'])
  // 没有使用者看的那一步：没有下游的那一步交的。
  const steps = threeDrafts().steps.filter((s) => s.id === 'draft' || s.id === 'merge')
  const { reviewer: _r, ...posts } = threeDrafts().posts
  const two = threeDrafts({ id: 'two', posts, steps: steps.toReversed(), top: {} })
  const next = await h.start(APP, two)
  for (const n of [1, 2, 3]) await h.submit(next, 'draft', n)
  await h.submit(next, 'merge')
  expect(h.view(next).final?.step).toBe('merge')
})

test('绕成圈的步骤也排得完，不会卡住', () => {
  const { steps } = flowDef(['draft', 'merge', 'review'])
  steps[0] = { ...steps[0], after: ['merge'] } as (typeof steps)[number]
  steps[1] = { ...steps[1], after: ['draft'] } as (typeof steps)[number]
  expect(inOrder(steps)).toHaveLength(steps.length)
})

test('一次写入：每次运行只重读一遍账本，之后同一刻的页面、收件箱、通知、排队共用', async () => {
  const h = await fresh({ wake: true, inbox: true })
  for (const id of ['aa', 'bb', 'cc'])
    h.edit(id, { wake: { url: 'http://127.0.0.1:9/none', pickup_minutes: 60 } })
  const run = await h.start(APP, threeDrafts({ limits: { hours: 24, parallel: 1 } }))
  await h.reactor?.idle()
  const real = h.store.flowFacts.bind(h.store)
  /** 每读一遍，记下是不是已经写完、账本写到第几条。 */
  const at: number[] = []
  const reads = spyOn(h.store, 'flowFacts').mockImplementation((...args) => {
    if (!h.store.writing()) at.push(h.store.seq())
    return real(...args)
  })
  /** 做一件事，等全部处理完；返回写下之后读了几遍，和一共读了几遍。 */
  const count = async (act: () => Promise<unknown>) => {
    reads.mockClear()
    at.length = 0
    await act()
    await h.reactor?.idle()
    while ((h.wake?.sender.activeRoles().length ?? 0) > 0) await Bun.sleep(5)
    h.runtime.inbox(run)
    h.view(run)
    h.runtime.waiting(run)
    const seq = h.store.seq()
    return [at.filter((x) => x === seq).length, reads.mock.calls.length]
  }
  const task = h.taskOf(run, 'draft', 1)
  // 领取：判能不能领用的是手上那一份，写下以后读一遍；读要读的页也一样。
  expect(await count(() => h.good(h.as('aa', 'POST', `/v1/tasks/${task}/claim`, {})))).toEqual([
    1, 1,
  ])
  expect(await count(() => h.readPages('aa', task))).toEqual([1, 1])
  // 交：写之前加上这一份另算接着做什么；写下以后还是一遍。
  const body = h.readyBody(run, 'draft', 'aa')
  expect(await count(() => h.good(h.report('aa', task, body)))).toEqual([1, 2])
  // 没有新的事：清扫看几遍都不再读。
  await h.runtime.sweep()
  reads.mockClear()
  for (let i = 0; i < 3; i++) {
    h.clock.time += HOUR / 120
    await h.runtime.sweep()
    h.wake?.refreshSlots()
  }
  expect(reads).toHaveBeenCalledTimes(0)
  reads.mockRestore()
})

test('撤销了的写入不留在共用的那一份里', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  const task = h.taskOf(run, 'draft', 1)
  const seq = h.store.seq()
  h.store.withTaskSnapshot(task, (_snap, tx) => {
    tx.append([{ type: 'task.cancelled', task_id: task, workspace: APP, payload: {} }], {
      actor: 'user',
    })
    // 写到一半来问，看到的是写了一半的样子。
    expect(h.runtime.waiting(run).seats).toHaveLength(2)
    return { ok: false, error: { kind: 'failure', code: 'x', message: '撤销', retryable: false } }
  })
  expect(h.store.seq()).toBe(seq)
  expect(h.runtime.waiting(run).seats).toHaveLength(3)
})
