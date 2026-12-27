import { afterEach, describe, expect, test } from 'bun:test'
import { askedSeq } from './asked-seq.ts'
import { deliveryEnv, type Env, ROLES } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { principalPath, writePrincipal } from './roles-fixtures.ts'

/**
 * 接手、等它来取、旧 bot 照常（add-bot-connect D11、D12；delivery-tasks"换会话接手"、task-ledger"等它来取"、
 * role-visibility"被接手的会话读详情"）。
 */

const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

const SHEET = { status: 'ready', summary: '整理好了', fields: { output: '见共享文档' } }
const QUESTION = {
  status: 'question',
  summary: '标题用哪个',
  question: '标题用哪个？',
  options: [
    { label: 'A', description: '短' },
    { label: 'B', description: '长' },
  ],
  recommended: 'A',
}
const STUCK = { status: 'blocked', summary: '缺资料', missing: '反馈表', tried: '找过' }
const FAILED = { status: 'failed', summary: '做不下去', reason: '缺权限' }

async function setup(o: { max?: number; reactor?: boolean } = {}) {
  const clock = stepClock(Date.parse('2026-12-20T10:00:00.000Z'), 0)
  const e = await deliveryEnv({ roles: true, clock, ...(o.reactor ? { reactor: true } : {}) })
  envs.push(e)
  if (o.max !== undefined) writePrincipal(e.home, 'bot', { ...ROLES.bot.file, max_active: o.max })
  const claim = async (n: number, id: string) => {
    const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
    if (!r.body.ok) throw new Error(r.text)
    return r.body.data.claim.claim_id as string
  }
  const tryClaim = (n: number, id: string) => e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
  const report = (n: number, id: string, claimId: string, body: object) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, { claim_id: claimId, ...body })
  const answer = (id: string) =>
    e.post(`/v1/tasks/${id}/reply`, { block_seq: askedSeq(e.store.taskEvents(id)), text: 'A' })
  const minutes = (n: number) => clock.advance(n * 60_000)
  const awaiting = (id: string) => {
    const last = e.events(id).at(-1)?.payload as { await_pickup?: unknown } | undefined
    return last?.await_pickup
  }
  return { e, clock, claim, tryClaim, report, answer, minutes, awaiting }
}

