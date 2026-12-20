import { afterEach, describe, expect, test } from 'bun:test'
import type { Result } from '@raindown/core'
import { createDeliveryService, type DeliveryLedger } from '../src/delivery/service.ts'
import { deliveryEnv, type Env, OTHER_WS, REGISTERED, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'

/**
 * 交付服务的错误响应（第 4 节验收退回的三条）：错误不回显请求里的登记值与疑似密钥；
 * 上报先核领取再报字段问题；跨项目唤醒的上报错误区分不出别的项目里有没有某个编号。
 */

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await deliveryEnv()
  envs.push(e)
  return e
}

/** 运行时拼出的高置信疑似密钥（GitHub 令牌样式），不写成整段字面量。 */
const TOKEN_LIKE = ['gh', 'p_', 'A1b2C3d4'.repeat(4), 'E5f6'].join('')

describe('错误响应不回显请求里的值', () => {
  test('建、领、报、签、退五条路由：用样本命名的未知键 400，整个响应不含样本，提示与错误码还在，无写入', async () => {
    const e = await setup()
    const { task, claimId, submissionId } = await e.verifying()
    const t2 = await e.create()
    const routes: [string, Record<string, unknown>][] = [
      ['/v1/delivery-tasks', { goal: '整理反馈', workspace: WS }],
      [`/v1/tasks/${t2.id}/claim`, {}],
      [
        `/v1/tasks/${task.id}/report`,
        { claim_id: claimId, status: 'failed', summary: '做不了', reason: '缺' },
      ],
      [`/v1/tasks/${task.id}/accept`, { submission_id: submissionId }],
      [`/v1/tasks/${task.id}/return`, { submission_id: submissionId, reason: '不对' }],
    ]
    for (const sample of [REGISTERED, TOKEN_LIKE]) {
      for (const [path, body] of routes) {
        const seq = e.store.seq()
        const r = await e.post(path, { ...body, [sample]: 1 })
        expect(e.store.seq()).toBe(seq)
        expect(r.status).toBe(400)
        expect(r.body.error.code).toBe('invalid_arguments')
        expect(r.body.error.message).toContain('不认识的字段')
        expect(JSON.stringify(r.body)).not.toContain(sample)
      }
    }
    // 协议里另有含义的字段仍点名（交付任务带执行器）。
    const executor = await e.post('/v1/delivery-tasks', {
      goal: 'x',
      workspace: WS,
      executor: 'fake',
    })
    expect(executor.body.error.message).toContain('executor')
  })

  test('可选字段拼错：提示附上这个操作（或这个上报状态）可以填写的字段名，整个响应不含写错的键名，无写入', async () => {
    const e = await setup()
    const { task, claimId, submissionId } = await e.verifying()
    const t2 = await e.create()
    const c2 = await e.claim(t2.id)
    const cases: [string, Record<string, unknown>, string, string[]][] = [
      [
        '/v1/delivery-tasks',
        { goal: '整理反馈', workspace: WS, deliverble: 'general' },
        'deliverble',
        ['deliverable', 'idempotency_key'],
      ],
      [
        `/v1/tasks/${t2.id}/report`,
        {
          claim_id: c2,
          status: 'ready',
          summary: '好了',
          fields: { output: 'x' },
          idempotency_kye: 'k',
        },
        'idempotency_kye',
        ['idempotency_key', 'fields', 'claim_id'],
      ],
      [
        `/v1/tasks/${task.id}/accept`,
        { submission_id: submissionId, comments: '可以' },
        'comments',
        ['note', 'submission_id'],
      ],
    ]
    for (const [path, body, typo, hints] of cases) {
      const seq = e.store.seq()
      const r = await e.post(path, body)
      expect(e.store.seq()).toBe(seq)
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('invalid_arguments')
      for (const hint of hints) expect(r.body.error.message).toContain(hint)
      expect(JSON.stringify(r.body)).not.toContain(typo)
    }
    // 上报状态决定可填的字段：failed 的提示里有 reason，没有 fields。
    const failed = await e.report(task.id, {
      claim_id: claimId,
      status: 'failed',
      summary: '做不了',
      reson: '缺',
    })
    expect(failed.status).toBe(400)
    expect(failed.body.error.message).toContain('reason')
    expect(failed.body.error.message).not.toContain('fields')
    expect(JSON.stringify(failed.body)).not.toContain('reson')
  })

  test('结果单字段用样本作键且值类型错误：400，路径与说明都不含样本，字段提示还在，无写入', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    for (const sample of [REGISTERED, TOKEN_LIKE]) {
      const seq = e.store.seq()
      const r = await e.report(task.id, {
        claim_id: claimId,
        status: 'ready',
        summary: '好了',
        fields: { [sample]: {}, output: 'x' },
      })
      expect(e.store.seq()).toBe(seq)
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('invalid_arguments')
      expect(r.body.error.message).toContain('字段值应为文本、数字或文本列表')
      expect(JSON.stringify(r.body)).not.toContain(sample)
    }
  })

  test('错误的字段类型：提示写出字段与期望类型，不写收到的值', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const cases: [string, Record<string, unknown>][] = [
      ['/v1/delivery-tasks', { goal: [REGISTERED], workspace: WS }],
      [
        `/v1/tasks/${task.id}/report`,
        { claim_id: claimId, status: 'failed', summary: '做不了', reason: { x: TOKEN_LIKE } },
      ],
      [`/v1/tasks/${task.id}/return`, { submission_id: [TOKEN_LIKE], reason: REGISTERED }],
    ]
    for (const [path, body] of cases) {
      const seq = e.store.seq()
      const r = await e.post(path, body)
      expect(e.store.seq()).toBe(seq)
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('invalid_arguments')
      expect(r.body.error.message).toMatch(/(goal|reason|submission_id)：类型错误，应为 string/)
      const text = JSON.stringify(r.body)
      expect(text).not.toContain(REGISTERED)
      expect(text).not.toContain(TOKEN_LIKE)
    }
  })

  test('负责人不是本人：owner_not_allowed 只提示负责人必须是 user，不插入请求值，无任务', async () => {
    const e = await setup()
    for (const owner of [REGISTERED, TOKEN_LIKE, 'claude']) {
      const seq = e.store.seq()
      const r = await e.post('/v1/delivery-tasks', { goal: '整理反馈', workspace: WS, owner })
      expect(e.store.seq()).toBe(seq)
      expect(r.status).toBe(403)
      expect(r.body.error.code).toBe('owner_not_allowed')
      expect(r.body.error.message).toContain('user')
      expect(JSON.stringify(r.body)).not.toContain(owner)
    }
  })
})

