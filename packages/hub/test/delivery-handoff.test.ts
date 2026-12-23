import { afterEach, describe, expect, test } from 'bun:test'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import { deliveryEnv, type Env, OTHER_WS, ROLES, WS } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 换手（add-role-claims 5.6、5.7）：task-handoff "换手""换手前确认旧工具已停手""失败重试和取消的范围"
 * "换手时作废还没签收的结果单""换手后旧领取的写一律被拒""人领走卡住的任务后让 agent 上报"（网页文字在 10A）。
 * 角色经真实路由与角色凭据调用：凭据 1、4 是 helper（代交），2 是 bot，3 是 bot2。
 */

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup(clock?: ReturnType<typeof stepClock>) {
  const e = await deliveryEnv({ roles: true, ...(clock ? { clock } : {}) })
  envs.push(e)
  return e
}

const claim = (e: Env, n: number, id: string) => e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
const report = (e: Env, n: number, id: string, body: Record<string, unknown>) =>
  e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
const sheet = (claimId: string, extra: Record<string, unknown> = {}) => ({
  claim_id: claimId,
  status: 'ready',
  summary: '整理好了',
  fields: { output: '见共享文档第三节' },
  ...extra,
})
const handoff = (e: Env, id: string, body: Record<string, unknown>) =>
  e.post(`/v1/tasks/${id}/handoff`, body)
const handoffs = (e: Env, id: string) => e.types(id).filter((t) => t === 'task.handed_off').length

/** bot 领一张任务，返回任务编号与领取编号。 */
async function botClaimed(e: Env, over: Record<string, unknown> = {}) {
  const task = await e.create(over)
  const r = await claim(e, 2, task.id)
  if (r.status !== 200) throw new Error(r.text)
  return { id: task.id, claimId: r.body.data.claim.claim_id as string }
}
async function submit(e: Env, n: number, id: string, claimId: string, extra = {}) {
  const r = await report(e, n, id, sheet(claimId, extra))
  if (r.status !== 200) throw new Error(r.text)
  return r.body.data.submission.submission_id as string
}

const QUESTION = {
  question: '标题用哪个？',
  options: [
    { label: 'A', description: '短' },
    { label: 'B', description: '长' },
  ],
  recommended: 'A',
}

type Start = 'queued' | 'running' | 'blocked' | 'verifying'
/** 起始状态：queued 没被领过；其余由 bot 持有（blocked 是提问，verifying 交了一份结果单）。 */
async function startIn(e: Env, start: Start) {
  if (start === 'queued') {
    const task = await e.create()
    return { id: task.id, claimId: null, submissionId: null }
  }
  const { id, claimId } = await botClaimed(e)
  let submissionId: string | null = null
  if (start === 'blocked') {
    const r = await report(e, 2, id, {
      claim_id: claimId,
      status: 'question',
      summary: '要确认',
      question: '标题用哪个？',
      options: [
        { label: 'A', description: '短' },
        { label: 'B', description: '长' },
      ],
      recommended: 'A',
    })
    expect(r.status).toBe(200)
  }
  if (start === 'verifying') submissionId = await submit(e, 2, id, claimId)
  expect(e.store.getTask(id)?.status).toBe(start)
  return { id, claimId, submissionId }
}

