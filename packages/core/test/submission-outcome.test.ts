import { describe, expect, test } from 'bun:test'
import {
  HUB_PROBE_CHECKER,
  type NormVerdict,
  type SubmissionOutcome,
  submissionOutcome,
} from '../src/index.ts'

/** 一份结果现在能不能完成（add-playbook-pages P7）：检查、中枢取证、规范复核、要不要使用者看，四样合在一处判。 */

type Input = Parameters<typeof submissionOutcome>[0]
const PASS = { checker: 'required_fields', outcome: 'pass' } as const
const PROBE = { checker: HUB_PROBE_CHECKER, outcome: 'pending' } as const
const at = (over: Partial<Input> = {}, norms: Partial<Input['norms']> = {}): SubmissionOutcome =>
  submissionOutcome({
    sign_off: null,
    checks: [PASS],
    evidence: null,
    ...over,
    norms: { verdicts: [], unclear: false, returns: 0, ...norms },
  })

/** 规范以外的各种样子，和没有规范时的去向。 */
const REST: readonly [name: string, over: Partial<Input>, out: SubmissionOutcome][] = [
  ['检查都过', {}, 'auto'],
  ['有一项没过', { checks: [{ ...PASS, outcome: 'fail' }] }, 'owner'],
  ['没有检查记录', { checks: null }, 'owner'],
  ['一项检查都没有', { checks: [] }, 'owner'],
  ['要使用者看', { sign_off: 'owner_sign_off' }, 'owner'],
  ['旧任务', { sign_off: 'legacy' }, 'owner'],
  ['取证还在查', { checks: [PASS, PROBE], evidence: { outcome: 'pending' } }, 'evidence'],
  ['取证过了', { checks: [PASS, PROBE], evidence: { outcome: 'pass' } }, 'auto'],
  ['取证没过', { checks: [PASS, PROBE], evidence: { outcome: 'fail' } }, 'owner'],
  ['取证没测成', { checks: [PASS, PROBE], evidence: null }, 'owner'],
]

describe.each(REST)('%s', (_name, over, out) => {
  test('没有要角色核的规范：和原来一样', () => {
    expect(at(over)).toBe(out)
  })
  test('都做到了：看其他几样', () => {
    expect(at(over, { verdicts: ['met', 'met'] })).toBe(out)
  })
  test('还有没核完的一律等，不管别的结论', () => {
    for (const other of ['met', 'unmet', 'unknown'] as const)
      expect(at(over, { verdicts: [other, 'pending'] })).toBe('review')
  })
  test('有核不了或没核成的交使用者，同时有没做到的也是', () => {
    for (const other of ['met', 'unmet'] as const)
      expect(at(over, { verdicts: [other, 'unknown'] })).toBe('owner')
  })
  test('有没做到的：退回，退过两次就交使用者', () => {
    const verdicts: NormVerdict[] = ['met', 'unmet']
    expect([0, 1, 2, 3].map((returns) => at(over, { verdicts, returns }))).toEqual([
      'return',
      'return',
      'owner',
      'owner',
    ])
  })
  test('开单时有规范说不清：不自动完成', () => {
    expect(at(over, { unclear: true })).toBe('owner')
    expect(at(over, { unclear: true, verdicts: ['met'] })).toBe('owner')
    expect(at(over, { unclear: true, verdicts: ['pending'] })).toBe('review')
  })
})
