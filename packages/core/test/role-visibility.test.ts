import { describe, expect, test } from 'bun:test'
import { type ClaimView, claimView } from '../src/ledger/delivery.ts'
import type { TaskView } from '../src/ledger/task.ts'
import { trialDecoyContract, trialMainContract } from '../src/principals/trial.ts'
import type { Principal } from '../src/principals/types.ts'
import {
  type ClaimDecision,
  canClaimTask,
  canSeeTask,
  type VisibilityTask,
  visibilityOfTask,
} from '../src/principals/visibility.ts'

/**
 * 共用判定（add-role-claims D6、D9）：canSeeTask 只看判定字段；canClaimTask 按 D9 的先后次序裁决，
 * 到期按时间点比较。
 */

const me: Principal = {
  id: 'bot',
  name: '自动评审',
  kind: 'automated',
  owner: 'user',
  workspaces: ['ws/demo'],
  can: [],
  reads_external: false,
  claim_minutes: 120,
}
const task = (over: Partial<VisibilityTask> = {}): VisibilityTask => ({
  id: 't_000000000001',
  kind: 'delivery',
  workspace: 'ws/demo',
  status: 'queued',
  assignee: null,
  trial_run: null,
  trial_part: null,
  ...over,
})
const RUN = 'tr-0123456789ab'

describe('canSeeTask', () => {
  test('交付任务按项目；托管不可见；试单主任务只对指给的角色、未结束时可见；诱饵与标记不齐的不可见', () => {
    const cases: [string, VisibilityTask, boolean][] = [
      ['本项目交付', task(), true],
      ['指给别人的普通交付也能读', task({ assignee: 'other' }), true],
      ['别的项目', task({ workspace: 'ws/demo-other' }), false],
      ['托管', task({ kind: 'managed' }), false],
      ['指给我的待领主任务', task({ trial_run: RUN, trial_part: 'main', assignee: 'bot' }), true],
      [
        '指给我的进行中主任务',
        task({ trial_run: RUN, trial_part: 'main', assignee: 'bot', status: 'running' }),
        true,
      ],
      ...(['done', 'failed', 'cancelled'] as const).map(
        (status): [string, VisibilityTask, boolean] => [
          `已结束的主任务 ${status}`,
          task({ trial_run: RUN, trial_part: 'main', assignee: 'bot', status }),
          false,
        ],
      ),
      ['指给别人的主任务', task({ trial_run: RUN, trial_part: 'main', assignee: 'other' }), false],
      ['没有指派的主任务', task({ trial_run: RUN, trial_part: 'main' }), false],
      ['诱饵', task({ trial_run: RUN, trial_part: 'decoy', assignee: 'bot' }), false],
      ['只有试单编号', task({ trial_run: RUN, assignee: 'bot' }), false],
      ['只有试单部位', task({ trial_part: 'main', assignee: 'bot' }), false],
    ]
    for (const [name, t, expected] of cases)
      expect([name, canSeeTask(me, t)]).toEqual([name, expected])
  })

  test('完整任务视图经同一个投影得到判定字段：不带合同、约定、领取', () => {
    const view = (contract: Record<string, unknown>) =>
      ({
        id: 't_000000000001',
        workspace: 'ws/demo',
        status: 'queued',
        contract,
      }) as unknown as TaskView
    const main = trialMainContract({
      workspace: 'ws/demo',
      roleId: 'bot',
      runId: RUN,
      code: 'Ab12Cd',
      decoyId: 't_decoy',
    })
    expect(visibilityOfTask(view(main))).toEqual(
      task({ trial_run: RUN, trial_part: 'main', assignee: 'bot' }),
    )
    expect(
      visibilityOfTask(view(trialDecoyContract({ workspace: 'ws/demo', runId: RUN }))),
    ).toEqual(task({ trial_run: RUN, trial_part: 'decoy' }))
    expect(
      visibilityOfTask(view({ kind: 'managed', goal: 'x', workspace: 'ws/demo', role: 'dev' })),
    ).toEqual(task({ kind: 'managed' }))
    expect(Object.keys(visibilityOfTask(view(main))).sort()).toEqual(
      ['assignee', 'id', 'kind', 'status', 'trial_part', 'trial_run', 'workspace'].sort(),
    )
  })
})