describe('换手：三种模式 × 四种起始状态', () => {
  const modes = ['takeover', 'reassign', 'release'] as const
  const starts: Start[] = ['queued', 'running', 'blocked', 'verifying']
  for (const mode of modes) {
    for (const start of starts) {
      const allowed = start !== 'queued' || mode === 'reassign'
      test(`${mode} 从 ${start}：${allowed ? '成功' : 'not_handoffable'}`, async () => {
        const e = await setup()
        const s = await startIn(e, start)
        if (start === 'verifying') {
          expect((await e.show(s.id)).task.stage).toBe('waiting-human-review')
        }
        const seq = e.store.seq()
        const r = await handoff(e, s.id, {
          mode,
          ...(mode === 'reassign' ? { to: 'bot2' } : {}),
          seen_claim_id: s.claimId,
          ...(s.submissionId ? { seen_submission_id: s.submissionId } : {}),
          ...(s.claimId ? { stop_confirmed: true } : {}),
        })
        if (!allowed) {
          expect([r.status, r.body.error.code]).toEqual([409, 'not_handoffable'])
          expect(e.store.seq()).toBe(seq)
          return
        }
        expect(r.status).toBe(200)
        expect(e.store.seq()).toBe(seq + 1)
        const task = e.store.getTask(s.id)
        const active = e.store.activeClaim(s.id)
        if (mode === 'release') {
          expect([task?.status, active]).toEqual(['queued', null])
        } else {
          expect(task?.status).toBe('running')
          expect(task?.blocked ?? null).toBeNull()
          expect(active?.claimant).toBe(mode === 'takeover' ? 'user' : 'role:bot2')
          expect(active?.due_at === null).toBe(mode === 'takeover')
          expect(r.body.data.claim.claim_id).toBe(active?.claim_id)
        }
        // 旧领取结束于换手；等验收时作废的是请求所带的那份。
        if (s.claimId) {
          const old = e.store.taskClaims(s.id).find((c) => c.claim_id === s.claimId)
          expect([old?.state, old?.end_reason]).toEqual(['ended', 'handed_off'])
        }
        expect(r.body.data.voided_submission_id).toBe(s.submissionId)
        if (s.submissionId) {
          const voided = e.store
            .taskSubmissions(s.id)
            .find((x) => x.submission_id === s.submissionId)
          expect(voided?.state).toBe('void')
          const accept = await e.post(`/v1/tasks/${s.id}/accept`, {
            submission_id: s.submissionId,
          })
          expect(accept.body.error.code).toBe('not_verifying')
          if (mode === 'reassign') {
            // 作废后回到进行中；新领取人（bot2）重交后，最新一份是新结果单，又等人审阅。
            expect((await e.show(s.id)).task.stage).toBe('working')
            const again = await submit(e, 3, s.id, r.body.data.claim.claim_id)
            expect((await e.show(s.id)).task.stage).toBe('waiting-human-review')
            expect(e.store.taskSubmissions(s.id).map((x) => [x.submission_id, x.state])).toEqual([
              [s.submissionId, 'void'],
              [again, 'pending'],
            ])
          }
        }
      })
    }
  }

  test('托管、已结束的任务 not_handoffable；转给不存在或进不了项目的角色 role_not_authorized；都不写', async () => {
    const e = await setup()
    const managed = await e.managedLease()
    const cancelled = await e.create()
    await e.post(`/v1/tasks/${cancelled.id}/cancel`, {})
    const other = await e.create({ workspace: OTHER_WS })
    const seq = e.store.seq()
    const r1 = await handoff(e, managed.task.id, { mode: 'takeover', seen_claim_id: null })
    expect(r1.body.error.code).toBe('not_handoffable')
    const r2 = await handoff(e, cancelled.id, { mode: 'release', seen_claim_id: null })
    expect(r2.body.error.code).toBe('not_handoffable')
    const r3 = await handoff(e, other.id, { mode: 'reassign', to: 'nobody', seen_claim_id: null })
    expect(r3.body.error.code).toBe('role_not_authorized')
    const r4 = await handoff(e, other.id, { mode: 'reassign', to: 'helper', seen_claim_id: null })
    expect(r4.body.error.code).toBe('role_not_authorized')
    expect(e.store.seq()).toBe(seq)
  })

  test('角色凭据请求换手接口：403 forbidden，账本不变', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const seq = e.store.seq()
    const r = await e.roleCall(2, 'POST', `/v1/tasks/${id}/handoff`, {
      mode: 'release',
      seen_claim_id: claimId,
      stop_confirmed: true,
    })
    expect([r.status, r.body.error.code]).toEqual([403, 'forbidden'])
    expect(e.store.seq()).toBe(seq)
  })
})

