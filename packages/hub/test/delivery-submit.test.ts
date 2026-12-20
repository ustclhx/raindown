import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type DeliverableSpec,
  normalizeSheet,
  SUBMISSION_MAX_BYTES,
  sheetBytes,
  taskReportData,
} from '@raindown/core'
import {
  actorPolicy,
  claimPolicy,
  createDeliveryService,
  type DeliveryLedger,
} from '../src/delivery/service.ts'
import { deliveryEnv, type Env, REGISTERED, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'

/**
 * 领取与交结果单（add-delivery-tasks 第 4 节）：delivery-tasks "领取记录""上报必须指明领取""交结果单"
 * "缺项当场拒收""重复提交与冲突""提问、报卡住与报失败"，worker-report 交付部分与大小限额。
 */

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup(opts?: Parameters<typeof deliveryEnv>[0]) {
  const e = await deliveryEnv(opts)
  envs.push(e)
  return e
}

const writeDeliverable = (e: Env, name: string, yaml: string) =>
  writeFileSync(join(e.home, 'config', 'deliverables', `${name}.yaml`), yaml)

/** `output` 与 `link` 都必填的约定。 */
const TWO_REQUIRED = [
  'title: 两项必填',
  'fields:',
  '  - name: output',
  '    label: 产出在哪',
  '    type: text',
  '  - name: link',
  '    label: 链接',
  '    type: evidence',
  'checks:',
  '  - checker: required_fields',
  '    params:',
  '      fields: [output, link]',
  '  - checker: human_confirm',
].join('\n')

/** 运行时拼出带访问令牌的网址，源码里不出现整段样例。 */
const tokenUrl = () =>
  `https://example.com/report?${['access', 'token'].join('_')}=${'Zx9'.repeat(12)}`

/** 断言被拒且账本没有任何变化。 */
async function unchanged<T>(e: Env, id: string, run: () => Promise<T>): Promise<T> {
  const seq = e.store.seq()
  const status = e.store.getTask(id)?.status
  const r = await run()
  expect(e.store.seq()).toBe(seq)
  expect(e.store.getTask(id)?.status).toBe(status)
  return r
}

describe('领取', () => {
  test('使用者领取：task.claimed，任务 running，show 显示领取编号、领取人、本人凭据、领取有效；attempt 不变', async () => {
    const e = await setup()
    const task = await e.create()
    const r = await e.post(`/v1/tasks/${task.id}/claim`)
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ claimed: true, task: { status: 'running', attempt: 0 } })
    const claimId = r.body.data.claim.claim_id
    expect(claimId).toMatch(/^c-[0-9a-f]{16}$/)
    expect(e.types(task.id)).toEqual(['task.created', 'task.claimed'])
    const shown = await e.show(task.id)
    expect(shown.task.started_at).not.toBeNull()
    expect(shown.attempts).toEqual([])
    expect(shown.delivery.claims).toEqual([
      expect.objectContaining({
        claim_id: claimId,
        claimant: 'user',
        credential: { kind: 'user' },
        due_at: null,
        state: 'active',
      }),
    ])
  })

  test('重复领取：串行与并发都返回原领取、claimed 为假；对 queued 并发首次领取只有一次为真', async () => {
    const e = await setup()
    const task = await e.create()
    const first = await Promise.all([
      e.post(`/v1/tasks/${task.id}/claim`),
      e.post(`/v1/tasks/${task.id}/claim`),
    ])
    expect(first.map((r) => r.body.data.claimed).sort()).toEqual([false, true])
    const claimId = first[0]?.body.data.claim.claim_id
    expect(first[1]?.body.data.claim.claim_id).toBe(claimId)
    const again = await e.post(`/v1/tasks/${task.id}/claim`)
    expect(again.body.data).toMatchObject({ claimed: false, claim: { claim_id: claimId } })
    const both = await Promise.all([
      e.post(`/v1/tasks/${task.id}/claim`),
      e.post(`/v1/tasks/${task.id}/claim`),
    ])
    expect(both.map((r) => r.body.data.claimed)).toEqual([false, false])
    expect(e.types(task.id).filter((t) => t === 'task.claimed')).toHaveLength(1)
  })

  test('不能领取的状态：done 的任务 not_claimable，仍为 done', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    must(
      e.delivery.acceptTask(task.id, { submission_id: submissionId }, { caller: { kind: 'user' } }),
    )
    const r = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/claim`))
    expect(r.status).toBe(409)
    expect(r.body.error.code).toBe('not_claimable')
    expect(e.store.getTask(task.id)?.status).toBe('done')
  })

  test('agent 领取（直连 HTTP 降级身份）：user_only，任务保持 queued', async () => {
    const e = await setup()
    const task = await e.create()
    const r = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/claim`, {}, 'codex'))
    expect(r.status).toBe(403)
    expect(r.body.error.code).toBe('user_only')
    expect(e.store.getTask(task.id)?.status).toBe('queued')
  })

  test('托管任务不能领取：wrong_task_kind', async () => {
    const e = await setup()
    const managed = must(
      await e.tasks.createTask(
        { goal: '托管', workspace: WS, role: 'dev', executor: 'fake' },
        { actor: 'user' },
      ),
    ).task
    const r = await unchanged(e, managed.id, () => e.post(`/v1/tasks/${managed.id}/claim`))
    expect(r.body.error.code).toBe('wrong_task_kind')
  })

  test('claimPolicy：别人持有返回 already_claimed', async () => {
    const e = await setup()
    const task = await e.create()
    const other = {
      claim_id: 'c-0000000000000001',
      task_id: task.id,
      claimant: 'claude',
      credential: { kind: 'user' as const },
      due_at: null,
      assigned_by: null,
      paused_at: null,
      claimed_at: task.created_at,
      state: 'active' as const,
      ended_at: null,
      end_reason: null,
    }
    const r = claimPolicy(task, other)
    expect(r.ok ? 'ok' : r.error.code).toBe('already_claimed')
    // 身份判定在 actorPolicy（add-role-claims D5）：降级身份领取仍是 user_only。
    const agent = actorPolicy({ kind: 'other', actor: 'claude' }, '领取交付任务', { role: 'any' })
    expect(agent.ok ? 'ok' : agent.error.code).toBe('user_only')
  })
})