describe('换会话接手', () => {
  test('旧编号来写四种上报全部 claim_inactive、说明让它停手、账本不变，被拒次数给本人看；新编号交成功', async () => {
    const t = await setup()
    const task = await t.e.create()
    const old = await t.claim(1, task.id)
    t.minutes(10)
    const fresh = await t.claim(4, task.id)
    expect(fresh).not.toBe(old)
    // 截止时间从接手时重算一整份；凭据是第二份。
    const active = t.e.store.activeClaim(task.id)
    expect(Date.parse(active?.due_at ?? '')).toBe(t.clock.peek() + 60 * 60_000)
    expect(active?.credential).toMatchObject({ id: 'tok_000000000004', kind: 'human' })
    const seq = t.e.store.seq()
    for (const body of [SHEET, QUESTION, STUCK, FAILED]) {
      const r = await t.report(1, task.id, old, body)
      expect([r.status, r.body.error.code, r.body.error.details.reason]).toEqual([
        409,
        'claim_inactive',
        'reclaimed',
      ])
      expect(r.body.error.message).toBe(
        '这张任务已由你的另一个会话接手。请停手，不要再改动它的任何产出',
      )
      expect(r.text).not.toContain(fresh)
    }
    expect(t.e.store.seq()).toBe(seq)
    expect((await t.e.show(task.id)).delivery.rejected).toMatchObject([
      { claim_id: old, reason: 'reclaimed', count: 4 },
    ])
    expect((await t.report(4, task.id, fresh, SHEET)).status).toBe(200)
    expect(t.e.store.pendingSubmission(task.id)).toMatchObject({
      credential: { id: 'tok_000000000004' },
      on_behalf_of: 'user',
    })
  })

  /** 角色读得到这张任务的全部读法，返回原文。 */
  async function everyRead(e: Env, n: number, id: string): Promise<Record<string, string>> {
    const get = async (path: string) => {
      const r = await e.roleCall(n, 'GET', path)
      if (r.status !== 200) throw new Error(r.text)
      return r.text
    }
    return {
      说明: await get(`/v1/tasks/${id}`),
      历史: await get(`/v1/tasks/${id}?section=history`),
      合同: await get(`/v1/tasks/${id}?section=contract`),
      清单: await get('/v1/tasks?mine=true'),
      全部: await get('/v1/tasks'),
    }
  }

  test('接手得来的编号只在那次领取的返回里：说明、历史、合同、清单、领下一件都没有，经过提问、交结果、退回、换手也没有；没接手过的照旧写', async () => {
    const t = await setup({ max: 1 })
    const task = await t.e.create({ assignee: 'bot' })
    const old = await t.claim(2, task.id)
    // 没有接手过：旧 bot 从详情里读得到自己的编号。
    const before = await everyRead(t.e, 2, task.id)
    expect(before.说明).toContain(old)
    expect(before.历史).toContain(old)
    const secret: string[] = []
    const clean = async (step: string) => {
      const texts: Record<string, string> = {
        ...(await everyRead(t.e, 2, task.id)),
        领下一件: (await t.e.roleCall(2, 'POST', '/v1/tasks/claim-next')).text,
      }
      for (const [what, text] of Object.entries(texts)) {
        for (const id of secret)
          expect([step, what, text.includes(id)]).toEqual([step, what, false])
      }
      return texts
    }
    const got = await t.tryClaim(2, task.id)
    secret.push(got.body.data.claim.claim_id)
    // 那次领取的返回里恰好出现一次：说明里不再重复。
    expect(got.text.split(secret[0] as string)).toHaveLength(2)
    const texts = await clean('接手后')
    const brief = JSON.parse(texts.说明 as string).data
    expect(brief.claim).toMatchObject({ claimant: 'role:bot', mine: true })
    expect('claim_id' in brief.claim).toBe(false)
    const history = JSON.parse(texts.历史 as string).data.items.map(
      (i: { event?: { type: string } }) => i.event?.type,
    )
    expect(history).toContain('task.reclaimed')
    await t.report(2, task.id, secret[0] as string, QUESTION)
    await clean('提问后')
    await t.answer(task.id)
    // 领下一件把它给了出来：这一次的编号从此也只在那次返回里。
    const next = await t.e.roleCall(2, 'POST', '/v1/tasks/claim-next')
    secret.push(next.body.data.claim.claim_id)
    await clean('取走后')
    const sub = await t.report(2, task.id, secret[1] as string, SHEET)
    await clean('交结果后')
    await t.e.post(`/v1/tasks/${task.id}/return`, {
      submission_id: sub.body.data.submission.submission_id,
      reason: '再改改',
    })
    const third = await t.claim(2, task.id)
    secret.push(third)
    await clean('退回再取后')
    const moved = await t.e.post(`/v1/tasks/${task.id}/handoff`, {
      mode: 'reassign',
      to: 'bot',
      seen_claim_id: third,
      stop_confirmed: true,
    })
    expect(moved.status).toBe(200)
    secret.push(await t.claim(2, task.id))
    await clean('换手再取后')
    // 到期也写了那条领取的编号。
    t.minutes(61)
    expect((await t.report(2, task.id, secret[3] as string, SHEET)).body.error.code).toBe(
      'claim_inactive',
    )
    expect(t.e.types(task.id).at(-1)).toBe('task.claim_expired')
    await clean('到期后')
    // 本人照旧看得到全部编号。
    const mine = JSON.stringify(await t.e.show(task.id))
    expect(secret.every((id) => mine.includes(id))).toBe(true)
  })

  test('别的角色来领是 already_claimed；提问没回答、结果在等签收时再领是 awaiting_owner，账本不变', async () => {
    const t = await setup()
    const asked = await t.e.create()
    const c1 = await t.claim(2, asked.id)
    expect((await t.tryClaim(3, asked.id)).body.error.code).toBe('already_claimed')
    await t.report(2, asked.id, c1, QUESTION)
    const handed = await t.e.create()
    const c2 = await t.claim(2, handed.id)
    await t.report(2, handed.id, c2, SHEET)
    const seq = t.e.store.seq()
    for (const [id, claimId] of [
      [asked.id, c1],
      [handed.id, c2],
    ] as const) {
      const r = await t.tryClaim(2, id)
      expect([r.status, r.body.error.code, r.body.error.message]).toEqual([
        409,
        'awaiting_owner',
        '还在等使用者，有结果后再来领',
      ])
      expect(t.e.store.activeClaim(id)?.claim_id).toBe(claimId)
    }
    expect(t.e.store.seq()).toBe(seq)
  })

  test('报了卡住之后带编号接着做：同一次写入恢复再换编号，任务回到进行中，卡住的条目关闭', async () => {
    const t = await setup({ reactor: true })
    const task = await t.e.create()
    await t.report(2, task.id, await t.claim(2, task.id), STUCK)
    await t.e.reactor?.idle()
    expect(t.e.store.listInboxItems({ task_id: task.id, state: 'open' })).toHaveLength(1)
    await t.claim(2, task.id)
    await t.e.reactor?.idle()
    expect(
      t.e
        .types(task.id)
        .filter((x) => x.startsWith('task.'))
        .slice(-2),
    ).toEqual(['task.unblocked', 'task.reclaimed'])
    expect(t.e.store.getTask(task.id)?.status).toBe('running')
    expect(t.e.store.listInboxItems({ task_id: task.id, state: 'open' })).toEqual([])
  })

  test('到了截止时刻才来接手：先写到期，再回 claim_inactive；没有接手事件', async () => {
    const t = await setup()
    const task = await t.e.create()
    await t.claim(2, task.id)
    t.minutes(60)
    expect((await t.tryClaim(2, task.id)).body.error).toMatchObject({
      code: 'claim_inactive',
      details: { reason: 'expired' },
    })
    expect(t.e.types(task.id)).toEqual(['task.created', 'task.claimed', 'task.claim_expired'])
  })
})

