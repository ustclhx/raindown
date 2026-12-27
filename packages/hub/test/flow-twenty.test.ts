import { expect, test } from 'bun:test'
import {
  createdSteps as created,
  flowBench,
  stepStates as states,
  threeDrafts,
} from './flow-hub-fixtures.ts'

/** 验收对照第 2 条（add-flows 4.8）：真实中枢，角色带自己的凭据来，每种各 20 次。 */

const APP = 'ws/demo-app'
const TIMES = 20
const fresh = flowBench([APP])
type Hub = Awaited<ReturnType<typeof fresh>>

const each = async (times: number, one: (h: Hub, i: number) => Promise<void>) => {
  for (let i = 0; i < times; i++) await one(await fresh(), i)
}

test(`缺一份 ${TIMES} 次：合稿照开，说明里写着缺谁和原因`, async () => {
  await each(TIMES, async (h) => {
    const run = await h.start(APP, threeDrafts())
    await h.submit(run, 'draft', 1)
    await h.submit(run, 'draft', 2)
    expect(states(h, run)[1]).toEqual(['merge', 'waiting'])
    await h.lose(run, 'draft', 3, '额度用完')
    const { data } = await h.claim(run, 'merge')
    expect(data.brief.flow.missing).toEqual(['cc 报失败：额度用完'])
    expect(data.brief.flow.from).toHaveLength(2)
    expect(created(h, run)).toEqual({ draft: 3, merge: 1 })
    // 按缺席处理之后，那张不能再从任务页重试。
    const retry = await h.user('POST', `/v1/tasks/${h.taskOf(run, 'draft', 3)}/retry`, {})
    expect(retry.status).not.toBe(200)
  })
}, 30_000)

test(`退回两次、第三次停 ${TIMES} 次：每次复核看到的都是新版，用的是同一张任务`, async () => {
  await each(TIMES, async (h) => {
    const run = await h.start(APP, threeDrafts())
    for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
    const merge = h.taskOf(run, 'merge')
    for (let round = 1; round <= 3; round++) {
      expect(h.seatOf(run, 'merge')).toMatchObject({ round, task_id: merge })
      const { data } = await h.claim(run, 'merge')
      expect(data.brief.flow.round).toBe(round)
      if (round > 1) {
        expect(data.brief.flow.back).toContain('第二节的数字没有出处')
        expect(data.brief.flow.mine).toBe(h.sheetsOf(run, 'merge').at(-1))
      }
      await h.submit(run, 'merge')
      const review = await h.claim(run, 'review')
      expect(review.data.brief.flow.from[0]).toContain(h.sheetsOf(run, 'merge').at(-1))
      await h.submit(run, 'review', 1, { verdict: 'fix' })
    }
    const v = h.view(run)
    expect(v.pauses.map((p) => p.pause.reason)).toEqual(['back_exhausted'])
    expect(v.pauses[0]?.offers.map((o) => o.op)).toEqual(['once_more', 'use_as_is'])
    expect(created(h, run)).toEqual({ draft: 3, merge: 1, review: 1 })
    expect(h.store.taskSubmissions(merge)).toHaveLength(3)
  })
}, 60_000)

test(`换人 ${TIMES} 次：没成的自动换候补，前一个人再来都被拒；新的人看不到他写的`, async () => {
  await each(TIMES, async (h) => {
    const def = threeDrafts()
    ;(def.places.reviewer as { backup?: string[] }).backup = ['cc']
    const run = await h.start(APP, def)
    for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
    await h.submit(run, 'merge')
    const old = await h.claim(run, 'review')
    await h.good(
      h.report('bb', old.task, { status: 'failed', summary: '不成', reason: '乙说他打不开' }),
    )
    expect(h.seatOf(run, 'review')).toMatchObject({
      who: { id: 'cc' },
      instead_of: { id: 'bb' },
      state: 'open',
      round: 1,
    })
    const late = await h.report('bb', old.task, h.readyBody(run, 'review', 'bb'), old.claim)
    expect(late.status).not.toBe(200)
    expect((await h.claimTask('bb', old.task)).status).toBe(404)
    const { data } = await h.claim(run, 'review')
    const history = await h.as('cc', 'GET', `/v1/tasks/${old.task}?section=history`)
    expect(`${JSON.stringify(data)}${history.text}`).not.toContain('乙说他打不开')
    await h.submit(run, 'review')
    expect(h.view(run).status).toBe('your_turn')
  })
}, 60_000)

