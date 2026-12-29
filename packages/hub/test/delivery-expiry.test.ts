import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync } from 'node:fs'
import { raindownPaths } from '@raindown/core'
import {
  CLAIM_EXPIRY_SWEEP_MS,
  startClaimExpiry,
  sweepExpiredClaims,
} from '../src/delivery/expiry.ts'
import { openLedger, runHub, systemClock } from '../src/index.ts'
import { createEvery } from '../src/scheduling/every.ts'
import { askedSeq } from './asked-seq.ts'
import { deliveryEnv, type Env, ROLES } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import {
  cleanRoots,
  principalPath,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * 角色领取的截止时间与到期（add-role-claims 5.2、5.3、5.5、5.7）：task-handoff "角色领取的截止时间"
 * "到期交还使用者且不自动重派""换手后旧领取的写一律被拒"（到期部分）；hub-daemon "角色相关的定时检查"。
 * 时钟步长为 0：只有测试推进时间，账本事件时间、交付服务与扫描读到的是同一个时刻。
 */

const DAY = '2026-12-20'
const at = (hhmm: string) => Date.parse(`${DAY}T${hhmm}:00.000Z`)
const iso = (hhmm: string) => new Date(at(hhmm)).toISOString()

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const clock = stepClock(at('09:00'), 0)
  const e = await deliveryEnv({ clock, roles: true })
  envs.push(e)
  /** 把时钟拨到当天某个时刻。 */
  const set = (hhmm: string) => clock.advance(at(hhmm) - clock.peek())
  const setMs = (ms: number) => clock.advance(ms - clock.peek())
  const roleClaim = async (n: number, id: string) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
  const roleReport = (n: number, id: string, body: Record<string, unknown>) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
  const sheet = (claimId: string, extra: Record<string, unknown> = {}) => ({
    claim_id: claimId,
    status: 'ready',
    summary: '整理好了',
    fields: { output: '见共享文档第三节' },
    ...extra,
  })
  const due = (id: string) => e.store.activeClaim(id)?.due_at ?? null
  const expiries = (id: string) => e.types(id).filter((t) => t === 'task.claim_expired').length
  /** bot（凭据 2，时长 60 分钟）10:00 领一张新任务。 */
  async function claimedAt(hhmm = '10:00') {
    const task = await e.create()
    set(hhmm)
    const r = await roleClaim(2, task.id)
    expect(r.status).toBe(200)
    return { id: task.id, claimId: r.body.data.claim.claim_id as string }
  }
  /** 本人处理的那一刻角色文件读不出：不记"等它来取"，照旧规则当场恢复计时。 */
  async function withoutRoleFile<T>(run: () => Promise<T>): Promise<T> {
    rmSync(principalPath(e.home, 'bot'))
    try {
      return await run()
    } finally {
      writePrincipal(e.home, 'bot', ROLES.bot.file)
    }
  }
  return {
    e,
    withoutRoleFile,
    clock,
    set,
    setMs,
    roleClaim,
    roleReport,
    sheet,
    due,
    expiries,
    claimedAt,
  }
}