describe('停手确认与陈旧请求', () => {
  test('没确认：stop_unconfirmed，说明要先关掉会话，账本不变、领取仍有效', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const seq = e.store.seq()
    const r = await handoff(e, id, { mode: 'takeover', seen_claim_id: claimId })
    expect(r.body.error.code).toBe('stop_unconfirmed')
    expect(r.body.error.message).toContain('先关掉它的会话')
    expect(e.store.seq()).toBe(seq)
    expect(e.store.activeClaim(id)?.claim_id).toBe(claimId)
  })

  test('本人领的转给角色不需要确认', async () => {
    const e = await setup()
    const task = await e.create()
    const c = await e.claim(task.id)
    const r = await handoff(e, task.id, { mode: 'reassign', to: 'bot', seen_claim_id: c })
    expect(r.status).toBe(200)
    expect(e.events(task.id).at(-1)?.payload).toMatchObject({ stop_confirmed_claim_id: null })
  })

  test('两个窗口：第一个确认后转给 bot2，第二个带确认接管返回 handoff_stale，只有一条换手', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const seen = { seen_claim_id: claimId, stop_confirmed: true }
    expect((await handoff(e, id, { mode: 'reassign', to: 'bot2', ...seen })).status).toBe(200)
    const seq = e.store.seq()
    const second = await handoff(e, id, { mode: 'takeover', ...seen })
    expect(second.body.error.code).toBe('handoff_stale')
    expect(second.body.error.message).toBe('这张任务在你打开页面之后变了，请刷新后重新确认')
    expect(e.store.seq()).toBe(seq)
    expect(handoffs(e, id)).toBe(1)
    expect(e.store.activeClaim(id)?.claimant).toBe('role:bot2')
  })

  test('重复提交同一笔转给：第二次 handoff_stale，没有第二条领取', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const body = { mode: 'reassign', to: 'bot2', seen_claim_id: claimId, stop_confirmed: true }
    expect((await handoff(e, id, body)).status).toBe(200)
    const seq = e.store.seq()
    expect((await handoff(e, id, body)).body.error.code).toBe('handoff_stale')
    expect(e.store.seq()).toBe(seq)
    expect(e.store.taskClaims(id)).toHaveLength(2)
  })

  test('来回转：转回 bot 时针对 bot2 的领取重新确认；带最初 bot 的编号返回 handoff_stale', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const toB = await handoff(e, id, {
      mode: 'reassign',
      to: 'bot2',
      seen_claim_id: claimId,
      stop_confirmed: true,
    })
    const bClaim = toB.body.data.claim.claim_id
    const back = { mode: 'reassign', to: 'bot', stop_confirmed: true }
    const seq = e.store.seq()
    expect((await handoff(e, id, { ...back, seen_claim_id: claimId })).body.error.code).toBe(
      'handoff_stale',
    )
    expect(
      (await handoff(e, id, { mode: 'reassign', to: 'bot', seen_claim_id: bClaim })).body.error
        .code,
    ).toBe('stop_unconfirmed')
    expect(e.store.seq()).toBe(seq)
    const ok = await handoff(e, id, { ...back, seen_claim_id: bClaim })
    expect(ok.status).toBe(200)
    expect(e.events(id).at(-1)?.payload).toMatchObject({ stop_confirmed_claim_id: bClaim })
    // 转回之后重放第一次的换手（所见仍是 bot 最初那条）：handoff_stale，账本不变。
    const after = e.store.seq()
    expect(
      (
        await handoff(e, id, {
          mode: 'reassign',
          to: 'bot2',
          seen_claim_id: claimId,
          stop_confirmed: true,
        })
      ).body.error.code,
    ).toBe('handoff_stale')
    expect(e.store.seq()).toBe(after)
  })

  test('到期后再给原来的角色：不确认 stop_unconfirmed；确认后得到新领取，确认记在到期的那条上；旧编号交 claim_inactive、新编号成功', async () => {
    const clock = stepClock(Date.parse('2026-12-20T10:00:00.000Z'), 0)
    const e = await setup(clock)
    const { id, claimId } = await botClaimed(e)
    clock.advance(61 * 60_000)
    expect(sweepExpiredClaims(e.store, clock)).toBe(1)
    const seq = e.store.seq()
    const body = { mode: 'reassign', to: 'bot', seen_claim_id: claimId }
    expect((await handoff(e, id, body)).body.error.code).toBe('stop_unconfirmed')
    expect(e.store.seq()).toBe(seq)
    const r = await handoff(e, id, { ...body, stop_confirmed: true })
    expect(r.status).toBe(200)
    const fresh = r.body.data.claim
    expect(fresh.claim_id).not.toBe(claimId)
    expect(Date.parse(fresh.due_at)).toBe(clock.peek() + 60 * 60_000)
    expect(e.events(id).at(-1)?.payload).toMatchObject({
      from_claim_id: null,
      previous_claim_id: claimId,
      stop_confirmed_claim_id: claimId,
    })
    // 同角色再领取返回这条新领取；旧编号交 claim_inactive，新编号交成功。
    const again = await claim(e, 2, id)
    expect([again.body.data.claimed, again.body.data.claim.claim_id]).toEqual([
      false,
      fresh.claim_id,
    ])
    const before = e.store.seq()
    expect((await report(e, 2, id, sheet(claimId))).body.error.code).toBe('claim_inactive')
    // 指回之后重放没确认的那次请求：所见编号已不是最近一次领取，handoff_stale，账本不变。
    expect((await handoff(e, id, body)).body.error.code).toBe('handoff_stale')
    expect(e.store.seq()).toBe(before)
    expect((await report(e, 2, id, sheet(fresh.claim_id))).status).toBe(200)
  })

  test('一个窗口放回待领、另一个窗口用同一最近编号转给 bot2：成功且不再要求确认；带错编号 handoff_stale', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const released = await handoff(e, id, {
      mode: 'release',
      seen_claim_id: claimId,
      stop_confirmed: true,
    })
    expect(released.status).toBe(200)
    expect(
      (await handoff(e, id, { mode: 'reassign', to: 'bot2', seen_claim_id: null })).body.error.code,
    ).toBe('handoff_stale')
    const r = await handoff(e, id, { mode: 'reassign', to: 'bot2', seen_claim_id: claimId })
    expect(r.status).toBe(200)
    expect(e.events(id).at(-1)?.payload).toMatchObject({
      from_claim_id: null,
      previous_claimant: 'role:bot',
      stop_confirmed_claim_id: null,
    })
    expect(e.store.activeClaim(id)?.claimant).toBe('role:bot2')
  })

  test('到期后放回再转给 bot2：放回要确认一次，之后本人看到 stop_required 为 false，转给 bot2 不再要求确认；带错编号 handoff_stale', async () => {
    const clock = stepClock(Date.parse('2026-12-20T10:00:00.000Z'), 0)
    const e = await setup(clock)
    const { id, claimId } = await botClaimed(e)
    clock.advance(61 * 60_000)
    expect(sweepExpiredClaims(e.store, clock)).toBe(1)
    expect((await e.show(id)).delivery.handoff.stop_required).toBe(true)
    // 到期后直接转给别人：仍要确认一次。
    const seq = e.store.seq()
    expect(
      (await handoff(e, id, { mode: 'reassign', to: 'bot2', seen_claim_id: claimId })).body.error
        .code,
    ).toBe('stop_unconfirmed')
    expect(
      (await handoff(e, id, { mode: 'release', seen_claim_id: claimId })).body.error.code,
    ).toBe('stop_unconfirmed')
    expect(e.store.seq()).toBe(seq)
    const released = await handoff(e, id, {
      mode: 'release',
      seen_claim_id: claimId,
      stop_confirmed: true,
    })
    expect(released.status).toBe(200)
    expect(e.events(id).at(-1)?.payload).toMatchObject({
      mode: 'release',
      from_claim_id: null,
      previous_claim_id: claimId,
      stop_confirmed_claim_id: claimId,
    })
    // 放回之后，同一条领取已确认过停手。
    expect((await e.show(id)).delivery.handoff).toMatchObject({
      latest_claim_id: claimId,
      stop_required: false,
    })
    // 所见编号的核对在确认之前：带错编号（不论带不带确认）都是 handoff_stale，账本不变。
    const before = e.store.seq()
    for (const seen of [null, 'c-00000000000dead0']) {
      expect(
        (
          await handoff(e, id, {
            mode: 'reassign',
            to: 'bot2',
            seen_claim_id: seen,
            ...(seen === null ? {} : { stop_confirmed: true }),
          })
        ).body.error.code,
      ).toBe('handoff_stale')
    }
    expect(e.store.seq()).toBe(before)
    const r = await handoff(e, id, { mode: 'reassign', to: 'bot2', seen_claim_id: claimId })
    expect(r.status).toBe(200)
    expect(e.events(id).at(-1)?.payload).toMatchObject({
      mode: 'reassign',
      from_claim_id: null,
      previous_claim_id: claimId,
      previous_claimant: 'role:bot',
      stop_confirmed_claim_id: null,
    })
    expect(e.store.activeClaim(id)?.claimant).toBe('role:bot2')
    // 现在最近领取人是 bot2 的有效领取：再换手要针对它重新确认。
    expect((await e.show(id)).delivery.handoff.stop_required).toBe(true)
  })

  test('页面打开时在 running、之后才到的结果单：旧页面接管 handoff_stale，结果单仍待验收；刷新后带编号接管成功并作废它', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const page = { mode: 'takeover', seen_claim_id: claimId, stop_confirmed: true }
    const s = await submit(e, 2, id, claimId)
    const seq = e.store.seq()
    expect((await handoff(e, id, page)).body.error.code).toBe('handoff_stale')
    expect(e.store.seq()).toBe(seq)
    expect(e.store.pendingSubmission(id)?.submission_id).toBe(s)
    const basis = (await e.show(id)).delivery.handoff
    expect(basis).toEqual({
      latest_claim_id: claimId,
      pending_submission_id: s,
      stop_required: true,
    })
    const r = await handoff(e, id, { ...page, seen_submission_id: s })
    expect(r.body.data.voided_submission_id).toBe(s)
  })

  test('两个页面，一边退回后角色用同一条领取重交，另一边拿旧页面（带旧结果单编号）接管被拒；刷新后带新编号成功，作废的是新的', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const s1 = await submit(e, 2, id, claimId, { summary: '第一版' })
    // 第一个页面退回；角色用同一条领取重交 s2。
    expect(
      (await e.post(`/v1/tasks/${id}/return`, { submission_id: s1, reason: '再改改' })).status,
    ).toBe(200)
    const s2 = await submit(e, 2, id, claimId, { summary: '第二版' })
    expect(e.store.activeClaim(id)?.claim_id).toBe(claimId)
    // 第二个页面仍显示 s1。
    const seq = e.store.seq()
    const stale = await handoff(e, id, {
      mode: 'takeover',
      seen_claim_id: claimId,
      seen_submission_id: s1,
      stop_confirmed: true,
    })
    expect(stale.body.error.code).toBe('handoff_stale')
    expect(e.store.seq()).toBe(seq)
    expect(e.store.pendingSubmission(id)?.submission_id).toBe(s2)
    const fresh = await handoff(e, id, {
      mode: 'takeover',
      seen_claim_id: claimId,
      seen_submission_id: s2,
      stop_confirmed: true,
    })
    expect(fresh.body.data.voided_submission_id).toBe(s2)
    const states = Object.fromEntries(
      e.store.taskSubmissions(id).map((x) => [x.submission_id, x.state]),
    )
    expect(states).toEqual({ [s1]: 'returned', [s2]: 'void' })
  })

  for (const first of ['放回待领', '签收', '取消'] as const) {
    test(`等验收时另一个窗口先${first}，旧页面带旧结果单接管：handoff_stale，账本不变、没有新领取`, async () => {
      const e = await setup()
      const task = await e.create()
      const c = await e.claim(task.id)
      const s = await e.submitted(task.id, c)
      const page = { seen_claim_id: c, seen_submission_id: s }
      if (first === '放回待领') {
        expect((await handoff(e, task.id, { mode: 'release', ...page })).status).toBe(200)
      } else if (first === '签收') {
        expect((await e.post(`/v1/tasks/${task.id}/accept`, { submission_id: s })).status).toBe(200)
      } else {
        expect((await e.post(`/v1/tasks/${task.id}/cancel`, {})).status).toBe(200)
      }
      const seq = e.store.seq()
      const claims = e.store.taskClaims(task.id).length
      const r = await handoff(e, task.id, { mode: 'takeover', ...page })
      expect([r.status, r.body.error.code]).toEqual([409, 'handoff_stale'])
      // 转给不存在的角色也先得到"请刷新"。
      const nobody = await handoff(e, task.id, { ...page, mode: 'reassign', to: 'nobody' })
      expect([nobody.status, nobody.body.error.code]).toEqual([409, 'handoff_stale'])
      expect(e.store.seq()).toBe(seq)
      expect(e.store.taskClaims(task.id)).toHaveLength(claims)
      if (first === '放回待领') {
        // 编号对得上（只带同一最近领取编号）时转给 bot2 照常成功。
        const ok = await handoff(e, task.id, { mode: 'reassign', to: 'bot2', seen_claim_id: c })
        expect(ok.status).toBe(200)
      } else {
        // 编号对得上但任务已结束：not_handoffable。
        const done = await handoff(e, task.id, { mode: 'takeover', seen_claim_id: c })
        expect(done.body.error.code).toBe('not_handoffable')
      }
    })
  }

  test('不在等验收却带了结果单编号：handoff_stale', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const r = await handoff(e, id, {
      mode: 'takeover',
      seen_claim_id: claimId,
      seen_submission_id: 's-0000000000000000',
      stop_confirmed: true,
    })
    expect(r.body.error.code).toBe('handoff_stale')
  })
})