describe('等它来取', () => {
  test('回答、退回、转给它：中枢写明等谁、等多久（收通知的取 pickup_minutes，自己来的取领取时长）；请求里夹带就拒绝', async () => {
    const t = await setup()
    writePrincipal(t.e.home, 'bot2', {
      ...ROLES.bot2.file,
      wake: { url: 'https://bot.example/hook', pickup_minutes: 15 },
    })
    for (const [n, role, wait] of [
      [2, 'bot', 60],
      [3, 'bot2', 15],
    ] as const) {
      const expected = { role, minutes: wait }
      const task = await t.e.create()
      const c = await t.claim(n, task.id)
      await t.report(n, task.id, c, QUESTION)
      const smuggled = await t.e.post(`/v1/tasks/${task.id}/reply`, {
        block_seq: askedSeq(t.e.store.taskEvents(task.id)),
        text: 'A',
        await_pickup: { role, minutes: 1 },
      })
      expect(smuggled.status).toBe(400)
      expect((await t.answer(task.id)).status).toBe(200)
      expect(t.awaiting(task.id)).toEqual(expected)
      const sub = await t.report(n, task.id, c, SHEET)
      const back = { submission_id: sub.body.data.submission.submission_id, reason: '再改改' }
      const url = `/v1/tasks/${task.id}/return`
      expect((await t.e.post(url, { ...back, await_pickup: expected })).status).toBe(400)
      expect((await t.e.post(url, back)).status).toBe(200)
      expect(t.awaiting(task.id)).toEqual(expected)
      const move = { mode: 'reassign', to: role, seen_claim_id: c, stop_confirmed: true }
      const handoff = `/v1/tasks/${task.id}/handoff`
      expect((await t.e.post(handoff, { ...move, await_pickup: expected })).status).toBe(400)
      expect((await t.e.post(handoff, move)).status).toBe(200)
      expect(t.awaiting(task.id)).toEqual(expected)
    }
  })

  test('本人自己领着的、接管和放回的不写；角色文件读不出时不写，照旧当场恢复计时', async () => {
    const t = await setup()
    const mine = await t.e.create()
    await t.e.report(mine.id, { claim_id: await t.e.claim(mine.id), ...QUESTION })
    await t.answer(mine.id)
    expect(t.awaiting(mine.id)).toBeUndefined()
    const task = await t.e.create()
    const c = await t.claim(2, task.id)
    await t.report(2, task.id, c, QUESTION)
    await Bun.write(principalPath(t.e.home, 'bot'), 'name: [')
    await t.answer(task.id)
    expect(t.awaiting(task.id)).toBeUndefined()
    expect(t.e.store.activeClaim(task.id)?.paused_at).toBeNull()
    writePrincipal(t.e.home, 'bot', ROLES.bot.file)
    const took = await t.e.post(`/v1/tasks/${task.id}/handoff`, {
      mode: 'takeover',
      seen_claim_id: c,
      stop_confirmed: true,
    })
    expect(took.status).toBe(200)
    expect(t.awaiting(task.id)).toBeUndefined()
  })

  test('等它来取时不计时、不占名额；旧编号四种上报都一次成功，编号不变，不查名额', async () => {
    const t = await setup({ max: 1 })
    for (const body of [SHEET, QUESTION, STUCK, FAILED]) {
      const task = await t.e.create({ assignee: 'bot' })
      const c = await t.claim(2, task.id)
      t.minutes(20)
      await t.report(2, task.id, c, QUESTION)
      t.minutes(300)
      await t.answer(task.id)
      // 名额被另一张占满。
      const other = await t.e.create()
      const held = await t.claim(2, other.id)
      t.minutes(300)
      const again = body === QUESTION ? { ...QUESTION, summary: '再问一个' } : body
      const r = await t.report(2, task.id, c, again)
      expect([body.status, r.status]).toEqual([body.status, 200])
      expect(t.e.store.taskClaims(task.id).map((x) => x.claim_id)).toEqual([c])
      // 只扣干活的 20 分钟：等人、等来取都顺延。
      const claim = t.e.store.taskClaims(task.id)[0]
      expect(Date.parse(claim?.due_at ?? '') - t.clock.peek()).toBe(40 * 60_000)
      await t.e.post(`/v1/tasks/${other.id}/cancel`, {})
      expect(held).toMatch(/^c-/)
    }
  })
})

