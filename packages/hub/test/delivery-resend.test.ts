import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import { createTrialService } from '../src/principals/trial.ts'
import { askedSeq } from './asked-seq.ts'
import { deliveryEnv, type Env, OTHER_WS, ROLES } from './delivery-fixtures.ts'
import { must, stepClock } from './ledger-helpers.ts'
import { principalPath, writePrincipal } from './roles-fixtures.ts'

/**
 * 重发号（add-bot-connect D14；delivery-tasks"上报可以带重发号"）：四种上报同号同内容只记一次、返回原结果，
 * 换了内容或状态是冲突；键不能绕过可见、资格、领取、到期、结束原因这些判断。
 */

const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

const KEY = 'send-1'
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

async function setup() {
  const clock = stepClock(Date.parse('2026-12-20T10:00:00.000Z'), 0)
  const e = await deliveryEnv({ roles: true, clock, reactor: true })
  envs.push(e)
  const claim = async (id: string) => {
    const r = await e.roleCall(2, 'POST', `/v1/tasks/${id}/claim`, {})
    if (!r.body.ok) throw new Error(r.text)
    return r.body.data.claim.claim_id as string
  }
  const send = (id: string, claimId: string, body: object, key: string | null = KEY) =>
    e.roleCall(2, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: claimId,
      ...body,
      ...(key === null ? {} : { idempotency_key: key }),
    })
  const claimed = async () => {
    const id = (await e.create()).id
    return { id, claimId: await claim(id) }
  }
  const answer = (id: string) =>
    e.post(`/v1/tasks/${id}/reply`, { block_seq: askedSeq(e.store.taskEvents(id)), text: 'A' })
  return { e, clock, claim, send, claimed, answer }
}

describe('同一个重发号', () => {
  for (const body of [SHEET, QUESTION, STUCK, FAILED]) {
    test(`${body.status} 原样发 100 次：账本只记一次，每次返回同一个结果，重发的标明`, async () => {
      const t = await setup()
      const { id, claimId } = await t.claimed()
      const first = await t.send(id, claimId, body)
      expect(first.status).toBe(200)
      const seq = t.e.store.seq()
      const seen = new Set<string>()
      for (let i = 1; i < 100; i++) seen.add((await t.send(id, claimId, body)).text)
      expect(t.e.store.seq()).toBe(seq)
      expect(seen.size).toBe(1)
      const again = JSON.parse([...seen][0] as string).data
      if (body === SHEET) {
        expect(again.submission).toMatchObject({
          submission_id: first.body.data.submission.submission_id,
          duplicate: true,
        })
      } else {
        expect(first.body.data).toEqual({ seq: expect.any(Number) })
        expect(again).toEqual({ seq: first.body.data.seq, duplicate: true })
      }
    })
  }

  test('换了内容或换了状态都是 submission_conflict，不写账本；换一个新号就照常', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimed()
    expect((await t.send(id, claimId, QUESTION)).status).toBe(200)
    await t.answer(id)
    const seq = t.e.store.seq()
    for (const body of [{ ...QUESTION, summary: '换了' }, STUCK, FAILED, SHEET]) {
      const r = await t.send(id, claimId, body)
      expect([r.status, r.body.error.code]).toEqual([409, 'submission_conflict'])
    }
    expect(t.e.store.seq()).toBe(seq)
    const sheet = await t.send(id, claimId, SHEET, 'send-2')
    expect(sheet.status).toBe(200)
    // 交结果用过的号，别的状态也不能再用。
    expect((await t.send(id, claimId, STUCK, 'send-2')).body.error).toMatchObject({
      code: 'submission_conflict',
      details: { submission_id: sheet.body.data.submission.submission_id },
    })
  })

  test('提问已被回答之后才重发：返回原来那次，任务仍在进行，没有新的提问和条目', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimed()
    const first = await t.send(id, claimId, QUESTION)
    await t.answer(id)
    await t.e.reactor?.idle()
    const seq = t.e.store.seq()
    const late = await t.send(id, claimId, QUESTION)
    expect(late.body.data).toEqual({ seq: first.body.data.seq, duplicate: true })
    await t.e.reactor?.idle()
    expect([t.e.store.seq(), t.e.store.getTask(id)?.status]).toEqual([seq, 'running'])
    expect(t.e.store.listInboxItems({ task_id: id, state: 'open' })).toEqual([])
  })

  test('报失败结束之后只放行那个号、同样的内容；别的一律 claim_inactive', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimed()
    const first = await t.send(id, claimId, FAILED)
    expect((await t.send(id, claimId, FAILED)).body.data.seq).toBe(first.body.data.seq)
    for (const [body, key] of [
      [{ ...FAILED, reason: '换了' }, KEY],
      [SHEET, KEY],
      [FAILED, 'send-2'],
      [FAILED, null],
    ] as const) {
      const r = await t.send(id, claimId, body, key)
      expect(r.body.error).toMatchObject({ code: 'claim_inactive', details: { reason: 'failed' } })
    }
  })

  test('不带号的照旧：和当前这次卡住内容相同不重复记，没有"重发"的标记', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimed()
    const first = await t.send(id, claimId, STUCK, null)
    const again = await t.send(id, claimId, STUCK, null)
    expect(again.body.data).toEqual({ seq: first.body.data.seq })
    expect(t.e.types(id).filter((x) => x === 'task.blocked')).toHaveLength(1)
  })

  test('号和内容摘要角色读不到', async () => {
    const t = await setup()
    const { id, claimId } = await t.claimed()
    await t.send(id, claimId, QUESTION)
    const stored = t.e.events(id).find((x) => x.type === 'task.blocked')?.payload as {
      report: { key: string; digest: string }
    }
    expect(stored.report.key).toMatch(/^k:/)
    for (const query of ['', '?section=history']) {
      const { text } = await t.e.roleCall(2, 'GET', `/v1/tasks/${id}${query}`)
      for (const hidden of [stored.report.key, stored.report.digest, KEY]) {
        expect(text.includes(hidden)).toBe(false)
      }
    }
  })
})

