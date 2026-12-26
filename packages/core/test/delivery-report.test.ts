import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubClient } from '../src/daemon/client.ts'
import {
  acceptTaskRequest,
  claimTaskData,
  createDeliveryTaskRequest,
  DELIVERY_REPORT_STATUSES,
  deliverableVersion,
  deliveryReportData,
  deliveryReportRequest,
  ENDPOINTS,
  type EndpointDef,
  listTasksQuery,
  PROTOCOL_ERRORS,
  raindownReportInput,
  reportQuestion,
  requireUser,
  returnTaskRequest,
  showTaskData,
  taskReportData,
  taskReportRequest,
  toReportQuestion,
  withDeliverableDefaults,
  workerReportData,
  workerReportRequest,
} from '../src/index.ts'

const claim_id = 'c-0123456789abcdef'
const submission_id = 's-0123456789abcdef'
const pr = 'https://github.com/acme/app/pull/1'
const options = [
  { label: 'A', description: '用 main' },
  { label: 'B', description: '新开分支' },
]
const fields = { output: 'docs/compare.md', evidence: ['path:docs/compare.md'] }
const receipt: Record<string, unknown> = {
  task_id: 't_1',
  claim_id,
  submission_id,
  state: 'pending',
  duplicate: false,
  status: 'verifying',
  checks: [
    {
      index: 0,
      checker: 'human_confirm',
      phase: 'review',
      outcome: 'needs_human',
      prompt: '对照任务目标，看一眼产出是否符合',
    },
  ],
  waiting: 'owner',
}

/** 自相矛盾或混写的上报响应：托管与回执混写、空序号配新提交、正数序号配重复标记。 */
const mismatched: Record<string, unknown>[] = [
  { seq: 1, attempt: 1, submission: receipt },
  { seq: 1, attempt: 1, submission: null },
  { seq: null, submission: receipt },
  { seq: 4, submission: { ...receipt, duplicate: true } },
]

/** 交付格式各状态的最小合法请求。 */
const deliveryBodies = {
  progress: { claim_id, status: 'progress', summary: '进行中' },
  question: {
    claim_id,
    status: 'question',
    summary: '要选分支',
    question: '用哪个分支？',
    options,
    recommended: 'A',
  },
  ready: { claim_id, status: 'ready', summary: '对比表已整理好', fields },
  blocked: { claim_id, status: 'blocked', summary: '卡住了', missing: '账号', tried: '找过管理员' },
  failed: { claim_id, status: 'failed', summary: '做不了', reason: '资料已下线' },
  dropped: { claim_id, status: 'dropped', summary: '不用做' },
} as const

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success

describe('托管上报格式保持严格（worker-report "托管任务带结果单字段"）', () => {
  test('ready 只带 fields、fields 与 deliverables 都带、两者都没带，都被拒', () => {
    const ready = { status: 'ready', summary: '已就绪' }
    expect(ok(workerReportRequest, { ...ready, deliverables: [pr] })).toBe(true)
    expect(ok(workerReportRequest, { ...ready, fields })).toBe(false)
    expect(ok(workerReportRequest, { ...ready, deliverables: [pr], fields })).toBe(false)
    expect(ok(workerReportRequest, ready)).toBe(false)
  })

  test('托管格式不认识领取编号与幂等键', () => {
    const ready = { status: 'ready', summary: '已就绪', deliverables: [pr] }
    expect(ok(workerReportRequest, { ...ready, claim_id })).toBe(false)
    expect(ok(workerReportRequest, { ...ready, idempotency_key: 'k1' })).toBe(false)
  })
})

