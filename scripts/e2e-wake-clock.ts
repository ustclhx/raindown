/**
 * 端到端测试的中枢启动器共用的假时钟：拨之前、每个到点的定时器做完之后，都等通知那边手上的事做完（读角色文件、发出去、
 * 等对方回话），再往下拨。不等的话，正忙着的一瞬会让同时到点的"没人来领"检查先跳过；一次拨过去以后时间就停住，
 * 再也等不到提醒。不是测试文件，也不是产品入口。
 */
import type { WakeService } from '../packages/hub/src/wake/service.ts'
import { FakeClock } from '../packages/hub/test/server-fixtures.ts'

const LIMIT_MS = 20_000

export class WakeClock extends FakeClock {
  private wake: WakeService | undefined

  /** 交给 `runHub` 的 `wake` 选项。 */
  readonly hook = {
    onReady: (s: WakeService) => {
      this.wake = s
    },
  }

  private async quiet() {
    const deadline = performance.now() + LIMIT_MS
    while (this.wake && this.wake.sender.activeRoles().length > 0) {
      if (performance.now() > deadline) throw new Error('等通知做完超时')
      await new Promise<void>((r) => setTimeout(r, 1))
    }
  }

  override setTimeout(callback: () => void | Promise<void>, delayMs: number) {
    return super.setTimeout(async () => {
      await callback()
      await this.quiet()
    }, delayMs)
  }

  override async advance(ms: number) {
    await this.quiet()
    await super.advance(ms)
  }
}
