import { afterEach, describe, expect, test } from 'bun:test'
import type { LocalCommandRun, WakeRecentRecord } from '@raindown/core'
import type { WakeTransport } from '../src/wake/sender.ts'
import { createWakeService, type WakeService } from '../src/wake/service.ts'
import { askedSeq } from './asked-seq.ts'
import { deliveryEnv, type Env, QUESTION_OPTIONS, ROLES, WS } from './delivery-fixtures.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 叫醒接线（add-bot-access 3B2.3，D12）：账本订阅 → `wakeTargets` → 发送器，补发前的重核接上账本与可见性。
 * 直接把接线挂在真实账本与真实交付接口上，发送换成受控传输：每次启动由测试决定什么时候结束，
 * 能看到发送器的最近记录（含"已无需通知"）。
 */

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

/** 受控传输：命令方式，第二项是角色标识；`started(n)` 等到第 n 次启动，`finish(i)` 结束第 i 次。 */
function controlled() {
  const starts: { role: string; finish: () => void }[] = []
  const waiters: { n: number; resolve: () => void }[] = []
  const transport: WakeTransport = {
    url: async () => 'unreachable',
    command(req): LocalCommandRun {
      let finish: () => void = () => {}
      const done = new Promise<'ok'>((r) => {
        finish = () => r('ok')
      })
      starts.push({ role: req.command[1] ?? '', finish })
      for (const w of waiters.splice(0)) {
        if (starts.length >= w.n) w.resolve()
        else waiters.push(w)
      }
      return { done, stop: async () => finish() }
    },
  }
  return {
    transport,
    starts,
    started(n: number): Promise<void> {
      if (starts.length >= n) return Promise.resolve()
      return new Promise((resolve) => waiters.push({ n, resolve }))
    },
  }
}

/** 等这个角色有 count 条记录且都已结束（只让出事件循环，不固定睡眠）。 */
async function settled(s: WakeService, role: string, count: number): Promise<WakeRecentRecord[]> {
  for (let i = 0; i < 2000; i++) {
    const list = s.sender.recent(role)
    if (list.length >= count && list.every((r) => r.result !== null)) return list
    await new Promise((r) => setImmediate(r))
  }
  throw new Error('记录没有结束')
}

async function setup(): Promise<{ e: Env; t: ReturnType<typeof controlled>; w: WakeService }> {
  const e = await deliveryEnv({ roles: true })
  cleanups.push(() => e.cleanup())
  writePrincipal(e.home, 'bot2', {
    ...ROLES.bot2.file,
    wake: { command: ['/bin/poke', 'bot2'], pickup_minutes: 15 },
  })
  const t = controlled()
  const w = createWakeService({
    ledger: e.store,
    dataHome: e.home,
    secret: () => null,
    transport: t.transport,
  })
  w.start()
  cleanups.push(() => w.stop())
  return { e, t, w }
}

const create = async (e: Env, assignee?: string) => {
  const r = await e.post('/v1/delivery-tasks', {
    workspace: WS,
    goal: '整理周报',
    ...(assignee ? { assignee } : {}),
  })
  expect(r.status).toBe(201)
  return r.body.data.task.id as string
}

describe('补发前重核（D12）', () => {
  test('回答的触发在补发队列里时，bot2 的领取被放回又重新领：旧触发记"已无需通知"、没有发送', async () => {
    const { e, t, w } = await setup()
    const id = await create(e)
    const moved = await e.post(`/v1/tasks/${id}/handoff`, {
      mode: 'reassign',
      to: 'bot2',
      seen_claim_id: null,
    })
    expect(moved.status).toBe(200)
    await t.started(1)
    const c1 = moved.body.data.claim.claim_id
    const asked = await e.roleCall(3, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: c1,
      status: 'question',
      summary: '问一下',
      question: '用哪个？',
      options: QUESTION_OPTIONS,
      recommended: 'A',
    })
    expect(asked.status).toBe(200)
    expect(
      (
        await e.post(`/v1/tasks/${id}/reply`, {
          block_seq: askedSeq(e.store.taskEvents(id)),
          kind: 'text',
          text: 'A',
        })
      ).status,
    ).toBe(200)
    const back = await e.post(`/v1/tasks/${id}/handoff`, {
      mode: 'release',
      seen_claim_id: c1,
      stop_confirmed: true,
    })
    expect(back.status).toBe(200)
    const again = await e.roleCall(3, 'POST', `/v1/tasks/${id}/claim`, {})
    expect(again.status).toBe(200)
    t.starts[0]?.finish()
    const records = await settled(w, 'bot2', 2)
    expect(records.map((r) => [r.result, r.triggers.map((x) => x.event)])).toEqual([
      ['ok', ['task.handed_off']],
      ['skipped', ['task.unblocked']],
    ])
    expect(t.starts).toHaveLength(1)
  })

  test('补发前任务已被本人领走：这一轮记"已无需通知"，没有运行命令', async () => {
    const { e, t, w } = await setup()
    const first = await create(e, 'bot2')
    await t.started(1)
    const second = await create(e, 'bot2')
    expect((await e.post(`/v1/tasks/${second}/claim`, {})).status).toBe(200)
    t.starts[0]?.finish()
    const records = await settled(w, 'bot2', 2)
    expect(records.map((r) => [r.result, r.triggers.map((x) => x.task_id)])).toEqual([
      ['ok', [first]],
      ['skipped', [second]],
    ])
    expect(t.starts).toHaveLength(1)
  })

  test('重建投影不触发叫醒；停止之后提交的事件也不再发送', async () => {
    const { e, t, w } = await setup()
    await create(e, 'bot2')
    await t.started(1)
    t.starts[0]?.finish()
    await settled(w, 'bot2', 1)
    const rebuilt = e.store.rebuild()
    expect(rebuilt.ok).toBe(true)
    await w.stop()
    await create(e, 'bot2')
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
    expect(t.starts).toHaveLength(1)
    expect(w.sender.recent('bot2')).toHaveLength(1)
  })
})