describe('上报必须指明领取', () => {
  test('冒用身份：结果单有误、键命中、键未命中三种请求的回复完全相同，都是 user_only，不写事件', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    await e.submitted(task.id, claimId, { idempotency_key: 'hit' })
    // 退回后键命中旧提交仍可取回回执，这里确认三种请求对本人确实不同。
    must(
      e.delivery.returnTask(
        task.id,
        {
          submission_id: e.store.taskSubmissions(task.id)[0]?.submission_id,
          reason: '再看看',
        },
        { caller: { kind: 'user' } },
      ),
    )
    const requests = [
      { claim_id: claimId, status: 'ready', summary: '整理好了', fields: { nope: 'x' } },
      {
        claim_id: claimId,
        status: 'ready',
        summary: '整理好了',
        fields: { output: '见共享文档第三节' },
        idempotency_key: 'hit',
      },
      {
        claim_id: claimId,
        status: 'ready',
        summary: '另一份',
        fields: { output: '见共享文档' },
        idempotency_key: 'miss',
      },
    ]
    // 逐个发送：第三个请求依赖前两个之后的状态。
    const asUser = []
    for (const b of requests) asUser.push(await e.report(task.id, b))
    expect(asUser.map((r) => (r.body.ok ? `ok:${r.body.data.seq}` : r.body.error.code))).toEqual([
      'submission_rejected',
      'ok:null',
      expect.stringMatching(/^ok:\d+$/),
    ])
    // 还原到已退回、进行中的状态，再用冒用身份重放三种请求。
    const sub = e.store.pendingSubmission(task.id)
    must(
      e.delivery.returnTask(
        task.id,
        { submission_id: sub?.submission_id, reason: '再看看' },
        {
          caller: { kind: 'user' },
        },
      ),
    )
    const seq = e.store.seq()
    const forged = []
    for (const b of requests) forged.push(await e.report(task.id, b, 'claude'))
    for (const r of forged) {
      expect(r.status).toBe(403)
      expect(r.body).toEqual(forged[0]?.body as Record<string, unknown>)
      expect(r.body.error.code).toBe('user_only')
      expect(r.body.error.details).not.toHaveProperty('problems')
    }
    expect(e.store.seq()).toBe(seq)
  })

  test('领取归属：别的任务的领取编号 claim_not_found；受控的异主历史领取 not_claimant；不存在的任务 not_found', async () => {
    const e = await setup()
    const a = await e.create()
    const b = await e.create()
    const claimA = await e.claim(a.id)
    await e.claim(b.id)
    const body = (claimId: string) => ({
      claim_id: claimId,
      status: 'ready',
      summary: '好了',
      fields: { output: 'x' },
    })
    const wrong = await unchanged(e, b.id, () => e.report(b.id, body(claimA)))
    expect(wrong.status).toBe(404)
    expect(wrong.body.error.code).toBe('claim_not_found')
    const missing = await e.report('t-20261024-000000-abcdef', body(claimA))
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('not_found')

    // 受控的读取夹具：本人可见的请求，账本里的历史领取属于别人（本期账本不会写出这种领取）。
    const foreign = { ...must(e.delivery.claimTask(a.id, {}, { caller: { kind: 'user' } })).claim }
    const ledger: DeliveryLedger = {
      ...e.store,
      taskClaims: (id: string) =>
        id === a.id ? [{ ...foreign, claimant: 'claude' }] : e.store.taskClaims(id),
    } as DeliveryLedger
    const service = createDeliveryService({
      ledger,
      home: e.home,
      workspaceExists: () => true,
      registeredSecrets: e.registeredSecrets,
    })
    const seq = e.store.seq()
    const r = service.report(a.id, body(foreign.claim_id), { caller: { kind: 'user' } })
    expect(r.ok ? 'ok' : r.error.code).toBe('not_claimant')
    expect(e.store.seq()).toBe(seq)
  })

  test('失败重领后旧请求迟到：旧编号的四类上报都 claim_inactive，探知不到旧提交；新领取复用同键成功', async () => {
    const e = await setup()
    const task = await e.create()
    const old = await e.claim(task.id)
    // 第一轮用键 k 交过一份并被退回，然后报失败。
    const firstSub = await e.submitted(task.id, old, { idempotency_key: 'k' })
    must(
      e.delivery.returnTask(
        task.id,
        { submission_id: firstSub, reason: '不对' },
        { caller: { kind: 'user' } },
      ),
    )
    expect(
      (
        await e.report(task.id, {
          claim_id: old,
          status: 'failed',
          summary: '做不了',
          reason: '缺权限',
        })
      ).body.ok,
    ).toBe(true)
    must(await e.tasks.retryTask(task.id, { actor: 'user', caller: { kind: 'user' } }))
    const fresh = await e.claim(task.id)
    expect(fresh).not.toBe(old)
    const late = [
      { claim_id: old, status: 'failed', summary: '迟到的失败', reason: '网络' },
      {
        claim_id: old,
        status: 'question',
        summary: '问一下',
        question: '用哪个？',
        options: [
          { label: 'A', description: '甲' },
          { label: 'B', description: '乙' },
        ],
        recommended: 'A',
      },
      { claim_id: old, status: 'blocked', summary: '卡住', missing: '账号', tried: '重置' },
      // 同内容同键：探知不到旧提交
      {
        claim_id: old,
        status: 'ready',
        summary: '整理好了',
        fields: { output: '见共享文档第三节' },
        idempotency_key: 'k',
      },
      // 不同内容同键
      {
        claim_id: old,
        status: 'ready',
        summary: '换了内容',
        fields: { output: '别处' },
        idempotency_key: 'k',
      },
    ]
    for (const body of late) {
      const r = await unchanged(e, task.id, () => e.report(task.id, body))
      expect(r.status).toBe(409)
      expect(r.body.error.code).toBe('claim_inactive')
      expect(JSON.stringify(r.body)).not.toContain(firstSub)
    }
    expect(e.store.getTask(task.id)?.status).toBe('running')
    const again = await e.submit(task.id, fresh, { idempotency_key: 'k' })
    expect(again.body.data.seq).toBeGreaterThan(0)
    expect(again.body.data.submission).toMatchObject({ claim_id: fresh, duplicate: false })
    // 两条领取记录：旧的失败结束，新的有效；没有派工。
    const shown = await e.show(task.id)
    expect(
      shown.delivery.claims.map((c: { state: string; end_reason: string | null }) => [
        c.state,
        c.end_reason,
      ]),
    ).toEqual([
      ['ended', 'failed'],
      ['active', null],
    ])
    expect(shown.attempts).toEqual([])
    expect(shown.task.attempt).toBe(0)
  })
})