describe('交付上报格式（D6）', () => {
  test.each(DELIVERY_REPORT_STATUSES)('%s：最小合法请求通过', (status) => {
    const r = deliveryReportRequest.safeParse(deliveryBodies[status])
    if (!r.success) throw new Error(r.error.message)
  })

  test.each(DELIVERY_REPORT_STATUSES)(
    '%s：拒收 deliverables 与 handback，提示改用结果单字段',
    (status) => {
      for (const extra of [
        { deliverables: [pr] },
        { handback: { pr_event_seq: 1, reason: '交回' } },
      ]) {
        const r = deliveryReportRequest.safeParse({ ...deliveryBodies[status], ...extra })
        expect(r.success).toBe(false)
        if (!r.success) expect(r.error.issues.map((i) => i.message).join('\n')).toContain('fields')
      }
    },
  )

  test.each(DELIVERY_REPORT_STATUSES)('%s：必须带领取编号', (status) => {
    const { claim_id: _, ...body } = deliveryBodies[status]
    expect(ok(deliveryReportRequest, body)).toBe(false)
    expect(ok(deliveryReportRequest, { ...body, claim_id: 'c-1' })).toBe(false)
  })

  test('fields 与 idempotency_key 只在 ready 可用', () => {
    expect(ok(deliveryReportRequest, { ...deliveryBodies.ready, idempotency_key: 'k1' })).toBe(true)
    expect(
      ok(deliveryReportRequest, { ...deliveryBodies.ready, idempotency_key: 'x'.repeat(201) }),
    ).toBe(false)
    for (const status of DELIVERY_REPORT_STATUSES.filter((s) => s !== 'ready')) {
      expect(ok(deliveryReportRequest, { ...deliveryBodies[status], fields })).toBe(false)
      expect(ok(deliveryReportRequest, { ...deliveryBodies[status], idempotency_key: 'k1' })).toBe(
        false,
      )
    }
    // ready 必须带结果单字段（可以是空对象，缺项由约定的检查判断）。
    const { fields: _, ...noFields } = deliveryBodies.ready
    expect(ok(deliveryReportRequest, noFields)).toBe(false)
    expect(ok(deliveryReportRequest, { ...noFields, fields: {} })).toBe(true)
    // 字段值只能是字符串、数字或字符串数组。
    expect(ok(deliveryReportRequest, { ...noFields, fields: { n: 0, s: '', a: [] } })).toBe(true)
    expect(ok(deliveryReportRequest, { ...noFields, fields: { o: { x: 1 } } })).toBe(false)
    expect(ok(deliveryReportRequest, { ...noFields, fields: { b: true } })).toBe(false)
  })

  test('结果单字段保留 __proto__ 这类自有键，交给规范化报告未知字段（JSON 文本构造）', () => {
    const raw = '{"output":"ok","__proto__":"extra","constructor":"c"}'
    const body = { ...deliveryBodies.ready, fields: JSON.parse(raw) }
    const keysOf = (r: { success: boolean; data?: unknown }) => {
      expect(r.success).toBe(true)
      const fields = (r.data as { fields?: object }).fields as object
      expect(Object.hasOwn(fields, '__proto__')).toBe(true)
      expect(Object.getPrototypeOf(fields)).toBeNull()
      return Object.keys(fields)
    }
    expect(keysOf(deliveryReportRequest.safeParse(body))).toEqual([
      'output',
      '__proto__',
      'constructor',
    ])
    expect(keysOf(raindownReportInput.safeParse({ id: 't_1', ...body }))).toEqual([
      'output',
      '__proto__',
      'constructor',
    ])
    expect(keysOf(taskReportRequest.safeParse(body))).toEqual([
      'output',
      '__proto__',
      'constructor',
    ])
    // 自有键 __proto__ 的值同样要合法。
    const badProto = { ...deliveryBodies.ready, fields: JSON.parse('{"__proto__":{"x":1}}') }
    const r = deliveryReportRequest.safeParse(badProto)
    expect(r.success).toBe(false)
    if (!r.success)
      expect(r.error.issues.map((i) => i.path)).toContainEqual(['fields', '__proto__'])
    expect(ok(deliveryReportRequest, { ...deliveryBodies.ready, fields: [] })).toBe(false)
  })

  test('各状态的必填与不接受的字段', () => {
    const { missing: _m, ...noMissing } = deliveryBodies.blocked
    expect(ok(deliveryReportRequest, noMissing)).toBe(false)
    const { reason: _r, ...noReason } = deliveryBodies.failed
    expect(ok(deliveryReportRequest, noReason)).toBe(false)
    expect(ok(deliveryReportRequest, { ...deliveryBodies.progress, reason: 'x' })).toBe(false)
    expect(ok(deliveryReportRequest, { ...deliveryBodies.ready, question: '?' })).toBe(false)
    expect(ok(deliveryReportRequest, { ...deliveryBodies.ready, summary: 'x'.repeat(2001) })).toBe(
      false,
    )
    expect(ok(deliveryReportRequest, { ...deliveryBodies.ready, summary: '   ' })).toBe(false)
    expect(ok(deliveryReportRequest, { ...deliveryBodies.ready, id: 't_1' })).toBe(false)
  })

  test('扁平提问：缺推荐项、推荐项不是选项标签都 invalid_arguments，合法标签转换成功', () => {
    const { recommended: _, ...noRecommended } = deliveryBodies.question
    const wrongLabel = { ...deliveryBodies.question, recommended: 'C' }
    for (const body of [noRecommended, wrongLabel]) {
      const r = toReportQuestion(body)
      expect(r.ok).toBe(false)
      if (!r.ok) expect([r.error.kind, r.error.code]).toEqual(['usage', 'invalid_arguments'])
      expect(ok(deliveryReportRequest, body)).toBe(false)
    }
    const converted = toReportQuestion(deliveryBodies.question)
    expect(converted).toEqual({
      ok: true,
      data: { text: '用哪个分支？', options, recommended: 'A' },
    })
    if (converted.ok) expect(ok(reportQuestion, converted.data)).toBe(true)
    // 选项标签重复同样不合法。
    expect(
      ok(deliveryReportRequest, { ...deliveryBodies.question, options: [options[0], options[0]] }),
    ).toBe(false)
  })
})