describe('换手后旧领取', () => {
  test('接管后旧领取连交 3 次与提问、报卡住、报失败、旧键重交（命中与没命中）都 claim_inactive，账本不变；本人看到计数，角色读不到', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const s1 = await submit(e, 2, id, claimId, { idempotency_key: 'k1' })
    expect(
      (
        await handoff(e, id, {
          mode: 'takeover',
          seen_claim_id: claimId,
          seen_submission_id: s1,
          stop_confirmed: true,
        })
      ).status,
    ).toBe(200)
    const seq = e.store.seq()
    const status = e.store.getTask(id)?.status
    const writes = [
      sheet(claimId, { summary: '又一版' }),
      sheet(claimId, { summary: '再一版' }),
      sheet(claimId, { summary: '第三版' }),
      { claim_id: claimId, status: 'question', summary: '问', ...QUESTION },
      { claim_id: claimId, status: 'blocked', summary: '卡住', missing: '资料', tried: '找过' },
      { claim_id: claimId, status: 'failed', summary: '做不下去', reason: '缺权限' },
      sheet(claimId, { idempotency_key: 'k1' }),
      sheet(claimId, { idempotency_key: 'k1', summary: '换了内容' }),
    ]
    for (const body of writes) {
      const r = await report(e, 2, id, body)
      expect([r.status, r.body.error.code, r.body.error.details.reason]).toEqual([
        409,
        'claim_inactive',
        'handed_off',
      ])
      expect(r.body.error.message).toBe(
        '这张任务已经交给别人了，不再归你。请停手，不要再改动它的任何产出',
      )
    }
    expect(e.store.seq()).toBe(seq)
    expect(e.store.getTask(id)?.status).toBe(status)
    const rejected = (await e.show(id)).delivery.rejected
    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toMatchObject({
      claim_id: claimId,
      reason: 'handed_off',
      count: writes.length,
    })
    expect(typeof rejected[0].last_at).toBe('string')
    // bot 仍能进这个项目，读得到任务，但读不到计数与换手依据。
    const asRole = await e.roleCall(2, 'GET', `/v1/tasks/${id}`)
    expect(asRole.status).toBe(200)
    expect(asRole.text).not.toContain('"rejected"')
    expect(asRole.text).not.toContain('"stop_required"')
  })
})

