import { afterEach, describe, expect, test } from 'bun:test'
import { type EventPayload, judgeSignOff, type PlatformAnswer } from '@raindown/core'
import type { AppendOptions, EventInput, LedgerStore } from '../src/index.ts'
import { deliveryEnv, type Env, type ResponseJson } from './delivery-fixtures.ts'
import {
  claimIdOf,
  createDelivery,
  deliveryDrafts,
  must,
  platformAnswerOf,
  stepClock,
  submissionIdOf,
  tempLedger,
} from './ledger-helpers.ts'

/**
 * 平台签收写入账本（add-platform-signoff D6、D8）：只有中枢核对过平台答复之后能写，账本自己再核一遍；
 * 其他每条路都带不进来。取证那几种情况在 `ledger-observations.test.ts`。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})
async function ledger(): Promise<LedgerStore> {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  return l.store
}
async function env(): Promise<Env> {
  const e = await deliveryEnv({ roles: true })
  cleanups.push(e.cleanup)
  return e
}

const USER = { actor: 'user' }
const PLATFORM: AppendOptions = { actor: 'user', platformSignOff: true }

/** 交一份结果单。 */
function submit(store: LedgerStore, id: string, n: number, extra: Record<string, unknown> = {}) {
  const d = deliveryDrafts(id, {
    claim: store.activeClaim(id)?.claim_id ?? claimIdOf(n),
    submission: submissionIdOf(n),
    key: `${n}a`,
  })
  const submitted = {
    ...d['task.submitted'],
    payload: { ...d['task.submitted'].payload, ...extra },
  }
  must(
    store.appendMany([submitted, d['task.checked']] as EventInput[], {
      actor: 'user',
      actors: ['user', 'hub'],
    }),
  )
  return submissionIdOf(n)
}
/** 建、领、交一张等本人签收的任务。 */
function waiting(store: LedgerStore, id = 't1', n = 1, extra: Record<string, unknown> = {}) {
  createDelivery(store, id)
  must(store.append(deliveryDrafts(id, { claim: claimIdOf(n) })['task.claimed'], USER))
  return submit(store, id, n, extra)
}
type Decided = 'task.accepted' | 'task.returned'
function decided(
  store: LedgerStore,
  type: Decided,
  o: { id?: string; sub?: string; answer?: Partial<PlatformAnswer>; more?: object } = {},
): EventInput {
  const id = o.id ?? 't1'
  const d = deliveryDrafts(id, { submission: o.sub ?? submissionIdOf(1) })[type]
  const platform_answer = platformAnswerOf(store, id, o.answer)
  return { ...d, payload: { ...d.payload, platform_answer, ...o.more } } as EventInput
}
const TYPES: Decided[] = ['task.accepted', 'task.returned']

/** 被拒、账本序号不变、任务还在等验收。 */
function refused(store: LedgerStore, draft: EventInput, o: AppendOptions = PLATFORM) {
  const seq = store.seq()
  const r = store.append(draft, o)
  expect(store.seq()).toBe(seq)
  expect(store.getTask(draft.task_id as string)?.status).toBe('verifying')
  return r.ok ? null : r.error.code
}