describe('上报先核领取再报字段问题', () => {
  const options = [
    { label: 'A', description: '甲' },
    { label: 'B', description: '乙' },
  ]
  /** 格式正确的一份与三份字段有误的（布尔字段值、空结论、提问缺推荐项）。 */
  const bodies = (claimId: string) => [
    { claim_id: claimId, status: 'ready', summary: '好了', fields: { output: '见文档' } },
    { claim_id: claimId, status: 'ready', summary: '好了', fields: { output: false } },
    { claim_id: claimId, status: 'ready', summary: '', fields: { output: '见文档' } },
    { claim_id: claimId, status: 'question', summary: '问一下', question: '用哪个？', options },
  ]

  /** 计数 submissionByKey 的交付服务；`claims` 可换掉某个任务的领取历史。 */
  function spied(e: Env, claims?: (id: string) => ReturnType<Env['store']['taskClaims']> | null) {
    let lookups = 0
    const ledger = {
      ...e.store,
      submissionByKey: (...args: Parameters<Env['store']['submissionByKey']>) => {
        lookups++
        return e.store.submissionByKey(...args)
      },
      taskClaims: (id: string) => claims?.(id) ?? e.store.taskClaims(id),
    } as DeliveryLedger
    const service = createDeliveryService({
      ledger,
      home: e.home,
      workspaceExists: () => true,
      registeredSecrets: e.registeredSecrets,
    })
    return { service, lookups: () => lookups }
  }

  const code = (r: Result<unknown>) => (r.ok ? 'ok' : r.error.code)

  async function expectSame(e: Env, taskId: string, claimId: string, want: string, s = spied(e)) {
    const seq = e.store.seq()
    const results = bodies(claimId).map((b) =>
      s.service.report(taskId, b, { caller: { kind: 'user' } }),
    )
    expect(results.map(code)).toEqual([want, want, want, want])
    for (const r of results) expect(r as Result<unknown>).toEqual(results[0] as Result<unknown>)
    expect(s.lookups()).toBe(0)
    expect(e.store.seq()).toBe(seq)
  }

  test('别的任务的领取编号：四份请求都 claim_not_found，不查提交', async () => {
    const e = await setup()
    const a = await e.create()
    const b = await e.create()
    const claimA = await e.claim(a.id)
    await e.claim(b.id)
    await expectSame(e, b.id, claimA, 'claim_not_found')
    const http = []
    for (const body of bodies(claimA)) http.push(await e.report(b.id, body))
    for (const r of http) {
      expect(r.status).toBe(404)
      expect(r.body).toEqual(http[0]?.body as Record<string, unknown>)
    }
  })

  test('受控的异主历史领取：四份请求都 not_claimant，不查提交', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const foreign = e.store.taskClaims(task.id).map((c) => ({ ...c, claimant: 'claude' }))
    const s = spied(e, (id) => (id === task.id ? foreign : null))
    await expectSame(e, task.id, claimId, 'not_claimant', s)
  })

  test('失败结束与取消结束的领取：四份请求都 claim_inactive，不查提交，经路由的完整响应也相同', async () => {
    const e = await setup()
    const failed = await e.create()
    const failedClaim = await e.claim(failed.id)
    must(
      e.delivery.report(
        failed.id,
        { claim_id: failedClaim, status: 'failed', summary: '做不了', reason: '缺' },
        { caller: { kind: 'user' } },
      ),
    )
    const cancelled = await e.create()
    const cancelledClaim = await e.claim(cancelled.id)
    must(e.tasks.cancelTask(cancelled.id, { actor: 'user', caller: { kind: 'user' } }))
    for (const [id, claimId] of [
      [failed.id, failedClaim],
      [cancelled.id, cancelledClaim],
    ] as const) {
      await expectSame(e, id, claimId, 'claim_inactive')
      const http = []
      for (const body of bodies(claimId)) http.push(await e.report(id, body))
      for (const r of http) {
        expect(r.status).toBe(409)
        expect(r.body).toEqual(http[0]?.body as Record<string, unknown>)
      }
    }
  })

  test('缺领取编号或格式不对仍是 400；有效领取下字段问题照常报出', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    for (const claim of [undefined, 'c-short', 5]) {
      const r = await e.report(task.id, {
        ...(claim === undefined ? {} : { claim_id: claim }),
        status: 'ready',
        summary: '好了',
        fields: { output: false },
      })
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('invalid_arguments')
      expect(r.body.error.message).toContain('claim_id')
    }
    const wrong = await e.report(task.id, bodies(claimId)[1] as Record<string, unknown>)
    expect(wrong.status).toBe(400)
    expect(wrong.body.error.message).toContain('output')
  })

  test('正常签收结束的领取仍可按键取回旧回执', async () => {
    const e = await setup()
    const { task, claimId, submissionId } = await e.verifying()
    must(
      e.delivery.acceptTask(task.id, { submission_id: submissionId }, { caller: { kind: 'user' } }),
    )
    const s = spied(e)
    const r = must(
      s.service.report(
        task.id,
        {
          claim_id: claimId,
          status: 'ready',
          summary: '整理好了',
          fields: { output: '见共享文档第三节' },
        },
        { caller: { kind: 'user' } },
      ),
    )
    expect(r).toMatchObject({ seq: null })
    expect('submission' in r && r.submission).toMatchObject({
      submission_id: submissionId,
      duplicate: true,
    })
    expect(s.lookups()).toBe(1)
  })
})

