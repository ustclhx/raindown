import { describe, expect, test } from 'bun:test'
import {
  addRoleRequest,
  claimNextRequest,
  editRoleData,
  editRoleRequest,
  PROTOCOL_ERRORS,
  roleClaimData,
  type TaskEventOut,
  toEventOut,
} from '../src/index.ts'

/** 登录接入与领取的协议（add-bot-connect 1.1）。 */

const at = '2026-10-24T08:00:00.000Z'
const claim = {
  claim_id: 'c-0123456789abcdef',
  claimant: 'role:demo-bot',
  mine: true,
  due_at: at,
}

test('领下一件没有参数；四个错误码的状态', () => {
  expect(claimNextRequest.safeParse({}).success).toBe(true)
  expect(claimNextRequest.safeParse({ id: 't_1' }).success).toBe(false)
  const { claim_limit, awaiting_owner, connect_address_invalid, connect_request_gone } =
    PROTOCOL_ERRORS
  expect(
    [claim_limit, awaiting_owner, connect_address_invalid, connect_request_gone].map(
      (e) => e.status,
    ),
  ).toEqual([409, 409, 404, 410])
})

test('领取的返回：领到带还剩几张，没领到带原因和名下的', () => {
  const ok = (v: unknown) => roleClaimData.safeParse(v).success
  const lost = {
    kind: 'task',
    claim,
    brief: null,
    brief_error: '没生成',
    task_id: 't_1',
    remaining: 0,
  }
  expect(ok(lost)).toBe(true)
  // 说明没生成出来：缺编号、缺原因都不行；领取编号一直要有。
  for (const missing of ['task_id', 'brief_error', 'remaining', 'claim']) {
    expect([missing, ok({ ...lost, [missing]: undefined })]).toEqual([missing, false])
  }
  expect(ok({ ...lost, claim: { ...claim, claim_id: undefined } })).toBe(false)
  expect(ok({ kind: 'task', claim, brief: null })).toBe(false)
  expect(ok({ kind: 'task', claim, brief: null, remaining: -1 })).toBe(false)
  // 旧的 claimed 不再出现。
  expect(ok({ kind: 'task', claim, brief: null, remaining: 0, claimed: true })).toBe(false)
  const held = { task_id: 't_1', claimed_at: at }
  for (const reason of ['empty', 'at_limit', 'trial']) {
    expect(ok({ kind: 'none', reason })).toBe(true)
    expect(ok({ kind: 'none', reason, held: Array(5).fill(held) })).toBe(true)
  }
  expect(ok({ kind: 'none', reason: 'empty', held: Array(6).fill(held) })).toBe(false)
  expect(ok({ kind: 'none', reason: 'busy' })).toBe(false)
  expect(ok({ kind: 'none', reason: 'empty', held: [{ ...held, claim_id: claim.claim_id }] })).toBe(
    false,
  )
})

test('角色管理请求收三个新字段；改角色只给一项也行；清掉了什么在返回里', () => {
  const base = { id: 'demo-bot', name: '示例', kind: 'automated', workspaces: ['ws/demo'] }
  const extra = { max_active: 2, wake_headers: { 'X-A': 'v' }, wake_body: '{}' }
  expect(addRoleRequest.safeParse({ ...base, ...extra }).success).toBe(true)
  for (const [k, v] of Object.entries(extra)) {
    expect([k, editRoleRequest.safeParse({ [k]: v }).success]).toEqual([k, true])
  }
  const data = {
    role: {
      id: 'demo-bot',
      name: '示例',
      kind: 'automated',
      owner: 'user',
      workspaces: ['ws/demo'],
      can: [],
      reads_external: false,
      claim_minutes: 120,
      max_active: 2,
    },
    wake: { url: 'https://bot.example/', headers: { 'X-A': 'v' }, body: '{}', pickup_minutes: 15 },
    wake_cleared: { headers: ['X-B'], body: false },
    affected: [],
  }
  expect(editRoleData.parse(data)).toEqual(data as never)
})

describe('重发号只给本人（D14）', () => {
  const report = { key: `k:${'a'.repeat(64)}`, digest: 'b'.repeat(64) }
  const event = (type: string, payload: Record<string, unknown>) =>
    ({
      seq: 1,
      ts: at,
      type,
      workspace: 'ws/demo',
      task_id: 't_1',
      actor: 'role:demo-bot',
      payload: { ...payload, report },
    }) as unknown as TaskEventOut

  test.each([
    ['task.blocked', { reason: 'question', question: '哪个版本？' }],
    ['task.failed', { message: '放弃' }],
  ])('%s', (type, payload) => {
    const e = event(type, payload)
    expect(toEventOut(e, { kind: 'user' })?.payload).toHaveProperty('report', report)
    for (const kind of ['role', 'other'] as const) {
      const reader = (kind === 'role'
        ? { kind, reads_external: true }
        : { kind }) as unknown as Parameters<typeof toEventOut>[1]
      const out = toEventOut(e, reader)?.payload
      expect(out).not.toHaveProperty('report')
      expect(Object.keys(out ?? {})).toEqual(Object.keys(payload))
    }
  })
})
