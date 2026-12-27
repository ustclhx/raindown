import { afterEach, describe, expect, test } from 'bun:test'
import type { TaskBasis } from '@raindown/core'
import { chatBasis, flowBasis, RUN, relayedBasis, sourcedLedger } from './basis-fixtures.ts'
import { deliveryEnv, type Env } from './delivery-fixtures.ts'
import { platformAnswerOf } from './ledger-helpers.ts'

/**
 * 归运行页管的任务，使用者在别处一样也办不了（add-task-sharing-rules D2，task-basis"绕过运行页"）。
 * 九个入口各走两遍：同一张任务带工作流来源时被拒、账本不动，去掉来源后同一个请求照常办成。
 */

const BOT = 2
const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

async function setup() {
  const basis = new Map<string, TaskBasis>()
  const e = await deliveryEnv({
    roles: true,
    service: { platformSignOff: () => true },
    servicesLedger: (store) => sourcedLedger(store, basis),
  })
  envs.push(e)
  const post = (id: string, action: string, body: object = {}) =>
    e.post(`/v1/tasks/${id}/${action}`, body)
  const claimed = async () => {
    const { id } = await e.create({ assignee: 'bot' })
    const r = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/claim`, {})
    return { id, claim: r.body.data.claim.claim_id as string }
  }
  const submitted = async () => {
    const c = await claimed()
    const r = await e.roleCall(BOT, 'POST', `/v1/tasks/${c.id}/report`, {
      claim_id: c.claim,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '见共享文档' },
    })
    return { ...c, submission: r.body.data.submission.submission_id as string }
  }
  return { e, basis, post, claimed, submitted }
}
type T = Awaited<ReturnType<typeof setup>>
type Act = () => Promise<{ status: number; code?: string; details?: unknown }>

const http = (r: Awaited<ReturnType<T['post']>>) => ({
  status: r.status,
  code: r.body.error?.code,
  details: r.body.error?.details,
})
const handoff =
  (mode: 'reassign' | 'takeover' | 'release') =>
  async (t: T): Promise<[string, Act]> => {
    const { id, claim } = await t.claimed()
    return [
      id,
      async () =>
        http(
          await t.post(id, 'handoff', {
            mode,
            seen_claim_id: claim,
            stop_confirmed: true,
            ...(mode === 'reassign' ? { to: 'bot2' } : {}),
          }),
        ),
    ]
  }

const ENTRIES: Record<string, (t: T) => Promise<[string, Act]>> = {
  本人按编号直接领: async (t) => {
    const { id } = await t.e.create()
    return [id, async () => http(await t.post(id, 'claim'))]
  },
  取消: async (t) => {
    const { id } = await t.claimed()
    return [id, async () => http(await t.post(id, 'cancel'))]
  },
  重试: async (t) => {
    const { id, claim } = await t.claimed()
    await t.e.roleCall(BOT, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: claim,
      status: 'failed',
      summary: '做不了',
      reason: '缺权限',
    })
    return [id, async () => http(await t.post(id, 'retry'))]
  },
  转给别人: handoff('reassign'),
  接管: handoff('takeover'),
  放回: handoff('release'),
  签收: async (t) => {
    const { id, submission } = await t.submitted()
    return [id, async () => http(await t.post(id, 'accept', { submission_id: submission }))]
  },
  退回: async (t) => {
    const { id, submission } = await t.submitted()
    return [
      id,
      async () => http(await t.post(id, 'return', { submission_id: submission, reason: '再改' })),
    ]
  },
  平台签收: async (t) => {
    const { id } = await t.submitted()
    const question = t.e.delivery.signOffQuestions().find((q) => q.task_id === id)
    if (question === undefined) throw new Error('没有这道题')
    return [
      id,
      async () => {
        const r = t.e.delivery.applyPlatformSignOff(
          question,
          { kind: 'accept' },
          platformAnswerOf(t.e.store, id),
        )
        return r.ok
          ? { status: 200 }
          : { status: 409, code: r.error.code, details: r.error.details }
      },
    ]
  },
}

describe('归运行页管的任务只能在运行页处理', () => {
  for (const [name, prepare] of Object.entries(ENTRIES)) {
    test(`${name}：返回 use_run_page 并带上是哪次运行，账本不动；没有来源的照常`, async () => {
      const t = await setup()
      const [id, act] = await prepare(t)
      const seq = t.e.store.seq()
      t.basis.set(id, flowBasis())
      expect(await act()).toEqual({
        status: 409,
        code: 'use_run_page',
        details: { run_id: RUN },
      })
      expect(t.e.store.seq()).toBe(seq)
      t.basis.delete(id)
      expect((await act()).status).toBe(200)
    })
  }

  test('已经完成的也不能在任务页退回；等平台签收的列表里没有它', async () => {
    const t = await setup()
    const { id, submission } = await t.submitted()
    t.basis.set(id, flowBasis())
    expect(t.e.delivery.signOffQuestions()).toEqual([])
    t.basis.delete(id)
    expect(t.e.delivery.signOffQuestions().map((q) => q.task_id)).toEqual([id])
    expect((await t.post(id, 'accept', { submission_id: submission })).status).toBe(200)
    t.basis.set(id, flowBasis())
    const back = await t.post(id, 'return', { submission_id: submission, reason: '再改' })
    expect(back.body.error.code).toBe('use_run_page')
  })

  test('对话里的和别处交代的不受限', async () => {
    const t = await setup()
    for (const basis of [chatBasis, relayedBasis]) {
      const { id } = await t.e.create({ assignee: 'bot' })
      t.basis.set(id, basis)
      expect((await t.post(id, 'cancel')).status).toBe(200)
    }
  })

  test('没有绑定角色、也不是本人的：和不存在一样，不透露它归哪儿管', async () => {
    const t = await setup()
    const { id } = await t.e.create({ assignee: 'bot' })
    t.basis.set(id, flowBasis())
    const caller = { kind: 'other', actor: 'worker:x' } as const
    const cancelled = t.e.tasks.cancelTask(id, { actor: caller.actor, caller })
    expect(cancelled.ok ? 'ok' : cancelled.error.code).toBe('not_found')
  })
})
