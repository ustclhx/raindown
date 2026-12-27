/**
 * 端到端测试（add-bot-connect 7.2）用的中枢启动器：与 `raindown hub start` 一样按 `RAINDOWN_HOME` 启动中枢
 * （同一个 `runHub`）。不是测试文件，也不是产品入口：生产启动不经过它。
 *
 * - 使用者在网页上的点击（生成地址、批准）由测试发指令，直接调登录后端；
 * - 域名一律当成解析到保留地址，登录改用动态登记，不往外发请求；
 * - 给了 `RAINDOWN_E2E_CLOCK_START`（毫秒）就用固定时钟，只在测试发来 `advance` 时前进；
 * - 标准输入每行一条 `{ id, method, args }`，标准输出回 `{ id, result }` 或 `{ id, error }`；就绪时先写 `ready <地址>`；
 * - 收到 SIGTERM / SIGINT 照常停机后退出。日志打到标准错误，测试只收在内存里。
 */
import { createInterface } from 'node:readline'
import { resolveRaindownHome } from '../packages/core/src/index.ts'
import type { ConnectBackend } from '../packages/hub/src/connect/index.ts'
import { runHub } from '../packages/hub/src/index.ts'
import { FakeClock } from '../packages/hub/test/server-fixtures.ts'

const start = process.env.RAINDOWN_E2E_CLOCK_START
const clock = start === undefined ? undefined : new FakeClock(Number(start))
let backend: ConnectBackend | undefined
const started = await runHub({
  home: resolveRaindownHome(process.env),
  logger: { info: console.error, warn: console.error },
  ...(clock ? { clock } : {}),
  connect: {
    resolve: async () => [{ address: '198.18.0.7', family: 4 }],
    onReady: (b) => {
      backend = b
    },
  },
})
if (!started.ok || !backend) {
  console.error(started.ok ? '没有登录后端' : started.error.code)
  process.exit(1)
}
const hub = started.data
const { service } = backend

// biome-ignore lint/suspicious/noExplicitAny: 参数由测试按 ConnectService 的写法给
const METHODS: Record<string, (...args: any[]) => unknown> = {
  createAddress: (opts) => service.createAddress(opts),
  address: (code) => service.address(code),
  approve: (id, input, session) => service.approve(id, input, session),
  logins: (role) => service.logins(role),
  advance: (ms) => clock?.advance(ms),
}

process.stdout.write(`ready ${hub.url}\n`)

// 指令串行执行：上一条做完才做下一条。
const lines = createInterface({ input: process.stdin })
let queue = Promise.resolve()
lines.on('line', (line) => {
  queue = queue.then(async () => {
    const { id, method, args } = JSON.parse(line)
    let reply: unknown
    try {
      reply = { id, result: (await METHODS[method]?.(...args)) ?? null }
    } catch (e) {
      reply = { id, error: String(e) }
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`)
  })
})

await new Promise<void>((resolve) => {
  const stop = () => {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    lines.close()
    void queue.then(() => hub.stop()).then(resolve)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
})
process.exit(0)
