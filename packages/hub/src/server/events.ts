import {
  ENDPOINTS,
  eventsQuery,
  HEADERS,
  type LedgerEvent,
  ownerOnlyEvent,
  toEventOut,
} from '@raindown/core'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { errorResponse } from '../app.ts'
import type { EventFilter, LedgerReader } from '../ledger/port.ts'
import { exitReaderFrom } from '../principals/caller.ts'
import { type HubClock, systemClock } from './clock.ts'

export interface EventStreamOptions {
  clock?: HubClock
  /** stopHub 时关闭长连接并取消订阅。 */
  signal?: AbortSignal
}

export function createEventsApp(ledger: LedgerReader, options: EventStreamOptions = {}): Hono {
  const app = new Hono()
  const clock = options.clock ?? systemClock
  app.get(ENDPOINTS.events.path, (c) => {
    const query = eventsQuery.safeParse({
      ...c.req.query(),
      ...(c.req.header(HEADERS.lastEventId) !== undefined
        ? { after: c.req.header(HEADERS.lastEventId) }
        : {}),
    })
    if (!query.success) {
      return errorResponse(c, 'invalid_arguments', '事件流查询参数不合法', query.error.issues)
    }
    const { after, task_id, workspace } = query.data
    const auth = c.get('auth')
    // 唤醒令牌只收到所属项目里任务的事件（add-role-claims D6），补发与实时都一样；不属于任何任务的事件不推。
    // 带了别的项目就什么都收不到（游标照常前进）。
    const wake = auth?.kind === 'wake' ? auth.wake.workspace : undefined
    const nothing = wake !== undefined && workspace !== undefined && workspace !== wake
    const scope = wake ?? workspace
    const filter: EventFilter = {
      ...(task_id ? { task_id } : {}),
      ...(scope ? { workspace: scope } : {}),
    }
    // 只给本人读的事件（知识差异）：别的读者在事件流里跳过。
    const ownerOnlyHidden = c.get('actor') !== 'user'
    const visible = (event: LedgerEvent) =>
      !(ownerOnlyHidden && ownerOnlyEvent(event)) &&
      !nothing &&
      (!filter.task_id || event.task_id === filter.task_id) &&
      (!filter.workspace || event.workspace === filter.workspace) &&
      (wake === undefined || event.task_id !== undefined)
    // 只有使用者本人收到结果单的提交键与摘要（add-role-claims D6）；带外部标记的文字按读者过出口
    // （add-observations-and-triage D12），实时与补发都走 send。
    const reader = exitReaderFrom(c)
    return streamSSE(c, async (stream) => {
      let cursor = after
      let pending: LedgerEvent[] = []
      let wakeUp: (() => void) | undefined
      let closed = false
      let heartbeat = false
      let cancelTimer = () => {}
      // 必须先订阅：补发中的写入即使不在当前查询批次中，也会进入 pending。
      const unsubscribe = ledger.subscribe((event) => {
        if (event.seq > cursor && visible(event)) {
          pending.push(event)
          wakeUp?.()
        }
      })
      const cleanup = () => {
        if (closed) return
        closed = true
        unsubscribe()
        cancelTimer()
        options.signal?.removeEventListener('abort', abort)
        c.req.raw.signal.removeEventListener('abort', abort)
        wakeUp?.()
      }
      const abort = () => {
        cleanup()
        stream.abort()
      }
      stream.onAbort(cleanup)
      options.signal?.addEventListener('abort', abort, { once: true })
      c.req.raw.signal.addEventListener('abort', abort, { once: true })
      const armHeartbeat = () => {
        cancelTimer = clock.setTimeout(() => {
          heartbeat = true
          wakeUp?.()
          if (!closed) armHeartbeat()
        }, 25_000)
      }
      const send = async (event: LedgerEvent) => {
        if (closed || event.seq <= cursor) return
        await stream.writeSSE({
          id: String(event.seq),
          event: event.type,
          data: JSON.stringify(toEventOut(event, reader)),
        })
        cursor = event.seq
      }
      try {
        if (options.signal?.aborted || c.req.raw.signal.aborted) return abort()
        armHeartbeat()
        while (!closed) {
          const batch = ledger.eventsAfter(cursor, filter, 500)
          if (!batch.length) break
          for (const event of batch) {
            if (visible(event)) await send(event)
            // 不推的事件也要越过，否则下一批查询会原地打转。
            else if (!closed && event.seq > cursor) cursor = event.seq
          }
        }
        while (!closed) {
          const batch = pending.sort((a, b) => a.seq - b.seq)
          pending = []
          for (const event of batch) await send(event)
          if (heartbeat && !closed) {
            heartbeat = false
            await stream.write(': heartbeat\n\n')
          }
          if (!closed && !pending.length && !heartbeat) {
            await new Promise<void>((resolve) => {
              wakeUp = resolve
            })
            wakeUp = undefined
          }
        }
      } finally {
        cleanup()
      }
    })
  })
  return app
}