describe('账本核对', () => {
  test('签收、退回都收下，写入者是使用者；结果单上读得到依据，重建后一样', async () => {
    const store = await ledger()
    waiting(store, 't1', 1)
    waiting(store, 't2', 2)
    const accept = platformAnswerOf(store, 't1')
    const back = platformAnswerOf(store, 't2')
    must(store.append(decided(store, 'task.accepted'), PLATFORM))
    must(
      store.append(decided(store, 'task.returned', { id: 't2', sub: submissionIdOf(2) }), PLATFORM),
    )
    const read = () => ({
      status: ['t1', 't2'].map((id) => store.getTask(id)?.status),
      decisions: ['t1', 't2'].map((id) => store.taskSubmissions(id)[0]?.decision),
      projection: store.snapshot({ includeSoft: false }),
    })
    const before = read()
    expect(before.status).toEqual(['done', 'running'])
    expect(before.decisions).toMatchObject([
      { by: 'user', platform_answer: accept },
      { by: 'user', platform_answer: back, text: '少了对比结论' },
    ])
    must(store.rebuild())
    expect(read()).toEqual(before)
  })

  test('没有这一项的签收、退回照旧，读出来也没有这一项', async () => {
    const store = await ledger()
    waiting(store)
    must(store.append(deliveryDrafts('t1')['task.accepted'], USER))
    expect(store.taskSubmissions('t1')[0]?.decision).not.toHaveProperty('platform_answer')
  })

  test('不是中枢核对后写的一批：本人身份也带不进来', async () => {
    const store = await ledger()
    waiting(store)
    for (const type of TYPES) {
      expect(refused(store, decided(store, type), USER)).toBe('invalid_event')
    }
    // 上一批的许可不会留到下一批。
    waiting(store, 't2', 2)
    must(
      store.append(decided(store, 'task.accepted', { id: 't2', sub: submissionIdOf(2) }), PLATFORM),
    )
    expect(refused(store, decided(store, 'task.accepted'), USER)).toBe('invalid_event')
  })

  test('写入者不是使用者：中枢、角色、agent 都不收', async () => {
    const store = await ledger()
    waiting(store)
    for (const type of TYPES) {
      for (const actor of ['hub', 'role:bot', 'codex']) {
        expect(refused(store, decided(store, type), { ...PLATFORM, actor })).toBe('actor_mismatch')
      }
    }
  })

  test('先后不对：提问不晚于交单、答复不晚于提问、答复在以后', async () => {
    const store = await ledger()
    waiting(store)
    const good = platformAnswerOf(store, 't1')
    const submitted_at = store.taskSubmissions('t1')[0]?.submitted_at as string
    const wrong: Partial<PlatformAnswer>[] = [
      { asked_at: submitted_at },
      { asked_at: new Date(Date.parse(submitted_at) - 1000).toISOString() },
      { answered_at: good.asked_at },
      { answered_at: '2027-12-01T00:00:00.000Z' },
    ]
    for (const type of TYPES) {
      for (const answer of wrong) {
        expect([answer, refused(store, decided(store, type, { answer }))]).toEqual([
          answer,
          'invalid_event',
        ])
      }
    }
  })

  test('时间的各种写法：核对全过的，账本一定收；核对没过的，账本也不收', async () => {
    const prompt = '可以通过吗？'
    const forms: [string, (ms: number) => string, boolean][] = [
      ['写 Z', (ms) => new Date(ms).toISOString(), true],
      ['写时区', (ms) => new Date(ms + 8 * 3600_000).toISOString().replace('Z', '+08:00'), true],
      ['多几位小数', (ms) => new Date(ms).toISOString().replace('Z', '4Z'), true],
      ['没写到秒', (ms) => `${new Date(ms).toISOString().slice(0, 16)}Z`, false],
      ['没写时区', (ms) => new Date(ms).toISOString().replace('Z', ''), false],
      ['不是 ISO', (ms) => new Date(ms).toUTCString(), false],
    ]
    for (const [name, write, good] of forms) {
      // 每次读钟走十分钟，提问和答复各隔几分钟，只写到分的也分得出先后。
      const l = await tempLedger({ now: stepClock(undefined, 600_000) })
      cleanups.push(l.cleanup)
      const store = l.store
      waiting(store)
      const submitted_at = store.taskSubmissions('t1')[0]?.submitted_at as string
      const [asked_at, answered_at] = [120_000, 240_000].map((n) =>
        write(Date.parse(submitted_at) + n),
      ) as [string, string]
      const base = { by_owner: true, questions: [], answers: null, text: null }
      const options = [
        { label: '通过', extra: false },
        { label: '要改', extra: false },
      ]
      const judged = judgeSignOff(
        {
          task_id: 't1',
          submission_id: submissionIdOf(1),
          role: 'demo-role',
          submitted_at,
          prompt,
          options: ['通过', '要改'],
        },
        { ...base, id: 'a', at: asked_at, questions: [{ prompt, options }] },
        { ...base, id: 'b', at: answered_at, answers: 'a', text: '通过' },
        { current: true, now: Date.parse(submitted_at) + 600_000 },
      )
      const written = store.append(
        decided(store, 'task.accepted', { answer: { asked_at, answered_at } }),
        PLATFORM,
      )
      expect([name, judged.decision !== null, written.ok]).toEqual([name, good, good])
    }
  })

  test('指向已退回的旧版：不收，当前那一版不受影响', async () => {
    const store = await ledger()
    const old = waiting(store)
    must(store.append(deliveryDrafts('t1')['task.returned'], USER))
    submit(store, 't1', 2)
    for (const type of TYPES) {
      expect(refused(store, decided(store, type, { sub: old }))).toBe('invalid_event')
    }
    must(store.append(decided(store, 'task.accepted', { sub: submissionIdOf(2) }), PLATFORM))
  })

  test('任务带外部内容：不收；本人在 Raindown 里照常能签', async () => {
    const store = await ledger()
    waiting(store, 't1', 1, { provenance: { external: true, via: ['source:site'] } })
    for (const type of TYPES) expect(refused(store, decided(store, type))).toBe('invalid_event')
    must(store.append(deliveryDrafts('t1')['task.accepted'], USER))
  })

  test('依据多一项、少一项、时间不对：形状就不收', async () => {
    const store = await ledger()
    waiting(store)
    const cases = [{ extra: 'x' }, { ask: undefined }, { asked_at: '昨天' }] as object[]
    for (const answer of cases) {
      expect(refused(store, decided(store, 'task.accepted', { answer }))).toBe('invalid_event')
    }
  })
})

