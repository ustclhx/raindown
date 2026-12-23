import { afterEach, expect, test } from 'bun:test'
import { type Bench, bench, fake } from './harness.ts'

/** 节点按 concurrency 领取任务（真实中枢路由 + 节点领取循环 + fake 执行器）。 */

let b: Bench | undefined
afterEach(async () => {
  await b?.close()
  b = undefined
})

/** 停在提问、持有租约，直到收到回复。 */
const stuck = () =>
  fake({
    script: [{ do: 'output', text: '要基于哪个分支？' }, { do: 'idle' }, { do: 'await_reply' }],
  })

test('卡住但持有租约的任务仍占名额：后面的排队，回复后它完成、名额放出来，排队的接着跑', async () => {
  b = await bench({ concurrency: 1 })
  const first = await b.create(stuck())
  await b.until(first, (t) => t.status === 'blocked')
  expect(b.task(first).blocked).toMatchObject({ lease_held: true })
  const second = await b.create(fake({}))
  await b.clock.advance(60_000)
  expect(b.task(second).status).toBe('queued')
  expect(b.node.active()).toBe(1)
  const replied = await b.api<{ ok: boolean }>('POST', `/v1/tasks/${first}/reply`, {
    kind: 'text',
    text: 'main',
  })
  expect(replied.ok).toBe(true)
  await b.until(first, (t) => t.status === 'done', 60_000)
  await b.until(second, (t) => t.status === 'done', 60_000)
  expect(b.node.active()).toBe(0)
})

test('名额为 2 时，一个卡住不妨碍另一个运行', async () => {
  b = await bench({ concurrency: 2 })
  const first = await b.create(stuck())
  await b.until(first, (t) => t.status === 'blocked')
  const second = await b.create(fake({}))
  await b.until(second, (t) => t.status === 'done', 60_000)
  expect(b.task(first).status).toBe('blocked')
})

test('节点停止时，正在等任务的领取请求全部中止', async () => {
  b = await bench({ concurrency: 1 })
  await b.clock.advance(0)
  expect(b.protocol.service.waiting()).toBeGreaterThan(0)
  await b.node.stop()
  await b.clock.advance(0)
  expect(b.protocol.service.waiting()).toBe(0)
})
