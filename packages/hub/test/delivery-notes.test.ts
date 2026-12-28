import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  BRIEF_NOTES_HOW,
  BRIEF_READ_FIRST_BYTES,
  briefExtraLeft,
  codePoints,
  leastBriefApproval,
  NOTES_UNREAD_CHARS_MAX,
  NOTES_UNREAD_MAX,
} from '@raindown/core'
import { noteFits } from '../src/delivery/notes.ts'
import { talkRoom, talkTask } from '../src/ledger/brief-room.ts'
import type { ResponseJson } from './delivery-fixtures.ts'
import { AA2, PAY, PUBLISH, type TalkEnv, talkEnv } from './talk-fixtures.ts'

/** 给在做的任务补一句（add-conversation 5.2b、5.3，design D13；delivery-tasks 规格）。 */

let t: TalkEnv
const cleanups: (() => unknown)[] = []
beforeEach(async () => {
  t = await talkEnv()
  cleanups.push(t.cleanup)
})
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})
const code = (r: { body: ResponseJson }) => (r.body.ok ? 'ok' : (r.body.error.code as string))
async function silent<T>(run: () => Promise<T>): Promise<T> {
  // 先等提醒写完：它是另外写进账本的。
  await t.e.reactor?.idle()
  const before = t.e.store.seq()
  const r = await run()
  expect(t.e.store.seq()).toBe(before)
  return r
}
/** 直接调服务，看得到拒绝的明细。 */
const add = (id: string, text: string, key = t.fresh()) => t.notes.add(id, { text, key })
const added = async (id: string, text: string) => t.e.must(await add(id, text)).note_id
async function refusal(id: string, text = '再补一句') {
  const r = await silent(() => add(id, text))
  if (r.ok) throw new Error('应当不收')
  return r.error
}

describe('交之前要看过', () => {
  test('不知道就交、原样再交都退回那句话，任务仍在做；带上编号才收', async () => {
    const r = await t.running()
    expect((await t.note(r.id, '只看台湾')).status).toBe(303)
    for (let i = 0; i < 2; i++) {
      const no = await silent(() => t.submit(r.id, r.claim, { idempotency_key: 'same' }))
      expect([no.status, code(no), t.status(r.id)]).toEqual([409, 'notes_unread', 'running'])
      expect(no.body.error.details.notes).toEqual(['只看台湾'])
    }
    const seen_note = t.talk(r.id).notes[0]?.note_id as string
    const done = await t.submit(r.id, r.claim, { seen_note, idempotency_key: 'same' })
    expect([done.status, t.status(r.id)]).toEqual([200, 'done'])
    const sent = t.e.store.latestTaskEvent(r.id, 'task.submitted')?.payload
    expect(sent).toMatchObject({ seen_note })
    t.rebuilt()
  })

  test('带着编号时又补一句：再退一次，给后面那句；带别的编号是 400', async () => {
    const r = await t.running()
    const first = await added(r.id, '只看台湾')
    await added(r.id, '再加上香港')
    const no = await silent(() => t.submit(r.id, r.claim, { seen_note: first }))
    expect(code(no)).toBe('notes_unread')
    expect(no.body.error.details.notes.at(-1)).toBe('再加上香港')
    const seen_note = no.body.error.details.seen_note
    expect((await t.submit(r.id, r.claim, { seen_note })).status).toBe(200)
    const s = await t.running()
    const bad = await silent(() => t.submit(s.id, s.claim, { seen_note: `n-${'0'.repeat(16)}` }))
    expect(bad.status).toBe(400)
  })

  test('退回后又补话，没用重发号的原样再交：回原来的回执另附那句；带编号才是新的一次', async () => {
    const r = await t.running({ owner_sign_off: true })
    const body = {
      claim_id: r.claim,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '见共享文档第三节' },
    }
    const first = await t.report(r.id, body)
    const { submission_id } = first.body.data.submission
    await t.e.post(`/v1/tasks/${r.id}/return`, { submission_id, reason: '标题不对' })
    const seen_note = await added(r.id, '只看台湾')
    const again = await silent(() => t.report(r.id, body))
    expect(again.body.data.submission).toMatchObject({ submission_id, duplicate: true })
    expect(again.body.data.notes_unread).toEqual({ notes: ['只看台湾'], seen_note })
    const next = await t.report(r.id, { ...body, seen_note })
    expect(next.body.data.submission.submission_id).not.toBe(submission_id)
  })

  test('同一个重发号改了做过的事：submission_conflict', async () => {
    const r = await t.running({ owner_sign_off: true })
    await t.submit(r.id, r.claim, { idempotency_key: 'k1', did: [PUBLISH] })
    const no = await silent(() =>
      t.submit(r.id, r.claim, { idempotency_key: 'k1', did: [PUBLISH, PAY] }),
    )
    expect(code(no)).toBe('submission_conflict')
  })
})

