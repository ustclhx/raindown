/**
 * 端到端测试（add-bot-access 8.4、8.10）用的中枢启动器：与 `raindown hub start` 一样按 `RAINDOWN_HOME`
 * 启动中枢（同一个 `runHub`、同样的日志去向），只多传一个由测试控制的固定时钟（`runHub` 现成的 `clock` 选项），
 * 让"没人来领"这类按时间判断的事不用真的等。不是测试文件，也不是产品入口：生产启动不经过它。
 *
 * - 时钟起点取 `RAINDOWN_E2E_CLOCK_START`（毫秒）；之后只在测试发来指令时前进。
 * - 标准输入每行一条指令：`advance <毫秒> <标签>` 推进时钟（期间到点的定时器依次执行完），
 *   完成后在标准输出写 `advanced <标签>`；`sleep <毫秒> <标签>` 像电脑睡了一觉，到期的醒来各走一次。
 * - 就绪后在标准输出写一行 `ready <地址>`；收到 SIGTERM / SIGINT 照常停机后退出。
 * - 中枢日志照生产写法打到标准错误；测试把它留在临时目录里，不打印。
 */
import { createInterface } from 'node:readline'
import { resolveRaindownHome } from '../packages/core/src/index.ts'
import { runHub } from '../packages/hub/src/index.ts'
import { WakeClock } from './e2e-wake-clock.ts'

const start = Number(process.env.RAINDOWN_E2E_CLOCK_START ?? '')
if (!Number.isSafeInteger(start) || start <= 0) throw new Error('缺少 RAINDOWN_E2E_CLOCK_START')
const clock = new WakeClock(start)
const started = await runHub({
  home: resolveRaindownHome(process.env),
  logger: { info: console.error, warn: console.error },
  clock,
  wake: clock.hook,
})
if (!started.ok) {
  console.error(`error: ${started.error.code} ${started.error.message}`)
  process.exit(1)
}
const hub = started.data
process.stdout.write(`ready ${hub.url}\n`)

// 指令串行执行：上一条推进做完才读下一条。
const lines = createInterface({ input: process.stdin })
let queue = Promise.resolve()
lines.on('line', (line) => {
  const m = /^(advance|sleep) (\d+) (\S+)$/.exec(line.trim())
  if (!m) return
  const [how, ms, tag] = [m[1] as 'advance' | 'sleep', Number(m[2]), m[3]]
  queue = queue.then(async () => {
    await clock[how](ms)
    process.stdout.write(`advanced ${tag}\n`)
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
