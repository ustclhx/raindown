import type { LedgerStore } from '../ledger/store.ts'
import { createEvery } from '../scheduling/every.ts'
import type { HubClock } from '../server/clock.ts'
import type { HubLogger } from '../server/maintenance.ts'

/**
 * 睡眠检测（scheduler "睡眠期间错过的触发"）：对比两次检查之间墙钟与单调时钟各自前进的时间，墙钟多走超过
 * 阈值就判定本机刚从睡眠中恢复，写 `hub.resumed`，再通知定时调度补发错过的触发。
 */

/** 判定为睡眠的阈值。 */
export const SLEEP_THRESHOLD_MS = 30_000
export const SLEEP_CHECK_MS = 1_000

export interface SleepDetectorOptions {
  ledger: Pick<LedgerStore, 'append'>
  clock: HubClock & { monotonic(): number }
  thresholdMs?: number
  /** 记录恢复事件之后调用。 */
  onResume?: () => void
}

export interface SleepDetector {
  /** 检查一次；检测到睡眠时返回睡眠毫秒数，否则返回 0。 */
  check(): number
}

export function createSleepDetector(o: SleepDetectorOptions): SleepDetector {
  const threshold = o.thresholdMs ?? SLEEP_THRESHOLD_MS
  let lastWall = o.clock.now()
  let lastMono = o.clock.monotonic()
  return {
    check() {
      const wall = o.clock.now()
      const mono = o.clock.monotonic()
      const slept = Math.round(wall - lastWall - (mono - lastMono))
      lastWall = wall
      lastMono = mono
      if (slept <= threshold) return 0
      o.ledger.append({ type: 'hub.resumed', payload: { slept_ms: slept } }, { actor: 'hub' })
      o.onResume?.()
      return slept
    },
  }
}

/** 每秒检测一次，返回停止函数。时钟没有单调计时的（测试注入的）不检测。 */
export function startSleepWatch(o: {
  ledger: Pick<LedgerStore, 'append'>
  clock: HubClock
  logger?: Pick<HubLogger, 'warn'>
  onResume(): void
}): () => void {
  const { clock } = o
  const monotonic = clock.monotonic?.bind(clock)
  if (!monotonic) return () => {}
  const detector = createSleepDetector({
    ledger: o.ledger,
    clock: { now: () => clock.now(), monotonic, setTimeout: clock.setTimeout.bind(clock) },
    onResume: o.onResume,
  })
  const timers = createEvery(clock, o.logger)
  timers.every(SLEEP_CHECK_MS, '睡眠检测', () => {
    detector.check()
  })
  return () => timers.stop()
}
