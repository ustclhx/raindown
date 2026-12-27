/**
 * 故意失败的夹具（add-bot-access 3A.1，由 wake-sender-http.test.ts 在子进程里运行）：发送器带随机鉴权值
 * 发一次到本机接收端，接收端回 500，响应头和正文各带一个独立的随机标记。
 * 先确认前置条件（一次请求、鉴权正确、结果 http_500、公开结构里没有两种标记），不成立就抛固定说明；
 * 再在带唯一标签的断言处故意失败（比较里用到了这些值，只比较布尔值）。父进程确认失败的正是这条断言，
 * 且两路输出里没有鉴权值和两种标记。不是测试文件，不会被 bun test 收集。
 */
import { expect } from 'bun:test'
import { createWakeSender } from '../../src/wake/sender.ts'
import { headerValues, startReceiver } from '../wake-test-servers.ts'

const secret = process.env.RAINDOWN_LEAK_PROBE_MARKER ?? ''
const headerMarker = process.env.RAINDOWN_LEAK_PROBE_HEADER ?? ''
const bodyMarker = process.env.RAINDOWN_LEAK_PROBE_BODY ?? ''
if (secret === '' || headerMarker === '' || bodyMarker === '') throw new Error('缺少标记')
const r = await startReceiver((_req, res) => {
  res.writeHead(500, { 'X-Probe': headerMarker })
  res.end(`error ${bodyMarker}`)
})
try {
  const sender = createWakeSender({
    readWake: async () => ({
      url: r.url('/hook'),
      authorization: 'secret://bots/hook',
      pickup_minutes: 15,
    }),
    due: (_role, offered) => [...offered],
    secret: () => secret,
  })
  const outcome = await sender.test('aa')
  const auth = r.received.map((x) => headerValues(x, 'authorization')[0] === `Bearer ${secret}`)
  const shown = JSON.stringify([outcome, sender.recent('aa')])
  const ok =
    r.received.length === 1 &&
    auth[0] === true &&
    outcome.status === 'done' &&
    outcome.result === 'http_500' &&
    !shown.includes(secret) &&
    !shown.includes(headerMarker) &&
    !shown.includes(bodyMarker)
  if (!ok) throw new Error('叫醒泄露夹具的前置条件不成立')
  // 故意写错：每一项本来都是 false（请求头里是这个值、公开结构里没有标记），期望反过来一定失败。
  expect({
    probe: 'wake-leak-probe-intentional',
    authMismatch: auth[0] !== true,
    secretShown: shown.includes(secret),
    headerShown: shown.includes(headerMarker),
    bodyShown: shown.includes(bodyMarker),
  }).toEqual({
    probe: 'wake-leak-probe-intentional',
    authMismatch: true,
    secretShown: true,
    headerShown: true,
    bodyShown: true,
  })
} finally {
  await r.close()
}