describe('raindown_report 的合并输入', () => {
  test('顶层是对象，两种格式的字段都能写', () => {
    expect(raindownReportInput.shape).toBeDefined()
    expect(
      ok(raindownReportInput, { id: 't_1', status: 'ready', summary: 's', deliverables: [pr] }),
    ).toBe(true)
    expect(
      ok(raindownReportInput, { id: 't_1', ...deliveryBodies.ready, idempotency_key: 'k' }),
    ).toBe(true)
    expect(ok(raindownReportInput, { ...deliveryBodies.ready, actor: 'other' })).toBe(false)
  })
})

describe('tasks-report 的请求与响应（D6）', () => {
  test('请求是托管、交付两种严格格式的联合', () => {
    expect(ok(taskReportRequest, { status: 'ready', summary: 's', deliverables: [pr] })).toBe(true)
    expect(ok(taskReportRequest, deliveryBodies.ready)).toBe(true)
    // 两种格式混写：两边都不认。
    expect(ok(taskReportRequest, { ...deliveryBodies.ready, deliverables: [pr] })).toBe(false)
    expect(ok(taskReportRequest, { status: 'ready', summary: 's', fields })).toBe(false)
    expect(ENDPOINTS['tasks-report'].request).toBe(taskReportRequest)
    expect(ENDPOINTS['tasks-report'].response).toBe(taskReportData)
  })

  test('响应：托管 { seq, attempt }、交付新提交、重复提交与其他状态各有合法样本', () => {
    expect(taskReportData.parse({ seq: 3, attempt: 1 })).toEqual({ seq: 3, attempt: 1 })
    expect(taskReportData.parse({ seq: 4, submission: receipt })).toEqual({
      seq: 4,
      submission: receipt,
    } as never)
    const duplicate = { ...receipt, duplicate: true }
    expect(taskReportData.parse({ seq: null, submission: duplicate })).toEqual({
      seq: null,
      submission: duplicate,
    } as never)
    expect(taskReportData.parse({ seq: 5 })).toEqual({ seq: 5 })
    // 托管格式仍拒绝空 seq；交付新提交的序号必须是正整数。
    expect(ok(workerReportData, { seq: null, attempt: 1 })).toBe(false)
    expect(ok(taskReportData, { seq: null, attempt: 1 })).toBe(false)
    expect(ok(deliveryReportData, { seq: 0, submission: receipt })).toBe(false)
    expect(ok(deliveryReportData, { seq: null })).toBe(false)
    // 托管格式与回执混写不能被截成托管响应；序号与重复标记不能互相矛盾。
    for (const bad of mismatched) expect([bad, ok(taskReportData, bad)]).toEqual([bad, false])
    // 回执不带提交键与摘要。
    expect(
      ok(deliveryReportData, {
        seq: 4,
        submission: { ...receipt, submit_key: `d:${'a'.repeat(64)}` },
      }),
    ).toBe(false)
  })

  describe('HubClient 接受两种成功响应', () => {
    const roots: string[] = []
    afterEach(async () => {
      await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
    })
    test.each([
      { seq: 3, attempt: 1 },
      { seq: 4, submission: receipt },
      { seq: null, submission: { ...receipt, duplicate: true } },
      { seq: 5 },
    ] as Record<string, unknown>[])('%j', async (data) => {
      const home = await mkdtemp(join(tmpdir(), 'raindown-report-'))
      roots.push(home)
      const client = new HubClient({
        home,
        actor: 'user',
        token: 'fixture',
        fetch: async () => Response.json({ ok: true, data }),
      })
      expect(await client.request('tasks-report', deliveryBodies.ready, 't_1')).toEqual({
        ok: true,
        data,
      } as never)
    })
    test.each(mismatched)('拒绝 %j', async (data) => {
      const home = await mkdtemp(join(tmpdir(), 'raindown-report-'))
      roots.push(home)
      const client = new HubClient({
        home,
        actor: 'user',
        token: 'fixture',
        fetch: async () => Response.json({ ok: true, data }),
      })
      expect(await client.request('tasks-report', deliveryBodies.ready, 't_1')).toMatchObject({
        ok: false,
        error: { code: 'invalid_hub_response' },
      })
    })
  })
})

