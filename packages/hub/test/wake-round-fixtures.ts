import { loadPrincipal } from '@raindown/core'
import type { DeliveryHooks } from '../src/delivery/hooks.ts'
import { sweepAwaitPickup, sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { createWakeService, type WakeService } from '../src/wake/service.ts'
import { wakeStatePath } from '../src/wake/state.ts'
import { tempLedger, WS } from './ledger-helpers.ts'
import { roleHome, writePrincipal } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { minutes, T0 } from './wake-ledger-fixtures.ts'
import { type Received, startReceiver } from './wake-test-servers.ts'

/**
 * 补发与去重（add-bot-connect 第 5 块）的夹具：真实账本、真实接线与状态文件、本机接收端、假时钟。
 * 回答、退回、转给上的 `await_pickup` 直接写进账本，不经接口。"重启"是停掉接线、用同一份状态文件再建一个，
 * 启动次序和中枢一样：先扫没来领、没来取，再给每个角色看一遍。
 */

export type Reply = number | 'hang' | 'drop'

export interface RoundRole {
  /** 不给就是 1（默认上限）。 */
  max_active?: number
  /** false：自己来，没有通知。 */
  wake?: Record<string, unknown> | false
  /** 能进的项目；不给就是 `WS` 一个。 */
  workspaces?: string[]
}

export interface Rig {
  home: string
  /** 接收端的地址。 */
  url: string
  store: Awaited<ReturnType<typeof tempLedger>>['store']
  clock: FakeClock
  statePath: string
  /** 此刻的接线（重启后换成新的）。 */
  readonly svc: WakeService
  /** 接收端收到的，按先后；正文是样板 `{"id":"{{id}}"}` 填好的。 */
  received: Received[]
  ids(): string[]
  reply(r: Reply): void
  /** 接收端拒绝连接、再恢复（同一个端口）。 */
  down(): Promise<void>
  up(): Promise<void>
  setRole(id: string, role: RoundRole): void
  /** 等发送都有了结果。 */
  idle(): Promise<void>
  /** 时钟前进这么多毫秒（到时的定时都执行），再等发送有结果。 */
  advance(ms: number): Promise<void>
  /** 到第 `m` 分钟（账本夹具按分钟给时间）。 */
  to(m: number): Promise<void>
  /** 30 秒清扫里的两步；返回写了几条提醒。 */
  sweep(): number
  stop(): Promise<void>
  boot(): Promise<void>
}

export async function roundRig(
  roots: string[],
  cleanups: (() => unknown)[],
  roles: Record<string, RoundRole>,
  o: {
    before?: (r: Rig) => void
    httpTimeoutMs?: number
    /** 密钥库里此刻的值；测试直接改。不给就什么都没有。 */
    secrets?: Map<string, string>
    /** 接入点此刻让不让这个角色领（和中枢里给叫醒接线的同一个）。 */
    refuse?: DeliveryHooks['refuse']
    /** 换一份通知服务（故意弄坏的版本）；不给就是真的那份。 */
    service?: typeof createWakeService
  } = {},
): Promise<Rig> {
  const home = await roleHome(roots, 'raindown-round-')
  const clock = new FakeClock(T0)
  const l = await tempLedger({ now: () => clock.now() })
  cleanups.push(l.cleanup)
  const received: Received[] = []
  let mode: Reply = 200
  const handler: Parameters<typeof startReceiver>[0] = (req, res) => {
    if (mode === 'hang') return
    if (mode === 'drop') return void req.socket.destroy()
    res.statusCode = mode
    res.end()
  }
  let rx = await startReceiver(handler)
  const { port } = rx
  const take = () => received.push(...rx.received.splice(0))
  cleanups.push(() => rx.close())

  const setRole = (id: string, role: RoundRole) =>
    writePrincipal(home, id, {
      kind: 'automated',
      workspaces: role.workspaces ?? [WS],
      ...(role.max_active === undefined ? {} : { max_active: role.max_active }),
      ...(role.wake === false
        ? {}
        : {
            wake: role.wake ?? {
              url: `http://127.0.0.1:${port}/${id}`,
              body: '{"id":"{{id}}"}',
              pickup_minutes: 15,
            },
          }),
    })
  for (const [id, role] of Object.entries(roles)) setRole(id, role)

  let svc: WakeService | null = null
  /** 正在读的角色文件：持有触发先读完才放进发送器。 */
  let reading = 0
  const active = () => {
    if (svc === null) throw new Error('接线已停')
    return svc
  }
  const rig: Rig = {
    home,
    url: `http://127.0.0.1:${port}`,
    store: l.store,
    clock,
    statePath: wakeStatePath(home),
    get svc() {
      return active()
    },
    received,
    ids: () => received.map((r) => (JSON.parse(r.body) as { id: string }).id),
    reply(r) {
      mode = r
    },
    async down() {
      take()
      await rx.close()
    },
    async up() {
      rx = await startReceiver(handler, '127.0.0.1', port)
    },
    setRole,
    async idle() {
      for (let i = 0; i < 4000; i++) {
        if (reading === 0 && active().sender.activeRoles().length === 0) return void take()
        await new Promise((r) => setTimeout(r, 1))
      }
      throw new Error('发送没有结束')
    },
    async advance(ms) {
      await clock.advance(ms)
      await rig.idle()
    },
    to: (m) => rig.advance(T0 + minutes(m) - clock.now()),
    sweep() {
      const { refreshSlots, waited } = active()
      refreshSlots()
      return (
        sweepPickupOverdue(l.store, undefined, waited) +
        sweepAwaitPickup(l.store, undefined, waited)
      )
    },
    async stop() {
      await svc?.stop()
      svc = null
      take()
    },
    async boot() {
      svc = (o.service ?? createWakeService)({
        flows: null,
        ledger: l.store,
        dataHome: home,
        ...(o.refuse === undefined ? {} : { refuse: o.refuse }),
        secret: (path) => o.secrets?.get(path) ?? null,
        principals: async (id) => {
          reading++
          try {
            return await loadPrincipal(home, id)
          } finally {
            // 读完之后的那几步同步接着做，下一轮事件循环再算读完。
            setImmediate(() => reading--)
          }
        },
        now: () => clock.now(),
        setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
        ...(o.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: o.httpTimeoutMs }),
      })
      svc.start()
      rig.sweep()
      svc.review()
      await rig.idle()
    },
  }
  cleanups.push(() => svc?.stop())
  o.before?.(rig)
  await rig.boot()
  return rig
}