describe('领取时给没确认过的', () => {
  test('带回编号之前每次领取都给全文；交过、退回以后只给新补的，以前的写条数，历史里翻得到', async () => {
    const r = await t.running({ owner_sign_off: true })
    const batch = '甲'.repeat(1000)
    const first = await added(r.id, batch)
    const given = { unread: [batch], seen_note: first, how: BRIEF_NOTES_HOW }
    expect((await t.claim(r.id)).brief.notes).toEqual(given)
    const again = await t.claim(r.id, AA2)
    expect(again.brief.notes).toEqual(given)
    // 领过几次都不算看过。
    expect(code(await silent(() => t.submit(r.id, again.claim, {}, AA2)))).toBe('notes_unread')
    const sent = await t.submit(r.id, again.claim, { seen_note: first }, AA2)
    const { submission_id } = sent.body.data.submission
    await t.e.post(`/v1/tasks/${r.id}/return`, { submission_id, reason: '标题不对' })
    const second = await added(r.id, '乙'.repeat(1000))
    const last = await t.claim(r.id, AA2)
    expect(last.brief.notes).toEqual({
      unread: ['乙'.repeat(1000)],
      seen_note: second,
      how: BRIEF_NOTES_HOW,
      read: 1,
    })
    const history = await t.e.roleCall(AA2, 'GET', `/v1/tasks/${r.id}?section=history`)
    expect(history.text).toContain('甲'.repeat(200))
    expect((await t.submit(r.id, last.claim, { seen_note: second }, AA2)).status).toBe(200)
    t.rebuilt()
  })
})

