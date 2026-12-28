import type { createWakeService } from '../src/wake/service.ts'
import { answerDrafts, askDraft, awaitOf, submitDrafts, write } from './connect-ledger-fixtures.ts'
import { createdDraft, minutes, releaseDraft, roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'
import { type Reply, type RoundRole, roundRig } from './wake-round-fixtures.ts'

/**
 * 没有工作流在跑时，普通任务该怎么叫还怎么叫（add-flows D3）：同一个种子就是同一串操作，换一份通知服务再走一遍，
 * 拿两边留下的记录比。记录里是接收端什么时候在哪个地址收到了第几个编号、为哪几件，和写了几条提醒。
 */

export type Service = typeof createWakeService
const ROLES = ['aa', 'bb']
const TICK = 5000

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export async function trace(
  roots: string[],
  seed: number,
  service: Service,
  steps = 45,
): Promise<string[]> {
  const rnd = mulberry32(seed)
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T
  const cleanups: (() => unknown)[] = []
  const now: Record<string, { max: number; wake: boolean }> = Object.fromEntries(
    ROLES.map((id) => [id, { max: pick([1, 1, 2, 3]), wake: true }]),
  )
  const role = (id: string): RoundRole => ({
    max_active: now[id]?.max ?? 1,
    ...(now[id]?.wake ? {} : { wake: false }),
  })
  const r = await roundRig(roots, cleanups, Object.fromEntries(ROLES.map((id) => [id, role(id)])), {
    service,
  })
  const log: string[] = []
  const ids: string[] = []
  let seen = 0
  const look = async () => {
    await r.idle()
    // 同一刻发给两个人的，谁先到不一定，按人排。
    const fresh = r.received.slice(seen).sort((x, y) => x.path.localeCompare(y.path))
    for (const [i, x] of fresh.entries()) {
      const { id } = JSON.parse(x.body) as { id: string }
      if (!ids.includes(id)) ids.push(id)
      // 同一处的几次，从后往前对上发出的记录。
      const later = fresh.slice(i + 1).filter((y) => y.path === x.path).length
      const sent = r.svc.sender.recent(x.path.slice(1)).at(-1 - later)
      const tasks = sent?.triggers.map((t) => t.task_id).join(' ')
      log.push(`${(r.clock.now() - T0) / 1000} ${x.path} ${ids.indexOf(id)} ${tasks}`)
    }
    seen = r.received.length
  }
  const sweep = () => {
    const n = r.sweep()
    if (n > 0) log.push(`${(r.clock.now() - T0) / 1000} 提醒 ${n}`)
  }
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= TICK) {
      await r.advance(TICK)
      if ((r.clock.now() - T0) % 30_000 === 0) sweep()
      await look()
    }
  }

  let n = 0
  const waiting: { id: string; role: string }[] = []
  const held: { id: string; role: string; n: number }[] = []
  const asked: { id: string; role: string; n: number }[] = []
  const draw = <T>(xs: T[]): T | undefined => xs.splice(Math.floor(rnd() * xs.length), 1)[0]
  const put = (drafts: Parameters<typeof write>[2], who: string) =>
    write(r.store, (r.clock.now() - T0) / minutes(1), drafts, who)
  const planFor = (id: string) => ({ role: id, pickup_minutes: 15 })
  const acts: [weight: number, act: () => unknown][] = [
    [
      6,
      () => {
        const [id, who] = [`t-${++n}`, pick(ROLES)]
        waiting.push({ id, role: who })
        // 登记通知之前派的，不带计划。
        put(
          createdDraft(id, { assignee: who, ...(rnd() < 0.8 ? { plan: planFor(who) } : {}) }),
          who,
        )
      },
    ],
    [
      5,
      () => {
        const t = draw(waiting)
        if (t === undefined) return
        held.push({ ...t, n: ++n })
        put(roleClaimDraft(t.id, t.role, n, r.clock.now() + minutes(6000)), t.role)
      },
    ],
    [
      4,
      () => {
        const t = draw(held)
        if (t !== undefined) put(submitDrafts(t.id, t.n, t.n, t.role), t.role)
      },
    ],
    [
      2,
      () => {
        const t = draw(held)
        if (t === undefined) return
        waiting.push({ id: t.id, role: t.role })
        put(releaseDraft(t.id, t.role, t.n, planFor(t.role)), t.role)
      },
    ],
    [
      2,
      () => {
        const t = draw(held)
        if (t === undefined) return
        asked.push(t)
        put(askDraft(t.id), t.role)
      },
    ],
    [
      2,
      () => {
        // 回答了的等它来取，不再领走。
        const t = draw(asked)
        if (t !== undefined) put(answerDrafts(t.id, { await_pickup: awaitOf(t.role) }, ++n), t.role)
      },
    ],
    [
      3,
      () => {
        const id = pick(ROLES)
        Object.assign(
          now[id] as object,
          rnd() < 0.5 ? { max: pick([1, 2, 3]) } : { wake: rnd() < 0.7 },
        )
        r.setRole(id, role(id))
        if (rnd() < 0.5) r.svc.refreshSlots()
      },
    ],
    [
      3,
      async () => {
        // 撤下通知时派的，登记回来以后不会自己补叫，要等别的事一起。
        const [id, who] = [`t-${++n}`, pick(ROLES)]
        r.setRole(who, { ...role(who), wake: false })
        waiting.push({ id, role: who })
        put(createdDraft(id, { assignee: who, plan: planFor(who) }), who)
        await look()
        r.setRole(who, role(who))
        await pass(pick([1, 7, 13]) * TICK)
      },
    ],
    [3, () => r.reply(pick<Reply>([200, 200, 503, 'drop']))],
    [
      1,
      async () => {
        await look()
        await r.stop()
        await r.boot()
      },
    ],
    [9, () => pass(pick([1, 2, 6, 12, 13, 18, 62]) * TICK)],
  ]
  const deck = acts.flatMap(([w, act]) => Array.from({ length: w }, () => act))
  try {
    for (let i = 0; i < steps; i++) {
      await pick(deck)()
      await look()
    }
    await pass(5 * minutes(1))
    return log
  } finally {
    for (const c of cleanups.reverse()) await c()
  }
}
