import { afterEach, expect, test } from 'bun:test'
import { askedSeq } from '../../hub/test/asked-seq.ts'
import { rejectsField } from '../src/node.ts'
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
    block_seq: askedSeq(b.ledger.taskEvents(first)),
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

test('断线后中枢已丢失注册，节点重新注册并继续领取', async () => {
  let registrations = 0
  let attempts = 0
  b = await bench({}, 60, (url) => {
    if (url.endsWith('/v1/nodes')) registrations++
    if (!url.endsWith('/v1/leases')) return
    if (++attempts === 1) throw new TypeError('连接已断开')
    if (registrations < 2) {
      return Response.json(
        {
          ok: false,
          error: {
            code: 'node_not_registered',
            kind: 'failure',
            message: '节点尚未注册',
            retryable: false,
          },
        },
        { status: 409 },
      )
    }
  })
  const id = await b.create(fake({}))
  await b.clock.advance(10_000)
  expect(registrations).toBe(2)
  await b.until(id, (t) => t.status === 'done', 60_000)
})

test('只有隔离自检字段被拒时才停止上报，其他参数或错误不能让节点跳过自检上报', () => {
  const rejected = (details: unknown, code = 'invalid_arguments') =>
    rejectsField({ code, details }, 'isolation_probe')
  const unknown = [{ message: 'Unrecognized key: "isolation_probe"' }]
  expect(rejected(unknown)).toBe(true)
  expect(rejected([{ field: 'isolation_probe.runs', message: '类型错误' }])).toBe(true)
  expect(rejected([{ field: 'hostname', message: '类型错误' }])).toBe(false)
  expect(rejected([{ message: 'Unrecognized key: "old_isolation_probe"' }])).toBe(false)
  expect(rejected(undefined)).toBe(false)
  expect(rejected('isolation_probe')).toBe(false)
  expect(rejected(unknown, 'node_not_registered')).toBe(false)
})