describe('收不收', () => {
  test('待领、在做、等回答、等点头都收；同一次提交重复送达只记一条', async () => {
    const queued = await t.e.create({ assignee: 'aa' })
    await added(queued.id, '先看这里')
    expect((await t.claim(queued.id)).brief.notes).toMatchObject({ unread: ['先看这里'] })
    const asked = await t.running()
    await t.report(asked.id, {
      claim_id: asked.claim,
      status: 'question',
      summary: 'x',
      question: '选哪个？',
      options: [
        { label: 'A', description: 'a' },
        { label: 'B', description: 'b' },
      ],
      recommended: 'A',
    })
    await added(asked.id, '选 A 就行')
    expect(t.status(asked.id)).toBe('blocked')
    const waiting = await t.running()
    await t.ask(waiting.id, waiting.claim)
    // 在等的那件不因补话作废，使用者点之前看得到自己补了什么。
    const id = t.e.must(await add(waiting.id, '标题短一点', 'k')).note_id
    expect(t.e.must(await silent(() => add(waiting.id, '标题短一点', 'k'))).note_id).toBe(id)
    expect(t.talk(waiting.id).approvals[0]?.state).toBe('waiting')
    const other = await silent(() => add(waiting.id, '换了内容', 'k'))
    expect(other.ok ? '' : other.error.code).toBe('submission_conflict')
    t.rebuilt()
  })

  test('已经交了、做完了、普通卡住、到期、试一试：不收，写明该怎么办', async () => {
    const sent = await t.running({ owner_sign_off: true })
    await t.submit(sent.id, sent.claim)
    expect((await refusal(sent.id)).message).toContain('退回')
    const page = await silent(() => t.note(sent.id, '再改一下'))
    expect([page.status, page.html.includes('退回并写一句')]).toEqual([409, true])
    const done = await t.running()
    await t.submit(done.id, done.claim)
    expect((await refusal(done.id)).message).toContain('结束')
    const stuck = await t.running()
    await t.report(stuck.id, {
      claim_id: stuck.claim,
      status: 'blocked',
      summary: 'x',
      missing: 'a',
      tried: 'b',
    })
    expect((await refusal(stuck.id)).message).toContain('答复')
    const late = await t.running()
    const expired = t.e.store.append(
      {
        type: 'task.claim_expired',
        task_id: late.id,
        workspace: t.task(late.id).workspace,
        payload: {
          claim_id: late.claim,
          due_at: t.e.store.activeClaim(late.id)?.due_at as string,
        },
      },
      { actor: 'hub', at: Date.parse(t.e.store.activeClaim(late.id)?.due_at as string) + 1000 },
    )
    expect(expired.ok).toBe(true)
    for (const id of [sent.id, done.id, stuck.id, late.id])
      expect((await refusal(id)).code).toBe('note_refused')
  })

  test('空的、带密钥的不收；角色和没登录的补不了', async () => {
    const r = await t.running()
    expect((await refusal(r.id, '  ')).code).toBe('invalid_arguments')
    const secret = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('')
    expect((await refusal(r.id, `用 ${secret}`)).code).toBe('secret_detected')
    const path = `/ui/tasks/${r.id}/notes`
    const fields = { _text: 'x', _key: 'k' }
    for (const o of [{ cookie: null }, { origin: null }])
      expect(
        (await silent(() => t.w.post(path, fields, { handmade: true, ...o }))).status,
      ).not.toBe(303)
  })

  test('最多 10 条、合计 2000 字：正好收，多一个不收并写还能写多少；取走也不能再补', async () => {
    const r = await t.running()
    for (let i = 0; i < NOTES_UNREAD_MAX; i++) await added(r.id, `第 ${i} 条`)
    await t.claim(r.id)
    const full = await refusal(r.id)
    expect(full.message).toBe('补的话太多了，等它交上来再补，或停掉另派一张')
    expect(full.details).toEqual({ chars_left: 0 })
    const s = await t.running()
    await added(s.id, 'a'.repeat(NOTES_UNREAD_CHARS_MAX - 10))
    expect((await refusal(s.id, 'b'.repeat(11))).details).toEqual({ chars_left: 10 })
    await added(s.id, 'b'.repeat(10))
  })
})