/**
 * 现在真实在用的旧 bot：先看清单、带编号领、不带重发号；提问后读详情看到回答，不重新领取，用原编号交。
 */
describe('旧 bot 照常', () => {
  for (const crowded of [false, true]) {
    test(`看清单 → 带编号领 → 提问 → 看到回答 → 用原编号交，全程一次成功、编号不变（${crowded ? '期间另一张占满名额' : '名额空着'}）`, async () => {
      const t = await setup({ max: 1 })
      const task = await t.e.create({ assignee: 'bot', owner_sign_off: false })
      const list = await t.e.roleCall(2, 'GET', '/v1/tasks?mine=true')
      expect(list.body.data.tasks.map((x: { id: string }) => x.id)).toEqual([task.id])
      const c = await t.claim(2, task.id)
      expect((await t.report(2, task.id, c, QUESTION)).body.data).toEqual({
        seq: askedSeq(t.e.store.taskEvents(task.id)),
      })
      let other: string | null = null
      if (crowded) {
        other = (await t.e.create()).id
        await t.claim(2, other)
      }
      t.minutes(5)
      await t.answer(task.id)
      const seen = await t.e.roleCall(2, 'GET', `/v1/tasks/${task.id}`)
      expect(seen.body.data.status).toBe('running')
      expect(seen.body.data.claim.claim_id).toBe(c)
      expect(seen.text).toContain('A')
      t.minutes(40)
      const r = await t.report(2, task.id, c, SHEET)
      expect([r.status, r.body.data.submission.claim_id, r.body.data.submission.status]).toEqual([
        200,
        c,
        'done',
      ])
      expect(t.e.types(task.id)).not.toContain('task.reclaimed')
      expect(t.e.types(task.id)).not.toContain('task.claim_expired')
      if (other !== null) expect(t.e.store.getTask(other)?.status).toBe('running')
    })
  }
})
