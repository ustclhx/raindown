import { describe, expect, test } from 'bun:test'
import {
  clipDiffStat,
  completeLeaseRequest,
  createTaskRequest,
  DIFF_STAT_MAX,
  deliveredReply,
  ledgerEvent,
  policyCheckRequest,
  renewLeaseRequest,
  reviewOutput,
  taskResult,
} from '../src/index.ts'

/** 托管任务的输入、结果、卡住上报与节点核对字段的格式。 */

const WS = 'ws/product-res'
const SHA = 'c'.repeat(40)
const contract = { goal: 'g', workspace: WS, role: 'dev', executor: 'fake' }
const event = (type: string, payload: Record<string, unknown>) =>
  ledgerEvent.safeParse({
    seq: 1,
    ts: '2026-10-26T08:00:00.000Z',
    type,
    actor: 'hub',
    workspace: WS,
    task_id: 't_1',
    payload,
  }).success

describe('审查任务的输入与结论', () => {
  test('输入：合并请求链接加不超过 500 字的 focus，不认识的字段被拒', () => {
    const pr = 'https://github.com/acme/demo/pull/12'
    const accepts = (review: unknown) =>
      createTaskRequest.safeParse({ ...contract, role: 'pr-reviewer', inputs: { review } }).success
    expect(accepts({ pr })).toBe(true)
    expect(accepts({ pr, focus: 'x'.repeat(500) })).toBe(true)
    expect(accepts({ pr, focus: 'x'.repeat(501) })).toBe(false)
    expect(accepts({ pr: 'https://github.com/acme/demo/issues/12' })).toBe(false)
    expect(accepts({ pr: 'http://github.com/acme/demo/pull/1' })).toBe(false)
    expect(accepts({ pr, verdict: 'approve' })).toBe(false)
  })

  test('结论：必须写明审查的提交；通过时不能有阻塞问题', () => {
    const parse = (review: unknown) =>
      taskResult.safeParse({ summary: 's', executor: 'claude-sdk', node_id: 'n1', review })
    const changes = { verdict: 'changes_requested', blocking: ['缺测试'], reviewed_sha: SHA }
    const parsed = parse(changes)
    expect(parsed.success && parsed.data.review?.notes).toBe('')
    expect(parse({ verdict: 'approve', reviewed_sha: SHA }).success).toBe(true)
    for (const bad of [
      { verdict: 'approve', blocking: ['x'], reviewed_sha: SHA },
      { verdict: 'changes_requested', blocking: ['x'] },
      { verdict: 'lgtm', reviewed_sha: SHA },
      { ...changes, reviewed_sha: 'HEAD' },
    ])
      expect([bad, parse(bad).success]).toEqual([bad, false])
  })

  test('审查会话自己不能填审查的提交（由执行器填）', () => {
    const output = { verdict: 'approve', blocking: [], notes: '' }
    expect(reviewOutput.safeParse(output).success).toBe(true)
    expect(reviewOutput.safeParse({ ...output, reviewed_sha: SHA }).success).toBe(false)
  })
})

describe('卡住上报', () => {
  const token = 'x'.repeat(24)
  const blocked = { reason: 'awaiting_approval', message: '请求运行 pnpm check' }

  test('授权弹窗指纹在上报、账本、送达回复三处都只收 64 位小写十六进制', () => {
    for (const [approval_fingerprint, valid] of [
      ['0123456789abcdef'.repeat(4), true],
      ['a'.repeat(63), false],
      ['A'.repeat(64), false],
      ['g'.repeat(64), false],
    ] as const) {
      const payload = { ...blocked, approval_fingerprint }
      const reply = { reply_id: 'r-1', kind: 'approve', by: 'user', approval_fingerprint }
      expect([
        event('task.blocked', payload),
        renewLeaseRequest.safeParse({ lease_token: token, blocked: payload }).success,
        deliveredReply.safeParse(reply).success,
      ]).toEqual([valid, valid, valid])
    }
  })

  test('改动摘要：账本最多 2000 字，协议最多 8192 字，不带时照常接受', () => {
    expect(event('task.blocked', blocked)).toBe(true)
    expect(event('task.blocked', { ...blocked, diff_stat: 'x'.repeat(2000) })).toBe(true)
    expect(event('task.blocked', { ...blocked, diff_stat: 'x'.repeat(2001) })).toBe(false)
    const renew = (extra: object) =>
      renewLeaseRequest.safeParse({ lease_token: token, blocked: { ...blocked, ...extra } }).success
    const complete = (extra: object) =>
      completeLeaseRequest.safeParse({
        lease_token: token,
        outcome: 'blocked',
        blocked_reason: 'question',
        message: '哪个方案？',
        ...extra,
      }).success
    for (const accepts of [renew, complete]) {
      expect(accepts({})).toBe(true)
      expect(accepts({ diff_stat: 'x'.repeat(8192) })).toBe(true)
      expect(accepts({ diff_stat: 'x'.repeat(8193) })).toBe(false)
    }
  })

  test('clipDiffStat：没超出原样返回，超出截到上限并以省略号结尾', () => {
    expect(clipDiffStat('a | 1 +')).toBe('a | 1 +')
    const clipped = clipDiffStat('x'.repeat(5000))
    expect(clipped).toHaveLength(DIFF_STAT_MAX)
    expect(clipped.endsWith('…')).toBe(true)
  })
})

test('任务分支：只收确定的分支名', () => {
  for (const branch of ['ustclhx/t-1', 'feat_x', 'a.b/c-1'])
    expect([branch, event('task.branch_reported', { branch })]).toEqual([branch, true])
  for (const branch of ['', '-x', 'a..b', 'a//b', 'a/', 'a.lock', 'HEAD', 'a b', 'a/.b', '+x'])
    expect([branch, event('task.branch_reported', { branch })]).toEqual([branch, false])
})

test('节点核对过的推送与 gh 环境：可不带；带就必须是布尔值，并记进判定', () => {
  const request = { task_id: 't_1', tool: 'Bash', command: 'git push origin a' }
  expect(policyCheckRequest.safeParse(request).success).toBe(true)
  const checked = policyCheckRequest.safeParse({
    ...request,
    push_env_ok: true,
    gh_env_ok: false,
  })
  expect(checked.success && checked.data).toMatchObject({ push_env_ok: true, gh_env_ok: false })
  expect(policyCheckRequest.safeParse({ ...request, push_env_ok: 'yes' }).success).toBe(false)
  expect(policyCheckRequest.safeParse({ ...request, gh_env_ok: 'yes' }).success).toBe(false)
  expect(
    event('policy.decided', {
      task_id: 't_1',
      request: {
        tool: 'Bash',
        actions: ['git.push'],
        command: 'git push origin a',
        push_env_ok: true,
        gh_env_ok: false,
      },
      level: 'user',
      matched_rules: [],
      actions: [],
    }),
  ).toBe(true)
})
