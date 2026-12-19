import { describe, expect, test } from 'bun:test'
import {
  createDeliveryTaskRequest,
  createTaskRequest,
  DEFAULT_DELIVERABLE_NAME,
  deliveryContract,
  isManagedTask,
  leaseGrant,
  managedContract,
  type TaskView,
  taskContract,
  taskProposalDraft,
  taskView,
} from '../src/index.ts'

/**
 * 合同拆成托管与交付两种（add-delivery-tasks D1）：存储合同、托管建任务请求、任务提案草稿、
 * 交付建任务请求与节点领取各自的接受范围。
 */

const managedRequest = {
  goal: '修复登录页',
  workspace: 'ws/demo',
  role: 'developer',
  executor: 'codex-orca',
}
const stored = { kind: 'managed' as const, ...managedRequest }
const origin = { seq: 3, text: '用户原话' }
const deliveryRequest = { goal: '整理一份竞品对比', workspace: 'ws/demo' }

const issues = (r: {
  success: boolean
  error?: { issues: { path: PropertyKey[]; message: string }[] }
}) => (r.error?.issues ?? []).map((i) => `${i.path.join('.')}|${i.message}`).join('\n')

describe('托管：存储合同与建任务请求的接受范围与改前一致', () => {
  test('相对 cwd：存储合同接受（兼容历史合同），建任务请求拒绝', () => {
    expect(managedContract.safeParse({ ...stored, cwd: './legacy' }).success).toBe(true)
    expect(taskContract.safeParse({ ...stored, cwd: './legacy' }).success).toBe(true)
    const r = createTaskRequest.safeParse({ ...managedRequest, cwd: './legacy' })
    expect(r.success).toBe(false)
    expect(issues(r)).toContain('cwd|')
    for (const cwd of ['/abs/repo', '~/repo'])
      expect(createTaskRequest.safeParse({ ...managedRequest, cwd }).success).toBe(true)
  })

  test('instruction_seq：只有建任务请求接受', () => {
    expect(createTaskRequest.safeParse({ ...managedRequest, instruction_seq: 2 }).success).toBe(
      true,
    )
    expect(managedContract.safeParse({ ...stored, instruction_seq: 2 }).success).toBe(false)
    expect(taskProposalDraft.safeParse({ ...managedRequest, instruction_seq: 2 }).success).toBe(
      false,
    )
  })

  test('origin_instruction：存储合同接受，建任务请求拒绝（只能由中枢附加）', () => {
    expect(managedContract.safeParse({ ...stored, origin_instruction: origin }).success).toBe(true)
    const r = createTaskRequest.safeParse({ ...managedRequest, origin_instruction: origin })
    expect(r.success).toBe(false)
    expect(issues(r)).toContain('origin_instruction|')
  })

  test('种类：存储合同必须带 kind，请求与提案草稿不带', () => {
    expect(taskContract.safeParse(managedRequest).success).toBe(false)
    expect(managedContract.safeParse(managedRequest).success).toBe(false)
    expect(createTaskRequest.safeParse(stored).success).toBe(false)
    expect(taskProposalDraft.safeParse(stored).success).toBe(false)
    expect(taskProposalDraft.safeParse(managedRequest).success).toBe(true)
  })

  test('inputs.fake 只给 fake 执行器：三个派生 schema 都保留这条校验', () => {
    const fake = { inputs: { fake: { outcome: 'done' } } }
    for (const [schema, base] of [
      [managedContract, stored],
      [createTaskRequest, managedRequest],
      [taskProposalDraft, managedRequest],
    ] as const) {
      const r = schema.safeParse({ ...base, ...fake })
      expect(r.success).toBe(false)
      expect(issues(r)).toContain('inputs.fake|')
      expect(schema.safeParse({ ...base, ...fake, executor: 'fake' }).success).toBe(true)
    }
  })
})

