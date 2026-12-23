import { describe, expect, test } from 'bun:test'
import {
  checkResult,
  claimId,
  claimView,
  credential,
  formatEvidenceRef,
  normalizedField,
  parseEvidenceRef,
  submissionId,
  submissionReceipt,
  submissionView,
} from '../src/index.ts'

const T = '2026-12-19T08:00:00.000Z'

describe('领取', () => {
  test('领取编号与凭据', () => {
    expect(claimId.safeParse('c-0123456789abcdef').success).toBe(true)
    for (const bad of ['c-0123456789ABCDEF', 'c-0123', 's-0123456789abcdef', '0123456789abcdef']) {
      expect(claimId.safeParse(bad).success).toBe(false)
    }
    expect(credential.safeParse({ kind: 'user' }).success).toBe(true)
    // 本期只有本人凭据；角色凭据属于下个变更。
    expect(credential.safeParse({ kind: 'role', role: 'dev', credential_id: 'x' }).success).toBe(
      false,
    )
    expect(credential.safeParse({ kind: 'user', role: 'dev' }).success).toBe(false)
  })

  test('领取视图', () => {
    const active = {
      claim_id: 'c-0123456789abcdef',
      task_id: 't-1',
      claimant: 'user',
      credential: { kind: 'user' },
      due_at: null,
      assigned_by: null,
      paused_at: null,
      claimed_at: T,
      state: 'active',
      ended_at: null,
      end_reason: null,
    }
    expect(claimView.safeParse(active).success).toBe(true)
    const ended = { ...active, state: 'ended', ended_at: T, end_reason: 'cancelled' }
    expect(claimView.safeParse(ended).success).toBe(true)
    expect(claimView.safeParse({ ...ended, end_reason: 'revoked' }).success).toBe(false)
  })
})

describe('证据引用', () => {
  test('三种合法写法，解析后能还原', () => {
    const cases: [string, string, string][] = [
      ['https://example.com/a?b=1', 'url', 'https://example.com/a?b=1'],
      ['http://example.com', 'url', 'http://example.com'],
      ['commit:abc1234', 'commit', 'abc1234'],
      [`commit:${'a'.repeat(64)}`, 'commit', 'a'.repeat(64)],
      ['path:docs/report.md', 'path', 'docs/report.md'],
    ]
    for (const [raw, kind, ref] of cases) {
      const r = parseEvidenceRef(raw)
      expect(r).toEqual({ ok: true, value: { kind, ref } } as never)
      if (r.ok) expect(formatEvidenceRef(r.value)).toBe(raw)
    }
  })

  test('不合法的写法', () => {
    for (const bad of [
      'ftp://example.com/x',
      'example.com',
      'https://',
      `https://example.com/${'a'.repeat(2048)}`,
      'commit:abc12',
      `commit:${'a'.repeat(65)}`,
      'commit:xyz1234',
      'path:/etc/passwd',
      'path:../secret',
      'path:a/../b',
      'path:',
      `path:${'a'.repeat(513)}`,
      'path:a\nb',
      '',
    ]) {
      expect(parseEvidenceRef(bad).ok).toBe(false)
    }
  })

  test('规范化字段四种形态', () => {
    const ok = [
      { name: 'output', type: 'text', text: '在 docs/a.md' },
      { name: 'level', type: 'choice', choice: '高' },
      { name: 'count', type: 'number', number: 0 },
      {
        name: 'evidence',
        type: 'evidence',
        refs: [
          { kind: 'url', ref: 'https://example.com' },
          { kind: 'commit', ref: 'abc1234' },
          { kind: 'path', ref: 'a/b.md' },
        ],
      },
    ]
    for (const f of ok) expect(normalizedField.safeParse(f).success).toBe(true)
    const badRef = { name: 'evidence', type: 'evidence', refs: [{ kind: 'path', ref: '../x' }] }
    expect(normalizedField.safeParse(badRef).success).toBe(false)
    expect(normalizedField.safeParse({ name: 'x', type: 'text', choice: 'a' }).success).toBe(false)
  })
})

describe('检查结果、提交视图与回执', () => {
  const checks = [
    { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
    {
      index: 1,
      checker: 'human_confirm',
      phase: 'review',
      outcome: 'needs_human',
      prompt: '对照任务目标，看一眼产出是否符合',
    },
  ]

  test('检查结果按结论区分', () => {
    for (const c of checks) expect(checkResult.safeParse(c).success).toBe(true)
    // 不可能的组合：review 不通过、intake 要人看。
    expect(
      checkResult.safeParse({
        index: 1,
        checker: 'human_confirm',
        phase: 'review',
        outcome: 'fail',
        problems: [{ target: 'sheet', field: null, label: '整份', code: 'invalid', message: 'x' }],
      }).success,
    ).toBe(false)
    expect(
      checkResult.safeParse({
        index: 0,
        checker: 'required_fields',
        phase: 'intake',
        outcome: 'needs_human',
        prompt: '看',
      }).success,
    ).toBe(false)
    expect(checkResult.safeParse({ ...checks[0], phase: 'review' }).success).toBe(true)
    expect(checkResult.safeParse({ ...checks[1], prompt: undefined }).success).toBe(false)
    expect(
      checkResult.safeParse({
        index: 0,
        checker: 'required_fields',
        phase: 'intake',
        outcome: 'fail',
      }).success,
    ).toBe(false)
    const fail = {
      index: 0,
      checker: 'required_fields',
      phase: 'intake',
      outcome: 'fail',
      problems: [
        { target: 'field', field: 'output', label: '产出在哪', code: 'missing', message: '必填' },
      ],
    }
    expect(checkResult.safeParse(fail).success).toBe(true)
  })

  test('提交视图与回执不带提交键和内容摘要', () => {
    const view = {
      submission_id: 's-0123456789abcdef',
      task_id: 't-1',
      claim_id: 'c-0123456789abcdef',
      submitted_by: 'user',
      credential: { kind: 'user' },
      on_behalf_of: null,
      summary: '做完了',
      fields: [{ name: 'output', type: 'text', text: 'docs/a.md' }],
      deliverable_version: '0123456789abcdef',
      submitted_at: T,
      checks,
      state: 'pending',
      decision: null,
    }
    expect(submissionView.safeParse(view).success).toBe(true)
    expect(submissionView.safeParse({ ...view, submit_key: 'd:x' }).success).toBe(false)
    expect(submissionView.safeParse({ ...view, digest: 'abc' }).success).toBe(false)

    const receipt = {
      task_id: 't-1',
      claim_id: 'c-0123456789abcdef',
      submission_id: 's-0123456789abcdef',
      state: 'returned',
      duplicate: true,
      status: 'running',
      checks,
      decision: { by: 'user', at: T, text: '缺截图' },
      waiting: null,
    }
    expect(submissionReceipt.safeParse(receipt).success).toBe(true)
    const { decision: _, ...fresh } = receipt
    expect(
      submissionReceipt.safeParse({ ...fresh, state: 'pending', duplicate: false }).success,
    ).toBe(true)
    expect(submissionReceipt.safeParse({ ...receipt, submit_key: 'k:x' }).success).toBe(false)
    expect(submissionReceipt.safeParse({ ...receipt, digest: 'abc' }).success).toBe(false)
    expect(submissionId.safeParse('c-0123456789abcdef').success).toBe(false)
  })
})
