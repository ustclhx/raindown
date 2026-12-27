import { afterEach, describe, expect, test } from 'bun:test'
import { knowledgeSnapshots, ok, raindownPaths, type TaskBasis } from '@raindown/core'
import { createAutomation } from '../src/automation/index.ts'
import { type DeliveryHooks, joinDeliveryHooks } from '../src/delivery/hooks.ts'
import type { EventInput, LedgerStore } from '../src/index.ts'
import { taskKeyPrefix } from '../src/ledger/task-rules.ts'
import {
  chatBasis,
  flowBasis,
  flowDraft,
  flowTask,
  RUN,
  relayedBasis,
  taskFrom,
} from './basis-fixtures.ts'
import { deliveryEnv, type Env, OTHER_WS, ROLES, WS } from './delivery-fixtures.ts'
import { ensureRunsOf } from './flow-ledger-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 带来源的任务经真实接口走一遍（add-task-sharing-rules 第 3 块）：两份都完成才建下一步、写到一半出错、
 * 回答之后用旧编号、绕过运行页，以及私有任务不触发审查。来源都真的写在账本里。
 */

/** `bot2`、`helper` 不能建任务，能接只读任务。 */
const A = 3
const B = 4
const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

const runOf = (n: number) => `r-${n.toString(16).padStart(16, '0')}`
let made = 0
async function setup(
  hooks: (e: () => Env) => Partial<DeliveryHooks> = () => ({}),
  servicesLedger?: (store: LedgerStore) => LedgerStore,
) {
  let env!: Env
  env = await deliveryEnv({
    roles: true,
    hooks: { ...joinDeliveryHooks(), ...hooks(() => env) },
    ...(servicesLedger === undefined ? {} : { servicesLedger }),
  })
  envs.push(env)
  const e = env
  // 约定固定成账本里那份 `general`，不要使用者看：交齐就自动完成。
  const { deliverable } = await e.create()
  if (deliverable === null) throw new Error('没有约定')
  const flow = (role: string, basis: Parameters<typeof flowBasis>[0] = {}) =>
    flowTask(e.store, `t-flow-${++made}`, { workspace: WS, deliverable, role, basis })
  const claimed = async (n: number, id: string) => {
    const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
    if (!r.body.ok) throw new Error(r.text)
    return r.body.data.claim.claim_id as string
  }
  const report = (n: number, id: string, body: object) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
  const deliver = (n: number, id: string, claim_id: string) =>
    report(n, id, {
      claim_id,
      status: 'ready',
      summary: '写好了',
      fields: { output: '见共享文档' },
      idempotency_key: 'k-1',
    })
  return { e, deliverable, flow, claimed, report, deliver }
}
type T = Awaited<ReturnType<typeof setup>>