describe('交付：建任务请求与存储合同', () => {
  test('缺省负责人为 user、约定名为 general，目标去掉首尾空白', () => {
    const r = createDeliveryTaskRequest.parse({ ...deliveryRequest, goal: '  整理  ' })
    expect(r).toEqual({
      goal: '整理',
      workspace: 'ws/demo',
      owner: 'user',
      deliverable: DEFAULT_DELIVERABLE_NAME,
    })
    expect(DEFAULT_DELIVERABLE_NAME).toBe('general')
  })

  test('task-ledger「交付任务带执行器」：请求与存储合同两层都拒收，错误指出 executor', () => {
    const req = createDeliveryTaskRequest.safeParse({ ...deliveryRequest, executor: 'fake' })
    expect(req.success).toBe(false)
    expect(issues(req)).toContain('executor')
    const contract = {
      kind: 'delivery',
      ...deliveryRequest,
      owner: 'user',
      deliverable: 'general',
      executor: 'fake',
    }
    for (const schema of [deliveryContract, taskContract]) {
      const r = schema.safeParse(contract)
      expect(r.success).toBe(false)
      expect(issues(r)).toContain('executor')
    }
  })

  test('请求拒收托管字段、种类与约定副本', () => {
    for (const extra of [
      { role: 'developer' },
      { verify: [{ cmd: ['true'] }] },
      { cwd: '/abs' },
      { kind: 'delivery' },
      { deliverable: { name: 'general', version: '0123456789abcdef', spec: {} } },
    ]) {
      expect(createDeliveryTaskRequest.safeParse({ ...deliveryRequest, ...extra }).success).toBe(
        false,
      )
    }
  })

  test('目标、上下文与约定名的边界', () => {
    const ok = (over: Record<string, unknown>) =>
      createDeliveryTaskRequest.safeParse({ ...deliveryRequest, ...over }).success
    expect(ok({ goal: 'x'.repeat(4000) })).toBe(true)
    expect(ok({ goal: 'x'.repeat(4001) })).toBe(false)
    expect(ok({ goal: '   ' })).toBe(false)
    expect(ok({ context: Array.from({ length: 20 }, (_, i) => `docs/${i}.md`) })).toBe(true)
    expect(ok({ context: Array.from({ length: 21 }, (_, i) => `docs/${i}.md`) })).toBe(false)
    expect(ok({ context: ['x'.repeat(513)] })).toBe(false)
    expect(ok({ context: [''] })).toBe(false)
    expect(ok({ deliverable: 'Bad Name' })).toBe(false)
    expect(ok({ parent: 't_1', idempotency_key: 'k' })).toBe(true)
  })

  test('负责人在 schema 层只核格式，本期是否允许由中枢判定（owner_not_allowed）', () => {
    expect(createDeliveryTaskRequest.parse({ ...deliveryRequest, owner: 'agent:x' }).owner).toBe(
      'agent:x',
    )
  })

  test('联合合同按 kind 选分支', () => {
    const d = taskContract.parse({
      kind: 'delivery',
      ...deliveryRequest,
      owner: 'user',
      deliverable: 'general',
    })
    expect(d.kind).toBe('delivery')
    expect(taskContract.parse(stored).kind).toBe('managed')
    expect(taskContract.safeParse({ ...stored, kind: 'other' }).success).toBe(false)
  })
})

describe('读取与节点领取', () => {
  const view = (contract: unknown) =>
    taskView.parse({
      id: 't_1',
      workspace: 'ws/demo',
      status: 'queued',
      contract,
      deliverable: null,
      claim: null,
      attempt: 0,
      created_at: '2026-10-24T08:00:00.000Z',
      updated_at: '2026-10-24T08:00:00.000Z',
      started_at: null,
      finished_at: null,
      cancel_requested: false,
      blocked: null,
      lease: null,
      result: null,
      created_by: 'user',
      origin: null,
      branch: null,
      last_activity_at: null,
    }) as TaskView

  test('isManagedTask 按合同种类收窄', () => {
    expect(isManagedTask(view(stored))).toBe(true)
    expect(
      isManagedTask(
        view({ kind: 'delivery', ...deliveryRequest, owner: 'user', deliverable: 'general' }),
      ),
    ).toBe(false)
  })

  test('任务视图带固定副本与有效领取两个字段', () => {
    const v = view(stored)
    expect(v.deliverable).toBeNull()
    expect(v.claim).toBeNull()
    const { deliverable: _d, ...missing } = v
    expect(taskView.safeParse(missing).success).toBe(false)
  })

  test('leaseGrant.contract 只收托管合同', () => {
    const grant = {
      lease_id: 'l_1',
      lease_token: 'x'.repeat(16),
      task_id: 't_1',
      workspace: 'ws/demo',
      attempt: 1,
      ttl_s: 60,
      expires_at: '2026-10-24T08:00:00.000Z',
    }
    expect(leaseGrant.safeParse({ ...grant, contract: stored }).success).toBe(true)
    const r = leaseGrant.safeParse({
      ...grant,
      contract: { kind: 'delivery', ...deliveryRequest, owner: 'user', deliverable: 'general' },
    })
    expect(r.success).toBe(false)
    expect(issues(r)).toContain('contract.kind')
  })
})