describe('交结果单', () => {
  test('交齐：经真实 HubClient 交两次，第一次带正整数序号与回执，第二次序号为空、回执相同，都被客户端接受', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const body = {
      claim_id: claimId,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '见共享文档第三节', evidence: ['commit:abcdef1', 'path:docs/report.md'] },
    }
    const client = e.client()
    const first = must(await client.request('tasks-report', body, task.id))
    expect(taskReportData.safeParse(first).success).toBe(true)
    if (!('submission' in first)) throw new Error('应返回回执')
    expect(first.seq).toBeGreaterThan(0)
    expect(first.submission).toMatchObject({
      task_id: task.id,
      claim_id: claimId,
      state: 'pending',
      duplicate: false,
      status: 'verifying',
      checks: [
        { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
        {
          index: 1,
          checker: 'human_confirm',
          phase: 'review',
          outcome: 'needs_human',
          prompt: '对照任务目标，看一眼产出是否符合',
        },
      ],
    })
    expect(JSON.stringify(first)).not.toMatch(/submit_key|digest/)
    const second = must(await client.request('tasks-report', body, task.id))
    if (!('submission' in second)) throw new Error('应返回回执')
    expect(second.seq).toBeNull()
    expect(second.submission).toEqual({ ...first.submission, duplicate: true })
    expect(e.types(task.id).filter((t) => t === 'task.submitted')).toHaveLength(1)
    // 托管上报的成功响应同样被客户端接受（tasks-report 的两种格式）。
    const managed = await e.managedLease()
    const managedClient = new (client.constructor as typeof import('@raindown/core').HubClient)({
      home: e.home,
      actor: 'developer',
      token: managed.token,
      fetch: async (req) => e.app.fetch(req),
    })
    const progress = must(
      await managedClient.request(
        'tasks-report',
        { status: 'progress', summary: '已完成数据层改动' },
        managed.task.id,
      ),
    )
    expect(progress).toEqual({ seq: expect.any(Number), attempt: 1 })
  })

  test('缺两项：一次列出 output 与 link 两条问题，任务仍 running，最大序号不变', async () => {
    const e = await setup()
    writeDeliverable(e, 'two', TWO_REQUIRED)
    const task = await e.create({ deliverable: 'two' })
    const claimId = await e.claim(task.id)
    const r = await unchanged(e, task.id, () =>
      e.report(task.id, { claim_id: claimId, status: 'ready', summary: '好了', fields: {} }),
    )
    expect(r.status).toBe(422)
    expect(r.body.error.code).toBe('submission_rejected')
    expect(
      r.body.error.details.problems.map((p: { field: string; code: string }) => [p.field, p.code]),
    ).toEqual([
      ['output', 'missing'],
      ['link', 'missing'],
    ])
    // 命令行失败时只显示 message：message 本身逐行列出"字段：问题"。
    expect(r.body.error.message.split('\n')).toHaveLength(3)
    expect(r.body.error.message).toContain('output：')
    expect(e.store.getTask(task.id)?.status).toBe('running')
  })

  test('补齐后用原键重交：被拒收的那次没有占用键', async () => {
    const e = await setup()
    writeDeliverable(e, 'two', TWO_REQUIRED)
    const task = await e.create({ deliverable: 'two' })
    const claimId = await e.claim(task.id)
    const base = { claim_id: claimId, status: 'ready', summary: '好了', idempotency_key: 'k1' }
    expect((await e.report(task.id, { ...base, fields: {} })).body.error.code).toBe(
      'submission_rejected',
    )
    const r = await e.report(task.id, {
      ...base,
      fields: { output: '在这里', link: ['https://example.com/a'] },
    })
    expect(r.body.data.submission.status).toBe('verifying')
  })

  test('证据里有密钥：外层 submission_rejected（422），问题代码 secret_suspected，不回显；已登记值同样', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    for (const ref of [tokenUrl(), `path:notes/${REGISTERED}.md`]) {
      const r = await unchanged(e, task.id, () =>
        e.submit(task.id, claimId, { fields: { output: '见附件', evidence: [ref] } }),
      )
      expect(r.status).toBe(422)
      expect(r.body.error.code).toBe('submission_rejected')
      expect(r.body.error.details.problems).toEqual([
        expect.objectContaining({ field: 'evidence', code: 'secret_suspected' }),
      ])
      expect(JSON.stringify(r.body)).not.toContain(ref)
      expect(JSON.stringify(r.body)).not.toContain(REGISTERED)
    }
  })

  test('一单多种问题：未知字段、漏填、证据含密钥一次列全，键与已退回的提交相同也不返回旧回执', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const old = await e.submitted(task.id, claimId, { idempotency_key: 'same' })
    must(
      e.delivery.returnTask(
        task.id,
        { submission_id: old, reason: '缺截图' },
        { caller: { kind: 'user' } },
      ),
    )
    const r = await unchanged(e, task.id, () =>
      e.submit(task.id, claimId, {
        idempotency_key: 'same',
        fields: { extra: '多出来的', evidence: [tokenUrl()] },
      }),
    )
    expect(r.body.error.code).toBe('submission_rejected')
    expect(
      r.body.error.details.problems
        .map((p: { field: string; code: string }) => `${p.field}:${p.code}`)
        .sort(),
    ).toEqual(['evidence:secret_suspected', 'extra:unknown_field', 'output:missing'])
    expect(r.body.data).toBeUndefined()
    expect(JSON.stringify(r.body)).not.toContain(old)
  })

  test('结构问题按字段去重：值不合法的必填字段只报一次', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const r = await e.submit(task.id, claimId, { fields: { output: 12 } })
    expect(r.body.error.details.problems).toEqual([
      expect.objectContaining({ field: 'output', code: 'invalid' }),
    ])
  })
})

