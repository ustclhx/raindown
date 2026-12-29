import { afterEach, expect, test } from 'bun:test'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
import { finished, startWakeHub, type WakeHub } from './wake-hub-fixtures.ts'
import { minutes } from './wake-ledger-fixtures.ts'
import { startReceiver } from './wake-test-servers.ts'

/** 停止时有补发和空位复查在等（add-bot-connect hub-daemon"停止时有补发在等"），真实中枢。 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

async function userCreate(h: WakeHub, assignee: string) {
  const r = await h.cli.request('delivery-tasks-create', {
    workspace: 'ws/demo',
    goal: '一张任务',
    assignee,
  })
  if (!r.ok) throw new Error(r.error.code)
  if (!('task' in r.data)) throw new Error('该建成一张任务')
  return r.data.task.id as string
}

test('一个在等补发、一个在等空位复查：停止立即完成，之后零请求；再启动各叫一次', async () => {
  // aa 的地址先拒绝连接，之后在同一个端口恢复。
  const gone = await startReceiver()
  await gone.close()
  const bb = await startReceiver()
  cleanups.push(() => bb.close())
  const h = await startWakeHub(roots, [
    { id: 'aa', n: 1, max_active: 1, wake: { url: gone.url(), pickup_minutes: 30 } },
    { id: 'bb', n: 2, max_active: 1, wake: { url: bb.url(), pickup_minutes: 30 } },
  ])
  cleanups.push(() => h.stop())

  expect(await finished(h, await userCreate(h, 'aa'))).toBe('unreachable')
  const first = await userCreate(h, 'bb')
  expect(await finished(h, first, 'bb')).toBe('ok')
  expect((await h.call('POST', `/v1/tasks/${first}/claim`, roleSecret(2), {})).status).toBe(200)
  expect(await finished(h, await userCreate(h, 'bb'), 'bb')).toBe('skipped')
  // 做着的那张取消了：名额空出，60 秒后复查。
  expect((await h.call('POST', `/v1/tasks/${first}/cancel`, h.userToken, {})).status).toBe(200)

  await h.hub.stop()
  const aa = await startReceiver(undefined, '127.0.0.1', gone.port)
  cleanups.push(() => aa.close())
  await h.clock.advance(minutes(5))
  expect([aa.received.length, bb.received.length]).toEqual([0, 1])

  await h.restart()
  const count = () => [aa.received.length, bb.received.length]
  for (let i = 0; i < 2000 && count().join() !== '1,2'; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  await h.clock.advance(minutes(5))
  expect(count()).toEqual([1, 2])
})
