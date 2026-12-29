import { afterEach, describe, expect, test } from 'bun:test'
import {
  AA,
  BB,
  type Bench,
  BOOK,
  bookText,
  playbookHub,
  RISK,
  save,
  TERMS,
} from './playbook-fixtures.ts'
import { cleanRoots, writePrincipal } from './roles-fixtures.ts'
import { type Json, WS } from './wake-hub-fixtures.ts'

/** 读到记一笔、交时核对（add-playbook-pages P5），在真实中枢里。 */

const roots: string[] = []
const benches: Bench[] = []
afterEach(async () => {
  for (const b of benches.splice(0)) await b.h.stop()
  cleanRoots(roots)
})
async function start() {
  const b = await playbookHub(roots)
  benches.push(b)
  return b
}
type Reply = { status: number; body: Json }
const failed = (r: Reply) => [r.status, r.body.error?.code]
/** 被退回时列出的每一条：[栏, 问题]。 */
const problems = (r: Reply): string[][] =>
  (r.body.error?.details?.problems ?? []).map((p: Json) => [p.label, p.code])
const readBy = async (b: Bench, task: string) =>
  (await b.reads(task)).map((e) => [e.payload.claim_id, e.payload.id])
const release = (b: Bench, task: string, claim_id: string) =>
  b.user('POST', `/v1/tasks/${task}/handoff`, {
    mode: 'release',
    seen_claim_id: claim_id,
    stop_confirmed: true,
  })

describe('只有当前领取的角色读到才记一笔', () => {
  test('领取前读的、旁人代读的、本人读的、不带编号读的、只读附件的都不算；直接交被退回，写明缺哪一页', async () => {
    const b = await start()
    const task = await b.open()
    await b.readAll(AA, task)
    const { claim_id } = await b.claim(AA, task)
    await b.readAll(BB, task)
    b.must(await b.read(AA, BOOK))
    b.must(await b.read(AA, TERMS))
    expect(await b.reads(task)).toEqual([])
    const refused = await b.submit(AA, task, claim_id)
    expect(problems(refused)).toEqual([
      ['要先读的页', 'missing'],
      ['要先读的页', 'missing'],
    ])
    expect(refused.body.error.message).toContain(BOOK)
    expect(refused.body.error.message).toContain(TERMS)

    // 读到了就记，读几遍都是一条；记的是固定的那一版。
    await b.readAll(AA, task)
    await b.readAll(AA, task)
    const events = await b.reads(task)
    expect(events.map((e) => [e.actor, e.payload.id, e.payload.version])).toEqual([
      ['hub', BOOK, 1],
      ['hub', TERMS, 1],
    ])
  }, 60_000)

  test('同时来的两个请求只记一条', async () => {
    const b = await start()
    const task = await b.open()
    const { claim_id } = await b.claim(AA, task)
    const all = await Promise.all([1, 2, 3, 4].map(() => b.read(AA, TERMS, task)))
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200])
    expect(await readBy(b, task)).toEqual([[claim_id, TERMS]])
  }, 60_000)

  test('退回后领取没换的不用重读；放回后重新领取的要重读', async () => {
    const b = await start()
    const kept = await b.open({ owner_sign_off: true })
    const first = await b.claim(AA, kept)
    await b.readAll(AA, kept)
    const sent = b.must(await b.submit(AA, kept, first.claim_id)).submission.submission_id
    b.must(await b.user('POST', `/v1/tasks/${kept}/return`, { submission_id: sent, reason: '改' }))
    expect(b.must(await b.submit(AA, kept, first.claim_id)).submission.status).toBe('verifying')

    const again = await b.open()
    const old = await b.claim(AA, again)
    await b.readAll(AA, again)
    b.must(await release(b, again, old.claim_id))
    const { claim_id } = await b.claim(AA, again)
    const refused = await b.submit(AA, again, claim_id)
    expect(failed(refused)[1]).toBe('submission_rejected')
    expect(problems(refused).length).toBe(2)
    expect(refused.body.error.message).toContain('这次领取')
    await b.readAll(AA, again)
    expect(b.must(await b.submit(AA, again, claim_id)).submission.status).toBe('done')
  }, 60_000)
})

