/** 定时做的一轮：上一轮还没做完时不另起一轮，停机后不再开始。 */
export interface Rounds {
  /** 开始一轮；正在做的话等它做完。 */
  start(): Promise<void>
  stopping(): boolean
  /** 不再开始新的，等正在做的这一轮结束。可重复调用。 */
  stop(): Promise<void>
}

export function createRounds(run: () => Promise<void>): Rounds {
  let current: Promise<void> | undefined
  let stopping = false
  return {
    start() {
      if (stopping) return Promise.resolve()
      current ??= run().finally(() => {
        current = undefined
      })
      return current
    },
    stopping: () => stopping,
    async stop() {
      stopping = true
      await current
    },
  }
}