describe('两份都完成时同一批建下一步', () => {
  /** 这次运行的起草两份都完成了，就建一张审核。 */
  async function fanIn(spoil: () => boolean = () => false) {
    let t!: T
    t = await setup((env) => ({
      prepareSettle: async (task) => {
        await Promise.resolve()
        return (outcome) => {
          const b = task.basis
          if (outcome.kind !== 'done' || b === undefined || !('run_id' in b) || b.step !== 'draft')
            return ok([])
          const others = env()
            .store.listTasks({ limit: -1 })
            .filter(
              (o) =>
                o.id !== task.id &&
                o.basis !== undefined &&
                'run_id' in o.basis &&
                o.basis.run_id === b.run_id,
            )
          if (others.some((o) => o.status !== 'done')) return ok([])
          const next = flowDraft(`t-flow-${++made}`, {
            workspace: WS,
            deliverable: t.deliverable,
            role: 'bot2',
            basis: { run_id: b.run_id, step: 'review' },
          })
          // 坏的那条排在建单后面：前面几条已经写进事务，最后一条才被拒。
          return ok(spoil() ? [next, { ...next, task_id: '' } as EventInput] : [next])
        }
      },
    }))
    const reviews = (run: string) =>
      t.e.store
        .listTasks({ limit: -1 })
        .filter(
          (o) =>
            o.basis !== undefined &&
            'run_id' in o.basis &&
            o.basis.run_id === run &&
            o.basis.step === 'review',
        )
    return { t, reviews }
  }

  test('同时交 100 轮：每一轮恰好多一张', async () => {
    const { t, reviews } = await fanIn()
    for (let i = 1; i <= 100; i++) {
      const run_id = runOf(i)
      const a = t.flow('bot2', { run_id })
      const b = t.flow('helper', { run_id, seat: 2 })
      const [ca, cb] = [await t.claimed(A, a), await t.claimed(B, b)]
      const both = await Promise.all([t.deliver(A, a, ca), t.deliver(B, b, cb)])
      expect(both.map((r) => r.status)).toEqual([200, 200])
      const next = reviews(run_id)
      expect(next).toHaveLength(1)
      // 腾出名额，免得后面几轮领不了。
      expect(next[0]?.status).toBe('queued')
    }
  }, 60_000)

  test('写到一半出错：一张都没有，结果也没收；重发后恰好一张，再重发还是一张', async () => {
    let bad = true
    const { t, reviews } = await fanIn(() => bad)
    const a = t.flow('bot2')
    const b = t.flow('helper', { seat: 2 })
    expect((await t.deliver(A, a, await t.claimed(A, a))).status).toBe(200)
    const cb = await t.claimed(B, b)
    const seq = t.e.store.seq()
    expect((await t.deliver(B, b, cb)).body.ok).toBe(false)
    expect([t.e.store.seq(), t.e.store.getTask(b)?.status, reviews(RUN).length]).toEqual([
      seq,
      'running',
      0,
    ])
    bad = false
    expect((await t.deliver(B, b, cb)).status).toBe(200)
    expect((await t.deliver(B, b, cb)).status).toBe(200)
    expect(reviews(RUN)).toHaveLength(1)
  })
})

describe('真的带着工作流来源时', () => {
  test('回答之后旧编号不能用，重新领到的才行；没带重发号的上报不收', async () => {
    const t = await setup()
    const id = t.flow('bot2')
    const c = await t.claimed(A, id)
    const ask = {
      claim_id: c,
      status: 'question',
      summary: '标题用哪个',
      question: '标题用哪个？',
      options: [
        { label: '甲', description: '短' },
        { label: '乙', description: '长' },
      ],
      recommended: '甲',
    }
    expect((await t.report(A, id, ask)).body.error.code).toBe('invalid_arguments')
    expect((await t.report(A, id, { ...ask, idempotency_key: 'q-1' })).status).toBe(200)
    // 工作流的任务照样在原来的地方回答。
    const blocked = t.e.store.latestTaskEvent(id, 'task.blocked')
    expect(
      (await t.e.post(`/v1/tasks/${id}/reply`, { block_seq: blocked?.seq, text: '甲' })).status,
    ).toBe(200)
    const late = await t.deliver(A, id, c)
    expect(late.body.error).toMatchObject({ code: 'claim_inactive' })
    expect(late.body.error.message).toContain('再领一次')
    expect((await t.deliver(A, id, await t.claimed(A, id))).status).toBe(200)
    expect(t.e.store.getTask(id)?.status).toBe('done')
  })

  test('使用者取消、重试、转给、接管、放回、退回、直接领都被指到运行页，账本不动', async () => {
    const t = await setup()
    const queued = t.flow('bot2', { run_id: runOf(1) })
    const running = t.flow('bot2', { run_id: runOf(2) })
    const claim = await t.claimed(A, running)
    const failedOne = t.flow('bot2', { run_id: runOf(3) })
    await t.report(A, failedOne, {
      claim_id: await t.claimed(A, failedOne),
      status: 'failed',
      summary: '做不了',
      reason: '缺资料',
      idempotency_key: 'f-1',
    })
    const done = t.flow('bot2', { run_id: runOf(4) })
    await t.deliver(A, done, await t.claimed(A, done))
    const submission_id = t.e.store.taskSubmissions(done)[0]?.submission_id
    const seen = { seen_claim_id: claim, stop_confirmed: true }
    const seq = t.e.store.seq()
    for (const [id, action, body] of [
      [queued, 'claim', {}],
      [queued, 'cancel', {}],
      [running, 'cancel', {}],
      [running, 'handoff', { mode: 'reassign', to: 'helper', ...seen }],
      [running, 'handoff', { mode: 'takeover', ...seen }],
      [running, 'handoff', { mode: 'release', ...seen }],
      [failedOne, 'retry', {}],
      [done, 'accept', { submission_id }],
      [done, 'return', { submission_id, reason: '再改' }],
    ] as const) {
      const r = await t.e.post(`/v1/tasks/${id}/${action}`, body)
      expect([action, r.status, r.body.error?.code]).toEqual([action, 409, 'use_run_page'])
    }
    expect(t.e.store.seq()).toBe(seq)
  })
})