describe('人领走卡住的任务后让 agent 上报（PRD §7）', () => {
  test('接管（确认）→ 转给写作助手（不需确认，带留言）→ 助手代交 → 签收：三行记录与两条换手', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const asked = await report(e, 2, id, {
      claim_id: claimId,
      status: 'blocked',
      summary: '卡住了',
      missing: '数据',
      tried: '找过',
    })
    expect(asked.status).toBe(200)
    const took = await handoff(e, id, {
      mode: 'takeover',
      seen_claim_id: claimId,
      stop_confirmed: true,
    })
    const mine = took.body.data.claim.claim_id
    // 本人持有领取时助手直接交：not_claimant。
    const seq = e.store.seq()
    expect((await report(e, 1, id, sheet(mine))).body.error.code).toBe('not_claimant')
    expect(e.store.seq()).toBe(seq)
    const note = '内容已改好，请按约定交结果'
    const gave = await handoff(e, id, { mode: 'reassign', to: 'helper', seen_claim_id: mine, note })
    expect(gave.status).toBe(200)
    const helperClaim = gave.body.data.claim.claim_id
    // 助手的任务说明里能看到留言。
    const brief = await claim(e, 1, id)
    expect([brief.body.data.claimed, brief.body.data.claim.claim_id]).toEqual([false, helperClaim])
    expect(brief.body.data.brief.pinned.last_handoff_note.text).toBe(note)
    const s = await submit(e, 1, id, helperClaim)
    const accepted = await e.post(`/v1/tasks/${id}/accept`, { submission_id: s })
    expect(accepted.status).toBe(200)
    const shown = await e.show(id)
    expect(shown.delivery.record).toEqual({
      auto_accepted: false,
      handled_by: 'role:helper',
      handled_active: false,
      submitted: expect.objectContaining({
        submission_id: s,
        submitted_by: 'role:helper',
        credential: { id: 'tok_000000000001', role_id: 'helper', kind: 'human', delegate: true },
        on_behalf_of: 'user',
      }),
      signed: { by: 'user', self_confirmed: true },
    })
    const modes = e
      .events(id)
      .filter((ev) => ev.type === 'task.handed_off')
      .map((ev) => (ev.payload as { mode: string }).mode)
    expect(modes).toEqual(['takeover', 'reassign'])
  })
})

