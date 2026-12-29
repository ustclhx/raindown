import { describe, expect, test } from 'bun:test'
import {
  type BasisRules,
  basisRules,
  currentBasis,
  type FlowInput,
  type TaskBasis,
  type TaskEventOut,
  taskBasis,
  taskRev,
} from '../src/index.ts'
import { roleEventViews, rolePast } from '../src/principals/role-events.ts'
import { visibilityTask } from '../src/principals/visibility.ts'

/** 任务的来源、按来源定的规矩、第几版（add-task-sharing-rules D1–D4）。 */

const CHAT = `h-${'0'.repeat(15)}1`
const RUN = `r-${'0'.repeat(15)}1`
const input = (seat: number, step = 'draft'): FlowInput => ({
  step,
  seat,
  task_id: `t-${seat}`,
  submission_id: `s-${seat.toString(16).padStart(16, '0')}`,
})
const chat: TaskBasis = { kind: 'chat', chat_id: CHAT, msgs: [1, 3], via: 'entry' }
const relayed: TaskBasis = { kind: 'relayed', entry: 'demo-bot' }
const flow: TaskBasis = {
  kind: 'flow',
  run_id: RUN,
  step: 'merge',
  seat: 1,
  round: 1,
  inputs: [input(1), input(2)],
  missing: [{ step: 'draft', seat: 3, why: '报失败：额度用完' }],
}

describe('来源的写法', () => {
  test('三种来源都收，写进去再读出来一样', () => {
    for (const b of [chat, relayed, flow]) expect(taskBasis.parse(b)).toEqual(b)
  })

  test('不合规的逐种拒绝', () => {
    const eight = Array.from({ length: 8 }, (_, i) => input(i + 1))
    // 八份上游，重做时再加一份意见。
    expect(taskBasis.safeParse({ ...flow, inputs: [...eight, input(1, 'review')] }).success).toBe(
      true,
    )
    const bad: Record<string, unknown> = {
      对话标识不对: { ...chat, chat_id: 'h-1' },
      没有依据哪一句: { ...chat, msgs: [] },
      同一句写两次: { ...chat, msgs: [1, 1] },
      超过二十句: { ...chat, msgs: Array.from({ length: 21 }, (_, i) => i + 1) },
      起法不认识: { ...chat, via: 'bot' },
      多一个字段: { ...relayed, chat_id: CHAT },
      运行标识不对: { ...flow, run_id: 'r-1' },
      步骤标识太长: { ...flow, step: 'a'.repeat(21) },
      第九个位置: { ...flow, seat: 9 },
      第零轮: { ...flow, round: 0 },
      上游太多: { ...flow, inputs: [...eight, ...eight] },
      缺席原因太长: { ...flow, missing: [{ step: 'draft', seat: 1, why: '长'.repeat(201) }] },
      种类不认识: { kind: 'rule' },
    }
    for (const [why, b] of Object.entries(bad))
      expect([why, taskBasis.safeParse(b).success]).toEqual([why, false])
  })

  test('工作流重做只换轮次和上游；换人和别的来源不变', () => {
    const rework = { round: 2, inputs: [input(1, 'review')], missing: [] }
    expect(currentBasis(flow, rework)).toEqual({ ...flow, ...rework })
    expect(currentBasis(flow, null)).toBe(flow)
    expect(currentBasis(chat, rework)).toBe(chat)
  })
})

