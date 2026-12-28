import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { APPROVAL_DETAIL_MAX, APPROVAL_TARGET_MAX } from '@raindown/core'
import { submitProblem } from '../src/ledger/approvals.ts'
import { talkRoom, talkTask } from '../src/ledger/brief-room.ts'
import { REGISTERED, type ResponseJson } from './delivery-fixtures.ts'
import { startTarget } from './probe-target.ts'
import { AA, AA2, BB, PAY, PUBLISH, probed, type TalkEnv, talkEnv } from './talk-fixtures.ts'

/**
 * 点头和补话守不守得住（add-conversation design D11–D13）：看着原因才签得了、断开以后旧的同意用不了、补话
 * 带回编号才算看过、断开不碰别的提醒、写进去的就是他说的。
 */

let t: TalkEnv
const cleanups: (() => unknown)[] = []
const start = async (o?: Parameters<typeof talkEnv>[0]) => {
  t = await talkEnv(o)
  cleanups.push(t.cleanup)
}
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})
const code = (r: { body: ResponseJson }) => (r.body.ok ? 'ok' : (r.body.error.code as string))
async function silent<T>(run: () => Promise<T>): Promise<T> {
  await t.e.reactor?.idle()
  const before = t.e.store.seq()
  const r = await run()
  expect(t.e.store.seq()).toBe(before)
  return r
}
const states = (id: string) =>
  t.talk(id).approvals.map((a) => (a.state === 'void' ? `void:${a.why}` : a.state))
const whys = (id: string) =>
  t.talk(id).concerns.map((c) => (c.why === 'void' ? `void:${c.void}` : c.why))
const lastSheet = (id: string) => t.e.store.taskSubmissions(id).at(-1)?.submission_id as string

for (const waits of [false, true])
  describe(`要看着原因签的，只有写着原因的网页表单能签：${waits ? '等中枢查完' : '当场'}`, () => {
    beforeEach(async () => {
      await start(waits ? { probe: { timeoutMs: 5000 } } : {})
      if (!waits) return
      const target = await startTarget((_q, res) => res.end('ok'))
      cleanups.push(() => target.close())
      probed(t.e.home, target.url())
    })
    const over = () => (waits ? { deliverable: 'probed' } : {})

    test('接口、命令行不收，写明去哪；请求里自称网页没有用；任务页、看板详情写着原因，能签', async () => {
      for (const page of ['task', 'list']) {
        const r = await t.running(over())
        await t.submit(r.id, r.claim, { did: [PAY] })
        await t.e.evidence?.idle()
        const submission_id = lastSheet(r.id)
        expect([t.status(r.id), whys(r.id)]).toEqual(['verifying', ['unasked']])
        const no = await silent(() => t.e.post(`/v1/tasks/${r.id}/accept`, { submission_id }))
        expect([no.status, code(no)]).toEqual([409, 'use_task_page'])
        expect(no.body.error.message).toContain(`/ui/tasks/${r.id}`)
        const claims = await silent(() =>
          t.e.post(`/v1/tasks/${r.id}/accept`, { submission_id, on_page: true }),
        )
        expect(claims.body.ok).toBe(false)
        // 打开那一页，看得到是哪一件、为什么，再交页面上那张表单。
        const { html } = await t.w.get(
          page === 'task' ? `/ui/tasks/${r.id}` : `/ui/board?layout=list&item=${r.id}`,
        )
        expect(html).toContain('没有事先点头，它就做了')
        expect(html).toContain(PAY.target)
        const signed = await t.w.post(`/ui/tasks/${r.id}/accept`, { _submission: submission_id })
        expect([page, signed.status, t.status(r.id)]).toEqual([page, 303, 'done'])
      }
    })

    test('没有这层原因的旧任务：接口、看板清单照旧能签', async () => {
      for (const list of [false, true]) {
        const r = await t.running({ ...over(), owner_sign_off: true })
        await t.submit(r.id, r.claim)
        await t.e.evidence?.idle()
        const submission_id = lastSheet(r.id)
        const ok = list
          ? (
              await t.w.post(
                `/ui/tasks/${r.id}/accept`,
                { _submission: submission_id, _back: 'list' },
                { handmade: true },
              )
            ).status
          : (await t.e.post(`/v1/tasks/${r.id}/accept`, { submission_id })).status
        expect([ok, t.status(r.id)]).toEqual([list ? 303 : 200, 'done'])
      }
    })
  })

