import { describe, expect, test } from 'bun:test'
import {
  createDeliveryTaskRequest,
  DEFAULT_DELIVERABLE_NAME,
  deliveryContract,
  type TaskView,
  taskContract,
  taskView,
} from '../src/index.ts'
import { PINNED_GENERAL } from './helpers.ts'

/** 交付任务的合同：建任务请求与存储合同各自的接受范围（add-delivery-tasks D1）。 */

const deliveryRequest = { goal: '整理一份竞品对比', workspace: 'ws/demo' }

const issues = (r: {
  success: boolean
  error?: { issues: { path: PropertyKey[]; message: string }[] }
}) => (r.error?.issues ?? []).map((i) => `${i.path.join('.')}|${i.message}`).join('\n')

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

  test('请求拒收执行器一类的字段、种类与约定副本', () => {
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

  test('存储合同必须写明 kind: delivery', () => {
    const d = taskContract.parse({
      kind: 'delivery',
      ...deliveryRequest,
      owner: 'user',
      deliverable: 'general',
    })
    expect(d.kind).toBe('delivery')
    const { kind: _kind, ...rest } = d
    expect(taskContract.safeParse(rest).success).toBe(false)
    // 以前由中枢自己执行的任务种类已经没有了。
    for (const kind of ['managed', 'other'])
      expect(taskContract.safeParse({ ...d, kind }).success).toBe(false)
  })
})

describe('读取', () => {
  const view = (contract: unknown) =>
    taskView.parse({
      id: 't_1',
      workspace: 'ws/demo',
      status: 'queued',
      contract,
      deliverable: PINNED_GENERAL,
      claim: null,
      created_at: '2026-10-24T08:00:00.000Z',
      updated_at: '2026-10-24T08:00:00.000Z',
      started_at: null,
      finished_at: null,
      blocked: null,
      created_by: 'user',
      origin: null,
    }) as TaskView

  test('任务视图带固定副本与有效领取两个字段', () => {
    const v = view({
      kind: 'delivery',
      ...deliveryRequest,
      owner: 'user',
      deliverable: 'general',
    })
    expect(v.deliverable).toMatchObject({ name: 'general' })
    expect(v.claim).toBeNull()
    const { deliverable: _d, ...missing } = v
    expect(taskView.safeParse(missing).success).toBe(false)
  })
})
