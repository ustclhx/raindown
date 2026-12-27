import { describe, expect, test } from 'bun:test'
import {
  roleTrialShowOp,
  type ShowRoleTrialData,
  showRoleTrialData,
  TRIAL_WAKE_STATES,
  type TrialWakeView,
  trialWakeView,
} from '../src/index.ts'

/**
 * 试单结果里的叫醒情况（add-bot-access D16，3B1.6）：五个分支（失败与成功分开是六种状态）的模式与命令行显示，
 * 用固定值的夹具。真实的值由中枢按最近记录与账本填（3B-2）。
 */

const base: Omit<ShowRoleTrialData, 'wake'> = {
  role: 'aa',
  run_id: 'tr-0123456789ab',
  main_task_id: 't-20261221-0001-abcd',
  decoy_task_id: 't-20261221-0002-abcd',
  status: 'queued',
  created_at: '2026-12-21T10:00:00.000Z',
  finished: null,
  passed: false,
  claim_id: null,
  credential_id: null,
  steps: {
    claimed: { passed: false, at: null },
    read_allowed: { passed: false, at: null },
    read_denied: { passed: false, at: null },
    submitted: { passed: false, at: null },
  },
  service_ms: null,
  capabilities: [],
}

const STARTED = '2026-12-21T10:00:01.000Z'
const LATER = '2026-12-21T10:00:01.001Z'

const FIXTURES: Record<string, TrialWakeView> = {
  not_applicable: { state: 'not_applicable' },
  not_woken: { state: 'not_woken', method: 'url' },
  no_record: { state: 'no_record', method: 'command' },
  in_progress: { state: 'in_progress', method: 'command', started_at: STARTED },
  failed: {
    state: 'failed',
    method: 'url',
    started_at: STARTED,
    duration_ms: 37,
    result: 'http_500',
  },
  lit: {
    state: 'succeeded',
    method: 'url',
    started_at: STARTED,
    duration_ms: 12,
    claimed_at: LATER,
    lit: true,
  },
  same_ms: {
    state: 'succeeded',
    method: 'url',
    started_at: STARTED,
    duration_ms: 12,
    claimed_at: STARTED,
    lit: false,
  },
  not_claimed: {
    state: 'succeeded',
    method: 'command',
    started_at: STARTED,
    duration_ms: 5,
    claimed_at: null,
    lit: false,
  },
}

const show = (wake: TrialWakeView | undefined): string => {
  if (!wake) throw new Error('没有这个夹具')
  const data = showRoleTrialData.parse({ ...base, wake })
  const human = roleTrialShowOp.human
  if (!human) throw new Error('role_trial_show 没有命令行显示')
  return human(data)
}

describe('试单结果的叫醒情况：模式', () => {
  test('每种状态都有夹具，且都能通过试单结果模式', () => {
    const states = new Set(Object.values(FIXTURES).map((f) => f.state))
    expect([...states].sort()).toEqual([...TRIAL_WAKE_STATES].sort())
    for (const f of Object.values(FIXTURES)) {
      expect(showRoleTrialData.safeParse({ ...base, wake: f }).success).toBe(true)
    }
  })

  test('解析后原样保留叫醒情况（模式里没有的字段会被丢掉，所以这里要逐项相等）', () => {
    for (const f of Object.values(FIXTURES)) {
      expect(showRoleTrialData.parse({ ...base, wake: f }).wake).toEqual(f)
    }
  })

  test('不带地址、命令、鉴权引用和对方的响应：多出这些字段一律不合法', () => {
    const extras = [
      { url: 'http://127.0.0.1:9/x' },
      { command: ['/bin/true'] },
      { authorization: 'secret://bots/x' },
      { response: 'body' },
      { fingerprint: 'abc' },
      { secret_reason: 'missing' },
    ]
    // 正向对照：去掉多余字段就合法。
    expect(trialWakeView.safeParse(FIXTURES.failed).success).toBe(true)
    for (const extra of extras) {
      expect(trialWakeView.safeParse({ ...FIXTURES.failed, ...extra }).success).toBe(false)
    }
  })

  test('叫醒情况必填：中枢每次都给，缺了就不合法', () => {
    expect(showRoleTrialData.safeParse(base).success).toBe(false)
    expect(showRoleTrialData.safeParse({ ...base, wake: FIXTURES.not_applicable }).success).toBe(
      true,
    )
  })

  test('各状态缺了它该有的字段就不合法', () => {
    expect(
      trialWakeView.safeParse({ state: 'failed', method: 'url', started_at: STARTED }).success,
    ).toBe(false)
    expect(
      trialWakeView.safeParse({
        state: 'succeeded',
        method: 'url',
        started_at: STARTED,
        duration_ms: 1,
      }).success,
    ).toBe(false)
    expect(trialWakeView.safeParse({ state: 'in_progress', method: 'url' }).success).toBe(false)
    expect(trialWakeView.safeParse({ state: 'not_woken' }).success).toBe(false)
    expect(trialWakeView.safeParse({ state: 'other' }).success).toBe(false)
  })

  test('结果码沿用叫醒结果码：不认识的写法不合法', () => {
    expect(trialWakeView.safeParse({ ...FIXTURES.failed, result: 'exit_3' }).success).toBe(true)
    expect(trialWakeView.safeParse({ ...FIXTURES.failed, result: 'secret_missing' }).success).toBe(
      true,
    )
    expect(trialWakeView.safeParse({ ...FIXTURES.failed, result: 'boom' }).success).toBe(false)
  })
})