describe('重复提交与冲突', () => {
  test('网络重试：verifying 时与签收后各重发一次，同一提交编号、序号为空，签收后带签收决定', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const send = () => e.submit(task.id, claimId, { idempotency_key: 'net' })
    const first = await send()
    const id = first.body.data.submission.submission_id
    const retry = await send()
    expect(retry.body.data).toMatchObject({
      seq: null,
      submission: { submission_id: id, duplicate: true, status: 'verifying', state: 'pending' },
    })
    expect(retry.body.data.submission.decision).toBeUndefined()
    must(e.delivery.acceptTask(task.id, { submission_id: id }, { caller: { kind: 'user' } }))
    const after = await send()
    expect(after.body.data).toMatchObject({
      seq: null,
      submission: {
        submission_id: id,
        duplicate: true,
        status: 'done',
        state: 'accepted',
        decision: { by: 'user', self_confirmed: true },
      },
    })
    expect(e.types(task.id).filter((t) => t === 'task.submitted')).toHaveLength(1)
  })

  test('同键不同内容：串行与并发都只有一份成功，另一份 submission_conflict', async () => {
    const e = await setup()
    for (const mode of ['serial', 'parallel'] as const) {
      const task = await e.create()
      const claimId = await e.claim(task.id)
      const send = (summary: string) =>
        e.submit(task.id, claimId, { idempotency_key: 'k', summary })
      const results =
        mode === 'serial'
          ? [await send('结论甲'), await send('结论乙')]
          : await Promise.all([send('结论甲'), send('结论乙')])
      expect(results.filter((r) => r.body.ok)).toHaveLength(1)
      const conflict = results.find((r) => !r.body.ok)
      expect(conflict?.status).toBe(409)
      expect(conflict?.body.error.code).toBe('submission_conflict')
      expect(e.types(task.id).filter((t) => t === 'task.submitted')).toHaveLength(1)
    }
  })

  test('被退回后原样重交（两次都不带键）：返回那份已退回的回执与退回原因，任务保持 running', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const id = await e.submitted(task.id, claimId)
    must(
      e.delivery.returnTask(
        task.id,
        { submission_id: id, reason: '缺少截图' },
        { caller: { kind: 'user' } },
      ),
    )
    const r = await unchanged(e, task.id, () => e.submit(task.id, claimId))
    expect(r.body.data).toMatchObject({
      seq: null,
      submission: {
        submission_id: id,
        duplicate: true,
        state: 'returned',
        status: 'running',
        decision: { by: 'user', text: '缺少截图' },
      },
    })
  })

  test('换键原样再送审：作为新提交入账，任务变为 verifying', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const id = await e.submitted(task.id, claimId, { idempotency_key: 'a' })
    must(
      e.delivery.returnTask(
        task.id,
        { submission_id: id, reason: '再看看' },
        { caller: { kind: 'user' } },
      ),
    )
    const r = await e.submit(task.id, claimId, { idempotency_key: 'b' })
    expect(r.body.data.seq).toBeGreaterThan(0)
    expect(r.body.data.submission.submission_id).not.toBe(id)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
  })

  test('不同任务使用相同的键（也与建任务的幂等键相同）：各自成功', async () => {
    const e = await setup()
    const a = await e.create({ idempotency_key: 'shared' })
    const b = await e.create()
    const ca = await e.claim(a.id)
    const cb = await e.claim(b.id)
    const ra = await e.submit(a.id, ca, { idempotency_key: 'shared' })
    const rb = await e.submit(b.id, cb, { idempotency_key: 'shared' })
    expect(ra.body.data.submission.duplicate).toBe(false)
    expect(rb.body.data.submission.duplicate).toBe(false)
  })
})