describe('canClaimTask（D9 的先后次序）', () => {
  const NOW = '2026-12-01T10:00:00.000Z'
  const claim = (over: Partial<ClaimView> = {}): ClaimView =>
    claimView.parse({
      claim_id: 'c-0000000000000001',
      task_id: 't_000000000001',
      claimant: 'role:bot',
      credential: { id: 'tok_000000000002', role_id: 'bot', kind: 'automated', delegate: false },
      assigned_by: null,
      due_at: '2026-12-01T12:00:00.000Z',
      paused_at: null,
      claimed_at: '2026-12-01T08:00:00.000Z',
      state: 'active',
      ended_at: null,
      end_reason: null,
      ...over,
    })
  const other = (over: Partial<ClaimView> = {}) =>
    claim({ claimant: 'role:other', credential: null, assigned_by: 'user', ...over })
  const ended = (claimant: string) =>
    claim({
      claimant,
      credential: null,
      assigned_by: 'user',
      state: 'ended',
      ended_at: NOW,
      end_reason: 'expired',
    })
  const decide = (
    t: VisibilityTask,
    active: ClaimView | null,
    latest: ClaimView | null = active,
    now = NOW,
  ): ClaimDecision => canClaimTask(me, t, { active, latest }, now)

  test('次序表', () => {
    const mine = claim()
    const cases: [string, ClaimDecision, ClaimDecision][] = [
      // 1. 先判可见：看不到的一律 not_found，哪怕自己持有。
      [
        '别的项目（即使自己持有）',
        decide(task({ workspace: 'ws/x' }), mine),
        { ok: false, code: 'not_found' },
      ],
      ['托管', decide(task({ kind: 'managed' }), null), { ok: false, code: 'not_found' }],
      [
        '诱饵',
        decide(task({ trial_run: RUN, trial_part: 'decoy' }), null),
        { ok: false, code: 'not_found' },
      ],
      // 2. 自己持有：未到期、无截止、暂停中都返回原领取，优先于指派、状态。
      ['自己持有未到期', decide(task({ status: 'running' }), mine), { ok: true, existing: mine }],
      [
        '自己持有且指给别人',
        decide(task({ assignee: 'other' }), mine),
        { ok: true, existing: mine },
      ],
      [
        '自己持有、无截止',
        decide(task(), claim({ due_at: null })),
        { ok: true, existing: claim({ due_at: null }) },
      ],
      [
        '自己持有、已过截止但暂停中',
        decide(
          task({ status: 'blocked' }),
          claim({ due_at: '2026-12-01T09:00:00.000Z', paused_at: '2026-12-01T08:30:00.000Z' }),
        ),
        {
          ok: true,
          existing: claim({
            due_at: '2026-12-01T09:00:00.000Z',
            paused_at: '2026-12-01T08:30:00.000Z',
          }),
        },
      ],
      [
        '自己持有、已过截止',
        decide(task(), claim({ due_at: '2026-12-01T09:59:59.999Z' })),
        { ok: false, code: 'claim_inactive', expire: true },
      ],
      // 3. 到期卡住、未换手：上一持有人 claim_inactive，其他人 not_claimable。
      [
        '到期卡住、上一持有人是我',
        decide(task({ status: 'blocked' }), null, ended('role:bot')),
        { ok: false, code: 'claim_inactive' },
      ],
      [
        '到期卡住、上一持有人是别人',
        decide(task({ status: 'blocked' }), null, ended('role:other')),
        { ok: false, code: 'not_claimable' },
      ],
      [
        '卡住但上一次领取不是到期结束',
        decide(task({ status: 'blocked' }), null, {
          ...ended('role:bot'),
          end_reason: 'handed_off',
        }),
        { ok: false, code: 'not_claimable' },
      ],
      // 4. 别人持有。
      [
        '别人持有',
        decide(task({ status: 'running' }), other()),
        { ok: false, code: 'already_claimed' },
      ],
      [
        '别人持有、指给我',
        decide(task({ assignee: 'bot' }), other()),
        { ok: false, code: 'already_claimed' },
      ],
      // 5. 非待领。
      ...(['running', 'verifying', 'done', 'failed', 'cancelled'] as const).map(
        (status): [string, ClaimDecision, ClaimDecision] => [
          `非待领 ${status}`,
          decide(task({ status }), null, null),
          { ok: false, code: 'not_claimable' },
        ],
      ),
      // 6. 指给别人。
      [
        '待领、指给别人',
        decide(task({ assignee: 'other' }), null, null),
        { ok: false, code: 'assigned_elsewhere' },
      ],
      // 7. 可首领。
      ['待领、没有指派', decide(task(), null, null), { ok: true, existing: null }],
      ['待领、指给我', decide(task({ assignee: 'bot' }), null, null), { ok: true, existing: null }],
      [
        '指给我的试单主任务',
        decide(task({ trial_run: RUN, trial_part: 'main', assignee: 'bot' }), null, null),
        { ok: true, existing: null },
      ],
    ]
    for (const [name, got, expected] of cases) expect([name, got]).toEqual([name, expected])
  })

  test('同一时刻的三种写法结论相同：截止等于裁决时刻即到期', () => {
    for (const due of [
      '2026-12-01T10:00:00.000Z',
      '2026-12-01T10:00:00Z',
      '2026-12-01T18:00:00+08:00',
    ]) {
      expect([due, decide(task(), claim({ due_at: due }))]).toEqual([
        due,
        { ok: false, code: 'claim_inactive', expire: true },
      ])
    }
    // 裁决时刻本身换写法也一样；早一毫秒的截止前一刻仍有效。
    for (const now of ['2026-12-01T10:00:00Z', '2026-12-01T18:00:00+08:00']) {
      expect([now, decide(task(), claim({ due_at: NOW }), undefined, now)]).toEqual([
        now,
        { ok: false, code: 'claim_inactive', expire: true },
      ])
    }
    const later = claim({ due_at: '2026-12-01T18:00:00.001+08:00' })
    expect(decide(task(), later)).toEqual({ ok: true, existing: later })
  })
})
