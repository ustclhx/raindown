import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { KNOWLEDGE_ENTRY_MISSING_TEXT, KNOWLEDGE_NOTE_MAX } from '@raindown/core'
import { internalHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { deliveryEnv, type Env, OTHER_WS, REGISTERED, WS } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/** 交结果时顺手写的 `knowledge`（add-knowledge-evolution D1）：核对、判重、脱敏、按读的人显示。 */

/** 两个都能进的角色与只能进 WS 的角色（delivery-fixtures 的 bot、bot2）。 */
const BOTH = 2
const ONE = 3
const A = 'internal/a'
const B = 'internal/b'
/** 只有 OTHER_WS 的人看得到。 */
const HIDDEN = 'internal/other-plan'
const ABSENT = 'internal/not-there'

const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

/** 两个都能进的角色收回一个项目，别的不变。 */
const narrowBot = (e: Env) =>
  writePrincipal(e.home, 'bot', {
    name: '自动评审',
    kind: 'automated',
    workspaces: [WS],
    can: ['task_create'],
    claim_minutes: 60,
  })

/** 时钟不走：同样的步骤得到只有编号不同的账本。 */
async function setup(afterPrincipalRead?: () => Promise<void>) {
  const clock = stepClock(undefined, 0)
  const e = await deliveryEnv({
    roles: true,
    clock,
    ...(afterPrincipalRead ? { afterPrincipalRead } : {}),
  })
  envs.push(e)
  const note = (path: string, workspace: string, title: string) =>
    writeKbFile(e.home, `${path}.md`, internalHeaderOf('note', { workspace, title }))
  note(A, WS, '导出要注意什么')
  note(B, WS, '退款怎么处理')
  note(HIDDEN, OTHER_WS, '别的项目的安排')
  return e
}

const take = async (e: Env, n = BOTH, over: Record<string, unknown> = {}) => {
  const task = await e.create({ owner_sign_off: false, ...over })
  const r = await e.roleCall(n, 'POST', `/v1/tasks/${task.id}/claim`, {})
  return { id: task.id, claim: r.body.data.claim.claim_id as string }
}
const hand = (e: Env, t: { id: string; claim: string }, extra: Record<string, unknown>, n = BOTH) =>
  e.roleCall(n, 'POST', `/v1/tasks/${t.id}/report`, {
    claim_id: t.claim,
    status: 'ready',
    summary: '做完了',
    fields: { output: '见共享文档' },
    ...extra,
  })
const history = async (e: Env, id: string, n: number) =>
  (await e.roleCall(n, 'GET', `/v1/tasks/${id}?section=history`)).text

describe('交的时候', () => {
  test('写了用到哪几条、哪条过时：照常收，随交单事件入账，本人的任务详情里有', async () => {
    const e = await setup()
    const t = await take(e)
    const knowledge = {
      used: [A, B, A],
      problems: [
        { kind: 'outdated', id: B, note: '  退款期限已经改成 14 天  ' },
        { kind: 'missing', note: '没有写发票怎么开' },
      ],
    }
    const r = await hand(e, t, { knowledge })
    expect(r.status).toBe(200)
    const want = {
      used: [A, B],
      problems: [
        { kind: 'outdated', id: B, note: '退款期限已经改成 14 天' },
        { kind: 'missing', note: '没有写发票怎么开' },
      ],
    }
    const event = e.events(t.id).find((x) => x.type === 'task.submitted')
    expect(event?.payload).toMatchObject({ knowledge: want })
    expect((await e.show(t.id)).delivery.submissions[0].knowledge).toEqual(want)
  })

  test('换成看不到的、不存在的、写法不对的：整份退回，写明第几项，三种说法一样，账本没有新事件', async () => {
    const e = await setup()
    const t = await take(e, ONE)
    const seq = e.store.seq()
    const messages: string[] = []
    for (const id of [HIDDEN, ABSENT, '../oops']) {
      const r = await hand(
        e,
        t,
        { knowledge: { used: [A, id], problems: [{ kind: 'wrong', id, note: '不对' }] } },
        ONE,
      )
      expect([r.status, r.body.error.code]).toEqual([422, 'submission_rejected'])
      expect(r.text).not.toContain(id)
      messages.push(r.text)
    }
    expect(new Set(messages).size).toBe(1)
    expect(messages[0]).toContain(`用到的知识第 2 项：${KNOWLEDGE_ENTRY_MISSING_TEXT}`)
    expect(messages[0]).toContain(`知识的问题第 1 项：${KNOWLEDGE_ENTRY_MISSING_TEXT}`)
    expect(e.store.seq()).toBe(seq)
    // 去掉那一项就能交。
    expect((await hand(e, t, { knowledge: { used: [A] } }, ONE)).status).toBe(200)
  })

  test('种类和标识对不上、说明空着或太长：和漏填的字段一次列全', async () => {
    const e = await setup()
    const t = await take(e)
    const seq = e.store.seq()
    const r = await hand(e, t, {
      fields: {},
      knowledge: {
        problems: [
          { kind: 'wrong', note: '没写是哪条' },
          { kind: 'missing', id: A, note: '多写了标识' },
          { kind: 'outdated', id: A, note: '   ' },
          { kind: 'outdated', id: A, note: '长'.repeat(KNOWLEDGE_NOTE_MAX + 1) },
        ],
      },
    })
    expect(r.status).toBe(422)
    for (const n of [1, 2, 3, 4]) expect(r.text).toContain(`知识的问题第 ${n} 项`)
    expect(r.text).toContain('产出')
    expect(e.store.seq()).toBe(seq)
  })

  test('只有交结果时能写；超过个数按参数不对拒收', async () => {
    const e = await setup()
    const t = await take(e)
    const seq = e.store.seq()
    const blocked = await e.roleCall(BOTH, 'POST', `/v1/tasks/${t.id}/report`, {
      claim_id: t.claim,
      status: 'blocked',
      summary: '卡住',
      missing: '缺权限',
      tried: '试过',
      knowledge: { used: [A] },
    })
    const many = await hand(e, t, { knowledge: { used: Array(11).fill(A) } })
    expect([blocked.body.error.code, many.body.error.code]).toEqual([
      'invalid_arguments',
      'invalid_arguments',
    ])
    expect(e.store.seq()).toBe(seq)
  })

  test('原样重发返回原回执，条目后来删了也一样；同一个键换了知识是冲突', async () => {
    const e = await setup()
    const t = await take(e, BOTH, { owner_sign_off: true })
    const body = { idempotency_key: 'k1', knowledge: { used: [A] } }
    const first = await hand(e, t, body)
    const seq = e.store.seq()
    rmSync(join(e.home, 'brain', `${A}.md`))
    const again = await hand(e, t, body)
    expect(again.body.data).toMatchObject({
      seq: null,
      submission: { submission_id: first.body.data.submission.submission_id, duplicate: true },
    })
    for (const knowledge of [undefined, { used: [B] }]) {
      const other = await hand(e, t, { idempotency_key: 'k1', knowledge })
      expect(other.body.error.code).toBe('submission_conflict')
    }
    expect(e.store.seq()).toBe(seq)
  })

  test('空着写和没写一样；没写时账本里没有这一项', async () => {
    const e = await setup()
    const t = await take(e, BOTH, { owner_sign_off: true })
    const first = await hand(e, t, {})
    const again = await hand(e, t, { knowledge: { used: [], problems: [] } })
    expect(again.body.data).toMatchObject({
      seq: null,
      submission: { submission_id: first.body.data.submission.submission_id },
    })
    const event = e.events(t.id).find((x) => x.type === 'task.submitted')
    expect(event && 'knowledge' in event.payload).toBe(false)
  })

  test('说明里的密钥先换掉再入账，换了变长的截到上限', async () => {
    const e = await setup()
    const t = await take(e)
    const note = `${REGISTERED}${'字'.repeat(KNOWLEDGE_NOTE_MAX - REGISTERED.length)}`
    const r = await hand(e, t, { knowledge: { problems: [{ kind: 'missing', note }] } })
    expect(r.status).toBe(200)
    const text = JSON.stringify(e.events(t.id))
    expect(text).not.toContain(REGISTERED)
    const saved = (await e.show(t.id)).delivery.submissions[0].knowledge.problems[0].note as string
    expect([...saved].length).toBeLessThanOrEqual(KNOWLEDGE_NOTE_MAX)
  })
})

describe('读的时候', () => {
  test('交的途中权限变窄：请重新提交，账本没有新事件；再交时看不到的那条被指出来', async () => {
    let e!: Env
    let reads = 0
    e = await setup(async () => {
      // 第 1 次是认证，第 2 次是读完请求体之后；之后才读条目。
      if (reads > 0 && ++reads === 3) narrowBot(e)
    })
    const t = await take(e)
    const seq = e.store.seq()
    reads = 1
    const during = await hand(e, t, { knowledge: { used: [HIDDEN] } })
    expect(during.body.error).toMatchObject({
      code: 'role_unavailable',
      message: '交结果期间角色权限变了，请重新提交',
    })
    const again = await hand(e, t, { knowledge: { used: [HIDDEN] } })
    expect([again.status, again.body.error.code]).toEqual([422, 'submission_rejected'])
    expect(e.store.seq()).toBe(seq)
    expect((await hand(e, t, { knowledge: { used: [A] } })).status).toBe(200)
  })

  test('读历史的途中权限变窄：按旧权限取到的不给出', async () => {
    let e!: Env
    let narrow = false
    e = await setup(async () => {
      if (!narrow) return
      narrow = false
      narrowBot(e)
    })
    const t = await take(e)
    await hand(e, t, { knowledge: { used: [HIDDEN] } })
    expect(await history(e, t.id, BOTH)).toContain(HIDDEN)
    narrow = true
    const during = await e.roleCall(BOTH, 'GET', `/v1/tasks/${t.id}?section=history`)
    expect(during.body.error).toMatchObject({
      code: 'role_unavailable',
      message: '读取期间角色权限变了，请重新读取',
    })
    expect(during.text).not.toContain(HIDDEN)
  })

  test('角色读历史：看得到的条目照给，看不到的整条没有；换了权限马上跟着变', async () => {
    const e = await setup()
    const t = await take(e)
    await hand(e, t, {
      knowledge: {
        used: [A, HIDDEN],
        problems: [
          { kind: 'wrong', id: HIDDEN, note: '别的项目那条不对' },
          { kind: 'outdated', id: A, note: '导出步骤旧了' },
        ],
      },
    })
    const both = await history(e, t.id, BOTH)
    for (const s of [A, HIDDEN, '别的项目那条不对', '导出步骤旧了']) expect(both).toContain(s)
    const one = await history(e, t.id, ONE)
    for (const s of [A, '导出步骤旧了']) expect(one).toContain(s)
    for (const s of [HIDDEN, '别的项目那条不对']) expect(one).not.toContain(s)
    // 两个都能进的角色收回一个项目之后，和只能进一个的看到一样多。
    narrowBot(e)
    expect(await history(e, t.id, BOTH)).toBe(one)
  })

  test('逐字节：写了看不到的条目，和压根没写那几项，读到的完全相同', async () => {
    const seen = async (knowledge: unknown) => {
      const e = await setup()
      const t = await take(e)
      const r = await hand(e, t, knowledge === undefined ? {} : { knowledge })
      expect(r.status).toBe(200)
      const degraded = await e.call('GET', `/v1/tasks/${t.id}`, undefined, e.as('claude'))
      // 编号每次随机：按出现次序换成同样长的，其余一个字节都不动。
      const ids: string[] = []
      const steady = (text: string) =>
        text.replace(/\b(?:t-\d{8}-\d{6}-[0-9a-f]{6}|[cs]-[0-9a-f]{16})\b/g, (id) => {
          if (!ids.includes(id)) ids.push(id)
          return String(ids.indexOf(id)).padStart(id.length, '#')
        })
      return {
        history: steady(await history(e, t.id, ONE)),
        brief: steady((await e.roleCall(ONE, 'GET', `/v1/tasks/${t.id}`)).text),
        degraded: steady(JSON.stringify(degraded.body)),
      }
    }
    const wrong = { kind: 'wrong', id: HIDDEN, note: '别的项目那条不对' }
    const kept = { kind: 'missing', note: '缺一条发票说明' }
    const none = await seen(undefined)
    expect(await seen({ used: [HIDDEN], problems: [wrong] })).toEqual(none)
    const some = await seen({ used: [A], problems: [kept] })
    expect(await seen({ used: [HIDDEN, A], problems: [wrong, kept] })).toEqual(some)
    // 看得到的确实给了，比较的不是两份空的。
    expect(some.history).toContain(A)
    expect(some.history).not.toBe(none.history)
    // 任务说明和降级身份的详情里，写没写都一样。
    expect([some.brief, some.degraded]).toEqual([none.brief, none.degraded])
  }, 20_000)
})
