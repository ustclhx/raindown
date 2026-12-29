import { expect, spyOn, test } from 'bun:test'
import { NO_REGISTERED_SECRETS } from '@raindown/core'
import { itemsIn } from '../src/ui/board-cards.tsx'
import { createBoard } from '../src/ui/board-routes.tsx'
import { flowBench, threeDrafts } from './flow-hub-fixtures.ts'

/** 导航上的数字每一页都要取：只看状态，不读结果单，和看板“等你”里的件数一样。 */

const WS = 'ws/demo-app'
const fresh = flowBench([WS])

test('数“等你”时一次也不读结果单，也不拼运行页；看板显示时才读', async () => {
  const h = await fresh()
  const board = createBoard({
    ledger: h.store,
    home: h.home,
    registeredSecrets: NO_REGISTERED_SECRETS,
    flows: h.service,
    now: h.clock.now,
  })
  const submissions = spyOn(h.store, 'taskSubmissions')
  const page = spyOn(h.service, 'run')
  const spoken = spyOn(h.service, 'waitingForYou')
  /** 数一次，核它没读正文，再和看板上真的列出来的比。 */
  const counted = async () => {
    for (const s of [submissions, page, spoken]) s.mockClear()
    const { waiting } = await board.count()
    expect(await board.waiting()).toBe(waiting)
    expect([submissions, page, spoken].map((s) => s.mock.calls.length)).toEqual([0, 0, 0])
    expect(itemsIn('waiting_you', await board.read(null))).toHaveLength(waiting)
    expect(page).not.toHaveBeenCalled()
    return waiting
  }
  expect(await counted()).toBe(0)
  const run = await h.start(WS, threeDrafts())
  // 两个一起问，还是一件。
  for (const n of [1, 2]) {
    const { task, role } = await h.claim(run, 'draft', n)
    await h.good(h.report(role, task, h.question))
  }
  expect(await counted()).toBe(1)
  for (const n of [1, 2]) {
    const task = h.taskOf(run, 'draft', n)
    const block_seq = h.store.latestTaskEvent(task, 'task.blocked')?.seq as number
    await h.good(h.user('POST', `/v1/tasks/${task}/reply`, { block_seq, text: '包括' }))
  }
  expect(await counted()).toBe(0)
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n, { reclaim: true })
  // 复核一直说要改，停下来等他定；这时停因里要写复核的话，数的时候也不读。
  await h.submit(run, 'merge')
  await h.submit(run, 'review', 1, { verdict: 'fix' })
  await h.submit(run, 'merge', 1, { reclaim: true })
  await h.submit(run, 'review', 1, { verdict: 'fix', reclaim: true })
  await h.submit(run, 'merge', 1, { reclaim: true })
  await h.submit(run, 'review', 1, { verdict: 'fix', reclaim: true })
  expect(h.view(run).pauses.map((p) => p.pause.reason)).toEqual(['back_exhausted'])
  expect(await counted()).toBe(1)
  await h.decide(run, { op: 'use_as_is', step: 'review' })
  expect(h.view(run).status).toBe('your_turn')
  expect(await counted()).toBe(1)
  await h.decide(run, { op: 'seen', step: 'confirm' })
  expect(await counted()).toBe(0)
}, 60_000)

test('退回以后、再交之前：数数和拼卡片时，账本给出来的东西里都没有稿子正文', async () => {
  const h = await fresh()
  const run = await h.start(WS, threeDrafts())
  const text = { fields: { plan: '# 稿子\n\n只在正文里的一句' }, summary: '只在结论里的一句' }
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n, text)
  await h.submit(run, 'merge', 1, text)
  await h.submit(run, 'review', 1, { verdict: 'fix' })
  await h.claim(run, 'merge')
  const board = createBoard({
    ledger: h.store,
    home: h.home,
    registeredSecrets: NO_REGISTERED_SECRETS,
    flows: h.service,
    now: h.clock.now,
  })
  const merge = h.taskOf(run, 'merge')
  // 账本的每个方法都看，不只盯几个：换一个方法来读也会被发现。
  const names = Object.entries(h.store).flatMap(([k, v]) => (typeof v === 'function' ? [k] : []))
  const spies = names.map((name) => [name, spyOn(h.store, name as 'taskEvents')] as const)
  const gave = () =>
    spies.flatMap(([name, s]) =>
      /只在(正文|结论)里的一句/.test(JSON.stringify(s.mock.results.map((r) => r.value)) ?? '')
        ? [name]
        : [],
    )
  expect(await board.waiting()).toBe(0)
  expect(gave()).toEqual([])
  await board.read(null)
  expect(gave()).toEqual([])
  // 反向：真读了正文，这里看得出来。
  h.store.taskEvents(merge)
  expect(gave()).toEqual(['taskEvents'])
  for (const [, s] of spies) s.mockRestore()
}, 60_000)
