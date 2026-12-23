/**
 * 启动途中收到停止信号的测试（`start-stop.test.ts`）用的中枢启动器：启动走到指定的一步时，给自己发一次真的 SIGTERM，
 * 之后照 `raindown hub start` 的写法收尾。只用 `runHub` 现成的注入点认出走到了哪一步，不是测试文件。
 *
 * - `RAINDOWN_START_STOP_STAGE`：在哪一步发信号；`prepare` 表示时钟拨回两天、完整启动再停一次，
 *   造出"停机跨过了日报与备份时刻"的数据目录。
 * - 结束时在标准输出写一行 `stopped` 或错误码（启动途中停下是 `hub_stopped_during_start`）。做完不主动退出进程：
 *   还有定时器、监听或连接没收掉时进程不会自己结束，测试据此判失败。
 */
import { resolveRaindownHome } from '@raindown/core'
import { type HubClock, runHub } from '../../src/index.ts'
import { MemoryChannel, specOf } from '../channel-fixtures.ts'

const stage = process.env.RAINDOWN_START_STOP_STAGE ?? ''
if (stage === '' || !process.env.RAINDOWN_HOME) throw new Error('缺少阶段或临时数据目录')
// 固定本地中午，确保测试在凌晨运行时也已过当天的备份和日报时刻。
const now = new Date(2026, 9, stage === 'prepare' ? 20 : 22, 12).getTime()

let sent = false
const reach = (name: string) => {
  if (name !== stage || sent) return
  sent = true
  process.kill(process.pid, 'SIGTERM')
}

const clock: HubClock = {
  now: () => now,
  monotonic: () => performance.now(),
  setTimeout: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
}
const channel = specOf(new MemoryChannel())

const started = await runHub({
  home: resolveRaindownHome(process.env),
  port: 0,
  logger: { info() {}, warn: console.error },
  clock,
  secrets: { onChange: () => reach('secrets') },
  probe: { onReady: () => reach('ledger') },
  knowledge: (real) => {
    reach('routes')
    return real
  },
  wake: {
    pickupOverdue: () => {
      reach('listening')
      return 0
    },
  },
  inbox: {
    get channels() {
      reach('scheduler')
      return [
        {
          ...channel,
          create: (...args: Parameters<typeof channel.create>) => {
            reach('inbox')
            return channel.create(...args)
          },
        },
      ]
    },
  },
})
if (!started.ok) {
  console.log(started.error.code)
} else {
  // 发信号的那一步之后已经没有等待时，信号在启动返回之后才到。
  if (stage !== 'prepare') await new Promise<void>((resolve) => process.once('SIGTERM', resolve))
  await started.data.stop()
  console.log('stopped')
}
