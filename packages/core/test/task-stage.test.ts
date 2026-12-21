import { describe, expect, test } from 'bun:test'
import {
  type ActiveDelegation,
  activeDelegation,
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn,
  boardColumn,
  boardColumnSchema,
  isWaitingHumanStage,
  type LedgerEvent,
  ledgerEvent,
  PICKUP_OVERDUE_STAGE_NOTE,
  TASK_STAGE_LABELS,
  type TaskStage,
  type TaskView,
  taskStage,
  taskStageFilter,
  taskStageNote,
  taskStageSchema,
  taskView,
} from '../src/index.ts'

const baseTask = taskView.parse({
  id: 't_stage',
  workspace: 'ws/product-res',
  status: 'running',
  contract: {
    kind: 'managed',
    goal: '完成修改并交付审阅',
    workspace: 'ws/product-res',
    role: 'developer',
    executor: 'fake',
  },
  deliverable: null,
  claim: null,
  attempt: 1,
  created_at: '2026-10-24T08:00:00.000Z',
  updated_at: '2026-10-24T08:00:00.000Z',
  started_at: '2026-10-24T08:00:01.000Z',
  finished_at: null,
  cancel_requested: false,
  blocked: null,
  lease: null,
  result: null,
  created_by: 'user',
  origin: null,
  branch: null,
  last_activity_at: null,
})

function task(overrides: Partial<TaskView> = {}): TaskView {
  return { ...baseTask, ...overrides }
}

function blockedTask(reason: NonNullable<TaskView['blocked']>['reason']): TaskView {
  return task({ status: 'blocked', blocked: { reason, message: '等待处理', lease_held: true } })
}

function event(
  seq: number,
  type: string,
  payload: unknown,
  actor = 'hub',
  taskId = baseTask.id,
): LedgerEvent {
  return ledgerEvent.parse({
    seq,
    ts: `2026-10-24T08:00:${String(seq).padStart(2, '0')}.000Z`,
    workspace: baseTask.workspace,
    task_id: taskId,
    actor,
    type,
    payload,
  }) as LedgerEvent
}

const started = (seq = 1, attempt = 1) =>
  event(seq, 'task.started', { attempt, node_id: 'n1', lease_id: `l${attempt}` })
const ended = (seq = 3, attempt = 1) =>
  event(seq, 'task.attempt_ended', { attempt, reason: 'blocked' })
const blockedEvent = (seq = 2, reason = 'other') =>
  event(seq, 'task.blocked', { reason, message: '等待处理' })
const ready = (seq = 2, attempt = 1) =>
  event(seq, 'task.reported', {
    attempt,
    lease_id: `l${attempt}`,
    status: 'ready',
    summary: '交付审阅',
    deliverables: ['https://github.com/example/repo/pull/1'],
  })
const progress = (seq = 3, attempt = 1) =>
  event(seq, 'task.reported', {
    attempt,
    lease_id: `l${attempt}`,
    status: 'progress',
    summary: '继续',
  })
const reply = (seq = 3, actor = 'user', via?: 'cli' | 'supervisor') =>
  event(seq, 'task.replied', { reply_id: `r-${seq}`, kind: 'text', text: '继续', via }, actor)

const delegation: ActiveDelegation = {
  seq: 3,
  block_seq: 2,
  kind: 'awaiting_approval',
  deadline: '2026-10-24T09:00:00.000Z',
}