describe('截止时间', () => {
  test('领取时长 60 分钟的角色 10:00 领取，截止 11:00；本人领取没有截止时间', async () => {
    const t = await setup()
    const { id } = await t.claimedAt('10:00')
    expect(t.due(id)).toBe(iso('11:00'))
    expect((await t.e.show(id)).task.claim.due_at).toBe(iso('11:00'))
    const mine = await t.e.create()
    await t.e.claim(mine.id)
    expect(t.due(mine.id)).toBeNull()
  })

  test('等人的时间不算：10:20 提问、13:20 回答后仍暂停、等它来取；13:30 来取，从这时起算一整份，重建投影后相同', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimedAt('10:00')
    t.set('10:20')
    const asked = await t.roleReport(2, id, {
      claim_id: claimId,
      status: 'question',
      summary: '标题用哪个',
      question: '标题用哪个？',
      options: [
        { label: 'A', description: '短' },
        { label: 'B', description: '长' },
      ],
      recommended: 'A',
    })
    expect(asked.status).toBe(200)
    expect(t.e.store.activeClaim(id)?.paused_at).toBe(iso('10:20'))
    // 等人期间远超原截止时间，扫描也不写到期。
    t.set('12:00')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(0)
    t.set('13:20')
    const answered = await t.e.post(`/v1/tasks/${id}/reply`, {
      block_seq: askedSeq(t.e.store.taskEvents(id)),
      text: 'A',
    })
    expect(answered.status).toBe(200)
    // 等它来取期间一直不计时，扫描不写到期。
    expect(t.e.store.activeClaim(id)?.paused_at).toBe(iso('10:20'))
    t.set('13:30')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(0)
    expect((await t.roleClaim(2, id)).status).toBe(200)
    expect(t.due(id)).toBe(iso('14:30'))
    expect(t.e.store.rebuild().ok).toBe(true)
    expect([t.due(id), t.e.store.activeClaim(id)?.paused_at]).toEqual([iso('14:30'), null])
  })

  test('10:30 交结果单、12:00 退回：角色文件读不出时照旧当场恢复计时，截止 12:30', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimedAt('10:00')
    t.set('10:30')
    const sub = await t.roleReport(2, id, t.sheet(claimId))
    expect(sub.status).toBe(200)
    t.set('12:00')
    const back = await t.withoutRoleFile(() =>
      t.e.post(`/v1/tasks/${id}/return`, {
        submission_id: sub.body.data.submission.submission_id,
        reason: '第三节没写完',
      }),
    )
    expect(back.status).toBe(200)
    expect(t.due(id)).toBe(iso('12:30'))
  })

  test('10:50 报卡住、15:00 回答：不来取就一直不到期；用原编号又报一次卡住，只扣掉干活的时间，再答时照旧规则截止 15:20，到期一次', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimedAt('10:00')
    t.set('10:50')
    const asked = await t.roleReport(2, id, {
      claim_id: claimId,
      status: 'blocked',
      summary: '缺资料',
      missing: '上周的反馈表',
      tried: '翻了共享盘',
    })
    expect(asked.status).toBe(200)
    t.set('15:00')
    expect(
      (
        await t.e.post(`/v1/tasks/${id}/reply`, {
          block_seq: askedSeq(t.e.store.taskEvents(id)),
          text: '在共享盘',
        })
      ).status,
    ).toBe(200)
    t.set('15:05')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(0)
    // 旧编号续报：先恢复计时（顺延等人的时长），再照这次卡住暂停。
    const again = await t.roleReport(2, id, {
      claim_id: claimId,
      status: 'blocked',
      summary: '还是打不开',
      missing: '共享盘权限',
      tried: '换了账号',
    })
    expect(again.status).toBe(200)
    expect([t.due(id), t.e.store.activeClaim(id)?.paused_at]).toEqual([iso('15:15'), iso('15:05')])
    t.set('15:10')
    const opened = await t.withoutRoleFile(() =>
      t.e.post(`/v1/tasks/${id}/reply`, {
        block_seq: askedSeq(t.e.store.taskEvents(id)),
        text: '开好了',
      }),
    )
    expect(opened.status).toBe(200)
    expect(t.due(id)).toBe(iso('15:20'))
    t.setMs(at('15:20') - 1)
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(0)
    t.set('15:20')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(1)
    t.set('15:21')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(0)
    expect(t.expiries(id)).toBe(1)
    const task = t.e.store.getTask(id)
    expect(task?.status).toBe('blocked')
    expect(task?.blocked?.reason).toBe('claim_expired')
  })
})

