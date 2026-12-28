import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_INBOX_CADENCE,
  INBOX_BODY_MAX,
  type InboxItemData,
  type SubmissionView,
} from '@raindown/core'
import {
  TELEGRAM_BATCH_TEXT_MAX,
  TELEGRAM_ITEM_TEXT_MAX,
  TELEGRAM_TEXT_MAX,
} from '../src/channels/telegram/render.ts'
import { BLOCKED_ITEM_MAX } from '../src/inbox/blocked.ts'
import { createInboxReactor } from '../src/inbox/reactor.ts'
import {
  createHubApp,
  createUiApp,
  createUiLoginCodeRoutes,
  createUiSessions,
  renderTelegramMessage,
  toOutbound,
  uiSessionsPath,
} from '../src/index.ts'
import { askedSeq } from './asked-seq.ts'
import {
  deliveryEnv,
  deliveryQuestion,
  type Env,
  expectAnsweredVia,
  REGISTERED,
  WS,
} from './delivery-fixtures.ts'
import { testToken } from './server-fixtures.ts'

/**
 * 签收与退回、取消与重试、收件箱（add-delivery-tasks 第 4 节）：delivery-tasks
 * "退回再补交再签收""对着旧编号签收或退回""自己交自己签""冒用身份调用接口""取消……""重试……"，
 * task-interaction "回答交付任务的提问"，inbox "交付任务的提问推到手机""卡住条目写明缺什么"。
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

  test('同时签收两次：一次 200、一次 409 not_verifying，只写一条 task.accepted', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    const seq = e.store.seq()
    const results = await Promise.all([
      e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId }),
      e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe('not_verifying')
    expect(e.store.eventsAfter(seq).map((ev) => ev.type)).toEqual(['task.accepted'])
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
      [asked.id, 'reply', { block_seq: askedSeq(e.store.taskEvents(asked.id)), text: '用 A' }],
    ] as const
    for (const [id, path, body] of calls) {
      for (const actor of ['claude', 'agent:claude']) {
        const r = await unchanged(e, id, () => e.post(`/v1/tasks/${id}/${path}`, body, actor))
        expect(r.status).toBe(403)
        expect(r.body.error.code).toBe('user_only')
      }
    }
  })
})

describe('取消与重试', () => {
  test('取消进行中的交付任务：直接 task.cancelled，领取结束为 cancelled', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    const r = await e.post(`/v1/tasks/${task.id}/cancel`, { reason: '不需要了' })
    expect(r.status).toBe(200)
    expect(r.body.data.task.status).toBe('cancelled')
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

  test('agent 取消交付任务：接口层 403 user_only，无事件', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    for (const actor of ['claude', 'agent:claude']) {
      const r = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/cancel`, {}, actor))
      expect(r.status).toBe(403)
      expect(r.body.error.code).toBe('user_only')
    }
  })

  test('卡住的交付任务不能重试：invalid_transition，无事件', async () => {
    const e = await setup()
    const { task } = await question(e)
    const r = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/retry`))
    expect(r.body.error.code).toBe('invalid_transition')
  })

  test('重试交付任务只认本人，不带理由也一样；拒绝路径不写账', async () => {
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
    for (const body of [{}, { reason: '再试一次' }]) {
      const ai = await unchanged(e, task.id, () =>
        e.post(`/v1/tasks/${task.id}/retry`, body, 'claude'),
      )
      expect(ai.status).toBe(403)
      expect(ai.body.error.code).toBe('user_only')
    }
    // 本人重试照常。
    await okData(e.post(`/v1/tasks/${task.id}/retry`))
    expect(e.store.getTask(task.id)?.status).toBe('queued')
  })

  test('重试的理由不能是空白、不是文字，也不能自称是谁发起的：都拒绝、不写账；理由入账前脱敏', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await e.claim(task.id)
    await okData(
      e.report(task.id, { claim_id: claimId, status: 'failed', summary: '做不了', reason: '缺' }),
    )
    for (const body of [
      { reason: '' },
      { reason: '   ' },
      { reason: 123 },
      { reason: '恢复', requested_by: 'user' },
    ]) {
      const r = await unchanged(e, task.id, () => e.post(`/v1/tasks/${task.id}/retry`, body))
      expect([body, r.status, r.body.error.code]).toEqual([body, 400, 'invalid_arguments'])
    }
    const secret = `ghp_${'R1'.repeat(18)}`
    await okData(e.post(`/v1/tasks/${task.id}/retry`, { reason: `  账号开好了 ${secret}  ` }))
    const payload = JSON.stringify(e.events(task.id).at(-1)?.payload)
    expect(payload).toContain('账号开好了')
    expect(payload).not.toContain(secret)
  })

  test('重试失败的交付任务：回到待领，写 task.requeued{manual}，不带策略版本', async () => {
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
    expect(e.store.activeClaim(task.id)?.claim_id).toBe(claimId)
    expect((await e.show(task.id)).replies).toMatchObject([{ by: 'user', text: 'A' }])
    expect(openItems(e, task.id)).toHaveLength(0)
    // 回答后照常交结果单。
    expect((await e.submit(task.id, claimId)).body.ok).toBe(true)
  })

  test('经命令行入口（task reply 用的回复接口）答复交付提问：来源与条目关闭都记为 cli', async () => {
    const e = await setup({ reactor: true })
    const q = await deliveryQuestion(e)
    await okData(
      e.post(`/v1/tasks/${q.task.id}/reply`, {
        block_seq: askedSeq(e.store.taskEvents(q.task.id)),
        text: 'B',
      }),
    )
    await expectAnsweredVia(e, q, 'cli', 'B')
  })

  test('经网页入口（登录后的 /ui/items/:id/act）答复交付提问：来源与条目关闭都记为 web', async () => {
    const e = await setup({ reactor: true })
    const q = await deliveryQuestion(e)
    const PORT = 47_125
    const HOST = `127.0.0.1:${PORT}`
    const sessions = createUiSessions({ path: uiSessionsPath(e.home) })
    const ui = createHubApp({
      token: testToken,
      mount: [
        { path: '/', app: createUiLoginCodeRoutes(sessions) },
        {
          path: '/',
          app: createUiApp({
            chats: null,
            sessions,
            inbox: e.inboxDeps,
            port: () => PORT,
            settle: async () => e.reactor?.idle(),
          }),
        },
      ],
    })
    const issued = await ui.request('/v1/ui/login-code', {
      method: 'POST',
      headers: { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    })
    const { data } = (await issued.json()) as { data: { login_path: string } }
    const login = await ui.request(data.login_path, { headers: { Host: HOST } })
    const cookie = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
    const res = await ui.request(`/ui/items/${encodeURIComponent(q.item.id)}/act`, {
      method: 'POST',
      headers: {
        Host: HOST,
        Cookie: `raindown_ui_session=${cookie}`,
        Origin: `http://${HOST}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'reply', text: 'B' }),
    })
    expect(res.status).toBe(200)
    await expectAnsweredVia(e, q, 'web', 'B')
  })

  test('卡住条目写明缺什么：条目正文与推送文字都含缺什么、试过什么，不提角色和内部名字', async () => {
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
    const pushed = toOutbound(item, { ledger: e.store }).text
    for (const text of [item.body, pushed]) {
      expect(text.startsWith('缺什么：测试账号\n')).toBe(true)
      expect(text).toContain('试过什么：重置密码')
      for (const word of ['worker', '角色', '执行器', '节点', 'executor', 'role']) {
        expect(text).not.toContain(word)
      }
    }
  })

  test('卡住说明的长度守卫：按最坏情况，两个标签、两项上限与换行的 UTF-16 总长不超过默认合并条数每条分到的长度、单条与收件箱上限', () => {
    const worst = [
      `缺什么：${'x'.repeat(BLOCKED_ITEM_MAX)}`,
      `试过什么：${'x'.repeat(BLOCKED_ITEM_MAX)}`,
    ].join('\n').length
    const perInBatch = Math.floor(TELEGRAM_BATCH_TEXT_MAX / DEFAULT_INBOX_CADENCE.decide_threshold)
    expect(worst).toBeLessThanOrEqual(perInBatch)
    expect(worst).toBeLessThanOrEqual(TELEGRAM_ITEM_TEXT_MAX)
    expect(worst).toBeLessThanOrEqual(INBOX_BODY_MAX)
  })

  test.each([
    ['缺失 4100 字', '登录不了', `账号${'甲'.repeat(4100)}`, '重置密码'],
    ['概述 1600 字', '乙'.repeat(1600), '账号', '重置密码'],
  ])(
    '长上报不截掉缺什么、试过什么（%s）：条目标题、正文与最终渠道消息里三项都在',
    async (_, summary, missing, tried) => {
      const e = await setup({ reactor: true })
      const task = await e.create()
      const claimId = await e.claim(task.id)
      await okData(
        e.report(task.id, { claim_id: claimId, status: 'blocked', summary, missing, tried }),
      )
      await e.reactor?.idle()
      const item = openItems(e, task.id)[0]
      if (!item) throw new Error('没有卡住条目')
      expect(item.title).toBe(`[${WS}] 卡住：整理上周的反馈`)
      const out = toOutbound(item, { ledger: e.store })
      const messages = [
        item.body,
        out.text,
        renderTelegramMessage({ kind: 'item', item: out }, (t) => t).text,
        renderTelegramMessage({ kind: 'batch', items: [out] }, (t) => t).text,
      ]
      for (const text of messages) {
        expect(text).toContain('缺什么：账号')
        expect(text).toContain('试过什么：重置密码')
      }
      if (missing.length > BLOCKED_ITEM_MAX) expect(item.body).toContain('已省略')
      // 完整内容仍在任务详情。
      const blocked = e.events(task.id).findLast((ev) => ev.type === 'task.blocked')
      expect(blocked?.payload).toMatchObject({ missing, tried, message: summary })
    },
  )

  /** 建、领、报卡住，返回推送用的条目。 */
  async function blockedOut(e: Env, summary: string, missing: string, tried: string) {
    const task = await e.create()
    const claimId = await e.claim(task.id)
    await okData(
      e.report(task.id, { claim_id: claimId, status: 'blocked', summary, missing, tried }),
    )
    await e.reactor?.idle()
    const item = openItems(e, task.id)[0]
    if (!item) throw new Error('没有卡住条目')
    return toOutbound(item, { ledger: e.store })
  }
  /** 合并消息里某条目的正文（标题行之后、答复提示之前）。 */
  function segmentText(message: string, shortIds: string[], index: number): string {
    const start = message.indexOf(`${index + 1}. <code>#${shortIds[index]}</code>`)
    const next = shortIds[index + 1]
    const end =
      next === undefined ? message.length : message.indexOf(`${index + 2}. <code>#${next}</code>`)
    expect(start).toBeGreaterThanOrEqual(0)
    return message
      .slice(start, end)
      .trim()
      .split('\n')
      .slice(1)
      .filter((line) => !line.startsWith('<i>'))
      .join('\n')
  }
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  const OMITTED_HINT = '…（已省略，完整内容见任务详情）'
  const EMOJI = '😀'.repeat(500)

  test('合并推送默认提前发送的 5 条：每段里来源、缺什么、试过什么都在，省略提示完整，登记值不回显，消息不超长', async () => {
    const e = await setup({ reactor: true })
    const outs = [
      await blockedOut(e, '登录不了', `账号${'甲'.repeat(4100)}`, '重置密码1'),
      await blockedOut(e, '乙'.repeat(1600), '账号', '重置密码2'),
      await blockedOut(e, `用的是 ${REGISTERED}`, EMOJI, EMOJI),
      await blockedOut(e, '短概述', '测试数据', '重置密码4'),
      await blockedOut(e, '短概述', '测试账号', '重置密码5'),
    ]
    expect(outs).toHaveLength(DEFAULT_INBOX_CADENCE.decide_threshold)
    const message = renderTelegramMessage({ kind: 'batch', items: outs }, (t) => t).text
    expect(message.length).toBeLessThanOrEqual(TELEGRAM_TEXT_MAX)
    expect(message).not.toContain(REGISTERED)
    expect(message).not.toMatch(LONE_SURROGATE)
    const ids = outs.map((o) => o.short_id)
    const segments = ids.map((_, i) => segmentText(message, ids, i))
    for (const [i, seg] of segments.entries()) {
      expect(seg.startsWith('缺什么：')).toBe(true)
      expect(seg).toContain('\n试过什么：')
      if (i !== 2) expect(seg).toContain(`重置密码${i + 1}`)
    }
    expect(segments[0]).toContain(OMITTED_HINT)
    expect(segments[0]).toContain('缺什么：账号甲')
    expect(segments[1]).toContain('缺什么：账号\n试过什么：重置密码2')
    // 表情两项各被截短：两个省略提示都完整。
    expect(segments[2]?.split(OMITTED_HINT)).toHaveLength(3)
  })

  test('合并 5 条、每条缺什么为"账号"加 2000 个表情：每段三项齐全，试过什么各自可见，省略提示完整', async () => {
    const e = await setup({ reactor: true })
    const outs = []
    for (let i = 1; i <= 5; i++) {
      outs.push(await blockedOut(e, '登录不了', `账号${'😀'.repeat(2000)}`, `重置密码${i}`))
    }
    const message = renderTelegramMessage({ kind: 'batch', items: outs }, (t) => t).text
    expect(message.length).toBeLessThanOrEqual(TELEGRAM_TEXT_MAX)
    expect(message).not.toMatch(LONE_SURROGATE)
    const ids = outs.map((o) => o.short_id)
    for (const i of ids.keys()) {
      const seg = segmentText(message, ids, i)
      expect(seg.startsWith('缺什么：账号😀')).toBe(true)
      expect(seg).toContain(OMITTED_HINT)
      expect(seg).toContain(`\n试过什么：重置密码${i + 1}`)
    }
  })

  test('单条推送：缺什么、试过什么各 500 个表情时三项与两个省略提示都完整，不留半个字符', async () => {
    const e = await setup({ reactor: true })
    const out = await blockedOut(e, '短概述', EMOJI, EMOJI)
    const message = renderTelegramMessage({ kind: 'item', item: out }, (t) => t).text
    expect(message).not.toContain('领取人上报')
    expect(message).toContain('缺什么：😀')
    expect(message).toContain('试过什么：😀')
    expect(message.split(OMITTED_HINT)).toHaveLength(3)
    expect(message).not.toMatch(LONE_SURROGATE)
  })

  test('超过 5 条的合并推送（6 条）：每条以缺什么开头，被截的条目以省略号结尾，没有半个字符', async () => {
    const e = await setup({ reactor: true })
    const outs = [
      await blockedOut(e, '登录不了', `账号${'甲'.repeat(4100)}`, '重置密码'),
      await blockedOut(e, '乙'.repeat(1600), '账号', '重置密码'),
      await blockedOut(e, '短概述', EMOJI, EMOJI),
      await blockedOut(e, '短概述', '测试数据', '重置密码'),
      await blockedOut(e, '短概述', '测试账号', '重置密码'),
      await blockedOut(e, '😀'.repeat(300), '😀'.repeat(170), '😀'.repeat(170)),
    ]
    const message = renderTelegramMessage({ kind: 'batch', items: outs }, (t) => t).text
    expect(message.length).toBeLessThanOrEqual(TELEGRAM_TEXT_MAX)
    expect(message).not.toMatch(LONE_SURROGATE)
    const ids = outs.map((o) => o.short_id)
    let clipped = 0
    for (const [i, out] of outs.entries()) {
      const seg = segmentText(message, ids, i)
      expect(seg.startsWith('缺什么：')).toBe(true)
      if (seg.length < out.text.length) {
        clipped++
        expect(seg.endsWith('…')).toBe(true)
      }
    }
    expect(clipped).toBeGreaterThanOrEqual(2)
  })

  test('交付任务的提问推到手机：阶段、A/B 两个按钮，不写内部的来源', async () => {
    const e = await setup({ reactor: true })
    const { task } = await question(e)
    await e.reactor?.idle()
    const listed = await e.call('GET', '/v1/inbox')
    const view = listed.body.data.items.find((i: InboxItemData) => i.task_id === task.id)
    expect(view.task_stage).toBe('waiting-human-answer')
    const item = openItems(e, task.id)[0]
    if (!item) throw new Error('没有提问条目')
    const out = toOutbound(item, { ledger: e.store })
    expect(out.text).not.toContain('领取人上报')
    expect(out.options).toEqual(['A', 'B'])
    const rendered = renderTelegramMessage({ kind: 'item', item: out }, (s) => s)
    const buttons = rendered.reply_markup.inline_keyboard.flat().map((b) => b.text)
    expect(buttons.filter((b) => /\bA\b/.test(b))).toHaveLength(1)
    expect(buttons.filter((b) => /\bB\b/.test(b))).toHaveLength(1)
    expect(buttons.find((b) => /\bA\b/.test(b))).toContain('推荐')
  })

  test('取消提问中的任务时反应器没在跑、消费位置已越过取消：重启后的核对关掉遗留的提醒', async () => {
    const e = await setup({ reactor: true })
    const { task } = await question(e)
    await e.reactor?.idle()
    const id = openItems(e, task.id)[0]?.id ?? ''
    e.reactor?.stop()
    await okData(e.post(`/v1/tasks/${task.id}/cancel`))
    expect(e.store.getInboxItem(id)?.state).toBe('open')
    // 消费位置推进到取消之后：重启的反应器不会重放取消事件，只能靠核对补偿。
    const cursorPath = join(e.dir, 'inbox-reactor.json')
    writeFileSync(cursorPath, `${JSON.stringify({ seq: e.store.seq() })}\n`)
    const restarted = createInboxReactor({ ledger: e.store, cursorPath })
    restarted.start()
    await restarted.idle()
    restarted.stop()
    expect(e.store.getInboxItem(id)?.closed?.reason).toBe('task_cancelled')
  })
})
