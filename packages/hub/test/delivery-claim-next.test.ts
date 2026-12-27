import { afterEach, describe, expect, test } from 'bun:test'
import { roleClaimData } from '@raindown/core'
import { askedSeq } from './asked-seq.ts'
import { deliveryEnv, type Env, OTHER_WS, ROLES, WS } from './delivery-fixtures.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 领下一件与名额（add-bot-connect D13；delivery-tasks"不带编号领取""同时在做的上限"）：选单次序、名额满了、
 * 一直没活、抢最后一张、抢最后一个名额、看不见的不列出来。都经真实路由，用两份凭据的 `helper` 与单份的 `bot`。
 */

const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

/** `bot`（凭据 2）、`helper`（凭据 1、4）的同时在做上限；缺省用规则里的 1。 */
async function setup(max: number | null = null) {
  const e = await deliveryEnv({ roles: true })
  envs.push(e)
  const limit = (id: 'bot' | 'bot2' | 'helper', n: number | null, over: object = {}) => {
    const { max_active: _wide, ...file } = ROLES[id].file
    writePrincipal(e.home, id, { ...file, ...(n === null ? {} : { max_active: n }), ...over })
  }
  for (const id of ['bot', 'bot2', 'helper'] as const) limit(id, max)
  const next = async (n: number) => {
    const r = await e.roleCall(n, 'POST', '/v1/tasks/claim-next')
    if (!r.body.ok) throw new Error(r.text)
    return { ...roleClaimData.parse(r.body.data), text: r.text }
  }
  const byId = (n: number, id: string) => e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
  const report = (n: number, id: string, body: Record<string, unknown>) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
  const submit = async (n: number, id: string, claimId: string) => {
    const r = await report(n, id, {
      claim_id: claimId,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '见共享文档' },
    })
    if (!r.body.ok) throw new Error(r.text)
    return r.body.data
  }
  const ask = async (n: number, id: string, claimId: string) => {
    const r = await report(n, id, {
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
    if (!r.body.ok) throw new Error(r.text)
  }
  const answer = (id: string) =>
    e.post(`/v1/tasks/${id}/reply`, { block_seq: askedSeq(e.store.taskEvents(id)), text: 'A' })
  /** 领到的那一张；没领到就报错。 */
  const got = (r: Awaited<ReturnType<typeof next>>) => {
    if (r.kind !== 'task' || r.brief === null) throw new Error(r.text)
    return { id: r.brief.id, claim: r.claim.claim_id, remaining: r.remaining }
  }
  return { e, limit, next, byId, report, submit, ask, answer, got }
}

describe('按次序给', () => {
  test('依次给：被回答的、被退回的、指给它的、没指派的；每张都是新编号，remaining 依次为 3、2、1、0，交结果的回执也带', async () => {
    const t = await setup()
    const open = await t.e.create({ goal: '没指派的' })
    const assigned = await t.e.create({ goal: '指给它的', assignee: 'bot' })
    const returned = await t.e.create({ goal: '被退回的', assignee: 'bot' })
    const answered = await t.e.create({ goal: '被回答的', assignee: 'bot' })
    const old = new Set<string>()
    // 先退回、后回答：次序看种类，不看先后。
    const c1 = (await t.byId(2, returned.id)).body.data.claim.claim_id
    const sub = await t.submit(2, returned.id, c1)
    const back = await t.e.post(`/v1/tasks/${returned.id}/return`, {
      submission_id: sub.submission.submission_id,
      reason: '再改改',
    })
    expect(back.status).toBe(200)
    const c2 = (await t.byId(2, answered.id)).body.data.claim.claim_id
    await t.ask(2, answered.id, c2)
    expect((await t.answer(answered.id)).status).toBe(200)
    for (const c of [c1, c2]) old.add(c)
    const order: unknown[] = []
    const left: unknown[] = []
    for (let i = 0; i < 4; i++) {
      const one = t.got(await t.next(2))
      expect(old.has(one.claim)).toBe(false)
      old.add(one.claim)
      order.push([one.id, one.remaining])
      left.push((await t.submit(2, one.id, one.claim)).remaining)
    }
    expect(order).toEqual([
      [answered.id, 3],
      [returned.id, 2],
      [assigned.id, 1],
      [open.id, 0],
    ])
    expect(left).toEqual([3, 2, 1, 0])
    const none = await t.next(2)
    expect(JSON.parse(none.text).data).toEqual({ kind: 'none', reason: 'empty' })
  })

  test('本人转给它的排在建任务时指给它的前面；带不带编号都得到新编号，转手时的那条作废', async () => {
    const t = await setup()
    const assigned = await t.e.create({ assignee: 'bot2' })
    const handed = await t.e.create()
    const moved = await t.e.post(`/v1/tasks/${handed.id}/handoff`, {
      mode: 'reassign',
      to: 'bot2',
      seen_claim_id: null,
    })
    const given = moved.body.data.claim.claim_id as string
    const one = t.got(await t.next(3))
    expect([one.id, one.claim === given]).toEqual([handed.id, false])
    expect(t.e.store.taskClaims(handed.id).map((c) => [c.state, c.end_reason])).toEqual([
      ['ended', 'reclaimed'],
      ['active', null],
    ])
    await t.submit(3, handed.id, one.claim)
    expect(t.got(await t.next(3)).id).toBe(assigned.id)
  })

  test('只有一张自己正在做的：none，held 里有它和领走的时间，编号不变、账本不变；上限有空位也不自动给', async () => {
    const t = await setup(2)
    const task = await t.e.create()
    const one = t.got(await t.next(2))
    const seq = t.e.store.seq()
    const again = await t.next(2)
    expect(JSON.parse(again.text).data).toEqual({
      kind: 'none',
      reason: 'empty',
      held: [{ task_id: task.id, claimed_at: t.e.store.activeClaim(task.id)?.claimed_at }],
    })
    expect(again.text).not.toContain(one.claim)
    expect(t.e.store.seq()).toBe(seq)
  })

  test('本人、降级身份领不了下一件；读完请求体之后角色没了，不写账本', async () => {
    const t = await setup()
    await t.e.create()
    const seq = t.e.store.seq()
    expect((await t.e.post('/v1/tasks/claim-next')).body.error.code).toBe('forbidden')
    const slow = t.e.slowRoleCall(3, '/v1/tasks/claim-next', {})
    await slow.opened
    t.limit('bot2', null, { workspaces: [OTHER_WS] })
    slow.release()
    // 认证重做了一遍：按此刻的项目范围，这张它看不见。
    expect((await slow.response).body.data).toEqual({ kind: 'none', reason: 'empty' })
    expect(t.e.store.seq()).toBe(seq)
  })
})

describe('同时在做的上限', () => {
  test('提问让出名额：做着甲提问后领到乙；甲被回答时仍 at_limit；交了乙再领得到甲', async () => {
    const t = await setup()
    const a = await t.e.create({ assignee: 'bot' })
    const b = await t.e.create({ assignee: 'bot' })
    const one = t.got(await t.next(2))
    expect(one.id).toBe(a.id)
    expect(await t.next(2)).toMatchObject({ kind: 'none', reason: 'at_limit' })
    await t.ask(2, a.id, one.claim)
    const two = t.got(await t.next(2))
    expect(two.id).toBe(b.id)
    await t.answer(a.id)
    expect(await t.next(2)).toMatchObject({
      kind: 'none',
      reason: 'at_limit',
      held: [{ task_id: b.id }],
    })
    // 带编号也一样受限，说明列出正在做的，什么都不写。
    const seq = t.e.store.seq()
    const full = await t.byId(2, a.id)
    expect([full.status, full.body.error.code]).toEqual([409, 'claim_limit'])
    expect(full.body.error.message).toBe(`你手上有 1 张在做，先交了再领：${b.id}`)
    expect(t.e.store.seq()).toBe(seq)
    await t.submit(2, b.id, two.claim)
    expect(t.got(await t.next(2)).id).toBe(a.id)
  })

  test('带编号领待领的、恢复自己报了卡住的都要有空位；接手正在做的不受限', async () => {
    const t = await setup()
    const a = await t.e.create()
    const b = await t.e.create()
    const c = await t.e.create()
    const ca = (await t.byId(2, a.id)).body.data.claim.claim_id
    const stuck = await t.report(2, a.id, {
      claim_id: ca,
      status: 'blocked',
      summary: '缺资料',
      missing: '反馈表',
      tried: '找过',
    })
    expect(stuck.status).toBe(200)
    const cb = (await t.byId(2, b.id)).body.data.claim.claim_id
    const seq = t.e.store.seq()
    for (const id of [a.id, c.id]) {
      expect((await t.byId(2, id)).body.error.code).toBe('claim_limit')
    }
    expect([t.e.store.seq(), t.e.store.getTask(a.id)?.status]).toEqual([seq, 'blocked'])
    const again = await t.byId(2, b.id)
    expect(again.status).toBe(200)
    expect(again.body.data.claim.claim_id).not.toBe(cb)
    await t.submit(2, b.id, again.body.data.claim.claim_id)
    // 恢复与换编号在同一次写入里，次序固定。
    expect((await t.byId(2, a.id)).status).toBe(200)
    expect(t.e.types(a.id).slice(-2)).toEqual(['task.unblocked', 'task.reclaimed'])
    expect(t.e.store.getTask(a.id)?.status).toBe('running')
  })

  test('看不见的不列出来：三张在做、一张的项目刚去掉，held 与 claim_limit 只有两张、数目是 2', async () => {
    const t = await setup(3)
    const hidden = await t.e.create({ workspace: OTHER_WS })
    const seen = [await t.e.create(), await t.e.create()]
    for (const x of [hidden, ...seen]) expect((await t.byId(2, x.id)).status).toBe(200)
    const more = await t.e.create()
    t.limit('bot', 3, { workspaces: [WS] })
    const none = await t.next(2)
    expect(none).toMatchObject({ kind: 'none', reason: 'at_limit' })
    expect(none.kind === 'none' && none.held?.map((h) => h.task_id)).toEqual(seen.map((x) => x.id))
    const full = await t.byId(2, more.id)
    expect(full.body.error.message).toBe(
      `你手上有 2 张在做，先交了再领：${seen.map((x) => x.id).join('、')}`,
    )
    expect(full.body.error.details.held).toHaveLength(2)
    for (const text of [none.text, full.text]) expect(text).not.toContain(hidden.id)
    // 一张都看不见时不写张数：不能说"你手上有 0 张"，也不透露有几张。
    t.limit('bot2', 1, { workspaces: [WS, OTHER_WS] })
    const far = await t.e.create({ workspace: OTHER_WS })
    expect((await t.byId(3, far.id)).status).toBe(200)
    t.limit('bot2', 1)
    const blind = await t.byId(3, more.id)
    expect(blind.body.error).toMatchObject({
      code: 'claim_limit',
      message: '同时在做的已到上限，现在不能再领',
      details: { held: [] },
    })
    // 看不见的也不进 remaining：交掉一张之后只剩 more 一张能给。
    const first = seen[0] as { id: string }
    const done = await t.submit(2, first.id, t.e.store.activeClaim(first.id)?.claim_id as string)
    expect(done.remaining).toBe(1)
  })

  test('升级时手上有三张、角色文件没有 max_active：三张都能照常交，都交完之前不给新的', async () => {
    const t = await setup(3)
    const old: { id: string; claim: string }[] = []
    for (let i = 0; i < 3; i++) {
      const { id } = await t.e.create()
      old.push({ id, claim: (await t.byId(2, id)).body.data.claim.claim_id })
    }
    t.limit('bot', null)
    const fresh = await t.e.create()
    for (const { id, claim } of old) {
      expect(await t.next(2)).toMatchObject({ kind: 'none', reason: 'at_limit' })
      expect((await t.byId(2, fresh.id)).body.error.code).toBe('claim_limit')
      expect((await t.submit(2, id, claim)).submission.duplicate).not.toBe(true)
    }
    expect(t.got(await t.next(2)).id).toBe(fresh.id)
  })

  test('在做的多于五张：held 只列最早领走的五张', async () => {
    const t = await setup(7)
    const ids: string[] = []
    for (let i = 0; i < 7; i++) {
      const task = await t.e.create()
      ids.push(task.id)
      expect((await t.byId(2, task.id)).status).toBe(200)
    }
    const none = await t.next(2)
    expect(none.kind === 'none' && none.held?.map((h) => h.task_id)).toEqual(ids.slice(0, 5))
  })
})

describe('一起来抢', () => {
  test('抢最后一张：20 个请求同时领，100 轮，每轮恰好一个拿到，其余没报错，任务只有一条有效领取', async () => {
    const t = await setup(20)
    for (let round = 0; round < 100; round++) {
      const task = await t.e.create()
      const all = await Promise.all(Array.from({ length: 20 }, (_, i) => t.next(i % 2 ? 2 : 3)))
      const won = all.filter((r) => r.kind === 'task')
      expect([round, won.length]).toEqual([round, 1])
      expect(all.filter((r) => r.kind === 'none' && r.reason === 'empty')).toHaveLength(19)
      expect(t.e.types(task.id)).toEqual(['task.created', 'task.claimed'])
      await t.e.post(`/v1/tasks/${task.id}/cancel`, {})
    }
  }, 120_000)

  test('抢最后一个名额：上限 1、两张都指给它，两份凭据共 20 个请求同时领，100 轮，每轮恰好一个拿到，其余 at_limit', async () => {
    const t = await setup()
    for (let round = 0; round < 100; round++) {
      const tasks = [
        await t.e.create({ assignee: 'helper' }),
        await t.e.create({ assignee: 'helper' }),
      ]
      const all = await Promise.all(Array.from({ length: 20 }, (_, i) => t.next(i % 2 ? 1 : 4)))
      expect([round, all.filter((r) => r.kind === 'task').length]).toEqual([round, 1])
      expect(all.filter((r) => r.kind === 'none' && r.reason === 'at_limit')).toHaveLength(19)
      const running = tasks.filter((x) => t.e.store.getTask(x.id)?.status === 'running')
      expect(running).toHaveLength(1)
      for (const x of tasks) await t.e.post(`/v1/tasks/${x.id}/cancel`, {})
    }
  }, 120_000)
})
