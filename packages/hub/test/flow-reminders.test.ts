import { expect, test } from 'bun:test'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import { sweepAwaitPickup, sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { flowBench, HOUR, type Json, threeDrafts } from './flow-hub-fixtures.ts'

/**
 * 工作流里的活停在那里等使用者的几种提醒（add-flows 4.9；inbox "工作流的提醒写做得到的"）：写去那次运行怎么处理，
 * 照写的去点真的有用；普通任务的办法在这里都做不到，一个也不写。名字一律带标识。
 */

const WS = 'ws/demo-app'
const fresh = flowBench([WS])
type Hub = Awaited<ReturnType<typeof fresh>>

/** 只有普通任务才能做的。 */
const PLAIN_WAYS = /接管|放回待领|转给别的角色|点“领取”|取消任务|或者取消|任务页/

const START: Record<string, (h: Hub, run: string) => Promise<void>> = {
  领取到期: async (h, run) => {
    h.edit('aa', { claim_minutes: 30 })
    await h.claim(run, 'draft', 1)
    h.clock.time += HOUR
    expect(sweepExpiredClaims(h.store, h.clock.now)).toBe(1)
  },
  没人来领: async (h) => {
    h.wake?.refreshSlots()
    h.clock.time += 2 * HOUR
    h.wake?.refreshSlots()
    expect(sweepPickupOverdue(h.store, undefined, h.wake?.waited)).toBe(3)
  },
  没来取: async (h, run) => {
    const { task } = await h.claim(run, 'draft', 1)
    await h.good(h.report('aa', task, h.question))
    const block_seq = h.store.latestTaskEvent(task, 'task.blocked')?.seq as number
    await h.good(h.user('POST', `/v1/tasks/${task}/reply`, { block_seq, text: '包括' }))
    h.wake?.refreshSlots()
    h.clock.time += 2 * HOUR
    h.wake?.refreshSlots()
    expect(sweepAwaitPickup(h.store, undefined, h.wake?.waited)).toBe(1)
  },
}
const itemOf = async (h: Hub, task: string) => {
  await h.reactor?.idle()
  const open = h.store.listInboxItems({ task_id: task, state: 'open', limit: -1 })
  expect(open).toHaveLength(1)
  return open[0] as (typeof open)[number]
}

for (const [what, begin] of Object.entries(START))
  for (const way of ['换人', '不要这一份'] as const)
    test(`${what}：写去那次运行里处理；照着点${way}，有用，提醒也关了`, async () => {
      const h = await fresh({ inbox: true, wake: true })
      h.edit('dd', { model: 'model-e' })
      for (const id of ['aa', 'bb', 'cc']) h.edit(id, { claim_minutes: 60 })
      const run = await h.start(WS, threeDrafts())
      await begin(h, run)
      const task = h.taskOf(run, 'draft', 1)
      const item = await itemOf(h, task)
      expect(item.body).toContain(`来源：${what}`)
      expect(item.body).toContain('示例甲（aa）')
      expect(item.body).toContain('到那次运行里换人；少这一份也够往下做的，也可以不要它')
      expect(item.body).toEndWith(`去处理：/ui/runs/${run}`)
      expect(item.body).not.toMatch(PLAIN_WAYS)
      expect(item.actions).toEqual([])
      const at = { step: 'draft', seat: 1 }
      const stopped = h.store.handoffStopClaim(task)
      await h.decide(
        run,
        way === '换人'
          ? { op: 'swap', ...at, to: 'dd', ...(stopped ? { stopped_claim: stopped } : {}) }
          : { op: 'drop', ...at },
      )
      await h.reactor?.idle()
      expect(h.store.getInboxItem(item.id)?.state).toBe('closed')
      const seat = h.seatOf(run, 'draft', 1)
      expect([seat.who.id, seat.state]).toEqual(way === '换人' ? ['dd', 'open'] : ['aa', 'absent'])
    }, 20_000)

test('提问、做不下去：从提醒里直接回复就有用', async () => {
  const h = await fresh({ inbox: true })
  const run = await h.start(WS, threeDrafts())
  const asks: Record<string, Json> = {
    aa: h.question,
    bb: { status: 'blocked', summary: '卡住了', missing: '缺一份名单', tried: '找过两处' },
  }
  for (const [n, [id, body]] of Object.entries(asks).entries()) {
    const { task } = await h.claim(run, 'draft', n + 1)
    await h.good(h.report(id, task, body))
    const item = await itemOf(h, task)
    expect(item.body).toStartWith(`来自：${h.people[id]?.name}（${id}）\n`)
    expect(item.body).not.toMatch(PLAIN_WAYS)
    expect(item.actions).toEqual(['reply'])
    const said = { action: 'reply', text: '照你说的' }
    expect((await h.user('POST', `/v1/inbox/${item.id}/act`, said)).status).toBe(200)
    await h.reactor?.idle()
    expect(h.store.getInboxItem(item.id)?.state).toBe('closed')
    expect(h.seatOf(run, 'draft', n + 1).state).toBe('answered')
  }
}, 20_000)

test('报了失败、不够往下做：写的是谁带标识，照着换人就接着走', async () => {
  const h = await fresh({ inbox: true })
  h.edit('dd', { model: 'model-e' })
  const run = await h.start(WS, threeDrafts())
  for (const n of [1, 2]) await h.lose(run, 'draft', n, '额度用完')
  await h.reactor?.idle()
  const [item] = h.store.listInboxItems({ source: 'flow', state: 'open' })
  expect(item?.body).toContain('示例甲（aa） 报失败')
  expect(item?.body).toContain('示例乙（bb） 报失败')
  expect(item?.body).not.toMatch(PLAIN_WAYS)
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'dd' })
  await h.reactor?.idle()
  expect(h.store.getInboxItem(item?.id as string)?.state).toBe('closed')
})

test('先提问、后来改成重名：两条提醒各写各的标识，分得清是谁', async () => {
  const h = await fresh({ inbox: true })
  const run = await h.start(WS, threeDrafts())
  const bodies: string[] = []
  for (const [n, id] of (['aa', 'bb'] as const).entries()) {
    h.edit(id, { name: id === 'aa' ? '甲' : '同名' })
    const { task } = await h.claim(run, 'draft', n + 1)
    await h.good(h.report(id, task, h.question))
    bodies.push((await itemOf(h, task)).body.split('\n')[0] as string)
    h.edit('aa', { name: '同名' })
  }
  expect(bodies).toEqual(['来自：甲（aa）', '来自：同名（bb）'])
})
