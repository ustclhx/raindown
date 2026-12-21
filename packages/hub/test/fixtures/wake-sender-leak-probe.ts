/**
 * 故意失败的夹具（add-bot-access 3A.1，由 wake-sender-http.test.ts 在子进程里运行）：发送器带鉴权值
 * 发一次到本机接收端，按测试的写法（先算布尔值再断言）做一次用到这个值的比较，并故意写错期望。
 * 父进程断言它确实失败，且两路输出里没有这个值。不是测试文件，不会被 bun test 收集。
 */
import { expect } from 'bun:test'
import { createWakeSender } from '../../src/wake/sender.ts'
import { headerValues, startReceiver } from '../wake-test-servers.ts'

const marker = process.env.RAINDOWN_LEAK_PROBE_MARKER ?? ''
if (marker === '') throw new Error('缺少标记')
const r = await startReceiver()
try {
  const sender = createWakeSender({
    readWake: async () => ({
      url: r.url('/hook'),
      authorization: 'secret://bots/hook',
      pickup_minutes: 15,
    }),
    recheck: () => true,
    secret: () => marker,
  })
  const outcome = await sender.test('aa')
  const got = r.received.map((x) => headerValues(x, 'authorization')[0] === `Bearer ${marker}`)
  const shown = JSON.stringify([outcome, sender.recent('aa')])
  // 故意写错：请求头里本来就等于这个值、记录里本来就没有，期望反过来一定失败。
  expect([got[0], shown.includes(marker)]).toEqual([false, true])
} finally {
  await r.close()
}