describe('提问、报卡住与报失败', () => {
  const options = [
    { label: 'A', description: '简短标题' },
    { label: 'B', description: '详细标题' },
  ]

  test('报无需处理：progress 与 dropped 都 report_status_unsupported，任务状态不变', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    for (const status of ['progress', 'dropped']) {
      const r = await unchanged(e, task.id, () =>
        e.report(task.id, { claim_id: claimId, status, summary: '没什么要做的' }),
      )
      expect(r.status).toBe(422)
      expect(r.body.error.code).toBe('report_status_unsupported')
      expect(r.body.error.message).toContain('failed')
    }
  })

  test('提问缺推荐项、推荐项不是选项标签：invalid_arguments，不写事件，仍 running', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    for (const extra of [{}, { recommended: 'C' }]) {
      const r = await unchanged(e, task.id, () =>
        e.report(task.id, {
          claim_id: claimId,
          status: 'question',
          summary: '需要选定标题',
          question: '标题用哪个？',
          options,
          ...extra,
        }),
      )
      expect(r.body.error.code).toBe('invalid_arguments')
      expect(e.store.getTask(task.id)?.status).toBe('running')
    }
  })

  test('提问带合法推荐项：任务 blocked，问题、选项与推荐项原样写入账本', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const r = await e.report(task.id, {
      claim_id: claimId,
      status: 'question',
      summary: '需要选定标题',
      question: '标题用哪个？',
      options,
      recommended: 'A',
    })
    expect(r.body.data).toEqual({ seq: expect.any(Number) })
    const blocked = e.events(task.id).at(-1)
    expect(blocked?.type).toBe('task.blocked')
    expect(blocked?.actor).toBe('user')
    expect(blocked?.payload).toEqual({
      reason: 'question',
      message: '需要选定标题',
      question: { text: '标题用哪个？', options, recommended: 'A' },
      basis: 'reported',
      no_delegate: true,
      lease_held: false,
    })
    expect(e.store.getTask(task.id)?.status).toBe('blocked')
  })

  test('报卡住与报失败：blocked(other) 记缺什么、试过什么；failed 结束任务并结束领取', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    await e.report(task.id, {
      claim_id: claimId,
      status: 'blocked',
      summary: '登录不了',
      missing: '测试账号',
      tried: '重置密码',
    })
    expect(e.events(task.id).at(-1)?.payload).toMatchObject({
      reason: 'other',
      missing: '测试账号',
      tried: '重置密码',
      basis: 'reported',
      no_delegate: true,
    })
    // 卡住时不能再交结果单或报失败（只在 running 时接受）。
    const notRunning = await unchanged(e, task.id, () =>
      e.report(task.id, { claim_id: claimId, status: 'failed', summary: '算了', reason: '放弃' }),
    )
    expect(notRunning.body.error.code).toBe('not_running')

    const t2 = await e.create()
    const c2 = await e.claim(t2.id)
    const failed = await e.report(t2.id, {
      claim_id: c2,
      status: 'failed',
      summary: '做不了',
      reason: '没有权限',
    })
    expect(failed.body.data.seq).toBeGreaterThan(0)
    expect(e.events(t2.id).at(-1)).toMatchObject({
      type: 'task.failed',
      payload: { message: '没有权限' },
    })
    expect(e.store.activeClaim(t2.id)).toBeNull()
  })

  test('交付任务带网址交付物或交回：invalid_arguments，提示改用结果单字段，最大序号不变', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    for (const extra of [
      { deliverables: ['https://github.com/o/r/pull/1'] },
      { handback: { pr_event_seq: 1, reason: '交回' } },
    ]) {
      const r = await unchanged(e, task.id, () => e.submit(task.id, claimId, extra))
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('invalid_arguments')
      expect(JSON.stringify(r.body.error)).toContain('fields')
    }
  })
})