describe('撤回', () => {
  const back = (over: Partial<EventPayload<'task.requeued'>> = {}): EventInput => ({
    type: 'task.requeued',
    task_id: 't1',
    workspace: deliveryDrafts('t1')['task.accepted'].workspace,
    payload: {
      reason: 'owner_return',
      submission_id: submissionIdOf(1),
      return_reason: '点错了',
      assignee: null,
      ...over,
    },
  })

  test('在平台上签收的能撤回：回到待领，那一版记为已退回；重建后一样', async () => {
    const store = await ledger()
    waiting(store)
    must(store.append(decided(store, 'task.accepted'), PLATFORM))
    // 版号不对、由中枢写的都不收。
    expect(store.append(back({ submission_id: submissionIdOf(9) }), USER).ok).toBe(false)
    expect(store.append(back(), { actor: 'hub' }).ok).toBe(false)
    must(store.append(back(), USER))
    const read = () => [
      store.getTask('t1')?.status,
      store.taskSubmissions('t1')[0]?.state,
      store.taskSubmissions('t1')[0]?.decision,
    ]
    const before = read()
    expect(before).toEqual([
      'queued',
      'returned',
      expect.objectContaining({ by: 'user', text: '点错了' }),
    ])
    // 现在的决定是撤回，不再带签收时的依据。
    expect(before[2]).not.toHaveProperty('platform_answer')
    must(store.rebuild())
    expect(read()).toEqual(before)
  })

  test('在 Raindown 里签的仍不能退', async () => {
    const store = await ledger()
    waiting(store)
    must(store.append(deliveryDrafts('t1')['task.accepted'], USER))
    const r = store.append(back(), USER)
    expect(r.ok ? null : r.error.code).toBe('invalid_event')
    expect(store.getTask('t1')?.status).toBe('done')
  })
})