describe('撤了凭据，旧的同意就用不了：关点头那条没写进账本也一样', () => {
  beforeEach(() => start())

  test('写不进去时，同意、重新领、交都不收；恢复后再领再交，要使用者看', async () => {
    const r = await t.running()
    const a = await t.agree(r.id, r.claim, PAY)
    const recover = t.closingFails()
    await t.revoke(AA)
    const did = [{ approval_id: a.approval_id }]
    // 撤销后、补关前的那一刻去交。
    const early = await silent(() => t.submit(r.id, a.claim, { did }, AA2))
    expect([early.status, code(early)]).toEqual([503, 'hub_busy'])
    const claim = await silent(() => t.e.roleCall(AA2, 'POST', `/v1/tasks/${r.id}/claim`, {}))
    expect(claim.status).toBe(503)
    recover()
    const next = await t.claim(r.id, AA2)
    expect(next.brief.approval.items).toMatchObject([{ state: 'void', why: 'disconnected' }])
    await t.submit(r.id, next.claim, { did }, AA2)
    expect([t.status(r.id), whys(r.id)]).toEqual(['verifying', ['void:disconnected']])
    t.rebuilt()
  })

  test('在等的那张：写不进去时点了不算，恢复后也不算', async () => {
    const r = await t.running()
    const { approval_id } = (await t.ask(r.id, r.claim)).body.data
    const recover = t.closingFails()
    await t.revoke(AA)
    expect((await silent(() => t.decide(r.id, approval_id))).status).not.toBe(303)
    recover()
    const late = await t.decide(r.id, approval_id)
    expect(late.html).toContain('已经断开')
    expect(states(r.id)).toEqual(['void:disconnected'])
  })

  test('没点成、没补上时，写着的字还在页面上', async () => {
    const r = await t.running()
    const { approval_id } = (await t.ask(r.id, r.claim)).body.data
    await t.revoke(AA)
    const late = await t.decide(r.id, approval_id, 'agreed', '标题改短一点')
    expect(late.html).toMatch(/data-undelivered[\s\S]*标题改短一点/)
    const long = await t.note(r.id, '长'.repeat(2001))
    expect(long.status).toBe(409)
    expect(long.html).toContain('长'.repeat(2001))
  })

  test('写不进去之后重启：启动时就关掉；之后新问的不受影响', async () => {
    const r = await t.running()
    const a = await t.agree(r.id, r.claim, PAY)
    const recover = t.closingFails()
    await t.revoke(AA)
    recover()
    t.restart()
    expect(states(r.id)).toEqual(['void:disconnected'])
    const next = await t.claim(r.id, AA2)
    const again = await t.ask(r.id, next.claim, PAY, t.fresh(), AA2)
    await t.decide(r.id, again.body.data.approval_id)
    const last = await t.claim(r.id, AA2)
    const did = [{ approval_id: again.body.data.approval_id }]
    expect((await t.submit(r.id, last.claim, { did }, AA2)).status).toBe(200)
    // 新的那次算，旧的那次没写进来也不拦。
    expect([t.status(r.id), states(r.id)]).toEqual(['done', ['void:disconnected', 'used']])
    expect(a.approval_id).not.toBe(again.body.data.approval_id)
  })

  test('没补关之前再看说明、原样重发：都不说还算数', async () => {
    const r = await t.running()
    await t.agree(r.id, r.claim, PAY)
    const recover = t.closingFails()
    await t.revoke(AA)
    const shown = await t.e.roleCall(AA2, 'GET', `/v1/tasks/${r.id}`)
    expect(shown.body.ok).toBe(true)
    expect(shown.text).not.toContain('"agreed"')
    recover()
  })
})