describe('交结果时核对读过没有', () => {
  test('漏读又漏填：一次返回两条，不写事件、不找使用者；补齐重交当场完成', async () => {
    const b = await start()
    await save(b.home, BOOK, bookText({ gives: [RISK] }))
    const task = await b.open()
    const { claim_id } = await b.claim(AA, task)
    b.must(await b.read(AA, BOOK, task))
    const before = (await b.h.events()).length
    const refused = await b.submit(AA, task, claim_id)
    expect(problems(refused).toSorted()).toEqual([
      ['要先读的页', 'missing'],
      ['风险', 'missing'],
    ])
    expect(refused.body.error.message).toContain(`${TERMS} 第1版`)
    expect(refused.body.error.message).toContain(`kb_get {"id":"${TERMS}","task":"${task}"}`)
    expect((await b.h.events()).length).toBe(before)
    b.must(await b.read(AA, TERMS, task))
    const sent = await b.submit(AA, task, claim_id, { risk: '没有' })
    expect(b.must(sent).submission.status).toBe('done')
    const inbox = b.must(await b.user('GET', '/v1/inbox'))
    expect(JSON.stringify(inbox)).not.toContain(task)
  }, 60_000)

  test('中途收回权限：新结果拒收，提问、报卡住照收，入过账的重发返回原回执；放回后领不到', async () => {
    const b = await start()
    const sentTask = await b.open({ owner_sign_off: true })
    const sent = await b.claim(AA, sentTask)
    await b.readAll(AA, sentTask)
    const body = {
      claim_id: sent.claim_id,
      status: 'ready',
      summary: '写好了',
      fields: { report: '上线了两项' },
      idempotency_key: 'same',
    }
    const receipt = b.must(await b.report(AA, sentTask, body)).submission
    const [asked, stuck] = [await b.open(), await b.open()]
    const claims = [(await b.claim(AA, asked)).claim_id, (await b.claim(AA, stuck)).claim_id]
    await b.readAll(AA, asked)
    await b.readAll(AA, stuck)
    writePrincipal(b.home, 'aa', {
      name: '角色 aa',
      kind: 'automated',
      workspaces: [WS],
      can: [],
    })
    const refused = await b.submit(AA, stuck, claims[1] as string)
    expect(failed(refused)).toEqual([403, 'pages_unreadable'])
    expect(refused.body.error.message).toContain('blocked')
    expect(refused.body.error.message).not.toContain(BOOK)
    const again = b.must(await b.report(AA, sentTask, body)).submission
    expect(again.submission_id).toBe(receipt.submission_id)
    b.must(
      await b.report(AA, stuck, {
        claim_id: claims[1],
        status: 'blocked',
        summary: '读不到',
        missing: '做法页的权限',
        tried: '重读过',
      }),
    )
    b.must(
      await b.report(AA, asked, {
        claim_id: claims[0],
        status: 'question',
        summary: '读不到做法页',
        question: '要不要换人？',
        options: [
          { label: '换', description: '换人做' },
          { label: '不换', description: '给权限' },
        ],
        recommended: '换',
      }),
    )
    b.must(await release(b, stuck, claims[1] as string))
    const claim = await b.as(AA, 'POST', `/v1/tasks/${stuck}/claim`, {})
    expect(failed(claim)).toEqual([403, 'pages_unreadable'])
    // 说明里不写读不到的是哪一页。
    const seen = JSON.stringify(b.must(await b.as(AA, 'GET', `/v1/tasks/${asked}`)))
    expect(seen).not.toContain(BOOK)
    expect(seen).toContain('现在读不到')
  }, 60_000)

  test('本人自己做的不核', async () => {
    const b = await start()
    const task = await b.open()
    const { claim_id } = b.must(await b.user('POST', `/v1/tasks/${task}/claim`, {})).claim
    const sent = await b.user('POST', `/v1/tasks/${task}/report`, {
      claim_id,
      status: 'ready',
      summary: '写好了',
      fields: { report: '上线了两项' },
      idempotency_key: 'mine',
    })
    expect(b.must(sent).submission.status).toBe('done')
    expect(await b.reads(task)).toEqual([])
  }, 60_000)
})
