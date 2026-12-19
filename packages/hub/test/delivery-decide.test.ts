import { afterEach, describe, expect, test } from 'bun:test'
import type { InboxItemData, LedgerEvent, SubmissionView } from '@raindown/core'
import { createInboxReactor, retryItemId } from '../src/inbox/reactor.ts'
import { createHubApp, renderTelegramMessage, toOutbound } from '../src/index.ts'
import { WakeProjection } from '../src/supervisor/projection.ts'
import { supervisorReport } from '../src/supervisor/report.ts'
import { createWorkerReportRoutes } from '../src/worker-report/routes.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { testToken } from './server-fixtures.ts'

/**
 * 签收与退回、取消与重试、收件箱、主管与托管上报（add-delivery-tasks 第 4 节）：delivery-tasks
 * "退回再补交再签收""对着旧编号签收或退回""自己交自己签""冒用身份调用接口""取消……""重试……"，
 * task-interaction "回答交付任务的提问"，inbox "交付任务的提问推到手机""卡住条目写明缺什么"
 * "失败重试后签收不留提醒"，主管"交付任务不进主管统计"，worker-report 托管部分。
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

/** 运行 `run`，核对账本最大序号与任务状态都没变。 */
async function unchanged<T>(e: Env, id: string, run: () => Promise<T>): Promise<T> {
  const seq = e.store.seq()
  const status = e.store.getTask(id)?.status
  const r = await run()
  expect(e.store.seq()).toBe(seq)
  expect(e.store.getTask(id)?.status).toBe(status)
  return r
}

const options = [
  { label: 'A', description: '简短标题' },
  { label: 'B', description: '详细标题' },
]

async function question(e: Env) {
  const task = await e.create()
  const claimId = await e.claim(task.id)
  await okData(
    e.report(task.id, {
      claim_id: claimId,
      status: 'question',
      summary: '需要选定标题',
      question: '标题用哪个？',
      options,
      recommended: 'A',
    }),
  )
  return { task, claimId }
}

/** 请求必须成功，返回响应数据。 */
async function okData(p: ReturnType<Env['call']>): Promise<unknown> {
  const r = await p
  if (!r.body.ok) throw new Error(JSON.stringify(r.body))
  return r.body.data
}

const openItems = (e: Env, id: string) => e.store.listInboxItems({ task_id: id, state: 'open' })

