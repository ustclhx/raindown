import type { HubClock } from '../server/clock.ts'

/**
 * 中枢的共用定时调度（add-role-claims D10）：按可注入的时钟每隔一段时间执行一次，租约清扫和角色领取的
 * 到期清扫都用它。每次执行完才排下一次（不叠加）；执行抛错只记日志，不打断后面的执行。
 */
export interface Every {
  /** 每隔 `ms` 执行一次 `fn`（第一次在 `ms` 之后）；`what` 用于日志。 */
  every(ms: number, what: string, fn: () => unknown): void
  /** 停掉全部已排的执行；可重复调用。 */
  stop(): void
}

export function createEvery(
  clock: Pick<HubClock, 'setTimeout'>,
  logger?: { warn(message: string, detail?: unknown): void },
): Every {
  const cancels: Array<() => void> = []
  let running = true
  const guard = (what: string, fn: () => unknown) => {
    try {
      fn()
    } catch (err) {
      logger?.warn(`${what}失败`, String(err))
    }
  }
  return {
    every(ms, what, fn) {
      running = true
      const slot = cancels.length
      const arm = () => {
        cancels[slot] = clock.setTimeout(() => {
          if (!running) return
          guard(what, fn)
          if (running) arm()
        }, ms)
      }
      arm()
    },
    stop() {
      running = false
      for (const cancel of cancels) cancel()
      cancels.length = 0
    },
  }
}
