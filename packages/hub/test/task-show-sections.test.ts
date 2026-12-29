import { afterEach, expect, spyOn, test } from 'bun:test'
import { taskShowResponse } from '@raindown/core'
import { createTaskService } from '../src/index.ts'
import { askedSeq } from './asked-seq.ts'
import { createDelivery, must, startTask, tempLedger } from './ledger-helpers.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

async function setup() {
  const { store: ledger, dir, cleanup } = await tempLedger()
  cleanups.push(cleanup)
  const tasks = createTaskService({ ledger, home: dir })
  createDelivery(ledger, 't-1')
  must(ledger.append(startTask(ledger, 't-1')['task.blocked:question'], { actor: 'user' }))
  must(
    tasks.replyTask(
      't-1',
      { block_seq: askedSeq(ledger.taskEvents('t-1')), text: '继续' },
      { actor: 'user' },
    ),
  )
  return { tasks, id: 't-1', ledger }
}

test('不带 section 是完整详情；事件分页连续不重复', async () => {
  const { tasks, id, ledger } = await setup()
  const full = must(tasks.getTask(id))
  expect(full.events.map((e) => e.seq)).toEqual(ledger.taskEvents(id).map((e) => e.seq))
  const first = must(tasks.getTask(id, { section: 'events', limit: 2 }))
  expect(taskShowResponse.safeParse(first).success).toBe(true)
  if (!('section' in first) || first.section !== 'events') throw new Error('不是事件分页')
  expect(first).toMatchObject({ total: full.events.length, has_more: true, next_offset: 2 })
  expect(first.events).toEqual(full.events.slice(0, 2))
  const last = must(tasks.getTask(id, { section: 'events', offset: 2, limit: 100 }))
  if (!('section' in last) || last.section !== 'events') throw new Error('不是事件分页')
  expect(last.events).toEqual(full.events.slice(2))
  expect(last.has_more).toBe(false)
  expect(last.next_offset).toBeUndefined()
})

test('summary 与 replies 分别读取；以前的 tail、attempts 两段不再有', async () => {
  const { tasks, id } = await setup()
  const page = must(tasks.getTask(id, { section: 'replies', limit: 1 }))
  expect(taskShowResponse.safeParse(page).success).toBe(true)
  expect(page).toMatchObject({ section: 'replies', total: 1, has_more: false })
  expect(page).toHaveProperty('replies', must(tasks.getTask(id)).replies)
  const summary = must(tasks.getTask(id, { section: 'summary' }))
  expect(Object.keys(summary).sort()).toEqual(['section', 'task'])
  for (const section of ['tail', 'attempts']) {
    const r = tasks.getTask(id, { section } as never)
    expect(r.ok ? 'ok' : r.error.code).toBe('invalid_arguments')
  }
})

test('分页参数验证与越界空页', async () => {
  const { tasks, id } = await setup()
  for (const query of [{ offset: -1 }, { limit: 0 }, { limit: 1001 }]) {
    const result = tasks.getTask(id, query)
    expect(result.ok ? 'ok' : result.error.code).toBe('invalid_arguments')
  }
  expect(must(tasks.getTask(id, { section: 'events', offset: 100 }))).toMatchObject({
    events: [],
    has_more: false,
  })
})

test('分段读事件时遮蔽历史里的完整密钥', async () => {
  const { tasks, id, ledger } = await setup()
  const token = 'x'.repeat(36)
  // 模拟正则遮蔽上线前已经入账的历史内容，当前写入层会主动遮蔽。
  const historical = ledger
    .taskEvents(id)
    .map((event) =>
      event.type === 'task.blocked'
        ? { ...event, payload: { ...event.payload, message: `前缀 Bearer ${token} 后缀` } }
        : event,
    )
  const spy = spyOn(ledger, 'taskEvents').mockReturnValue(historical)
  cleanups.push(() => spy.mockRestore())
  const events = must(tasks.getTask(id, { section: 'events', limit: 1000 }))
  expect(JSON.stringify(events)).not.toContain(token)
  expect(JSON.stringify(events)).toContain('前缀 Bearer [REDACTED:bearer] 后缀')
})