describe('补话只有带回编号才算看过', () => {
  beforeEach(() => start())
  const add = async (id: string, text: string) =>
    t.e.must(await t.notes.add(id, { text, key: t.fresh() })).note_id
  /** 照还剩的字节补满一句。 */
  async function fill(id: string) {
    const no = await t.notes.add(id, { text: '𠮷'.repeat(1900), key: t.fresh() })
    const left = no.ok ? 0 : (no.error.details as { bytes_left: number }).bytes_left
    const text = `${'𠮷'.repeat(Math.floor(left / 4))}${'a'.repeat(left % 4)}`
    await add(id, text)
    return text
  }
  const unread = (r: { body: ResponseJson }) => {
    expect(code(r)).toBe('notes_unread')
    return r.body.error.details as { notes: string[]; seen_note: string }
  }

  test('等点头时刚好补满一句：不同意、同意、换人以后再领，正文都在', async () => {
    for (const how of ['declined', 'agreed', 'reassign'] as const) {
      const r = await t.running({ goal: '𠮷'.repeat(900) })
      const { approval_id } = (await t.ask(r.id, r.claim, PAY)).body.data
      const text = await fill(r.id)
      expect(t.talk(r.id).notes[0]?.seen).toBe(false)
      if (how === 'reassign') await t.handoff(r.id, 'reassign', 'bb')
      else await t.decide(r.id, approval_id, how)
      const next = await t.claim(r.id, how === 'reassign' ? BB : AA)
      expect([how, next.brief.notes.unread]).toEqual([how, [text]])
      expect(t.talk(r.id).notes[0]?.seen).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(next.brief))).toBeLessThanOrEqual(8192)
    }
  })

  test('刚好补满，领取写下以后、说明排好之前又来一句：先补的那句仍给全，新的交的时候给', async () => {
    const r = await t.running({ goal: '𠮷'.repeat(900) })
    // 先留出后面那句的地方，合起来刚好满。
    const late = '新的'
    const text = await fillLess(r.id, late)
    let added: Promise<string> | undefined
    t.during.run = () => {
      added = add(r.id, late)
    }
    const next = await t.claim(r.id)
    await added
    expect(next.brief.notes).toMatchObject({ unread: [text], more: 1 })
    expect(Buffer.byteLength(JSON.stringify(next.brief))).toBeLessThanOrEqual(8192)
    const { seen_note } = next.brief.notes
    const no = unread(await silent(() => t.submit(r.id, next.claim, { seen_note })))
    expect(no.notes).toEqual([late])
    expect((await t.submit(r.id, next.claim, { seen_note: no.seen_note })).status).toBe(200)
    t.rebuilt()
  })
  /** 补到再来一句 `late` 就刚好满。 */
  async function fillLess(id: string, late: string) {
    const events = t.e.store.taskEvents(id)
    let [low, high] = [0, 1900]
    const text = (n: number) => `先补的${'𠮷'.repeat(n)}`
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (talkRoom(talkTask(events), [], [text(mid), late]) >= 0) low = mid
      else high = mid - 1
    }
    await add(id, text(low))
    return text(low)
  }

  test('同一个角色两份凭据同一刻领、领取的回复丢了：下一次领取照样给全文，没带编号不收', async () => {
    const r = await t.running()
    const text = `${'甲'.repeat(1100)}只做下午场`
    await add(r.id, text)
    const path = `/v1/tasks/${r.id}/claim`
    const both = await Promise.all([AA, AA2].map((c) => t.e.roleCall(c, 'POST', path, {})))
    const got = both.filter((x) => x.body.ok)
    expect(got.length).toBeGreaterThan(0)
    for (const x of got) expect(x.body.data.brief.notes.unread).toEqual([text])
    // 这次的回复当作没收到。
    await t.claim(r.id, AA2)
    const next = await t.claim(r.id)
    expect(next.brief.notes.unread).toEqual([text])
    for (let i = 0; i < 2; i++)
      expect(unread(await silent(() => t.submit(r.id, next.claim))).notes).toEqual([text])
    const { seen_note } = next.brief.notes
    expect((await t.submit(r.id, next.claim, { seen_note })).status).toBe(200)
  })

  test('好几句一次给不完：换了人从最早的给起，写明还有几条，带回一批给下一批，给完才收', async () => {
    const r = await t.running({ owner_sign_off: true })
    let { claim } = r
    for (const c of 'abcde') {
      const seen_note = await add(r.id, c.repeat(900))
      const sent = await t.submit(r.id, claim, { seen_note })
      const { submission_id } = sent.body.data.submission
      await t.e.post(`/v1/tasks/${r.id}/return`, { submission_id, reason: '再改改' })
      ;({ claim } = await t.claim(r.id))
    }
    await t.handoff(r.id, 'reassign', 'bb')
    expect(t.talk(r.id).notes.some((n) => n.seen)).toBe(false)
    const next = await t.claim(r.id, BB)
    expect(next.brief.notes).toMatchObject({ unread: ['a'.repeat(900), 'b'.repeat(900)], more: 3 })
    expect(t.talk(r.id).notes.every((n) => n.seen)).toBe(true)
    const given: string[] = []
    let { seen_note } = next.brief.notes
    for (;;) {
      const no = await t.submit(r.id, next.claim, { seen_note }, BB)
      if (no.body.ok) break
      const more = unread(no)
      given.push(...more.notes)
      seen_note = more.seen_note
    }
    expect(given).toEqual(['c'.repeat(900), 'd'.repeat(900), 'e'.repeat(900)])
    expect(t.status(r.id)).toBe('verifying')
    t.rebuilt()
  })

  test('换人后补话要分批给：第一件点头照样问得了，同意、再领、分批确认，交得成', async () => {
    const r = await t.running({ owner_sign_off: true })
    let { claim } = r
    const texts = ['甲', '乙', '丙'].map((c) => c.repeat(1100))
    for (const text of texts) {
      const seen_note = await add(r.id, text)
      const sent = await t.submit(r.id, claim, { seen_note })
      const { submission_id } = sent.body.data.submission
      await t.e.post(`/v1/tasks/${r.id}/return`, { submission_id, reason: '再改改' })
      ;({ claim } = await t.claim(r.id))
    }
    await t.handoff(r.id, 'reassign', 'bb')
    const first = await t.claim(r.id, BB)
    expect(first.brief.notes).toMatchObject({ unread: [texts[0]], more: 2 })
    // 对象写到最长也问得了。
    const thing = { ...PAY, target: '\u0001'.repeat(APPROVAL_TARGET_MAX) }
    const asked = await t.ask(r.id, first.claim, thing, t.fresh(), BB)
    expect([asked.status, asked.body.error?.code]).toEqual([200, undefined])
    const { approval_id } = asked.body.data
    expect((await t.decide(r.id, approval_id)).status).toBe(303)
    const next = await t.claim(r.id, BB)
    expect(next.brief.notes).toMatchObject({ unread: [texts[0]], more: 2 })
    expect(next.brief.approval.items).toMatchObject([{ approval_id, state: 'agreed' }])
    expect(Buffer.byteLength(JSON.stringify(next.brief))).toBeLessThanOrEqual(8192)
    const did = [{ approval_id }]
    let { seen_note } = next.brief.notes
    for (const text of texts.slice(1)) {
      const no = unread(await silent(() => t.submit(r.id, next.claim, { did, seen_note }, BB)))
      expect(no.notes).toEqual([text])
      seen_note = no.seen_note
    }
    expect((await t.submit(r.id, next.claim, { did, seen_note }, BB)).status).toBe(200)
    // 点过头的当作亲自看过，直接完成。
    expect(t.status(r.id)).toBe('done')
    t.rebuilt()
  })

  test('编造的、别的任务的编号：给正文，不收；翻历史看得到话，拿不到编号', async () => {
    const other = await t.running()
    const theirs = await add(other.id, '别的任务')
    const r = await t.running()
    const mine = await add(r.id, '只看台湾')
    for (const seen_note of [theirs, `n-${'0'.repeat(16)}`])
      expect(unread(await silent(() => t.submit(r.id, r.claim, { seen_note })))).toEqual({
        notes: ['只看台湾'],
        seen_note: mine,
      })
    const history = await t.e.roleCall(AA, 'GET', `/v1/tasks/${r.id}?section=history`)
    expect(history.text).toContain('只看台湾')
    expect(history.text).not.toContain(mine)
  })

  test('没经过接口、直接写账本的，没确认完也不收', async () => {
    const r = await t.running({ owner_sign_off: true })
    const first = await add(r.id, '只看台湾')
    const sent = await t.submit(r.id, r.claim, { seen_note: first })
    expect(sent.status).toBe(200)
    const e = t.e.store.latestTaskEvent(r.id, 'task.submitted')
    if (e?.type !== 'task.submitted') throw new Error('没有交上来')
    const before = t.e.store.taskEvents(r.id).filter((x) => x.seq < e.seq)
    const { seen_note: _seen, ...rest } = e.payload
    expect(submitProblem(before, { actor: e.actor, payload: rest })).toContain('还没确认')
    expect(submitProblem(before, { actor: e.actor, payload: e.payload })).toBeNull()
  })
})

