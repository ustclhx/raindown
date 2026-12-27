import { describe, expect, test } from 'bun:test'
import {
  BLOCKED_REASONS,
  canTransition,
  isTerminalStatus,
  TASK_STATUSES,
  type TaskStatus,
  taskContract,
  taskStatus,
  taskView,
} from '../src/index.ts'
import { PINNED_GENERAL } from './helpers.ts'

const contract = {
  kind: 'delivery' as const,
  goal: '修复登录页的 bug',
  workspace: 'ws/product-app',
  owner: 'user',
  deliverable: 'general',
}

const issuePaths = (r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  (r.error?.issues ?? []).map((i) => i.path.join('.'))

describe('任务合同', () => {
  test('缺少 workspace：错误指出 workspace 字段', () => {
    const { workspace: _, ...rest } = contract
    expect(issuePaths(taskContract.safeParse(rest))).toEqual(['workspace'])
  })

  test.each([
    ['workspace 不是 ws/<id>', { workspace: 'product-app' }, 'workspace'],
    ['goal 为空', { goal: '  ' }, 'goal'],
    ['未知字段', { prioritty: 1 }, ''],
  ])('非法：%s', (_name, patch, path) => {
    const r = taskContract.safeParse({ ...contract, ...patch })
    expect(r.success).toBe(false)
    expect(issuePaths(r)).toContain(path)
  })
})

describe('状态与状态机', () => {
  test('状态枚举', () => {
    expect(taskStatus.safeParse('queued').success).toBe(true)
    expect(taskStatus.safeParse('paused').success).toBe(false)
    expect(BLOCKED_REASONS).toEqual(['question', 'other', 'claim_expired', 'approval'])
    expect(TASK_STATUSES.filter(isTerminalStatus)).toEqual(['done', 'failed', 'cancelled'])
  })

  /** task-ledger spec 的转换表。 */
  const legal = new Set([
    'queued>running',
    'running>verifying',
    'running>done',
    'running>failed',
    'running>blocked',
    'verifying>done',
    // add-delivery-tasks D9：结果单被退回后回到运行，只能由 task.returned 触发（见 ledger-events）。
    'verifying>running',
    'verifying>failed',
    'verifying>blocked',
    'blocked>queued',
    'blocked>running',
    'blocked>cancelled',
    'blocked>failed',
    'blocked>done',
    'queued>cancelled',
    'running>cancelled',
    'verifying>cancelled',
    'running>queued',
    'verifying>queued',
    'failed>queued',
    // add-role-claims D11：换手可以 running → running（转给另一个角色）。
    'running>running',
    // add-auto-accept D4：使用者退回自动完成的任务。
    'done>queued',
  ])

  const pairs: [TaskStatus, TaskStatus][] = TASK_STATUSES.flatMap((from) =>
    TASK_STATUSES.map((to) => [from, to] as [TaskStatus, TaskStatus]),
  )

  test.each(pairs.filter(([f, t]) => legal.has(`${f}>${t}`)))('合法：%s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true)
  })

  test.each(pairs.filter(([f, t]) => !legal.has(`${f}>${t}`)))('非法：%s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false)
  })

  test('取消不能恢复；完成与失败仅允许重新排队', () => {
    expect(TASK_STATUSES.some((t) => canTransition('cancelled', t))).toBe(false)
    expect(TASK_STATUSES.filter((t) => canTransition('done', t))).toEqual(['queued'])
    expect(TASK_STATUSES.filter((t) => canTransition('failed', t))).toEqual(['queued'])
  })
})

describe('任务视图', () => {
  const view = {
    id: 't_1',
    workspace: 'ws/product-app',
    status: 'blocked',
    contract: taskContract.parse(contract),
    deliverable: PINNED_GENERAL,
    claim: null,
    created_at: '2026-10-24T08:00:00.000Z',
    updated_at: '2026-10-24T08:01:00.000Z',
    started_at: '2026-10-24T08:00:05.000Z',
    finished_at: null,
    blocked: { reason: 'question', message: '用哪个标题？' },
    created_by: 'user',
    origin: null,
  }
  test('合法', () => expect(taskView.safeParse(view).success).toBe(true))
  test('非法：未知 blocked 原因', () => {
    const r = taskView.safeParse({ ...view, blocked: { reason: 'sleepy', message: 'x' } })
    expect(issuePaths(r)).toContain('blocked.reason')
  })
})
