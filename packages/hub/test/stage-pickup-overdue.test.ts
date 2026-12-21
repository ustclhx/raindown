import { afterEach, expect, test } from 'bun:test'
import {
  boardColumn,
  TASK_STAGE_LABELS,
  type TaskView,
  taskListOp,
  taskShowOp,
} from '@raindown/core'
import { sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { createInboxReactor } from '../src/index.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { must, stepClock } from './ledger-helpers.ts'
import { createdDraft, minutes, T0 } from './wake-ledger-fixtures.ts'

/**
 * 阶段"通知了没人来领"（add-bot-access 4.2；task-stage "通知了没人来领"，D17 的顺序第 3 条）。
 *
 * 真实的交付路由与角色凭据（bot 是凭据 2）；带叫醒计划的入队用 1C 的夹具直接写账本，没人来领由第 4 节的
 * 检查函数写。时钟步长为 0，只有测试推进时间。网页任务页上的说明文字归第 6 节（6.4）。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

test('待领且没人来领：接口、列表筛选、收件箱和命令行都是"等你安排"，命令行说明"通知后没人来领"、不出现"领取已到截止时间"；进"等你"一列；之后被指派的角色领走，变成"工作中"', async () => {
  const clock = stepClock(T0, 0)
  const e: Env = await deliveryEnv({ clock, roles: true })
  cleanups.push(e.cleanup)
  const reactor = createInboxReactor({ ledger: e.store, home: e.home })
  reactor.start()
  cleanups.push(() => reactor.stop())
  const id = 't-pick-stage'
  must(
    e.store.append(
      createdDraft(id, { ws: WS, assignee: 'bot', plan: { role: 'bot', pickup_minutes: 1 } }),
      { actor: 'user', at: T0 },
    ),
  )
  const show = async () => await e.show(id)
  const human = async () => taskShowOp.human?.(await show()) as string

  // 到期之前：待领。
  expect((await show()).task.stage).toBe('unclaimed')
  expect(await human()).toContain('阶段：待领\n')

  clock.advance(minutes(1))
  expect(sweepPickupOverdue(e.store)).toBe(1)
  await reactor.idle()

  const shown = await show()
  const task = shown.task as TaskView & { stage: 'waiting-human-reassign' }
  expect(task.status).toBe('queued')
  expect(task.stage).toBe('waiting-human-reassign')
  expect(TASK_STAGE_LABELS[task.stage]).toBe('等你安排')
  expect(boardColumn(task, task.stage)).toBe('waiting_you')
  const text = await human()
  expect(text).toContain('阶段：等你安排（通知后没人来领）\n')
  expect(text.includes('领取已到截止时间')).toBe(false)

  // 命令行任务列表：阶段一列同样带说明；另一张普通待领任务的阶段列只有"待领"。
  must(
    e.store.append(createdDraft('t-plain', { ws: WS, assignee: 'bot' }), { actor: 'user', at: T0 }),
  )
  const all = await e.call('GET', '/v1/tasks')
  const table = taskListOp.human?.(all.body.data) as string
  const rowOf = (taskId: string) => table.split('\n').find((line) => line.includes(taskId)) ?? ''
  expect(rowOf(id)).toContain('等你安排（通知后没人来领）')
  expect(rowOf('t-plain')).toContain('待领')
  expect(rowOf('t-plain').includes('（')).toBe(false)

  // 列表：按阶段筛选与"等你"筛选都列得出来。
  const byStage = await e.call('GET', '/v1/tasks?stage=waiting-human-reassign')
  expect(byStage.body.data.tasks.map((x: { id: string }) => x.id)).toEqual([id])
  const waiting = await e.call('GET', '/v1/tasks?stage=waiting-human')
  expect(waiting.body.data.tasks.map((x: { id: string }) => x.id)).toContain(id)
  // 收件箱条目上带的阶段也是"等你安排"。
  const inbox = await e.call('GET', '/v1/inbox')
  const item = inbox.body.data.items.find((x: { source: string }) => x.source === 'pick')
  expect(item?.task_id).toBe(id)
  expect(item?.task_stage).toBe('waiting-human-reassign')

  // 条目上不能回复（没有回复动作），账本不变。
  const seq = e.store.seq()
  const replied = await e.post(`/v1/inbox/${item.id}/act`, { action: 'reply', text: '快来' })
  expect(replied.body.error.code).toBe('action_not_available')
  expect(e.store.seq()).toBe(seq)

  // 被指派的角色来领：照常成功，阶段变成工作中，命令行不再有说明。
  const claimed = await e.roleCall(2, 'POST', `/v1/tasks/${id}/claim`, {})
  expect(claimed.status).toBe(200)
  await reactor.idle()
  const after = await show()
  expect(after.task.stage).toBe('working')
  expect(await human()).toContain('阶段：工作中\n')
  expect((await human()).includes('通知后没人来领')).toBe(false)
  expect(e.store.getInboxItem(item.id)?.closed?.reason).toBe('task_running')
})