describe('按来源定的规矩', () => {
  const plain: BasisRules = {
    audience: 'project',
    past: 'all',
    resend_key: 'optional',
    old_claim_continues: true,
    managed_by: 'task',
    fixed_role: false,
  }
  test('没有来源和别处交代的与现在相同，对话只改可见范围，工作流五项都改', () => {
    expect(basisRules(null)).toEqual(plain)
    expect(basisRules('relayed')).toEqual(plain)
    expect(basisRules('chat')).toEqual({ ...plain, audience: 'holder' })
    expect(basisRules('flow')).toEqual({
      audience: 'holder',
      past: 'own',
      resend_key: 'required',
      old_claim_continues: false,
      managed_by: 'run',
      fixed_role: false,
    })
    expect(basisRules('norm_review')).toEqual({ ...plain, audience: 'holder', fixed_role: true })
  })

  test('判定可见的字段：只给经手人看的多带两项，其余一项不多', () => {
    const row = {
      id: 't-1',
      workspace: 'ws/demo-app',
      status: 'running',
      assignee: 'aa',
      trial_run: null,
      trial_part: null,
    } as const
    const of = (basis_kind: TaskBasis['kind'] | null) =>
      visibilityTask({ ...row, basis_kind, last_claimant: 'role:bb' })
    expect(of(null)).toEqual(row)
    expect(of('relayed')).toEqual(row)
    for (const kind of ['chat', 'flow', 'norm_review'] as const)
      expect(of(kind)).toEqual({ ...row, audience: 'holder', last_claimant: 'role:bb' })
  })
})

test('第几版：退回、退回自动完成、工作流重做加一，重试和换人不加', () => {
  const events: { type: string; payload: unknown }[] = [{ type: 'task.created', payload: {} }]
  const after = (type: string, payload: unknown = {}) => {
    events.push({ type, payload })
    return taskRev(events)
  }
  expect(taskRev(events)).toBe(1)
  expect(after('task.submitted')).toBe(1)
  expect(after('task.returned')).toBe(2)
  expect(after('task.submitted')).toBe(2)
  expect(after('task.auto_accepted')).toBe(2)
  expect(after('task.requeued', { reason: 'owner_return' })).toBe(3)
  expect(after('task.failed')).toBe(3)
  expect(after('task.requeued', { reason: 'manual' })).toBe(3)
  expect(after('task.requeued', { reason: 'flow_backup' })).toBe(3)
  expect(after('task.handed_off')).toBe(3)
  expect(after('task.requeued', { reason: 'flow_rework' })).toBe(4)
})

test('角色读到的历史里没有来源、上游和缺席，工作流的重做和换人不出现', () => {
  const base = { ts: '2026-12-27T00:00:00.000Z', task_id: 't-1', workspace: 'ws/demo-app' }
  const requeued = (seq: number, reason: string) => ({
    ...base,
    seq,
    type: 'task.requeued',
    actor: 'hub',
    payload: {
      reason,
      assignee: 'bb',
      round: 2,
      inputs: flow.kind === 'flow' ? flow.inputs : [],
      missing: [{ step: 'draft', seat: 3, why: '缺席的原因' }],
    },
  })
  const events = [
    {
      ...base,
      seq: 1,
      type: 'task.created',
      actor: 'hub',
      payload: { contract: { goal: '合成一稿' }, basis: flow },
    },
    requeued(2, 'flow_rework'),
    requeued(3, 'flow_backup'),
    requeued(4, 'manual'),
  ] as unknown as TaskEventOut[]
  const views = roleEventViews(events)
  expect(views.map((v) => v.seq)).toEqual([1, 4])
  const text = JSON.stringify(views)
  for (const word of ['basis', 'inputs', 'missing', 'round', RUN, '缺席的原因', '额度用完'])
    expect(text).not.toContain(word)
})

test('换人后建单的那条去掉了，"交了就自动结束"仍按全部事件认', () => {
  const base = { ts: '2026-12-27T00:00:00.000Z', task_id: 't-1', workspace: 'ws/demo-app' }
  const events = [
    {
      ...base,
      seq: 1,
      type: 'task.created',
      actor: 'role:aa',
      payload: {
        contract: { goal: '查一遍' },
        basis: flow,
        review_of: { task: 't-0', submission_id: 's-0' },
      },
    },
    {
      ...base,
      seq: 2,
      type: 'task.checked',
      actor: 'hub',
      payload: {
        submission_id: 's-1',
        results: [{ index: 0, checker: 'human_confirm', phase: 'review', outcome: 'needs_human' }],
      },
    },
  ] as unknown as TaskEventOut[]
  const past = rolePast(events, 'bb')
  expect(past.events.map((e) => e.seq)).toEqual([2])
  expect(past.facts.self_closing).toBe(true)
  const [checked] = roleEventViews(past.events, past.facts)
  expect(checked?.type === 'task.checked' && checked.payload.results).toEqual([])
})