describe('派工令牌与交付任务', () => {
  test('用派工令牌上报交付任务：forbidden，账本不新增事件；为别的托管任务上报同样 forbidden', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const managed = await e.managedLease()
    const other = must(
      await e.tasks.createTask(
        { goal: '另一张托管', workspace: WS, role: 'developer', executor: 'fake' },
        { actor: 'user' },
      ),
    ).task
    for (const [id, body] of [
      [task.id, { claim_id: claimId, status: 'ready', summary: '好了', fields: { output: 'x' } }],
      [other.id, { status: 'progress', summary: '进展' }],
    ] as const) {
      const seq = e.store.seq()
      const res = await e.app.request(`/v1/tasks/${id}/report`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${managed.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('forbidden')
      expect(e.store.seq()).toBe(seq)
    }
    // 派工令牌也不能读交付任务的详情或领取它。
    for (const [method, path] of [
      ['GET', `/v1/tasks/${task.id}`],
      ['POST', `/v1/tasks/${task.id}/claim`],
    ] as const) {
      const res = await e.app.request(path, {
        method,
        headers: { Authorization: `Bearer ${managed.token}`, 'Content-Type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      })
      expect(res.status).toBe(403)
    }
  })
})

describe('大小', () => {
  test('中文长文本在限额内能交；长证据组合各自合法但整体超限返回 submission_rejected 且无事件', async () => {
    const e = await setup()
    const texts = Array.from({ length: 5 }, (_, i) =>
      [`  - name: t${i}`, `    label: 文本${i}`, '    type: text', '    max_length: 4000'].join(
        '\n',
      ),
    )
    writeDeliverable(
      e,
      'long-text',
      ['title: 长文本', 'fields:', ...texts, 'checks:', '  - checker: human_confirm'].join('\n'),
    )
    const task = await e.create({ deliverable: 'long-text' })
    const claimId = await e.claim(task.id)
    const fields = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`t${i}`, '交付内容说明'.repeat(667).slice(0, 4000)]),
    )
    const ok = await e.report(task.id, {
      claim_id: claimId,
      status: 'ready',
      summary: '好了',
      fields,
    })
    expect(ok.body.ok).toBe(true)

    const evidence = Array.from({ length: 20 }, (_, i) =>
      [`  - name: e${i}`, `    label: 证据${i}`, '    type: evidence', '    max_items: 10'].join(
        '\n',
      ),
    )
    writeDeliverable(
      e,
      'long-evidence',
      ['title: 长证据', 'fields:', ...evidence, 'checks:', '  - checker: human_confirm'].join('\n'),
    )
    const t2 = await e.create({ deliverable: 'long-evidence' })
    const c2 = await e.claim(t2.id)
    const url = (i: number, j: number) => {
      const head = `https://example.com/${i}/${j}/`
      return head + 'docs/'.repeat(500).slice(0, 2048 - head.length)
    }
    const big = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `e${i}`,
        Array.from({ length: 10 }, (_, j) => url(i, j)),
      ]),
    )
    const r = await unchanged(e, t2.id, () =>
      e.report(t2.id, { claim_id: c2, status: 'ready', summary: '好了', fields: big }),
    )
    expect(r.body.error.code).toBe('submission_rejected')
    expect(r.body.error.details.problems).toEqual([
      expect.objectContaining({ target: 'sheet', code: 'invalid' }),
    ])
  })

  test('整体大小的边界：规范 JSON 正好 131072 字节能交（写提交与检查两条），131073 字节拒收且无事件', async () => {
    const e = await setup()
    const evidence = Array.from({ length: 8 }, (_, i) =>
      [`  - name: e${i}`, `    label: 证据${i}`, '    type: evidence', '    max_items: 10'].join(
        '\n',
      ),
    )
    writeDeliverable(
      e,
      'edge',
      ['title: 边界', 'fields:', ...evidence, 'checks:', '  - checker: human_confirm'].join('\n'),
    )
    /** 8 个证据字段各 10 个网址，最后一个网址加长 `extra` 个字符。 */
    const fieldsWith = (extra: number) =>
      Object.fromEntries(
        Array.from({ length: 8 }, (_, i) => [
          `e${i}`,
          Array.from({ length: 10 }, (_, j) => {
            const head = `https://example.com/${i}/${j}/`
            const len = 1605 + (i === 7 && j === 9 ? extra : 0)
            return head + 'x'.repeat(len - head.length)
          }),
        ]),
      )
    const sizeOf = (spec: DeliverableSpec, fields: Record<string, string[]>) => {
      const n = normalizeSheet(
        spec,
        { summary: '边界', fields },
        { registeredSecrets: e.registeredSecrets },
      )
      // 超限时结构仍规范化完毕（只多一条整体大小问题）。
      expect(n.problems.filter((p) => p.target !== 'sheet')).toEqual([])
      return sheetBytes(n.sheet)
    }
    for (const [target, accepted] of [
      [SUBMISSION_MAX_BYTES, true],
      [SUBMISSION_MAX_BYTES + 1, false],
    ] as const) {
      const task = await e.create({ deliverable: 'edge' })
      const claimId = await e.claim(task.id)
      const spec = e.store.getTask(task.id)?.deliverable?.spec
      if (!spec) throw new Error('没有固定副本')
      const extra = target - sizeOf(spec, fieldsWith(0))
      expect(extra).toBeGreaterThan(0)
      expect(1605 + extra).toBeLessThanOrEqual(2048)
      const fields = fieldsWith(extra)
      expect(sizeOf(spec, fields)).toBe(target)
      const seq = e.store.seq()
      const r = await e.report(task.id, {
        claim_id: claimId,
        status: 'ready',
        summary: '边界',
        fields,
      })
      if (accepted) {
        expect(r.status).toBe(200)
        expect(e.store.eventsAfter(seq).map((ev) => ev.type)).toEqual([
          'task.submitted',
          'task.checked',
        ])
      } else {
        expect(r.status).toBe(422)
        expect(r.body.error.code).toBe('submission_rejected')
        expect(r.body.error.details.problems).toEqual([
          expect.objectContaining({ target: 'sheet', code: 'invalid' }),
        ])
        expect(e.store.seq()).toBe(seq)
      }
    }
  })
})