describe('到期', () => {
  test('恰好等于截止时间就到期；事件时间就是裁决时刻；只写事件，不碰收件箱', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimedAt('10:00')
    t.setMs(at('11:00') - 1)
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(0)
    t.set('11:00')
    const inbox = t.e.store.listInboxItems({}).length
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(1)
    const ev = t.e.events(id).find((x) => x.type === 'task.claim_expired')
    expect(ev?.ts).toBe(iso('11:00'))
    expect(ev?.actor).toBe('hub')
    expect(ev?.payload).toEqual({ claim_id: claimId, due_at: iso('11:00') })
    expect(t.e.store.listInboxItems({}).length).toBe(inbox)
    // 不回到待领，别的角色领不到。
    const other = await t.roleClaim(3, id)
    expect([other.status, other.body.error.code]).toEqual([409, 'not_claimable'])
    expect(t.e.types(id).filter((x) => x === 'task.claimed')).toHaveLength(1)
  })

  test('重复领取：到期前一秒是接手，换新编号、重新计时；恰好到期写一条到期并 claim_inactive；扫描写过之后只返回 claim_inactive', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimedAt('10:00')
    t.setMs(at('11:00') - 1000)
    const before = await t.roleClaim(2, id)
    expect(before.status).toBe(200)
    const fresh = before.body.data.claim.claim_id as string
    expect(fresh).not.toBe(claimId)
    t.setMs(at('12:00') - 1000)
    const due = await t.roleClaim(2, id)
    expect([due.status, due.body.error.code, due.body.error.details.reason]).toEqual([
      409,
      'claim_inactive',
      'expired',
    ])
    expect(due.body.error.message).toContain('领取已过截止时间，任务已交还使用者安排。请停手')
    expect(due.text).not.toContain(fresh)
    expect(t.expiries(id)).toBe(1)

    // 第二张：扫描先写了到期，再来领只返回 claim_inactive，不再写事件。
    const second = await t.claimedAt('12:00')
    t.set('13:00')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(1)
    const seq = t.e.store.seq()
    const after = await t.roleClaim(2, second.id)
    expect([after.status, after.body.error.code]).toEqual([409, 'claim_inactive'])
    expect(t.e.store.seq()).toBe(seq)
    expect(t.expiries(second.id)).toBe(1)
  })

  test('到期后才来交：先写到期再返回 claim_inactive，结果单不入账；再交不追加事件', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimedAt('10:00')
    t.set('11:05')
    const late = await t.roleReport(2, id, t.sheet(claimId))
    expect([late.status, late.body.error.code, late.body.error.details.reason]).toEqual([
      409,
      'claim_inactive',
      'expired',
    ])
    expect(t.e.types(id)).toEqual(['task.created', 'task.claimed', 'task.claim_expired'])
    expect(t.e.events(id).at(-1)?.ts).toBe(iso('11:05'))
    expect(t.e.store.taskSubmissions(id)).toEqual([])
    const seq = t.e.store.seq()
    expect((await t.roleReport(2, id, t.sheet(claimId))).body.error.code).toBe('claim_inactive')
    expect(t.e.store.seq()).toBe(seq)
  })

  for (const order of ['扫描先到', '交单先到'] as const) {
    test(`扫描和交单在截止时刻同时到（${order}）：只有一条到期事件，结果单不入账，后到的不追加事件`, async () => {
      const t = await setup()
      const { id, claimId } = await t.claimedAt('10:00')
      t.set('11:00')
      if (order === '扫描先到') {
        expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(1)
        const seq = t.e.store.seq()
        expect((await t.roleReport(2, id, t.sheet(claimId))).body.error.code).toBe('claim_inactive')
        expect(t.e.store.seq()).toBe(seq)
      } else {
        expect((await t.roleReport(2, id, t.sheet(claimId))).body.error.code).toBe('claim_inactive')
        const seq = t.e.store.seq()
        expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(0)
        expect(t.e.store.seq()).toBe(seq)
      }
      expect(t.expiries(id)).toBe(1)
      expect(t.e.store.taskSubmissions(id)).toEqual([])
    })
  }

  test('旧领取到期后提问、报卡住、报失败、用旧键重交（命中与没命中）都 claim_inactive，账本不变', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimedAt('10:00')
    t.set('10:10')
    const first = await t.roleReport(2, id, t.sheet(claimId, { idempotency_key: 'k1' }))
    expect(first.status).toBe(200)
    t.set('10:20')
    const back = await t.withoutRoleFile(() =>
      t.e.post(`/v1/tasks/${id}/return`, {
        submission_id: first.body.data.submission.submission_id,
        reason: '再改改',
      }),
    )
    expect(back.status).toBe(200)
    // 等验收期间暂停了 10 分钟：截止 11:10。
    expect(t.due(id)).toBe(iso('11:10'))
    t.set('11:10')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(1)
    const seq = t.e.store.seq()
    const status = t.e.store.getTask(id)?.status
    const writes = [
      {
        claim_id: claimId,
        status: 'question',
        summary: '问',
        question: '用哪个？',
        options: [
          { label: 'A', description: '短' },
          { label: 'B', description: '长' },
        ],
        recommended: 'A',
      },
      { claim_id: claimId, status: 'blocked', summary: '卡住', missing: '资料', tried: '找过' },
      { claim_id: claimId, status: 'failed', summary: '做不下去', reason: '缺权限' },
      t.sheet(claimId, { idempotency_key: 'k1' }),
      t.sheet(claimId, { idempotency_key: 'k1', summary: '换了内容' }),
    ]
    for (const body of writes) {
      const r = await t.roleReport(2, id, body)
      expect([r.status, r.body.error.code, r.body.error.details.reason]).toEqual([
        409,
        'claim_inactive',
        'expired',
      ])
      expect(r.body.error.message).not.toContain('重新领取')
    }
    expect(t.e.store.seq()).toBe(seq)
    expect(t.e.store.getTask(id)?.status).toBe(status)
    // 本人详情显示被拒次数与最近时间；角色读不到计数。
    const shown = await t.e.show(id)
    expect(shown.delivery.rejected).toEqual([
      { claim_id: claimId, reason: 'expired', count: 5, last_at: iso('11:10') },
    ])
    const asRole = await t.e.roleCall(2, 'GET', `/v1/tasks/${id}`)
    expect(asRole.status).toBe(200)
    expect(asRole.text).not.toContain('"rejected"')
    expect(asRole.text).not.toContain('"count"')
  })

  test('另一个角色在到期卡住的任务上领取是 not_claimable，没有新的领取事件', async () => {
    const t = await setup()
    const { id } = await t.claimedAt('10:00')
    t.set('11:30')
    sweepExpiredClaims(t.e.store, t.clock)
    const seq = t.e.store.seq()
    const r = await t.roleClaim(3, id)
    expect(r.body.error.code).toBe('not_claimable')
    expect(t.e.store.seq()).toBe(seq)
  })
})