describe('键不能绕过前面的判断', () => {
  /** 带键提问，再出一件事，用原键原样重发：账本不变，也看不出原来的序号。 */
  async function resendAfter(what: (t: Awaited<ReturnType<typeof setup>>, id: string) => unknown) {
    const t = await setup()
    const { id, claimId } = await t.claimed()
    const first = await t.send(id, claimId, QUESTION)
    await what(t, id)
    const before = t.e.store.seq()
    const r = await t.send(id, claimId, QUESTION)
    expect(t.e.store.seq()).toBe(before)
    expect(r.body.ok).toBe(false)
    expect(r.text).not.toContain(`"seq":${first.body.data.seq}`)
    return r.body.error
  }

  test('被接手：claim_inactive，原因是被接手', async () => {
    const error = await resendAfter(async (t, id) => {
      await t.answer(id)
      await t.claim(id)
    })
    expect(error).toMatchObject({ code: 'claim_inactive', details: { reason: 'reclaimed' } })
  })

  test('失去这个项目：与任务不存在相同', async () => {
    const error = await resendAfter((t) =>
      writePrincipal(t.e.home, 'bot', { ...ROLES.bot.file, workspaces: [OTHER_WS] }),
    )
    expect(error.code).toBe('not_found')
  })

  test('到期：claim_inactive，原因是到期', async () => {
    const error = await resendAfter(async (t, id) => {
      // 角色文件读不出时照旧当场恢复计时，这条领取才会到期。
      rmSync(principalPath(t.e.home, 'bot'))
      await t.answer(id)
      writePrincipal(t.e.home, 'bot', ROLES.bot.file)
      t.clock.advance(61 * 60_000)
      expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(1)
    })
    expect(error).toMatchObject({ code: 'claim_inactive', details: { reason: 'expired' } })
  })

  test('试单已经结束：与任务不存在相同', async () => {
    const t = await setup()
    const tokens = t.e.tokens
    if (!tokens) throw new Error('没有凭据登记表')
    const trials = createTrialService({ home: t.e.home, tokens, ledger: t.e.store, now: t.clock })
    const run = must(await trials.start('bot'))
    const claimId = await t.claim(run.main_task_id)
    expect((await t.send(run.main_task_id, claimId, QUESTION)).status).toBe(200)
    expect((await t.send(run.main_task_id, claimId, QUESTION)).body.data.duplicate).toBe(true)
    must(await trials.start('bot'))
    const before = t.e.store.seq()
    const r = await t.send(run.main_task_id, claimId, QUESTION)
    expect([r.status, r.body.error.code]).toEqual([404, 'not_found'])
    expect(t.e.store.seq()).toBe(before)
  })
})

describe('领取结束后用以前交过的键再交', () => {
  type Setup = Awaited<ReturnType<typeof setup>>
  const ends: Record<string, (t: Setup, id: string, claimId: string) => unknown> = {
    failed: (t, id, claimId) => t.send(id, claimId, FAILED, null),
    cancelled: (t, id) => t.e.post(`/v1/tasks/${id}/cancel`, {}),
    handed_off: (t, id, claimId) =>
      t.e.post(`/v1/tasks/${id}/handoff`, {
        mode: 'reassign',
        to: 'bot2',
        seen_claim_id: claimId,
        stop_confirmed: true,
      }),
    expired: async (t, id, claimId) => {
      // 交结果时先恢复计时，再让它到期。
      await t.send(id, claimId, STUCK, null)
      await t.e.post(`/v1/tasks/${id}/reply`, {
        block_seq: askedSeq(t.e.store.taskEvents(id)),
        text: '给你',
      })
      await t.send(id, claimId, SHEET, 'send-2')
      const submitted = (await t.e.show(id)).delivery.submissions.at(-1)?.submission_id
      rmSync(principalPath(t.e.home, 'bot'))
      await t.e.post(`/v1/tasks/${id}/return`, { submission_id: submitted, reason: '再改改' })
      writePrincipal(t.e.home, 'bot', ROLES.bot.file)
      t.clock.advance(61 * 60_000)
      sweepExpiredClaims(t.e.store, t.clock)
    },
    reclaimed: (t, id) => t.claim(id),
  }
  for (const [reason, end] of Object.entries(ends)) {
    test(`${reason}：claim_inactive，原因照实写，不写事件，不透露以前交过什么`, async () => {
      const t = await setup()
      const { id, claimId } = await t.claimed()
      const first = await t.send(id, claimId, SHEET)
      const submissionId = first.body.data.submission.submission_id
      const back = { submission_id: submissionId, reason: '再改改' }
      expect((await t.e.post(`/v1/tasks/${id}/return`, back)).status).toBe(200)
      await end(t, id, claimId)
      const before = t.e.store.seq()
      const r = await t.send(id, claimId, SHEET)
      expect(r.body.error).toMatchObject({ code: 'claim_inactive', details: { reason } })
      expect(r.text).not.toContain(submissionId)
      expect(t.e.store.seq()).toBe(before)
    })
  }
})