describe('放不放得进任务说明', () => {
  /** 目标写到只剩 `left` 字节：再补话时字节先到。 */
  async function tight() {
    // 四字节的字，写满目标的上限附近。
    const r = await t.running({ goal: '𠮷'.repeat(900) })
    return r
  }
  const bytesOf = (e: { details?: unknown }) => (e.details as { bytes_left: number }).bytes_left

  test('正好收，多一个字节不收；写明的字节数就是编码后能占的', async () => {
    const r = await tight()
    const error = await refusal(r.id, '𠮷'.repeat(1900))
    expect(error.message).toContain('放不下')
    const left = bytesOf(error)
    expect(left).toBeGreaterThan(0)
    const events = t.e.store.taskEvents(r.id)
    const exact = `${'𠮷'.repeat(Math.floor(left / 4))}${'a'.repeat(left % 4)}`
    expect(Buffer.byteLength(exact)).toBe(left)
    expect(noteFits(t.task(r.id), events, exact).ok).toBe(true)
    const over = noteFits(t.task(r.id), events, `${exact}a`)
    expect(over.ok ? null : over.error.details).toEqual({ bytes_left: left })
    await added(r.id, exact)
    // 补满之后还问得了一件写到最长的点头，领取时都放得下。
    const longest = { action: 'pay', target: '𠮷'.repeat(100), detail: '𠮷'.repeat(500) } as const
    const claim = await t.claim(r.id)
    const asked = await t.ask(r.id, claim.claim, longest)
    expect(asked.status).toBe(200)
    const next = await t.claim(r.id, AA2)
    expect(Buffer.byteLength(JSON.stringify(next.brief))).toBeLessThanOrEqual(8192)
    expect(next.brief.approval.items).toMatchObject([{ target: longest.target, state: 'waiting' }])
  })

  test('目标写满、五件对象都写到编码后最长、附满话：件件问得了，说明仍放得下', async () => {
    const r = await t.running({ goal: '目'.repeat(4000) })
    // 编码后每个字 6 字节，是最占地方的写法。
    const long = { action: 'pay', target: '\u0001'.repeat(100), detail: '细'.repeat(500) } as const
    let { claim, brief } = r
    for (let i = 0; i < 5; i++)
      ({ claim, brief } = await t.agree(r.id, claim, long, 'agreed', '好'.repeat(2000)))
    expect(brief.approval.items).toHaveLength(5)
    expect(brief.approval.items).toMatchObject(Array(5).fill({ target: long.target }))
    expect(Buffer.byteLength(JSON.stringify(brief))).toBeLessThanOrEqual(8192)
    // 第 6 件是件数满了，不是放不下。
    expect((await t.ask(r.id, claim, PAY)).body.error.message).toContain('已经有 5 件')
  })

  test('试排就是 briefExtraLeft 减去那句话的预留，以前的点头按最多几件留；只读的不留', async () => {
    const r = await t.running()
    const task = talkTask(t.e.store.taskEvents(r.id))
    const contract = { goal: task.goal, ...(task.context ? { context: task.context } : {}) }
    const base = { id: task.id, workspace: task.workspace, contract }
    expect(talkRoom({ ...task, readonly: false }, [], [])).toBe(
      briefExtraLeft(
        { ...base, readonly: false },
        { approval: { ...leastBriefApproval([]), more: 999_999_999 } },
      ) - BRIEF_READ_FIRST_BYTES,
    )
    expect(talkRoom({ ...task, readonly: true }, [], [])).toBe(
      briefExtraLeft({ ...base, readonly: true }, {}) - BRIEF_READ_FIRST_BYTES,
    )
    expect(codePoints('𠮷')).toBe(1)
  })
})

test('不带这两样时：领取的说明、回执、写进账本的提交和没接上时逐字节相同', async () => {
  const plain = await talkEnv({ plain: true })
  cleanups.push(plain.cleanup)
  /** 编号和时间每次都不同，换成次序。 */
  const same = (text: string) => {
    const ids = new Map<string, string>()
    return text
      .replace(/\b[a-z]{1,3}-[0-9a-f]{12,64}\b|\bt-[0-9a-z-]+/g, (id) => {
        ids.set(id, ids.get(id) ?? `#${ids.size}`)
        return ids.get(id) as string
      })
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T')
  }
  const run = async (env: TalkEnv) => {
    const out: string[] = []
    for (const owner_sign_off of [false, true]) {
      const r = await env.running({ owner_sign_off, context: ['brain/a.md'] })
      const sent = await env.submit(r.id, r.claim, { idempotency_key: 'k' })
      out.push(same(r.text), same(sent.text))
      const event = env.e.store.latestTaskEvent(r.id, 'task.submitted')
      if (event?.type !== 'task.submitted') throw new Error('没有交上来')
      out.push(event.payload.digest, Object.keys(event.payload).join())
    }
    return out
  }
  const [a, b] = [await run(t), await run(plain)]
  expect(a).toEqual(b)
  expect(a.join()).not.toMatch(/"(approval|notes|did|seen_note|notes_unread)"/)
})