describe('撤凭据只关点头那一条提醒', () => {
  beforeEach(() => start())
  const open = async (id: string) => {
    await t.e.reactor?.idle()
    return t.e.store.listInboxItems({ task_id: id, state: 'open' }).map((i) => i.reason)
  }

  test('普通提问、领取到期的提醒都还在；在等点头的那条关掉', async () => {
    const asked = await t.running()
    const a = await t.agree(asked.id, asked.claim)
    await t.report(asked.id, {
      claim_id: a.claim,
      status: 'question',
      summary: 'x',
      question: '选哪个？',
      options: [
        { label: 'A', description: 'a' },
        { label: 'B', description: 'b' },
      ],
      recommended: 'A',
    })
    const late = await t.running()
    const b = await t.agree(late.id, late.claim)
    const due_at = t.e.store.activeClaim(late.id)?.due_at as string
    t.e.must(
      t.e.store.append(
        {
          type: 'task.claim_expired',
          task_id: late.id,
          workspace: t.task(late.id).workspace,
          payload: { claim_id: b.claim, due_at },
        },
        { actor: 'hub', at: Date.parse(due_at) + 1000 },
      ),
    )
    const waiting = await t.running()
    await t.ask(waiting.id, waiting.claim)
    const all = async () => [await open(asked.id), await open(late.id), await open(waiting.id)]
    expect(await all()).toEqual([['question'], ['claim_expired'], ['approval']])
    await t.revoke(AA)
    expect(states(asked.id)).toEqual(['void:disconnected'])
    expect(states(late.id)).toEqual(['void:disconnected'])
    expect(await all()).toEqual([['question'], ['claim_expired'], []])
    t.e.reactor?.reconcile()
    expect(await all()).toEqual([['question'], ['claim_expired'], []])
  })
})