describe('定时检查', () => {
  test('启动后立即扫一次，之后每 30 秒一次；停止后不再扫', async () => {
    const t = await setup()
    const { id } = await t.claimedAt('10:00')
    t.set('11:00')
    const timers: { ms: number; fn: () => void }[] = []
    const fake = {
      now: () => t.clock.peek(),
      setTimeout: (fn: () => void, ms: number) => {
        timers.push({ fn, ms })
        return () => {}
      },
    }
    const stop = startClaimExpiry({
      flows: null,
      ledger: t.e.store,
      home: t.e.home,
      clock: fake,
      chat: null,
    })
    expect(t.expiries(id)).toBe(1)
    expect(CLAIM_EXPIRY_SWEEP_MS).toBe(30_000)
    expect(timers.map((x) => x.ms)).toEqual([30_000])
    // 第二张在下一次扫描时到期。
    const next = await t.claimedAt('11:00')
    t.set('12:00')
    timers.shift()?.fn()
    expect(t.expiries(next.id)).toBe(1)
    expect(timers.map((x) => x.ms)).toEqual([30_000])
    // 停止之后，已排的回调即使被触发也不扫、不再排。
    const third = await t.claimedAt('12:00')
    t.set('13:00')
    stop()
    const seq = t.e.store.seq()
    timers.shift()?.fn()
    expect(t.expiries(third.id)).toBe(0)
    expect(t.e.store.seq()).toBe(seq)
    expect(timers).toEqual([])
  })

  test('清扫时某一张写到期失败：记下任务编号与错误码，继续下一张，下一轮重试', async () => {
    const t = await setup()
    // 清扫按建单先后倒序处理：先建 b、后建 a，让 a 先被处理且写失败，才能测出"继续下一张"。
    const b = await t.claimedAt('10:00')
    const a = await t.claimedAt('10:00')
    t.set('11:00')
    let failOnce = true
    const ledger = {
      ...t.e.store,
      appendMany: ((drafts, opts) => {
        if (failOnce && drafts[0]?.task_id === a.id) {
          failOnce = false
          return { ok: false, error: { kind: 'retryable', code: 'ledger_busy', message: '忙' } }
        }
        return t.e.store.appendMany(drafts, opts)
      }) as typeof t.e.store.appendMany,
    }
    const warned: unknown[] = []
    const logger = { warn: (m: string, d?: unknown) => warned.push([m, d]) }
    expect(sweepExpiredClaims(ledger, t.clock, logger)).toBe(1)
    expect(warned).toEqual([['领取到期写入失败', { task_id: a.id, code: 'ledger_busy' }]])
    expect([t.expiries(a.id), t.expiries(b.id)]).toEqual([0, 1])
    expect(sweepExpiredClaims(ledger, t.clock, logger)).toBe(1)
    expect(t.expiries(a.id)).toBe(1)
  })

  test('共用定时调度：重复执行、出错只记日志不中断、停止后不再排', () => {
    const scheduled: { fn: () => void; ms: number; cancelled: boolean }[] = []
    const clock = {
      now: () => 0,
      setTimeout: (fn: () => void, ms: number) => {
        const h = { fn, ms, cancelled: false }
        scheduled.push(h)
        return () => {
          h.cancelled = true
        }
      },
    }
    const warned: string[] = []
    const timers = createEvery(clock, { warn: (m: string) => warned.push(m) })
    let runs = 0
    timers.every(1000, '到期清扫', () => {
      runs++
      if (runs === 2) throw new Error('炸了')
    })
    for (let i = 0; i < 3; i++) scheduled.at(-1)?.fn()
    expect(runs).toBe(3)
    expect(warned).toEqual(['到期清扫失败'])
    timers.stop()
    expect(scheduled.at(-1)?.cancelled).toBe(true)
  })
})