describe('审查规则', () => {
  test('私有任务交了结果，审查规则 0 次触发；别处交代的和没有来源的照旧', async () => {
    const t = await setup()
    writePrincipal(t.e.home, 'bot2', {
      ...ROLES.bot2.file,
      automation: [
        {
          id: 'audit',
          when: { on: 'delivered' },
          if: { check: 'deliverable_is', names: ['general'] },
          // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
          then: { open: 'review', goal: '看一下 {task} 交的结果单' },
        },
      ],
    })
    const automation = createAutomation({
      home: t.e.home,
      ledger: t.e.store,
      evidence: () => ({ kind: 'automated', reads_external: false }),
      hasCredential: () => true,
      knowledge: knowledgeSnapshots(raindownPaths(t.e.home).brain),
      registeredSecrets: t.e.registeredSecrets,
      now: t.e.clock,
    })
    const knowledge = await automation.takeKnowledge()
    /** 由 `actor` 建一张带来源的，helper 交；返回这份结果触发了几条事件。 */
    const fired = async (actor: string, basis: TaskBasis | undefined) => {
      const id = taskFrom(t.e.store, `t-any-${++made}`, basis, {
        workspace: WS,
        deliverable: t.deliverable,
        assignee: 'helper',
        by: actor,
      })
      const r = await t.deliver(B, id, await t.claimed(B, id))
      if (!r.body.ok) throw new Error(r.text)
      return must(
        automation.fireDelivered(id, r.body.data.submission.submission_id, false, knowledge),
      ).written
    }
    expect(await fired('role:bot', chatBasis)).toBe(0)
    expect(await fired('hub', flowBasis())).toBe(0)
    expect(await fired('role:bot', relayedBasis)).toBeGreaterThan(0)
    expect(await fired('user', undefined)).toBeGreaterThan(0)
  })
})