describe('交付任务的接口登记（D8、D12、D13）', () => {
  test('新接口与只给本人的标记', () => {
    const defs = ENDPOINTS as Record<string, EndpointDef>
    expect(defs['delivery-tasks-create']).toMatchObject({
      method: 'POST',
      path: '/v1/delivery-tasks',
      request: createDeliveryTaskRequest,
    })
    expect(defs['tasks-claim']).toMatchObject({ method: 'POST', path: '/v1/tasks/:id/claim' })
    expect(defs['tasks-accept']).toMatchObject({ method: 'POST', path: '/v1/tasks/:id/accept' })
    expect(defs['tasks-return']).toMatchObject({ method: 'POST', path: '/v1/tasks/:id/return' })
    const userOnly = Object.entries(defs)
      .filter(([, def]) => def.userOnly === true)
      .map(([name]) => name)
      .sort()
    expect(userOnly).toEqual([
      'auto-apply-set',
      'auto-apply-show',
      'bot-progress',
      'bots-add',
      'bots-check-answers',
      'bots-edit',
      'bots-export',
      'bots-list',
      'bots-lists-try',
      'bots-remove',
      'bots-restore',
      'bots-restore-plan',
      'bots-show',
      'bots-sync',
      'bots-version-show',
      'bots-versions',
      'outcomes-list',
      'outcomes-show',
      'reports-daily',
      'role-credentials-issue',
      'role-credentials-revoke',
      'role-trials-create',
      'role-trials-show',
      'role-wake-test',
      'roles-add',
      'roles-edit',
      'roles-list',
      'roles-remove',
      'roles-show',
      'source-keys-issue',
      'source-keys-revoke',
      'sources-add',
      'sources-edit',
      'sources-probe',
      'sources-remove',
      'sources-show',
      'suggestions-approve',
      'suggestions-reject',
      'suggestions-revert',
      'task-evidence-recheck',
      'tasks-accept',
      'tasks-handoff',
      'tasks-reply',
      'tasks-return',
      'tasks-unsubscribe',
      'workspaces-create',
    ])
  })

  test('签收与退回必须带提交编号，退回原因 trim 后必填', () => {
    expect(ok(acceptTaskRequest, { submission_id })).toBe(true)
    expect(ok(acceptTaskRequest, { submission_id, note: '看过了' })).toBe(true)
    expect(ok(acceptTaskRequest, {})).toBe(false)
    expect(ok(acceptTaskRequest, { submission_id, extra: 1 })).toBe(false)
    expect(ok(returnTaskRequest, { submission_id, reason: '缺少价格一栏' })).toBe(true)
    expect(ok(returnTaskRequest, { submission_id, reason: '   ' })).toBe(false)
    expect(ok(returnTaskRequest, { reason: '缺少价格一栏' })).toBe(false)
    expect(ok(returnTaskRequest, { submission_id, reason: 'x'.repeat(2001) })).toBe(false)
  })

  test('领取响应带任务、领取与是否新领', () => {
    expect(claimTaskData.shape.claimed).toBeDefined()
    expect(ok(ENDPOINTS['tasks-claim'].request, {})).toBe(true)
    expect(ok(ENDPOINTS['tasks-claim'].request, { claimant: 'claude' })).toBe(false)
  })

  test('错误码与 HTTP 状态', () => {
    const errors = PROTOCOL_ERRORS as Record<string, { status: number; kind: string }>
    const expected: Record<string, number> = {
      unknown_deliverable: 404,
      invalid_deliverable: 422,
      owner_not_allowed: 403,
      wrong_task_kind: 409,
      not_claimable: 409,
      already_claimed: 409,
      claim_not_found: 404,
      not_claimant: 403,
      claim_inactive: 409,
      submission_rejected: 422,
      submission_conflict: 409,
      report_status_unsupported: 422,
      not_verifying: 409,
      stale_submission: 409,
      idempotency_conflict: 409,
      ledger_incompatible: 500,
    }
    for (const [code, status] of Object.entries(expected))
      expect([code, errors[code]]).toEqual([code, { status, kind: 'failure' }])
    // 任务不存在沿用 not_found；secret_suspected 仍是请求用法错误，不作为交结果的顶层错误码。
    expect(errors.task_not_found).toBeUndefined()
    expect(errors.not_found).toEqual({ status: 404, kind: 'failure' })
    expect(errors.secret_suspected).toEqual({ status: 400, kind: 'usage' })
  })

  test('任务详情带交付段，列表可按种类筛选', () => {
    const spec = withDeliverableDefaults({
      title: '通用交付',
      fields: [{ name: 'output', label: '产出在哪', type: 'text' }],
      checks: [{ checker: 'human_confirm', params: {} }],
      observation: null,
    })
    const delivery = {
      deliverable: { name: 'general', version: deliverableVersion(spec), spec },
      claims: [],
      submissions: [],
      record: {
        handled_by: null,
        handled_active: false,
        submitted: null,
        signed: null,
        auto_accepted: false,
      },
      handoff: null,
      rejected: [],
      evidence: null,
    }
    const detail = showTaskData.shape.delivery
    expect(ok(detail, null)).toBe(true)
    expect(ok(detail, delivery)).toBe(true)
    expect(ok(detail, undefined)).toBe(false)
    expect(listTasksQuery.parse({ kind: 'delivery' }).kind).toBe('delivery')
    expect(ok(listTasksQuery, { kind: 'other' })).toBe(false)
  })
})

describe('只给本人的操作（D12）', () => {
  test('requireUser 只放行本人经命令行', () => {
    expect(requireUser({ actor: 'user', via: 'cli' }).ok).toBe(true)
    for (const ctx of [
      { actor: 'user', via: 'mcp' },
      { actor: 'claude', via: 'cli' },
      { actor: 'codex', via: 'mcp' },
    ] as const) {
      const r = requireUser(ctx)
      expect(!r.ok && r.error.code).toBe('user_only')
    }
  })
})