describe('写进去的就是他说的', () => {
  beforeEach(() => start())
  const HIGH = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('')
  const places = (secret: string, max: number) => {
    const pad = '付'.repeat(max - secret.length - 2)
    return [`${secret} ${pad}A`, `付 ${secret} ${pad.slice(1)}`, `${pad} ${secret}`]
  }

  test('对象、细节、附的话、补话、交结果时写的：密钥在前、中、后都不收，写明是哪一栏', async () => {
    for (const secret of [REGISTERED, HIGH]) {
      const r = await t.running()
      const refused = async (
        run: () => Promise<{ body: ResponseJson; text: string }>,
        w: string,
      ) => {
        const no = await silent(run)
        expect([code(no), no.body.error?.message]).toEqual([
          'secret_detected',
          expect.stringContaining(w),
        ])
        expect(no.text).not.toContain(secret)
      }
      for (const target of places(secret, APPROVAL_TARGET_MAX)) {
        await refused(() => t.ask(r.id, r.claim, { ...PAY, target }), '对象')
        await refused(() => t.submit(r.id, r.claim, { did: [{ ...PAY, target }] }), '对象')
      }
      for (const detail of places(secret, APPROVAL_DETAIL_MAX))
        await refused(() => t.ask(r.id, r.claim, { ...PAY, detail }), '细节')
      const { approval_id } = (await t.ask(r.id, r.claim, PAY)).body.data
      for (const said of places(secret, 200)) {
        const note = await silent(() => t.decide(r.id, approval_id, 'agreed', said))
        expect([note.status, note.html.includes('附的话')]).toEqual([422, true])
        const more = await silent(() => t.notes.add(r.id, { text: said, key: 'k' }))
        expect(more.ok ? '' : `${more.error.code} ${more.error.message}`).toMatch(
          /secret_detected .*补的话/,
        )
      }
      expect(t.status(r.id)).toBe('blocked')
    }
  })

  test('只是长得有点像的照原样存，一个字不改；原样重发认得出是同一次', async () => {
    const r = await t.running()
    const like = ['token', 'demo-value-123456'].join('=')
    const thing = { ...PUBLISH, target: `${like} 官网`, detail: `构建 ${like} A` }
    const first = await t.ask(r.id, r.claim, thing, 'k1')
    expect((await t.ask(r.id, r.claim, thing, 'k1')).body.data.duplicate).toBe(true)
    const say = () => t.notes.add(r.id, { text: `改成 ${like} A`, key: 'k' })
    const [one, two] = [await say(), await say()]
    expect(two).toEqual(one)
    await t.decide(r.id, first.body.data.approval_id, 'agreed', `用 ${like} A`)
    const [a] = t.talk(r.id).approvals
    expect(a).toMatchObject({ ...thing, note: `用 ${like} A` })
    expect(t.talk(r.id).notes[0]?.text).toBe(`改成 ${like} A`)
  })
})