describe('停机期间到期', () => {
  const roots: string[] = []
  afterEach(() => cleanRoots(roots))

  test('中枢停机期间领取到期：重启后立即写到期事件，只写一条', async () => {
    const home = await roleHome(roots, 'raindown-expiry-restart-')
    writePrincipal(home, 'bot', {
      name: '自动评审',
      kind: 'automated',
      workspaces: ['ws/demo'],
      claim_minutes: 5,
    })
    writeRegistry(home, [roleRecord(2, 'bot', 'automated')])
    let t = at('10:00')
    const clock = { ...systemClock, now: () => t }
    const start = async () => {
      const started = await runHub({
        home,
        port: 0,
        clock,
        logger: { info() {}, warn() {} },
        secrets: { watch: false },
        inbox: { watch: false },
      })
      if (!started.ok) throw new Error(started.error.message)
      return started.data
    }
    const first = await start()
    const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
    const post = async (path: string, token: string, body: unknown) => {
      const res = await fetch(`${first.url}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      // biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
      return (await res.json()) as { ok: boolean; data: any }
    }
    const created = await post('/v1/delivery-tasks', userToken, {
      goal: '整理周报',
      workspace: 'ws/demo',
    })
    const id = created.data.task.id
    const claimed = await post(`/v1/tasks/${id}/claim`, roleSecret(2), {})
    expect(claimed.data.claim.due_at).toBe(iso('10:05'))
    await first.stop()

    // 停机期间过了截止时间。
    t = at('10:30')
    const second = await start()
    await second.stop()
    const ledger = await openLedger(raindownPaths(home).ledgerDb)
    try {
      const expired = ledger.taskEvents(id).filter((e) => e.type === 'task.claim_expired')
      expect(expired.map((e) => e.ts)).toEqual([iso('10:30')])
      expect(ledger.getTask(id)?.status).toBe('blocked')
    } finally {
      ledger.close()
    }
  })
})

describe('到没到期按请求到达的时刻（add-conversation D2，任务和对话一样）', () => {
  const REPORTS: Record<string, [body: Record<string, unknown>, event: string, status: string]> = {
    交结果: [
      { status: 'ready', summary: '好了', fields: { output: '见文档' } },
      'task.submitted',
      'verifying',
    ],
    提问: [
      {
        status: 'question',
        summary: '用哪个',
        question: '用哪个？',
        options: [
          { label: 'A', description: '短' },
          { label: 'B', description: '长' },
        ],
        recommended: 'A',
      },
      'task.blocked',
      'blocked',
    ],
    报卡住: [
      { status: 'blocked', summary: '缺资料', missing: '反馈表', tried: '找过' },
      'task.blocked',
      'blocked',
    ],
    报失败: [{ status: 'failed', summary: '做不下去', reason: '缺权限' }, 'task.failed', 'failed'],
    换会话接手: [{}, 'task.reclaimed', 'running'],
  }
  /** 差 `off` 毫秒到期时到，请求体慢慢才到，又过了 `took` 毫秒才写下。 */
  async function slow(what: string, off: number, took: number, during?: (t: T) => void) {
    const t = await setup()
    const { id, claimId } = await t.claimedAt()
    const [body, event] = REPORTS[what] as (typeof REPORTS)[string]
    const arrived = at('11:00') + off
    t.setMs(arrived)
    const claiming = event === 'task.reclaimed'
    const call = t.e.slowRoleCall(
      2,
      `/v1/tasks/${id}/${claiming ? 'claim' : 'report'}`,
      claiming ? {} : { claim_id: claimId, ...body },
    )
    await call.opened
    t.setMs(arrived + took)
    during?.(t)
    call.release()
    const r = await call.response
    const last = t.e.store.taskEvents(id).filter((e) => e.type === event)
    return { ...t, id, claimId, r, arrived, event: last.at(-1) }
  }
  type T = Awaited<ReturnType<typeof setup>>
  const arrivedAt = (e: { payload: unknown } | undefined) =>
    (e?.payload as { arrived_at?: string } | undefined)?.arrived_at

  test.each(Object.keys(REPORTS))(
    '%s：到期前 1 毫秒到、过了到期才写下的照收；事件时间是写下的，到达的另记，角色读不到；重放后一样',
    async (what) => {
      const t = await slow(what, -1, 5)
      expect([t.r.status, t.r.body.ok]).toEqual([200, true])
      expect(t.expiries(t.id)).toBe(0)
      expect(t.e.store.getTask(t.id)?.status).toBe(REPORTS[what]?.[2] as never)
      expect(t.event?.ts).toBe(new Date(t.arrived + 5).toISOString())
      expect(arrivedAt(t.event)).toBe(new Date(t.arrived).toISOString())
      expect(t.r.text).not.toContain('arrived_at')
      const history = await t.e.roleCall(2, 'GET', `/v1/tasks/${t.id}?section=history`)
      expect(history.text).not.toContain('arrived_at')
      const before = JSON.stringify(t.e.store.snapshot())
      t.e.must(t.e.store.rebuild())
      expect(JSON.stringify(t.e.store.snapshot())).toBe(before)
    },
  )

  test.each(Object.keys(REPORTS))('%s：没跨过到期那一刻的，不另记到达的时刻', async (what) => {
    const t = await slow(what, -10, 9)
    expect(t.r.status).toBe(200)
    expect(t.event).toBeDefined()
    expect(arrivedAt(t.event)).toBeUndefined()
  })

  test.each(Object.keys(REPORTS))('%s：恰好到期那一刻才到的，写到期、不收', async (what) => {
    const t = await slow(what, 0, 5)
    expect([t.r.status, t.r.body.error.code]).toEqual([409, 'claim_inactive'])
    expect([t.expiries(t.id), t.event]).toEqual([1, undefined])
  })

  test.each(Object.keys(REPORTS))('%s：到期前到的，清扫先写了到期：不挽回', async (what) => {
    const t = await slow(what, -1, 5, (s) => {
      expect(sweepExpiredClaims(s.e.store, () => s.clock.peek())).toBe(1)
    })
    expect([t.r.status, t.r.body.error.code]).toEqual([409, 'claim_inactive'])
    expect([t.expiries(t.id), t.event]).toEqual([1, undefined])
  })

  test('踩着到期提的问，答完用旧编号接着交：计时从到达那一刻停，不会一恢复就到期', async () => {
    const t = await slow('提问', -1, 5)
    expect(t.e.store.activeClaim(t.id)?.paused_at).toBe(new Date(t.arrived).toISOString())
    t.set('13:00')
    const body = { claim_id: t.claimId, ...REPORTS.交结果?.[0] }
    expect((await t.roleReport(2, t.id, body)).status).toBe(200)
  })

  test('账本自己也核：到达的时刻不能晚于写下，写着到了截止时间才到的不收', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimedAt()
    const task = t.e.store.getTask(id)
    const write = (arrived_at: string | undefined, ms: number) => {
      const r = t.e.store.append(
        {
          type: 'task.failed',
          task_id: id,
          workspace: task?.workspace as string,
          payload: { message: '没做成', ...(arrived_at === undefined ? {} : { arrived_at }) },
        },
        { actor: 'role:bot', at: ms },
      )
      return r.ok ? 'ok' : r.error.code
    }
    expect(claimId).not.toBe('')
    const due = at('11:00')
    const text = (ms: number) => new Date(ms).toISOString()
    expect(write(text(due), due + 5)).toBe('invalid_transition')
    expect(write(text(due - 1), due - 2)).toBe('invalid_event')
    expect(write(text(due - 1), due + 5)).toBe('ok')
  })

  test('以前的账本里没另记到达时刻的上报，过了截止时间写下的，重放照样收', async () => {
    const t = await setup()
    const { id } = await t.claimedAt()
    const old = t.e.store.append(
      {
        type: 'task.failed',
        task_id: id,
        workspace: t.e.store.getTask(id)?.workspace as string,
        payload: { message: '没做成' },
      },
      { actor: 'role:bot', at: at('11:00') + 5 },
    )
    expect(old.ok).toBe(true)
    t.e.must(t.e.store.rebuild())
    expect(t.e.store.getTask(id)?.status).toBe('failed')
  })
})