describe('任务阶段', () => {
  test('阶段 schema、中文名称与等人筛选共用同一组阶段', () => {
    expect(TASK_STAGE_LABELS).toEqual({
      'waiting-human-reassign': '等你安排',
      'waiting-human-approval': '等人授权',
      'waiting-human-answer': '等人回答',
      'waiting-supervisor': '等 supervisor',
      'waiting-human-review': '等人审阅',
      stalled: '受阻',
      unclaimed: '待领',
      queued: '排队',
      idle: '空闲',
      working: '工作中',
    })
    expect(Object.keys(TASK_STAGE_LABELS)).toEqual(taskStageSchema.options)
    expect(taskStageFilter.parse('unclaimed')).toBe('unclaimed')
    expect(taskStageFilter.parse('waiting-human')).toBe('waiting-human')
    expect(taskStageFilter.safeParse('running').success).toBe(false)
    // "等你安排"能按阶段筛选，也算在 waiting-human（"等你"一列）里（add-role-claims 7.1、7.2）。
    expect(taskStageFilter.parse('waiting-human-reassign')).toBe('waiting-human-reassign')
    expect(taskStageFilter.options).toEqual([...taskStageSchema.options, 'waiting-human'])
    expect(taskStageSchema.options.filter(isWaitingHumanStage)).toEqual([
      'waiting-human-reassign',
      'waiting-human-approval',
      'waiting-human-answer',
      'waiting-human-review',
    ])
    expect(isWaitingHumanStage(null)).toBe(false)
  })

  test('看板四列与列名（派生逻辑在第 6 节）', () => {
    expect([...BOARD_COLUMNS]).toEqual(['waiting_you', 'todo', 'doing', 'done'])
    expect(BOARD_COLUMN_LABELS).toEqual({
      waiting_you: '等你',
      todo: '待领',
      doing: '进行中',
      done: '完成',
    })
    expect(boardColumnSchema.options).toEqual([...BOARD_COLUMNS])
  })

  test.each(['done', 'failed', 'cancelled'] as const)('终态 %s 没有阶段', (status) => {
    expect(taskStage(task({ status }), delegation, { events: [started(), ready()] })).toBeNull()
  })

  test.each([
    ['awaiting_approval', 'waiting-human-approval'],
    ['question', 'waiting-human-answer'],
    ['no_progress', 'stalled'],
    ['crashed', 'stalled'],
    ['workdir_missing', 'stalled'],
    ['node_lost', 'stalled'],
    ['other', 'stalled'],
  ] as const)('单独卡住原因 %s 派生为 %s', (reason, stage) => {
    expect(
      taskStage(blockedTask(reason), null, { events: [started(), blockedEvent(2, reason)] }),
    ).toBe(stage)
  })

  test('未委托授权与提问优先于待审交付物，进行中委托优先于待审和受阻', () => {
    const events = [started(), ready(3), blockedEvent(2)]
    expect(taskStage(blockedTask('awaiting_approval'), null, { events })).toBe(
      'waiting-human-approval',
    )
    expect(taskStage(blockedTask('question'), null, { events })).toBe('waiting-human-answer')
    for (const reason of ['awaiting_approval', 'question', 'other'] as const) {
      expect(taskStage(blockedTask(reason), delegation, { events })).toBe('waiting-supervisor')
    }
  })

  test.each(['supervisor', 'timeout', 'policy_changed'] as const)(
    '委托因 %s 转交后回到等人授权，不读取当前时钟',
    (reason) => {
      const current = blockedTask('awaiting_approval')
      const events = [
        started(),
        blockedEvent(2, 'awaiting_approval'),
        event(3, 'task.reply_delegated', {
          task_id: current.id,
          block_seq: 2,
          kind: 'awaiting_approval',
          deadline: '2020-01-01T00:00:00.000Z',
        }),
      ]
      expect(taskStage(current, activeDelegation(current, events), { events })).toBe(
        'waiting-supervisor',
      )
      events.push(event(4, 'task.reply_escalated', { reason, block_seq: 2 }))
      expect(taskStage(current, activeDelegation(current, events), { events })).toBe(
        'waiting-human-approval',
      )
    },
  )

  test('最新 ready 且有交付物时，优先于受阻及无派工排队', () => {
    const events = [started(), ready(3), ended(4), blockedEvent(2)]
    expect(taskStage(blockedTask('other'), null, { events })).toBe('waiting-human-review')
    expect(taskStage(task(), null, { events })).toBe('waiting-human-review')
    const withoutDeliverables = events.map((e) =>
      e.type === 'task.reported' ? { ...e, payload: { ...e.payload, deliverables: undefined } } : e,
    )
    expect(taskStage(task(), null, { events: withoutDeliverables })).toBe('queued')
  })

  test('只看当前任务最新上报，排序不修改传入事件', () => {
    const foreign = event(
      6,
      'task.reported',
      {
        attempt: 1,
        lease_id: 'l1',
        status: 'progress',
        summary: '其他任务',
      },
      'worker',
      't_other',
    )
    const events = [foreign, ready(4), progress(3), started()]
    const original = [...events]
    expect(taskStage(task(), null, { events })).toBe('waiting-human-review')
    expect(events).toEqual(original)
    expect(taskStage(task(), null, { events: [...events, progress(5)] })).toBe('working')
  })

  test('重排与新派工不沿用旧 ready，上报也必须属于最新派工', () => {
    const events = [started(), ready(), ended(), event(4, 'task.requeued', { reason: 'manual' })]
    expect(taskStage(task({ status: 'queued' }), null, { events })).toBe('queued')
    events.push(started(5, 2))
    expect(taskStage(task({ attempt: 2 }), null, { events })).toBe('working')
    events.push(ready(6, 1))
    expect(taskStage(task({ attempt: 2 }), null, { events })).toBe('working')
    events.push(ready(7, 2))
    expect(taskStage(task({ attempt: 2 }), null, { events })).toBe('waiting-human-review')
  })

  test.each([
    ['user', undefined],
    ['supervisor', 'supervisor'],
    ['hxlee', 'cli'],
  ] as const)('其他卡住在 %s 回复后按派工继续派生', (actor, via) => {
    expect(
      taskStage(blockedTask('other'), null, {
        events: [reply(3, actor, via), blockedEvent(), started()],
      }),
    ).toBe('working')
  })

  test('旧卡住前的回复、worker 回复与其他任务回复不解除当前受阻', () => {
    const foreignReply = { ...reply(5), task_id: 't_other' }
    const events = [started(), reply(2), blockedEvent(3), reply(4, 'worker'), foreignReply]
    expect(taskStage(blockedTask('other'), null, { events })).toBe('stalled')
    expect(
      taskStage(blockedTask('other'), null, { events: [...events, reply(6), blockedEvent(7)] }),
    ).toBe('stalled')
  })

  test('受阻优先于无活动派工的排队，回复后才排队', () => {
    const events = [started(), blockedEvent(), ended()]
    expect(taskStage(blockedTask('other'), null, { events })).toBe('stalled')
    expect(taskStage(blockedTask('other'), null, { events: [...events, reply(4)] })).toBe('queued')
  })

  test('排队、订阅空闲与工作中的边界以派工事实区分', () => {
    const cases: [TaskView, LedgerEvent[], boolean, TaskStage][] = [
      [task(), [], false, 'queued'],
      [task(), [], true, 'queued'],
      [task(), [started(), ended()], false, 'queued'],
      [task(), [started(), ended()], true, 'idle'],
      [task({ status: 'queued' }), [started(), ended()], true, 'queued'],
      [task({ status: 'queued' }), [started()], true, 'queued'],
      [task(), [started()], true, 'working'],
      [task({ status: 'verifying' }), [started()], false, 'working'],
      [task(), [started(), ended(), started(4, 2)], true, 'working'],
    ]
    for (const [view, events, hasActiveSubscription, expected] of cases) {
      expect(taskStage(view, null, { events, hasActiveSubscription })).toBe(expected)
    }
  })

  test('已请求取消：不再等人，也不等 supervisor 或审阅，按派工派生为工作中或排队', () => {
    const cancelling = (reason: NonNullable<TaskView['blocked']>['reason']) => ({
      ...blockedTask(reason),
      cancel_requested: true,
    })
    const active = [started(), blockedEvent(2, 'question')]
    const endedEvents = [...active, ended()]
    for (const reason of ['awaiting_approval', 'question', 'other'] as const) {
      expect(taskStage(cancelling(reason), null, { events: active })).toBe('working')
      expect(taskStage(cancelling(reason), null, { events: endedEvents })).toBe('queued')
      expect(taskStage(cancelling(reason), delegation, { events: active })).toBe('working')
    }
    const review = [started(), ready()]
    expect(taskStage(task({ cancel_requested: true }), null, { events: review })).toBe('working')
    expect(
      taskStage(task({ cancel_requested: true }), null, { events: [...review, ended()] }),
    ).toBe('queued')
    // 排序上不再与等人的任务并列。
    expect(isWaitingHumanStage(taskStage(cancelling('question'), null, { events: active }))).toBe(
      false,
    )
  })

  test.each([
    ['question', 'waiting-human-answer'],
    ['awaiting_approval', 'waiting-human-approval'],
  ] as const)('%s 已有用户回复（待送达或已取走）时不再等人', (reason, waiting) => {
    const events = [started(), blockedEvent(2, reason)]
    expect(taskStage(blockedTask(reason), null, { events })).toBe(waiting)
    const replied = [...events, reply(3)]
    expect(taskStage(blockedTask(reason), null, { events: replied })).toBe('working')
    const fetched = [
      ...replied,
      event(4, 'task.reply_fetched', { reply_id: 'r-3', lease_id: 'l1' }),
    ]
    expect(taskStage(blockedTask(reason), null, { events: fetched })).toBe('working')
    // 派工已结束（回复随重排送达）时排队。
    expect(taskStage(blockedTask(reason), null, { events: [...replied, ended(5)] })).toBe('queued')
    // 回复早于当前这次卡住时不算。
    expect(
      taskStage(blockedTask(reason), null, {
        events: [started(), reply(2), blockedEvent(3, reason)],
      }),
    ).toBe(waiting)
  })

  test('supervisor 委托下已代回复但尚未解除阻塞时仍是等 supervisor', () => {
    const events = [
      started(),
      blockedEvent(2, 'awaiting_approval'),
      reply(4, 'supervisor', 'supervisor'),
    ]
    expect(taskStage(blockedTask('awaiting_approval'), delegation, { events })).toBe(
      'waiting-supervisor',
    )
  })

  describe('交付任务阶段与看板分列', () => {
    const claimId = 'c-0123456789abcdef'
    const sub1 = 's-0000000000000001'
    const sub2 = 's-0000000000000002'
    const sha = 'a'.repeat(64)
    const deliveryTask = (overrides: Partial<TaskView> = {}): TaskView =>
      task({
        contract: {
          kind: 'delivery',
          goal: '整理对比表',
          workspace: 'ws/product-res',
          owner: 'user',
          deliverable: 'general',
        },
        started_at: null,
        ...overrides,
      })
    const claimed = (seq: number) =>
      event(
        seq,
        'task.claimed',
        { claim_id: claimId, claimant: 'user', credential: { kind: 'user' }, due_at: null },
        'user',
      )
    const submitted = (seq: number, submission_id: string) =>
      event(seq, 'task.submitted', {
        submission_id,
        claim_id: claimId,
        credential: { kind: 'user' },
        on_behalf_of: null,
        submit_key: `d:${sha}`,
        digest: sha,
        summary: '已整理',
        fields: [],
        deliverable_version: '0123456789abcdef',
      })
    const checked = (seq: number, submission_id: string, human: boolean) =>
      event(seq, 'task.checked', {
        submission_id,
        results: [
          { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
          human
            ? {
                index: 1,
                checker: 'human_confirm',
                phase: 'review',
                outcome: 'needs_human',
                prompt: '看一眼',
              }
            : { index: 1, checker: 'other', phase: 'review', outcome: 'pass' },
        ],
      })
    const returned = (seq: number, submission_id: string) =>
      event(seq, 'task.returned', { submission_id, reason: '缺一栏' }, 'user')
    const roleClaimId = 'c-00000000000000aa'
    const roleClaimed = (seq: number) =>
      event(
        seq,
        'task.claimed',
        {
          claim_id: roleClaimId,
          claimant: 'role:writer',
          credential: {
            id: `tok_${'0'.repeat(11)}1`,
            role_id: 'writer',
            kind: 'automated',
            delegate: false,
          },
          due_at: '2026-10-24T09:00:00.000Z',
        },
        'role:writer',
      )
    const question = (seq: number) =>
      event(seq, 'task.blocked', { reason: 'question', message: '问一句' }, 'role:writer')
    const expired = (seq: number) =>
      event(
        seq,
        'task.claim_expired',
        { claim_id: roleClaimId, due_at: '2026-10-24T09:00:00.000Z' },
        'hub',
      )
    const blockedBy = (reason: 'question' | 'claim_expired') =>
      deliveryTask({
        status: 'blocked',
        blocked: { reason, message: '卡住', lease_held: false },
      })
    const check = (
      t: TaskView,
      events: LedgerEvent[],
      stage: TaskStage | null,
      col: BoardColumn,
    ) => {
      expect(taskStage(t, null, { events })).toBe(stage)
      expect(boardColumn(t, stage)).toBe(col)
    }

    /**
     * 表驱动（add-role-claims 7.1、7.2）：阶段与分列分别断言。"到期"与"到期前有提问"两行：
     * `blocked(claim_expired)` 是派生规则的第一条，到期前那条提问已回答或没回答都不影响。
     */
    const rows: [string, TaskView, LedgerEvent[], TaskStage | null, BoardColumn][] = [
      ['待领', deliveryTask({ status: 'queued' }), [], 'unclaimed', 'todo'],
      ['工作中', deliveryTask({ status: 'running' }), [roleClaimed(1)], 'working', 'doing'],
      [
        '提问',
        blockedBy('question'),
        [roleClaimed(1), question(2)],
        'waiting-human-answer',
        'waiting_you',
      ],
      [
        '到期',
        blockedBy('claim_expired'),
        [roleClaimed(1), expired(2)],
        'waiting-human-reassign',
        'waiting_you',
      ],
      [
        '到期前有提问',
        blockedBy('claim_expired'),
        [roleClaimed(1), question(2), reply(3), event(4, 'task.unblocked', {}), expired(5)],
        'waiting-human-reassign',
        'waiting_you',
      ],
      [
        '到期前有没回答的提问（投影只认到期）',
        blockedBy('claim_expired'),
        [roleClaimed(1), question(2), expired(3)],
        'waiting-human-reassign',
        'waiting_you',
      ],
      ['终态', deliveryTask({ status: 'cancelled' }), [roleClaimed(1)], null, 'done'],
    ]
    test.each(rows)('%s：阶段与分列', (_name, t, events, stage, col) => {
      expect(taskStage(t, null, { events })).toBe(stage)
      expect(boardColumn(t, stage)).toBe(col)
    })

    test('等你安排：显示"等你安排"；分列只看阶段，转给角色后进行中、放回后待领', () => {
      const t = blockedBy('claim_expired')
      const events = [roleClaimed(1), expired(2)]
      const stage = taskStage(t, null, { events })
      expect(stage === null ? null : TASK_STAGE_LABELS[stage]).toBe('等你安排')
      // 即使传入委托也不是等 supervisor；也不是等人回答。
      expect(taskStage(t, delegation, { events })).toBe('waiting-human-reassign')
      expect(isWaitingHumanStage('waiting-human-reassign')).toBe(true)
      expect(boardColumn(t, 'waiting-human-reassign')).toBe('waiting_you')
      const reassigned = [
        ...events,
        event(
          3,
          'task.handed_off',
          {
            mode: 'reassign',
            from_claim_id: null,
            previous_claim_id: roleClaimId,
            previous_claimant: 'role:writer',
            stop_confirmed_claim_id: null,
            to_claim: {
              claim_id: 'c-00000000000000bb',
              claimant: 'role:reader',
              due_at: '2026-10-24T11:00:00.000Z',
            },
          },
          'user',
        ),
      ]
      const running = deliveryTask({ status: 'running' })
      expect(taskStage(running, null, { events: reassigned })).toBe('working')
      expect(boardColumn(running, 'working')).toBe('doing')
      const released = [
        ...events,
        event(
          3,
          'task.handed_off',
          {
            mode: 'release',
            from_claim_id: null,
            previous_claim_id: roleClaimId,
            previous_claimant: 'role:writer',
            stop_confirmed_claim_id: null,
            to_claim: null,
          },
          'user',
        ),
      ]
      const queued = deliveryTask({ status: 'queued' })
      expect(taskStage(queued, null, { events: released })).toBe('unclaimed')
      expect(boardColumn(queued, 'unclaimed')).toBe('todo')
    })

    test('作废的结果单不算最新一份：换手作废后，看的是之后没作废的那份', () => {
      const voidedBy = (seq: number, sub: string) =>
        event(
          seq,
          'task.handed_off',
          {
            mode: 'takeover',
            from_claim_id: claimId,
            previous_claim_id: claimId,
            previous_claimant: 'user',
            stop_confirmed_claim_id: null,
            voided_submission_id: sub,
            to_claim: { claim_id: 'c-00000000000000cc', claimant: 'user', due_at: null },
          },
          'user',
        )
      // 第二份作废、第一份需要人看但从没被决定：最新一份没作废的是第一份 → 等人审阅。
      // （"最新"如果把作废的算进来，就会落到第二份、判成工作中。）
      const events = [
        claimed(1),
        submitted(2, sub1),
        checked(3, sub1, true),
        submitted(4, sub2),
        checked(5, sub2, false),
        voidedBy(6, sub2),
      ]
      check(deliveryTask({ status: 'verifying' }), events, 'waiting-human-review', 'waiting_you')
      // 反过来：作废的那份需要人看、留下的不需要 → 工作中。
      const flipped = [
        claimed(1),
        submitted(2, sub1),
        checked(3, sub1, false),
        submitted(4, sub2),
        checked(5, sub2, true),
        voidedBy(6, sub2),
      ]
      check(deliveryTask({ status: 'verifying' }), flipped, 'working', 'doing')
      // 没有作废时最新一份就是第二份。
      check(
        deliveryTask({ status: 'verifying' }),
        flipped.slice(0, 5),
        'waiting-human-review',
        'waiting_you',
      )
    })

    test('没人领的交付任务是待领而不是排队', () => {
      check(deliveryTask({ status: 'queued' }), [], 'unclaimed', 'todo')
      // 托管任务的排队保持原样，也在待领列。
      check(task({ status: 'queued' }), [], 'queued', 'todo')
    })

    test('事件序列逐步断言阶段与列', () => {
      const events: LedgerEvent[] = []
      check(deliveryTask({ status: 'queued' }), events, 'unclaimed', 'todo')
      events.push(claimed(1))
      check(deliveryTask({ status: 'running' }), events, 'working', 'doing')
      events.push(submitted(2, sub1), checked(3, sub1, true))
      check(deliveryTask({ status: 'verifying' }), events, 'waiting-human-review', 'waiting_you')
      events.push(returned(4, sub1))
      check(deliveryTask({ status: 'running' }), events, 'working', 'doing')
      events.push(event(5, 'task.blocked', { reason: 'question', message: '问一句' }))
      check(deliveryTask({ status: 'blocked' }), events, 'waiting-human-answer', 'waiting_you')
      for (const status of ['done', 'failed', 'cancelled'] as const) {
        check(deliveryTask({ status }), events, null, 'done')
      }
    })

    test('卡住的交付任务：提问与其他卡住都在等你，回答后进行中', () => {
      for (const reason of ['question', 'other', 'crashed'] as const) {
        const events = [claimed(1), event(2, 'task.blocked', { reason, message: '卡住' })]
        const blocked = deliveryTask({
          status: 'blocked',
          blocked: { reason, message: '卡住', lease_held: false },
        })
        // 即使传入了有效委托，交付任务也不会是等 supervisor。
        expect(taskStage(blocked, delegation, { events })).toBe('waiting-human-answer')
        check(blocked, events, 'waiting-human-answer', 'waiting_you')
        const answered = [...events, reply(3), event(4, 'task.unblocked', {})]
        check(deliveryTask({ status: 'running' }), answered, 'working', 'doing')
      }
    })

    test('等人验收只看最新一份提交', () => {
      const first = [claimed(1), submitted(2, sub1), checked(3, sub1, true), returned(4, sub1)]
      // 第一份已退回、任务 running：工作中。
      check(deliveryTask({ status: 'running' }), first, 'working', 'doing')
      // 第二份待审且有需要人看的检查：等人审阅，旧的退回不影响。
      const second = [...first, submitted(5, sub2), checked(6, sub2, true)]
      check(deliveryTask({ status: 'verifying' }), second, 'waiting-human-review', 'waiting_you')
      // 最新一份没有需要人看的检查：不是等人审阅。
      const auto = [...first, submitted(5, sub2), checked(6, sub2, false)]
      check(deliveryTask({ status: 'verifying' }), auto, 'working', 'doing')
      // 旧提交的检查不能算到新提交头上；新提交尚未检查时也不是等人审阅。
      const unchecked = [...first, submitted(5, sub2)]
      check(deliveryTask({ status: 'verifying' }), unchecked, 'working', 'doing')
    })

    test('托管任务的分列：等人进等你，受阻与工作中进进行中', () => {
      expect(boardColumn(blockedTask('question'), 'waiting-human-answer')).toBe('waiting_you')
      expect(boardColumn(blockedTask('awaiting_approval'), 'waiting-human-approval')).toBe(
        'waiting_you',
      )
      expect(boardColumn(task(), 'waiting-human-review')).toBe('waiting_you')
      expect(boardColumn(task(), 'waiting-supervisor')).toBe('doing')
      for (const stage of ['stalled', 'idle', 'working'] as const) {
        expect(boardColumn(task(), stage)).toBe('doing')
      }
      expect(boardColumn(task({ status: 'done' }), null)).toBe('done')
    })
  })
})

describe('通知后没人来领（add-bot-access D17 第 3 条）', () => {
  const pickTask = (status: TaskView['status']): TaskView =>
    task({
      status,
      contract: {
        kind: 'delivery',
        goal: '整理对比表',
        workspace: 'ws/product-res',
        owner: 'user',
        deliverable: 'general',
        assignee: 'aa',
      },
      started_at: null,
    })
  const overdue = (seq: number) =>
    event(seq, 'task.pickup_overdue', { queued_seq: 1, role: 'aa' }, 'hub')
  const claimId = 'c-00000000000000aa'
  const claimed = (seq: number) =>
    event(
      seq,
      'task.claimed',
      {
        claim_id: claimId,
        claimant: 'role:aa',
        credential: { id: 'tok_000000000001', role_id: 'aa', kind: 'automated', delegate: false },
        due_at: '2026-10-24T09:00:00.000Z',
      },
      'role:aa',
    )
  const released = (seq: number) =>
    event(
      seq,
      'task.handed_off',
      {
        mode: 'release',
        from_claim_id: claimId,
        previous_claim_id: claimId,
        previous_claimant: 'role:aa',
        stop_confirmed_claim_id: claimId,
        to_claim: null,
      },
      'user',
    )
  const rows: [string, TaskView, LedgerEvent[], TaskStage | null, BoardColumn][] = [
    ['待领、没记过', pickTask('queued'), [], 'unclaimed', 'todo'],
    [
      '待领、本轮没人来领',
      pickTask('queued'),
      [overdue(2)],
      'waiting-human-reassign',
      'waiting_you',
    ],
    ['没人来领之后被领走', pickTask('running'), [overdue(2), claimed(3)], 'working', 'doing'],
    [
      '上一轮没人来领、放回后的新一轮还没到期',
      pickTask('queued'),
      [overdue(2), claimed(3), released(4)],
      'unclaimed',
      'todo',
    ],
    [
      '新一轮也没人来领',
      pickTask('queued'),
      [overdue(2), claimed(3), released(4), overdue(5)],
      'waiting-human-reassign',
      'waiting_you',
    ],
  ]
  test.each(rows)('%s：阶段与分列', (_name, t, events, stage, col) => {
    expect(taskStage(t, null, { events })).toBe(stage)
    expect(boardColumn(t, stage)).toBe(col)
  })

  test('说明：待领的"等你安排"是"通知后没人来领"；领取到期的"等你安排"与其他阶段没有说明', () => {
    expect(PICKUP_OVERDUE_STAGE_NOTE).toBe('通知后没人来领')
    expect(taskStageNote(pickTask('queued'), 'waiting-human-reassign')).toBe('通知后没人来领')
    expect(taskStageNote(pickTask('blocked'), 'waiting-human-reassign')).toBeNull()
    for (const stage of taskStageSchema.options) {
      if (stage === 'waiting-human-reassign') continue
      expect([stage, taskStageNote(pickTask('queued'), stage)]).toEqual([stage, null])
    }
    expect(taskStageNote(pickTask('queued'), null)).toBeNull()
  })
})