test(`换会话 ${TIMES} 次：同一个人重新领到的还是这一张，旧编号交不了，名额满了也接得回来`, async () => {
  await each(TIMES, async (h, i) => {
    const run = await h.start(APP, threeDrafts({ limits: { hours: 24, parallel: i % 2 ? 1 : 4 } }))
    const first = await h.claim(run, 'draft', 1)
    await h.good(h.report('aa', first.task, h.question))
    if (i % 2) await h.claim(run, 'draft', 2)
    const asked = h.store.taskEvents(first.task).findLast((e) => e.type === 'task.blocked')
    await h.good(
      h.user('POST', `/v1/tasks/${first.task}/reply`, { text: '包括', block_seq: asked?.seq }),
    )
    const again = await h.claimTask('aa', first.task)
    expect(again.body.data.brief.id).toBe(first.task)
    // 第三个等着的没有趁机领到。
    if (i % 2) {
      const r = await h.claimTask('cc', h.taskOf(run, 'draft', 3))
      expect(r.body.error).toMatchObject({
        code: 'flow_full',
        message: '这次运行同时在做的名额满了，空出来以后会再通知你',
      })
    }
    await h.submit(run, 'draft', 1)
    expect(h.seatOf(run, 'draft', 1).state).toBe('submitted')
  })
}, 30_000)

test(`最后两份同时交 ${TIMES} 次：合稿恰好一张，看得到全部三份`, async () => {
  await each(TIMES, async (h) => {
    const run = await h.start(APP, threeDrafts())
    await h.submit(run, 'draft', 1)
    const [b, c] = [await h.claim(run, 'draft', 2), await h.claim(run, 'draft', 3)]
    const sent = await Promise.all([
      h.report('bb', b.task, h.readyBody(run, 'draft', 'bb')),
      h.report('cc', c.task, h.readyBody(run, 'draft', 'cc')),
    ])
    expect(sent.map((r) => r.status)).toEqual([200, 200])
    expect(created(h, run)).toEqual({ draft: 3, merge: 1 })
    expect((await h.claim(run, 'merge')).data.brief.flow.from).toHaveLength(3)
  })
}, 30_000)

test(`交完断线重发 ${TIMES} 次：给回原来那次，不多一张任务；同号换内容、换模型报冲突`, async () => {
  await each(TIMES, async (h) => {
    const run = await h.start(APP, threeDrafts())
    for (const n of [1, 2]) await h.submit(run, 'draft', n)
    const { task, claim } = await h.claim(run, 'draft', 3)
    const body = { ...h.readyBody(run, 'draft', 'cc'), idempotency_key: 'last' }
    const first = await h.good(h.report('cc', task, body, claim))
    const seq = h.store.seq()
    const again = await h.good(h.report('cc', task, body, claim))
    expect(again.submission?.submission_id).toBe(first.submission?.submission_id)
    for (const other of [
      { ...body, summary: '换了一句' },
      { ...body, model: 'model-other' },
    ])
      expect((await h.report('cc', task, other, claim)).body.error.code).toBe('submission_conflict')
    expect(h.store.seq()).toBe(seq)
    expect(created(h, run)).toEqual({ draft: 3, merge: 1 })
  })
}, 30_000)

test(`各步之间重启 ${TIMES} 次：不丢步，不重复，走得完`, async () => {
  for (let i = 0; i < TIMES; i++) {
    const h = await fresh()
    let now: Awaited<ReturnType<Hub['restart']>> = h
    let step = 0
    /** 第 i 组在第 i 处重启，再补一次推进。 */
    const between = async () => {
      if (step++ % 8 !== i % 8) return
      const before = now.view(run)
      now = await h.restart()
      await now.runtime.sweep()
      expect(now.view(run)).toEqual(before)
    }
    const run = await now.start(APP, threeDrafts())
    await between()
    for (const n of [1, 2, 3]) {
      if (i % 2 && n === 2) {
        await now.claim(run, 'draft', n)
        now = await h.restart()
      }
      await now.submit(run, 'draft', n)
      await between()
    }
    await now.submit(run, 'merge')
    await between()
    await now.submit(run, 'review', 1, { verdict: 'fix' })
    await between()
    await now.submit(run, 'merge')
    await between()
    await now.submit(run, 'review')
    await between()
    await now.decide(run, { op: 'seen', step: 'read' })
    expect(now.view(run).status).toBe('done')
    expect(created(now, run)).toEqual({ draft: 3, merge: 1, review: 1 })
  }
}, 60_000)