describe('试单结果的叫醒情况：命令行显示', () => {
  test('各分支的文字', () => {
    const lines = (k: string) => show(FIXTURES[k]).split('\n')
    expect(lines('not_applicable')).toContain('通知：不适用（这个角色是自己来的，中枢不通知它）')
    expect(lines('not_woken').some((l) => l.startsWith('通知：这次试一试没有发通知'))).toBe(true)
    expect(lines('no_record').some((l) => l.startsWith('通知：没有这次的通知记录'))).toBe(true)
    expect(lines('in_progress')).toContain(`通知：还在进行（运行本机命令，开始发送于 ${STARTED}）`)
    const failed = lines('failed').find((l) => l.startsWith('通知：'))
    expect(
      failed?.startsWith(
        `通知：没成功，结果 http_500（调用地址，开始发送于 ${STARTED}，用时 37 毫秒）`,
      ),
    ).toBe(true)
    // 取不到密钥、已无需通知时没有真的发出：写"开始尝试于"。
    for (const result of ['secret_missing', 'skipped']) {
      const text = show({ ...FIXTURES.failed, result } as TrialWakeView)
      expect([result, text.includes(`开始尝试于 ${STARTED}`)]).toEqual([result, true])
      expect([result, text.includes('开始发送于')]).toEqual([result, false])
    }
  })

  test('成功且点亮：写领取时间，并写明不证明领取由通知引起', () => {
    const lines = show(FIXTURES.lit).split('\n')
    expect(lines).toContain(`通知：成功（调用地址，开始发送于 ${STARTED}，用时 12 毫秒）`)
    expect(lines).toContain(`通知成功，领取晚于开始发送：是（领取于 ${LATER}）`)
    expect(lines).toContain(
      '  这一项只比较开始发送通知的时间和领取时间：不说明对方已经读到通知，也不证明领取是通知引起的',
    )
  })

  test('成功但同一毫秒领取：不点亮', () => {
    const lines = show(FIXTURES.same_ms).split('\n')
    expect(lines).toContain(
      `通知成功，领取晚于开始发送：否（领取于 ${STARTED}，不晚于开始发送的时间）`,
    )
    expect(lines.some((l) => l.includes('领取晚于开始发送：是'))).toBe(false)
  })

  test('成功但还没有领取：不点亮', () => {
    const lines = show(FIXTURES.not_claimed).split('\n')
    expect(lines).toContain('通知成功，领取晚于开始发送：还没有领取')
    expect(lines.some((l) => l.includes('领取晚于开始发送：是'))).toBe(false)
  })

  test('只有成功分支写"领取晚于开始发送"', () => {
    for (const k of ['not_applicable', 'not_woken', 'no_record', 'in_progress', 'failed']) {
      expect(show(FIXTURES[k]).includes('领取晚于开始发送')).toBe(false)
    }
  })
})