describe('失败重试、取消与指派', () => {
  test('角色报失败后本人重试、另一个角色再领：全程不要求停手确认', async () => {
    const e = await setup()
    const { id, claimId } = await botClaimed(e)
    const failed = await report(e, 2, id, {
      claim_id: claimId,
      status: 'failed',
      summary: '做不下去',
      reason: '缺权限',
    })
    expect(failed.status).toBe(200)
    expect((await e.post(`/v1/tasks/${id}/retry`, {})).status).toBe(200)
    expect(e.store.getTask(id)?.status).toBe('queued')
    expect((await claim(e, 3, id)).body.data.claimed).toBe(true)
    // 最近一次领取是 bot2 刚领的：要换手才需要确认；失败的那条不再要求。
    expect((await e.show(id)).delivery.handoff.stop_required).toBe(true)
  })

  test('取消角色持有的任务不要求确认', async () => {
    const e = await setup()
    const { id } = await botClaimed(e)
    const r = await e.post(`/v1/tasks/${id}/cancel`, {})
    expect(r.status).toBe(200)
    expect(e.store.getTask(id)?.status).toBe('cancelled')
  })

  test('指给 bot 的任务转给 bot2：bot2 再领得到已有领取；放回后 bot2 assigned_elsewhere、bot 能领', async () => {
    const e = await setup()
    const task = await e.create({ assignee: 'bot' })
    const r = await handoff(e, task.id, { mode: 'reassign', to: 'bot2', seen_claim_id: null })
    expect(r.status).toBe(200)
    const given = r.body.data.claim.claim_id
    const listed = await e.roleCall(3, 'GET', '/v1/tasks?mine=true')
    expect(listed.text).toContain(task.id)
    const again = await claim(e, 3, task.id)
    expect([again.body.data.claimed, again.body.data.claim.claim_id]).toEqual([false, given])
    expect(
      (await handoff(e, task.id, { mode: 'release', seen_claim_id: given, stop_confirmed: true }))
        .status,
    ).toBe(200)
    expect((await claim(e, 3, task.id)).body.error.code).toBe('assigned_elsewhere')
    expect((await claim(e, 2, task.id)).body.data.claimed).toBe(true)
  })

  test('转给角色按它当时的领取时长起算截止时间，凭据为空、记为使用者指派；角色改了文件之后仍持有', async () => {
    const e = await setup()
    const task = await e.create()
    const t0 = e.clock.peek()
    const r = await handoff(e, task.id, { mode: 'reassign', to: 'bot2', seen_claim_id: null })
    const active = e.store.activeClaim(task.id)
    expect(active?.credential).toBeNull()
    const due = Date.parse(r.body.data.claim.due_at)
    expect(due - t0).toBeGreaterThanOrEqual(ROLES.bot2.file.claim_minutes * 60_000)
    expect(due - t0).toBeLessThan(ROLES.bot2.file.claim_minutes * 60_000 + 10_000)
    writePrincipal(e.home, 'bot2', { ...ROLES.bot2.file, claim_minutes: 120 })
    expect((await report(e, 3, task.id, sheet(active?.claim_id ?? ''))).status).toBe(200)
    expect(WS).toBe(task.workspace)
  })
})