describe('重复建单', () => {
  const again = (e: Env, over: object = {}) =>
    e.roleCall(2, 'POST', '/v1/delivery-tasks', {
      workspace: WS,
      goal: '整理一下',
      assignee: 'bot2',
      idempotency_key: 'k1',
      ...over,
    })
  /** 查键时先看 `hit` 给不给，给 `undefined` 的照真的查：隔离以后撞不上，用它代替撞上的那一刻。 */
  const lookup =
    (hit: (store: LedgerStore) => ReturnType<LedgerStore['getTask']> | undefined) =>
    (store: LedgerStore): LedgerStore =>
      new Proxy(store, {
        get: (target, name) =>
          name === 'findTaskByIdempotencyKey'
            ? (key: string) => {
                const found = hit(store)
                return found === undefined ? store.findTaskByIdempotencyKey(key) : found
              }
            : Reflect.get(target, name),
      })

  test('普通建单、对话、别处交代、工作流用同一个原键：互不命中，各取回自己那张', async () => {
    const { e, deliverable } = await setup()
    const o = { workspace: WS, deliverable, assignee: 'bot2', key: 'k1' }
    taskFrom(e.store, 't-chat', chatBasis, o)
    taskFrom(e.store, 't-relayed', relayedBasis, o)
    const draft = flowDraft('t-flow', { workspace: WS, deliverable, role: 'bot2' })
    const withKey = (key: string) =>
      ({
        ...draft,
        payload: {
          ...draft.payload,
          contract: { ...(draft.payload as { contract: object }).contract, idempotency_key: key },
        },
      }) as EventInput
    ensureRunsOf(e.store, draft)
    must(e.store.append(withKey(`${taskKeyPrefix('hub', 'flow')}k1`), { actor: 'hub' }))

    const first = await again(e)
    expect(first.status).toBe(201)
    const id = first.body.data.task.id
    expect(['t-chat', 't-relayed', 't-flow']).not.toContain(id)
    expect(first.body.data.task.idempotency_key).toBe('k1')
    must(e.store.rebuild())
    const second = await again(e)
    expect(second.body.data).toEqual({ ...first.body.data, created: false })
    const of = (actor: string, entry: Parameters<typeof taskKeyPrefix>[1]) =>
      e.store.findTaskByIdempotencyKey(`${taskKeyPrefix(actor, entry)}k1`)?.id
    expect([
      of('role:bot', null),
      of('role:bot', 'chat'),
      of('role:bot', 'relayed'),
      of('hub', 'flow'),
      of('user', null),
      of('user', 'chat'),
    ]).toEqual([id, 't-chat', 't-relayed', 't-flow', undefined, undefined])
    // 账本按同一处规则核对：带着来源却用普通建单的键、别的入口的键，都写不进去。
    for (const key of ['k2', `${taskKeyPrefix('hub', 'chat')}k2`, taskKeyPrefix('hub', 'flow')]) {
      const r = e.store.append({ ...withKey(key), task_id: 't-bad' } as EventInput, {
        actor: 'hub',
      })
      expect(r.ok ? 'ok' : r.error.code).toBe('invalid_event')
    }
  })

  test('命中的那张建的人已经看不到：先核看不看得到，都是同一个冲突，不带任务信息；头一次没命中、写入前才命中的也一样', async () => {
    for (const misses of [0, 1]) {
      let asked = 0
      const { e, deliverable } = await setup(
        undefined,
        lookup((s) => (asked++ < misses ? null : (s.getTask('t-chat') ?? undefined))),
      )
      const o = { workspace: WS, deliverable, assignee: 'bot2' }
      taskFrom(e.store, 't-chat', chatBasis, o)
      const seq = e.store.seq()
      const texts: string[] = []
      for (const over of [{}, { owner_sign_off: true }, { workspace: OTHER_WS, assignee: 'bot' }]) {
        asked = 0
        const r = await again(e, over)
        expect([r.status, r.body.error.code]).toEqual([409, 'idempotency_conflict'])
        expect(asked).toBe(misses + 1)
        texts.push(r.text)
      }
      expect(new Set(texts).size).toBe(1)
      expect(texts[0]).not.toContain('t-chat')
      expect(texts[0]).not.toContain('整理一下')
      expect(e.store.seq()).toBe(seq)
    }
  })

  test('查到时还看得到、返回前换了手：再核一次，同样是冲突；没换手的照旧返回', async () => {
    let handoff = false
    let env!: Env
    const { e, deliverable } = await setup(
      undefined,
      lookup((s) => {
        const hit = s.getTask('t-self')
        if (hit !== null && handoff) {
          // 查重之后没有等待，这一步排在结果交回路由之前。
          queueMicrotask(() => {
            const r = env.store.append(
              {
                type: 'task.handed_off',
                task_id: 't-self',
                workspace: WS,
                payload: {
                  mode: 'reassign',
                  from_claim_id: null,
                  previous_claim_id: null,
                  previous_claimant: null,
                  stop_confirmed_claim_id: null,
                  to_claim: {
                    claim_id: `c-${'0'.repeat(16)}`,
                    claimant: 'role:bot2',
                    due_at: new Date(Date.now() + 3_600_000).toISOString(),
                  },
                },
              } as EventInput,
              { actor: 'user' },
            )
            must(r)
          })
        }
        return hit ?? undefined
      }),
    )
    env = e
    taskFrom(e.store, 't-self', { ...chatBasis, via: 'self' } as TaskBasis, {
      workspace: WS,
      deliverable,
      assignee: 'bot',
    })
    const seen = await again(e)
    expect(seen.body.data).toMatchObject({ created: false, task: { id: 't-self' } })
    handoff = true
    const hidden = await again(e)
    expect(e.store.activeClaim('t-self')?.claimant).toBe('role:bot2')
    expect([hidden.status, hidden.body.error.code]).toEqual([409, 'idempotency_conflict'])
    expect(hidden.text).not.toContain('t-self')
  })
})