describe('接口带不进来，角色看不到', () => {
  const BOT = 2
  /** 被拒：状态码与错误码，账本不动。 */
  async function denied(e: Env, send: () => Promise<{ status: number; body: ResponseJson }>) {
    const seq = e.store.seq()
    const r = await send()
    expect(e.store.seq()).toBe(seq)
    return [r.status, r.body.error?.code]
  }

  test('签收接口', async () => {
    const e = await env()
    const { task, submissionId: submission_id } = await e.verifying()
    const platform_answer = platformAnswerOf(e.store, task.id)
    const send = () => e.post(`/v1/tasks/${task.id}/accept`, { submission_id, platform_answer })
    expect(await denied(e, send)).toEqual([400, 'invalid_arguments'])
  })

  test('退回接口', async () => {
    const e = await env()
    const { task, submissionId: submission_id } = await e.verifying()
    const platform_answer = platformAnswerOf(e.store, task.id)
    const send = () =>
      e.post(`/v1/tasks/${task.id}/return`, { submission_id, reason: '再改', platform_answer })
    expect(await denied(e, send)).toEqual([400, 'invalid_arguments'])
  })

  test('上报通道：交单时夹带，本人和角色都不收', async () => {
    const e = await env()
    const answer = {
      bot: 'demo-bot',
      platform: '示例平台',
      item: 'i',
      ask: 'a',
      answer: 'b',
      asked_at: '2026-12-20T08:00:00.000Z',
      answered_at: '2026-12-20T08:01:00.000Z',
    }
    const mine = await e.create()
    const claimId = await e.claim(mine.id)
    expect(await denied(e, () => e.submit(mine.id, claimId, { platform_answer: answer }))).toEqual([
      400,
      'invalid_arguments',
    ])
    const theirs = await e.create({ assignee: 'bot' })
    const held = await e.roleCall(BOT, 'POST', `/v1/tasks/${theirs.id}/claim`, {})
    expect(
      await denied(e, () =>
        e.roleCall(BOT, 'POST', `/v1/tasks/${theirs.id}/report`, {
          claim_id: held.body.data.claim.claim_id,
          status: 'ready',
          summary: '好了',
          fields: { output: '见文档' },
          platform_answer: answer,
        }),
      ),
    ).toEqual([400, 'invalid_arguments'])
  })

  test('本人读得到依据；角色和 agent 读详情、事件列表、单条事件和再交一次的回执都没有', async () => {
    const e = await env()
    const task = await e.create({ assignee: 'bot' })
    const claim = await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/claim`, {})
    const sheet = {
      claim_id: claim.body.data.claim.claim_id,
      status: 'ready',
      summary: '好了',
      fields: { output: '见文档' },
      idempotency_key: 'k-1',
    }
    const sent = await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/report`, sheet)
    const sub = sent.body.data.submission.submission_id
    const answer = platformAnswerOf(e.store, task.id)
    const [event] = must(
      e.store.appendMany(
        [
          {
            type: 'task.returned',
            task_id: task.id,
            workspace: task.workspace,
            payload: { submission_id: sub, reason: '标题再改', platform_answer: answer },
          },
        ],
        PLATFORM,
      ),
    )
    const seq = event?.seq as number
    const reads = [
      `/v1/tasks/${task.id}`,
      `/v1/tasks/${task.id}?section=events`,
      `/v1/events/${seq}`,
    ]
    for (const path of reads) {
      expect([path, JSON.stringify((await e.call('GET', path)).body)]).toEqual([
        path,
        expect.stringContaining(answer.ask),
      ])
    }
    const seen = [
      ...(await Promise.all(reads.map((path) => e.roleCall(BOT, 'GET', path)))).map((r) => r.text),
      (await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/report`, sheet)).text,
    ]
    for (const text of seen) {
      expect(text).not.toContain('platform_answer')
      expect(text).not.toContain(answer.ask)
    }
    // agent 会话读到的是原始形态的详情与事件，同样去掉（单条事件它们读不了）。
    for (const path of reads.slice(0, 2)) {
      const r = await e.call('GET', path, undefined, e.as('codex'))
      expect([path, r.status]).toEqual([path, 200])
      expect(JSON.stringify(r.body)).toContain('标题再改')
      expect(JSON.stringify(r.body)).not.toContain('platform_answer')
    }
    // 退回原因照常看得到。
    expect(seen[0]).toContain('标题再改')
    expect(seen[3]).toContain('标题再改')
  })
})