describe('签收与退回', () => {
  test('退回再补交再签收：show 列出两份结果单与各自决定，任务 done、领取结束', async () => {
    const e = await setup()
    const { task, claimId, submissionId: first } = await e.verifying()
    const returned = await e.post(`/v1/tasks/${task.id}/return`, {
      submission_id: first,
      reason: '缺少截图',
    })
    expect(returned.status).toBe(200)
    expect(returned.body.data.task.status).toBe('running')
    expect(returned.body.data.submission).toMatchObject({
      submission_id: first,
      state: 'returned',
      decision: { by: 'user', text: '缺少截图' },
    })
    expect(e.store.activeClaim(task.id)?.claim_id).toBe(claimId)
    const second = await e.submitted(task.id, claimId, {
      fields: { output: '见共享文档第三节，已补截图' },
    })
    const accepted = await e.post(`/v1/tasks/${task.id}/accept`, {
      submission_id: second,
      note: '可以了',
    })
    expect(accepted.status).toBe(200)
    expect(accepted.body.data.task.status).toBe('done')
    const shown = await e.show(task.id)
    expect(
      shown.delivery.submissions.map((s: SubmissionView) => [
        s.submission_id,
        s.state,
        s.decision?.text,
      ]),
    ).toEqual([
      [first, 'returned', '缺少截图'],
      [second, 'accepted', '可以了'],
    ])
    expect(shown.delivery.claims).toMatchObject([
      { claim_id: claimId, state: 'ended', end_reason: 'done' },
    ])
    expect(e.types(task.id).filter((t) => t === 'task.returned' || t === 'task.accepted')).toEqual([
      'task.returned',
      'task.accepted',
    ])
  })

  test('退回不写原因：空串与空白原因直连 HTTP 都 invalid_arguments，任务仍 verifying，无事件', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    for (const reason of [undefined, '', '   \n\t']) {
      const r = await unchanged(e, task.id, () =>
        e.post(`/v1/tasks/${task.id}/return`, {
          submission_id: submissionId,
          ...(reason === undefined ? {} : { reason }),
        }),
      )
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('invalid_arguments')
      expect(e.store.getTask(task.id)?.status).toBe('verifying')
    }
  })

  test('不带提交编号：签收与退回都在接口层 invalid_arguments，无事件', async () => {
    const e = await setup()
    const { task } = await e.verifying()
    for (const [path, body] of [
      ['accept', {}],
      ['return', { reason: '不对' }],
    ] as const) {
      const r = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/${path}`, body))
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('invalid_arguments')
    }
  })

  test('对着旧编号签收或退回：两种操作分别 stale_submission，无事件', async () => {
    const e = await setup()
    const { task, claimId, submissionId: old } = await e.verifying()
    await okData(e.post(`/v1/tasks/${task.id}/return`, { submission_id: old, reason: '再改改' }))
    await e.submitted(task.id, claimId, { fields: { output: '第二版' } })
    for (const [path, extra] of [
      ['accept', {}],
      ['return', { reason: '还是不对' }],
    ] as const) {
      const r = await unchanged(e, task.id, () =>
        e.post(`/v1/tasks/${task.id}/${path}`, { submission_id: old, ...extra }),
      )
      expect(r.body.error.code).toBe('stale_submission')
    }
  })

  test('任务不在等验收：签收与退回都 not_verifying', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    for (const [path, extra] of [
      ['accept', {}],
      ['return', { reason: '不对' }],
    ] as const) {
      const r = await unchanged(e, task.id, () =>
        e.post(`/v1/tasks/${task.id}/${path}`, {
          submission_id: 's-0123456789abcdef',
          ...extra,
        }),
      )
      expect(r.body.error.code).toBe('not_verifying')
    }
  })

  test('自己交自己签：事件与 show 里都标明本人确认', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    await okData(e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId }))
    expect(e.events(task.id).find((ev) => ev.type === 'task.accepted')?.payload).toMatchObject({
      submission_id: submissionId,
      self_confirmed: true,
    })
    const shown = await e.show(task.id)
    expect(shown.delivery.submissions[0].decision).toMatchObject({
      by: 'user',
      self_confirmed: true,
    })
  })

  test('签收后立即 done：交付任务没有观察期以外的等待，show 的领取结束为 done', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    const r = await e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId })
    expect(r.body.data.task.status).toBe('done')
    expect(e.store.activeClaim(task.id)).toBeNull()
  })
})

describe('冒用身份调用接口', () => {
  test('user token 降级为 AI 身份：签收、退回、回复都 403 user_only，无事件', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    const { task: asked } = await question(e)
    const calls = [
      [task.id, 'accept', { submission_id: submissionId }],
      [task.id, 'return', { submission_id: submissionId, reason: '不对' }],
      [asked.id, 'reply', { kind: 'text', text: '用 A' }],
    ] as const
    for (const [id, path, body] of calls) {
      for (const actor of ['claude', 'agent:claude']) {
        const r = await unchanged(e, id, () => e.post(`/v1/tasks/${id}/${path}`, body, actor))
        expect(r.status).toBe(403)
        expect(r.body.error.code).toBe('user_only')
      }
    }
  })

  test('AI 批准自己的审批请求：user token 降级后回复托管任务的审批，真实 403 user_only', async () => {
    const e = await setup()
    const managed = await e.managedLease()
    must(
      managed.nodes.renew(managed.lease.lease_id, {
        lease_token: managed.lease.lease_token,
        blocked: { reason: 'awaiting_approval', message: '允许执行 rm？' },
      }),
    )
    expect(e.store.getTask(managed.task.id)?.blocked?.reason).toBe('awaiting_approval')
    for (const kind of ['approve', 'text']) {
      const r = await unchanged(e, managed.task.id, () =>
        e.post(
          `/v1/tasks/${managed.task.id}/reply`,
          { kind, ...(kind === 'text' ? { text: '批准' } : {}) },
          'claude',
        ),
      )
      expect(r.status).toBe(403)
      expect(r.body.error.code).toBe('user_only')
    }
  })

  test('派工令牌访问交付任务的签收、退回、取消、重试：forbidden（与 user_only 分开）', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    const managed = await e.managedLease()
    for (const [path, body] of [
      ['accept', { submission_id: submissionId }],
      ['return', { submission_id: submissionId, reason: '不对' }],
      ['cancel', {}],
      ['retry', {}],
      ['claim', {}],
    ] as const) {
      const r = await unchanged(e, task.id, () =>
        e.call('POST', `/v1/tasks/${task.id}/${path}`, body, {
          Authorization: `Bearer ${managed.token}`,
        }),
      )
      expect(r.status).toBe(403)
      expect(r.body.error.code).toBe('forbidden')
    }
  })
})

describe('取消与重试', () => {
  test('取消进行中的交付任务：直接 task.cancelled，没有 task.cancel_requested，领取结束为 cancelled', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const r = await e.post(`/v1/tasks/${task.id}/cancel`, { reason: '不需要了' })
    expect(r.status).toBe(200)
    expect(r.body.data.task.status).toBe('cancelled')
    expect(e.types(task.id)).not.toContain('task.cancel_requested')
    expect(e.types(task.id).at(-1)).toBe('task.cancelled')
    expect((await e.show(task.id)).delivery.claims).toMatchObject([
      { claim_id: claimId, state: 'ended', end_reason: 'cancelled' },
    ])
    // 已取消的再取消：invalid_transition，无事件。
    const again = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/cancel`))
    expect(again.body.error.code).toBe('invalid_transition')
  })

  test('取消等验收的交付任务：待验收的结果单作废为 void', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    await okData(e.post(`/v1/tasks/${task.id}/cancel`))
    expect(e.store.getTask(task.id)?.status).toBe('cancelled')
    expect((await e.show(task.id)).delivery.submissions).toMatchObject([
      { submission_id: submissionId, state: 'void' },
    ])
    expect(e.types(task.id)).not.toContain('task.cancel_requested')
  })

  test('取消卡住的交付任务：收件箱条目随之关闭', async () => {
    const e = await setup({ reactor: true })
    const { task } = await question(e)
    await e.reactor?.idle()
    expect(openItems(e, task.id)).toHaveLength(1)
    await okData(e.post(`/v1/tasks/${task.id}/cancel`))
    await e.reactor?.idle()
    expect(openItems(e, task.id)).toHaveLength(0)
    expect(e.store.listInboxItems({ task_id: task.id, state: 'closed' })[0]?.closed?.reason).toBe(
      'task_cancelled',
    )
  })

  test('agent 取消交付任务：接口层 403 user_only，无事件；supervisor 唤醒先过作用域 scope_denied', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    for (const actor of ['claude', 'agent:claude']) {
      const r = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/cancel`, {}, actor))
      expect(r.status).toBe(403)
      expect(r.body.error.code).toBe('user_only')
    }
    const wake = await e.wakeToken('instruction')
    const viaWake = await unchanged(e, task.id, () =>
      e.call('POST', `/v1/tasks/${task.id}/cancel`, {}, { Authorization: `Bearer ${wake.token}` }),
    )
    expect(viaWake.body.error.code).toBe('scope_denied')
  })

  test('卡住的交付任务不能重试：invalid_transition，无事件', async () => {
    const e = await setup()
    const { task } = await question(e)
    const r = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/retry`))
    expect(r.body.error.code).toBe('invalid_transition')
  })

  test('重试交付任务只认本人：AI 身份 user_only，supervisor 普通唤醒 user_only，reply 唤醒 reply_only_wake', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    await okData(
      e.report(task.id, {
        claim_id: claimId,
        status: 'failed',
        summary: '做不了',
        reason: '缺权限',
      }),
    )
    const ai = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/retry`, {}, 'claude'))
    expect(ai.status).toBe(403)
    expect(ai.body.error.code).toBe('user_only')
    const reply = await e.wakeToken('reply')
    const byReply = await unchanged(e, task.id, () =>
      e.call(
        'POST',
        `/v1/tasks/${task.id}/retry`,
        { reason: '再试一次' },
        { Authorization: `Bearer ${reply.token}` },
      ),
    )
    expect(byReply.body.error.code).toBe('reply_only_wake')
    const normal = await e.wakeToken('instruction')
    const byWake = await unchanged(e, task.id, () =>
      e.call(
        'POST',
        `/v1/tasks/${task.id}/retry`,
        { reason: '再试一次' },
        { Authorization: `Bearer ${normal.token}` },
      ),
    )
    expect(byWake.status).toBe(403)
    expect(byWake.body.error.code).toBe('user_only')
  })

  test('重试失败的交付任务：回到待领，写 task.requeued{manual}，不结束派工、不带策略版本', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    await e.report(task.id, {
      claim_id: claimId,
      status: 'failed',
      summary: '做不了',
      reason: '缺',
    })
    const r = await e.post(`/v1/tasks/${task.id}/retry`, { reason: '账号已开通' })
    expect(r.body.data.task.status).toBe('queued')
    const requeued = e.events(task.id).at(-1)
    expect(requeued?.type).toBe('task.requeued')
    expect(requeued?.payload).toEqual({
      reason: 'manual',
      requested_by: 'user',
      retry_reason: '账号已开通',
      note: '账号已开通',
    })
    expect(e.types(task.id)).not.toContain('task.attempt_ended')
  })
})

describe('收件箱', () => {
  test('回答交付任务的提问：经收件箱真实答复，同批写回复与解除卡住，不重排，领取不变，show 可见，条目关闭', async () => {
    const e = await setup({ reactor: true })
    const { task, claimId } = await question(e)
    await e.reactor?.idle()
    const item = openItems(e, task.id)[0]
    expect(item?.actions).toEqual(['reply'])
    const before = e.store.seq()
    const r = await e.post(`/v1/inbox/${item?.id}/act`, { action: 'reply', text: 'A' })
    expect(r.status).toBe(200)
    await e.reactor?.idle()
    const written = e.store.eventsAfter(before).filter((ev) => ev.task_id === task.id)
    const replied = written.find((ev) => ev.type === 'task.replied')
    const unblocked = written.find((ev) => ev.type === 'task.unblocked')
    expect(replied && unblocked && unblocked.seq - replied.seq).toBe(1)
    expect(written.map((ev) => ev.type)).not.toContain('task.requeued')
    const after = e.store.getTask(task.id)
    expect(after?.status).toBe('running')
    expect(after?.attempt).toBe(task.attempt)
    expect(e.store.activeClaim(task.id)?.claim_id).toBe(claimId)
    expect((await e.show(task.id)).replies).toMatchObject([{ by: 'user', text: 'A' }])
    expect(openItems(e, task.id)).toHaveLength(0)
    // 回答后照常交结果单。
    expect((await e.submit(task.id, claimId)).body.ok).toBe(true)
  })

  test.each(['cli', 'web', 'telegram'] as const)(
    '答复交付任务的提问保留来源渠道（via=%s）',
    async (via) => {
      const e = await setup({ reactor: true })
      const { task } = await question(e)
      await e.reactor?.idle()
      const item = openItems(e, task.id)[0]
      await okData(e.post(`/v1/inbox/${item?.id}/act`, { action: 'reply', text: 'B', via }))
      expect(e.events(task.id).find((ev) => ev.type === 'task.replied')?.payload).toMatchObject({
        via,
        text: 'B',
      })
    },
  )

  test('卡住条目写明缺什么：条目正文与推送文字都含来源"领取人上报"、缺什么、试过什么，不提角色、执行器、节点', async () => {
    const e = await setup({ reactor: true })
    const task = await e.create()
    const claimId = await e.claim(task.id)
    await okData(
      e.report(task.id, {
        claim_id: claimId,
        status: 'blocked',
        summary: '登录不了后台',
        missing: '测试账号',
        tried: '重置密码',
      }),
    )
    await e.reactor?.idle()
    const item = openItems(e, task.id)[0]
    if (!item) throw new Error('没有卡住条目')
    const pushed = toOutbound(item, { ledger: e.store, snippetMax: 0 }).text
    for (const text of [item.body, pushed]) {
      expect(text).toContain('领取人上报')
      expect(text).toContain('缺什么：测试账号')
      expect(text).toContain('试过什么：重置密码')
      for (const word of ['worker', '角色', '执行器', '节点', 'executor', 'role']) {
        expect(text).not.toContain(word)
      }
    }
  })

  test('交付任务的提问推到手机：来源"领取人上报"、阶段、A/B 两个按钮', async () => {
    const e = await setup({ reactor: true })
    const { task } = await question(e)
    await e.reactor?.idle()
    const listed = await e.call('GET', '/v1/inbox')
    const view = listed.body.data.items.find((i: InboxItemData) => i.task_id === task.id)
    expect(view.task_stage).toBe('waiting-human-answer')
    const item = openItems(e, task.id)[0]
    if (!item) throw new Error('没有提问条目')
    const out = toOutbound(item, { ledger: e.store, snippetMax: 0 })
    expect(out.text).toContain('领取人上报')
    expect(out.options).toEqual(['A', 'B'])
    const rendered = renderTelegramMessage({ kind: 'item', item: out }, (s) => s)
    const buttons = rendered.reply_markup.inline_keyboard.flat().map((b) => b.text)
    expect(buttons.filter((b) => /\bA\b/.test(b))).toHaveLength(1)
    expect(buttons.filter((b) => /\bB\b/.test(b))).toHaveLength(1)
    expect(buttons.find((b) => /\bA\b/.test(b))).toContain('推荐')
  })

  test('托管任务的结构化提问照常：条目来源仍为 worker 上报', async () => {
    const e = await setup({ reactor: true })
    const managed = await e.managedLease()
    must(
      managed.nodes.renew(managed.lease.lease_id, {
        lease_token: managed.lease.lease_token,
        blocked: { reason: 'question', basis: 'reported', message: '用 A 还是 B？' },
      }),
    )
    await e.reactor?.idle()
    const item = openItems(e, managed.task.id)[0]
    if (!item) throw new Error('没有提问条目')
    expect(item.body).toContain('worker 上报')
    expect(item.body).not.toContain('领取人上报')
  })

  async function failRetryAccept(e: Env) {
    const task = await e.create()
    const first = await e.claim(task.id)
    await okData(
      e.report(task.id, {
        claim_id: first,
        status: 'failed',
        summary: '做不了',
        reason: '缺账号',
      }),
    )
    await okData(e.post(`/v1/tasks/${task.id}/retry`, { reason: '账号开好了' }))
    const requeued = e.events(task.id).at(-1)
    const second = await e.claim(task.id)
    const submissionId = await e.submitted(task.id, second)
    return { task, requeued, submissionId }
  }

  test('失败重试后签收不留提醒：重试不产生派工提醒，签收后任务没有未关闭的条目', async () => {
    const e = await setup({ reactor: true })
    const { task, submissionId } = await failRetryAccept(e)
    await e.reactor?.idle()
    expect(e.store.listInboxItems({ task_id: task.id, source: 'task_retry' })).toHaveLength(0)
    await okData(e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId }))
    await e.reactor?.idle()
    expect(openItems(e, task.id)).toHaveLength(0)
  })

  test('失败重试后签收不留提醒：反应器漏消费签收事件，重启补偿后关闭遗留的重试提醒', async () => {
    const e = await setup({ reactor: true })
    const { task, requeued, submissionId } = await failRetryAccept(e)
    await e.reactor?.idle()
    // 早先版本可能留下的重试提醒：按源事件直接建一条。
    must(
      e.store.append(
        {
          type: 'inbox.item_created',
          task_id: task.id,
          workspace: WS,
          payload: {
            item_id: retryItemId(requeued?.seq ?? 0),
            source: 'task_retry',
            source_ref: task.id,
            source_seq: requeued?.seq ?? 0,
            reason: 'user',
            level: 'digest',
            title: `任务 ${task.id} 被重试`,
            body: '已重新排队',
            actions: [],
          },
        },
        { actor: 'hub' },
      ),
    )
    e.reactor?.stop()
    await okData(e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId }))
    expect(openItems(e, task.id)).toHaveLength(1)
    const restarted = createInboxReactor({ ledger: e.store })
    restarted.start()
    await restarted.idle()
    restarted.stop()
    expect(openItems(e, task.id)).toHaveLength(0)
    expect(
      e.store.listInboxItems({ task_id: task.id, source: 'task_retry', state: 'closed' })[0]?.closed
        ?.reason,
    ).toBe('task_done')
  })
})

describe('主管与托管上报', () => {
  test('交付任务不进主管统计：同项目的卡住按执行器统计只计托管', async () => {
    const e = await setup()
    const managed = await e.managedLease()
    must(
      managed.nodes.renew(managed.lease.lease_id, {
        lease_token: managed.lease.lease_token,
        blocked: { reason: 'question', basis: 'reported', message: '用 A 还是 B？' },
      }),
    )
    await question(e)
    const report = supervisorReport(
      e.store,
      { workspace: WS, since: '2000-01-01T00:00:00Z', until: '2100-01-01T00:00:00Z' },
      Date.now(),
    )
    const row = report.workspaces.find((w) => w.workspace === WS)
    expect(row?.stuck_basis).toEqual([
      { executor: 'fake', reported: 1, inferred: 0, unspecified: 0, reported_ratio: 1 },
    ])
  })

  test('交付任务不进主管唤醒投影：带来源的交付任务失败、取消、卡住都不唤醒，托管照旧', () => {
    const ev = (seq: number, type: string, task_id: string, payload: unknown) =>
      ({ seq, type, task_id, workspace: WS, actor: 'user', ts: '', payload }) as LedgerEvent
    const p = new WakeProjection({ item: () => null })
    p.apply(
      ev(1, 'task.created', 't-managed', { contract: { kind: 'managed' }, origin: 'autonomous' }),
    )
    p.apply(
      ev(2, 'task.created', 't-delivery', { contract: { kind: 'delivery' }, origin: 'autonomous' }),
    )
    for (const [type, payload] of [
      ['task.failed', { message: '失败' }],
      ['task.cancelled', {}],
      ['task.blocked', { reason: 'other', message: '卡住' }],
    ] as const) {
      expect(p.classify(ev(10, type, 't-managed', payload))).toBe('autonomous')
      expect(p.classify(ev(10, type, 't-delivery', payload))).toBeNull()
    }
  })

  test('托管普通进展：启动反应器后无收件箱条目、无唤醒', async () => {
    const e = await setup({ reactor: true })
    const managed = await e.managedLease()
    const before = e.store.seq()
    const r = await e.call(
      'POST',
      `/v1/tasks/${managed.task.id}/report`,
      { status: 'progress', summary: '完成数据层' },
      { Authorization: `Bearer ${managed.token}` },
    )
    expect(r.status).toBe(200)
    await e.reactor?.idle()
    const after = e.store.eventsAfter(before).map((ev) => ev.type)
    expect(after).toEqual(['task.reported'])
    expect(openItems(e, managed.task.id)).toHaveLength(0)
  })

  test('托管任务带结果单字段：路由层非法输入都 invalid_arguments、无事件、不核对交付物', async () => {
    let verified = 0
    const e = await setup()
    const managed = await e.managedLease()
    // 用计数的核对函数替换默认的 GitHub 核对：非法输入不应走到核对。
    const routes = createWorkerReportRoutes({
      ledger: e.store,
      delivery: e.delivery,
      verifyDeliverable: async () => {
        verified++
        return { ok: true, data: null }
      },
    })
    const app = createHubApp({
      token: testToken,
      ledger: e.store,
      wakeTokens: e.wakeTokens,
      taskTokens: e.taskTokens,
      mount: [{ path: '/', app: routes }],
    })
    const pr = 'https://github.com/o/r/pull/1'
    for (const body of [
      { status: 'ready', summary: '好了', fields: { output: 'x' } },
      { status: 'ready', summary: '好了', fields: { output: 'x' }, deliverables: [pr] },
      { status: 'ready', summary: '好了', claim_id: 'c-0123456789abcdef', deliverables: [pr] },
      { status: 'ready', summary: '好了' },
    ]) {
      const seq = e.store.seq()
      const res = await app.request(`/v1/tasks/${managed.task.id}/report`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${managed.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'invalid_arguments',
      )
      expect(e.store.seq()).toBe(seq)
    }
    expect(verified).toBe(0)
  })
})