describe('跨项目唤醒的上报', () => {
  test('同一唤醒令牌对别的项目的托管、别的项目的交付、不存在的编号：完整响应相等，无写入', async () => {
    const e = await setup()
    const managed = must(
      await e.tasks.createTask(
        { goal: '托管任务', workspace: WS, role: 'developer', executor: 'fake' },
        { actor: 'user' },
      ),
    ).task
    const delivery = await e.create()
    const { token } = await e.wakeToken('instruction', OTHER_WS)
    const body = { status: 'progress', summary: '进展' }
    const responses = []
    for (const id of [managed.id, delivery.id, 't-20261024-000000-abcdef']) {
      const seq = e.store.seq()
      responses.push(
        await e.call('POST', `/v1/tasks/${id}/report`, body, { Authorization: `Bearer ${token}` }),
      )
      expect(e.store.seq()).toBe(seq)
    }
    for (const r of responses) {
      expect(r.status).toBe(responses[0]?.status as number)
      expect(r.body).toEqual(responses[0]?.body as Record<string, unknown>)
    }
    expect(responses[0]?.status).toBe(403)
    // 同项目可见的托管任务仍只接受本任务的派工令牌。
    const same = await e.wakeToken('instruction', WS)
    const visible = await e.call('POST', `/v1/tasks/${managed.id}/report`, body, {
      Authorization: `Bearer ${same.token}`,
    })
    expect(visible.body.error.code).toBe('forbidden')
    // 本人对不存在的编号仍是 404。
    const mine = await e.report('t-20261024-000000-abcdef', body)
    expect(mine.status).toBe(404)
    expect(mine.body.error.code).toBe('not_found')
  })
})
