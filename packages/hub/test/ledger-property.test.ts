import { describe, expect, test } from 'bun:test'
import {
  BLOCKED_REASONS,
  canSeeTask,
  type FlowFact,
  type FlowPause,
  ok,
  samePause,
  subjectKey,
  type TaskStatus,
  TRIAL_CONFIRM_PROMPT,
  TRIAL_DELIVERABLE,
  TRIAL_DENIED_CODE,
  triageGroup,
  trialDecoyContract,
  trialMainContract,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import { createDeliveryQueue } from '../src/delivery/queue.ts'
import { type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import { flowDef, flowEvent, startedDraft } from './flow-ledger-fixtures.ts'
import {
  claimIdOf,
  deliveryContractOf,
  generalChecks,
  pinnedGeneral,
  pinnedPlain,
  stepClock,
  submissionIdOf,
} from './ledger-helpers.ts'

/**
 * 性质测试（tasks.md 2.2）：随机生成合法事件序列，断言
 * "增量维护的投影 == 清空后重建的投影"。
 * 用带种子的 mulberry32，失败时按种子即可复现。
 */

const SEEDS = 520
const STEPS = 72

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORKSPACES = ['ws/a', 'ws/b', 'ws/global'] as const
const SHA = 'cd'.repeat(32)
/** 领取交付任务的角色（add-role-claims D9）；试单指给 TRIAL_ROLE。 */
const ROLES = ['dev', 'ops'] as const
const TRIAL_ROLE = 'dev'
const TRIAL_CODE = 'Ab12Cd'
const trialChecks = [
  { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
  {
    index: 1,
    checker: 'human_confirm',
    phase: 'review',
    outcome: 'needs_human',
    prompt: TRIAL_CONFIRM_PROMPT,
  },
] as const
/** 角色凭据快照：编号在运行时拼出。 */
const tokOf = (n: number) => `tok_${n.toString(16).padStart(12, '0')}`
const humanCred = (role: string, n: number) =>
  ({ id: tokOf(n), role_id: role, kind: 'human', delegate: true }) as const
const automatedCred = (role: string, n: number) =>
  ({ id: tokOf(n), role_id: role, kind: 'automated', delegate: false }) as const

/** 各类事件（及软状态操作）在全部种子中出现的次数。 */
const coverage = new Map<string, number>()
const hit = (k: string) => coverage.set(k, (coverage.get(k) ?? 0) + 1)

async function runSeed(seed: number) {
  const rnd = mulberry32(seed)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T
  const chance = (p: number) => rnd() < p
  const now = stepClock(Date.parse('2026-10-24T00:00:00.000Z'), 1 + Math.floor(rnd() * 5000))
  const store: LedgerStore = await openLedger(':memory:', { now })
  const tasks: {
    id: string
    ws: string
    trial?: 'main' | 'decoy'
    /** 交付任务的合同指派（add-bot-access D8：叫醒计划的角色只能是它）。 */
    assignee?: string
    /** 没要求亲自看、约定只查必填：交齐就自动完成（add-auto-accept）。 */
    plain?: boolean
    /** 工作流里的位置（add-task-sharing-rules D6）；重做、换人、新建都在 `flowMove` 里走。 */
    place?: FlowPlace
  }[] = []
  /** 工作流的一个位置：建过的任务（新的在后）和用过的最大轮次，不从账本读，拿来和账本的核对互证。 */
  type FlowPlace = { run_id: string; step: string; seat: number; ids: string[]; round: number }
  /** 工作流的运行（add-flows 3.1、3.2）：该是什么样子由这里另记一份。结束了就另开一次，位置也换新的。 */
  interface FlowRun {
    id: string
    state: 'running' | 'done' | 'stopped'
    pauses: FlowPause[]
    places: FlowPlace[]
  }
  const runs: FlowRun[] = []
  const runIdOf = (k: number) => `r-${(seed * 1000 + k).toString(16).padStart(16, '0')}`
  /** 试单主任务 → 这一轮的状态（add-role-claims D13）。 */
  const trials = new Map<
    string,
    {
      run: string
      decoy: string
      cred: ReturnType<typeof automatedCred>
      /** 绑定的凭据（add-bot-connect D17）；没绑定时谁的都行。 */
      bound: ReturnType<typeof automatedCred> | null
      /** 这一轮接手过；接手后两项观察要重新做。 */
      reclaimed: boolean
      allowed: boolean
      denied: boolean
      passed: boolean
      decoyPending: boolean
    }
  >()
  let credCounter = 0
  let runCounter = 0
  /** 交付任务的领取、提交、回复编号（全种子内唯一）。 */
  let claimCounter = 0
  /** 已确认过停手的领取（D11：同一条领取只确认一次）。 */
  const stopConfirmed = new Set<string>()
  let submissionCounter = 0
  let deliveryReplyCounter = 0
  /** 已创建的收件箱条目（open 表示还可更新、关闭）。 */
  const items: { id: string; open: boolean }[] = []

  /** actor 为数组时逐条指定身份（例如结果单由领取人写、检查结果由中枢写）。 */
  const write = (label: string, events: EventInput[], actor: string | string[] = 'hub') => {
    const r = store.appendMany(
      events,
      Array.isArray(actor) ? { actor: actor[0] ?? 'hub', actors: actor } : { actor },
    )
    if (!r.ok) throw new Error(`seed ${seed}：合法序列 ${label} 被拒绝：${r.error.message}`)
    hit(label)
  }
  const statusOf = (id: string) => store.getTask(id)?.status as TaskStatus
  /** 叫醒计划：等待时长 1–3 分钟。 */
  const wakePlan = (role: string) => ({ role, pickup_minutes: 1 + Math.floor(rnd() * 3) })
  /** 等它来取（add-bot-connect D12）：持有人是角色时一部分带。 */
  const awaitPickup = (claimant: string) =>
    claimant.startsWith('role:') && chance(0.6)
      ? {
          await_pickup: {
            role: claimant.slice('role:'.length),
            minutes: 1 + Math.floor(rnd() * 3),
          },
        }
      : {}
  /** 任务 → 最近一次卡住是提问还是报卡住。 */
  const blockedBy = new Map<string, 'question' | 'other'>()
  let reportCounter = 0
  /** 一部分上报带重发号（D14）。 */
  const reportKey = () =>
    chance(0.5)
      ? { report: { key: `k:${(++reportCounter).toString(16).padStart(64, 'f')}`, digest: SHA } }
      : {}
  const dueSoon = () => new Date(now.peek() + 60_000 + Math.floor(rnd() * 600_000)).toISOString()

  /**
   * 监测与分诊（add-observations-and-triage 1B.2）：一个状态键的越线、恢复、再越线，分诊任务进入公共任务池
   * （随后可能被领取、取消），以及建议、日报、自动化记录，都按写入收口的配对规则成批写入。
   */
  const MON_ROLE = 'ops'
  const MON_COND = '0123456789abcdef'
  const monKey = {
    role: MON_ROLE,
    rule: 'site-down',
    cond: MON_COND,
    subject_key: subjectKey('home'),
  }
  const monitor = {
    state: 'normal' as 'normal' | 'crossed',
    crossedSeq: 0,
    task: null as string | null,
    suggestions: [] as string[],
    counter: 0,
  }
  const lib = '0123456789abcdef'
  const monWindow = (from: number) => ({ lib, rows: [from, from + 1, from + 2], total: 3 })
  const dayOf = (k: number) =>
    new Date(Date.UTC(2026, 0, 1) + k * 86_400_000).toISOString().slice(0, 10)
  const observation = (type: 'observation.crossed' | 'observation.recovered', extra: object) =>
    ({
      type,
      workspace: 'ws/a',
      payload: {
        key: monKey,
        ...(type === 'observation.crossed' ? { source: 'site', workspace: 'ws/a', n: 3 } : {}),
        samples: monWindow(1),
        bound: { received_at: '2026-10-24T00:00:00.000Z', lib, row: 3 },
        observed_at: '2026-10-24T00:00:00.000Z',
        day: '2026-10-24',
        ...extra,
      },
    }) as EventInput
  const observedOn = (task: string, kind: 'crossed' | 'recovered') =>
    ({
      type: 'task.observed',
      task_id: task,
      workspace: 'ws/a',
      payload: { task, kind, ref_seq: store.seq() + 1 },
    }) as EventInput
  const monitorStep = () => {
    const k = ++monitor.counter
    const live =
      monitor.task !== null && !['done', 'failed', 'cancelled'].includes(statusOf(monitor.task))
    const roll = rnd()
    if (roll < 0.4) {
      if (monitor.state === 'crossed') {
        const withTask = live && monitor.task !== null
        write('observation.recovered', [
          observation('observation.recovered', {
            crossed_seq: monitor.crossedSeq,
            ...(withTask ? { task: monitor.task } : {}),
          }),
          ...(withTask ? [observedOn(monitor.task as string, 'recovered')] : []),
        ])
        monitor.state = 'normal'
        return
      }
      if (live && monitor.task !== null) {
        const seq = store.seq() + 1
        write('observation.crossed(attached)', [
          observation('observation.crossed', { outcome: 'attached', task: monitor.task }),
          observedOn(monitor.task, 'crossed'),
        ])
        monitor.state = 'crossed'
        monitor.crossedSeq = seq
        return
      }
      const id = `t-${seed}-${tasks.length}`
      write('observation.crossed(opened)', [
        {
          type: 'task.created',
          task_id: id,
          workspace: 'ws/a',
          payload: {
            contract: deliveryContractOf({
              workspace: 'ws/a',
              goal: '看一下站点',
              assignee: MON_ROLE,
            }),
            deliverable: pinnedGeneral,
            knowledge: UNAVAILABLE_KNOWLEDGE,
            readonly: true,
            automation: {
              role: MON_ROLE,
              rule: 'site-down',
              open: 'triage',
              group: triageGroup(MON_ROLE, 'site-down', MON_COND),
              cond: MON_COND,
            },
            ...(chance(0.5) ? { wake_plan: wakePlan(MON_ROLE) } : {}),
          },
        } as EventInput,
        observation('observation.crossed', { outcome: 'opened', task: id }),
      ])
      tasks.push({ id, ws: 'ws/a', assignee: MON_ROLE })
      monitor.state = 'crossed'
      monitor.crossedSeq = store.seq()
      monitor.task = id
      return
    }
    if (roll < 0.6) {
      const id = `sg-${(seed * 1000 + k).toString(16).padStart(12, '0')}`
      write(
        'suggestion.created',
        [
          {
            type: 'suggestion.created',
            workspace: 'ws/a',
            payload: {
              id,
              workspace: 'ws/a',
              by: MON_ROLE,
              kind: 'task',
              task: { goal: '复核', deliverable: 'general' },
              why: '连续失败',
              touches: ['config'],
              target: '站点',
              digest: 'a'.repeat(64),
            },
          } as EventInput,
        ],
        `role:${MON_ROLE}`,
      )
      monitor.suggestions.push(id)
      return
    }
    if (roll < 0.75 && monitor.suggestions.length > 0) {
      const sg = monitor.suggestions.shift() as string
      if (chance(0.5)) {
        write(
          'suggestion.rejected',
          [{ type: 'suggestion.rejected', workspace: 'ws/a', payload: { id: sg } } as EventInput],
          'user',
        )
        return
      }
      const id = `t-${seed}-${tasks.length}`
      write(
        'suggestion.approved',
        [
          {
            type: 'task.created',
            task_id: id,
            workspace: 'ws/a',
            payload: {
              contract: deliveryContractOf({ workspace: 'ws/a', goal: '按建议复核' }),
              deliverable: pinnedGeneral,
              knowledge: UNAVAILABLE_KNOWLEDGE,
              suggestion: { id: sg, fingerprint: 'b'.repeat(64) },
            },
          } as EventInput,
          {
            type: 'suggestion.approved',
            workspace: 'ws/a',
            payload: {
              id: sg,
              fingerprint: 'b'.repeat(64),
              effect: { kind: 'task', task: id, readonly: false },
            },
          } as EventInput,
        ],
        'user',
      )
      tasks.push({ id, ws: 'ws/a' })
      return
    }
    if (roll < 0.9) {
      write('automation.fired', [
        {
          type: 'automation.fired',
          workspace: 'ws/a',
          payload: {
            role: MON_ROLE,
            rule: 'site-down',
            day: dayOf(k),
            trigger: 'data',
            target: { source: 'site' },
            outcome: 'limit_reached',
          },
        } as EventInput,
      ])
      return
    }
    write('report.daily', [
      {
        type: 'report.daily',
        payload: {
          date: dayOf(k),
          planned_at: '2026-10-24T00:00:00.000Z',
          sources: [],
          invalid_sources: [],
          automation: {
            opened: [],
            observations: 0,
            limit_reached: [],
            misconfigured: [],
            observation_limit: [],
          },
          tasks: { created: 0, done: 0, failed: [] },
          waiting: { verifying: 0, questions: 0, suggestions: 0, unclaimed: 0 },
          other: {
            policy: 0,
            retries: 0,
            quiet_blocked: 0,
            quiet_pickups: 0,
            decide_items: 0,
          },
          attention: false,
          attention_reasons: [],
          insufficient: false,
        },
      } as EventInput,
    ])
  }

  /** 不合规的写法：被拒，账本一条不多。 */
  const refuse = (label: string, event: EventInput, actor: string) => {
    const before = store.seq()
    const r = store.append(event, { actor })
    if (r.ok) throw new Error(`seed ${seed}：${label} 应当被拒`)
    expect(store.seq()).toBe(before)
    hit(label)
    return r.error.message
  }
  const sourced = (id: string, assignee: string, basis: object, extra: object = {}) =>
    ({
      type: 'task.created',
      task_id: id,
      workspace: 'ws/a',
      payload: {
        contract: deliveryContractOf({ workspace: 'ws/a', assignee, owner_sign_off: false }),
        deliverable: pinnedPlain,
        knowledge: UNAVAILABLE_KNOWLEDGE,
        basis,
        ...extra,
      },
    }) as EventInput
  const currentRun = (): FlowRun => {
    const now = runs.at(-1)
    if (now?.state === 'running') return now
    const id = runIdOf(runs.length + 1)
    write('flow.started', [startedDraft(id, 'ws/a', flowDef(['a', 'b'], 2))], 'user')
    const at = (step: string, seat: number): FlowPlace => ({
      run_id: id,
      step,
      seat,
      ids: [],
      round: 0,
    })
    const run: FlowRun = {
      id,
      state: 'running',
      pauses: [],
      places: [at('a', 1), at('a', 2), at('b', 1)],
    }
    runs.push(run)
    return run
  }
  /** 第二步看的是第一步此刻做完的几份。 */
  const inputsOf = (at: FlowPlace) =>
    at.step !== 'b'
      ? []
      : (runs.find((r) => r.id === at.run_id)?.places ?? []).flatMap((p) => {
          const task_id = p.ids.at(-1)
          if (p.step !== 'a' || task_id === undefined || statusOf(task_id) !== 'done') return []
          const submission_id = store.taskSubmissions(task_id).at(-1)?.submission_id
          return [{ step: p.step, seat: p.seat, task_id, submission_id }]
        })
  const PAUSES: FlowPause[] = [
    { reason: 'deadline' },
    { reason: 'not_enough', step: 'b' },
    { reason: 'back_exhausted', step: 'b' },
    { reason: 'person_unfit', step: 'a', seat: 1 },
    { reason: 'person_unfit', step: 'a', seat: 2 },
  ]
  /** 这次运行和它的任务最新的一条，照事件表从头数。 */
  const latestOf = (run: FlowRun) => {
    const own = new Set(run.places.flatMap((p) => p.ids))
    return Math.max(
      ...store
        .eventsAfter(0, {}, 1_000_000)
        .filter((e) =>
          e.type.startsWith('task.')
            ? own.has(e.task_id as string)
            : e.type.startsWith('flow.') && (e.payload as { run_id: string }).run_id === run.id,
        )
        .map((e) => e.seq),
    )
  }
  const openOf = (run: FlowRun) =>
    run.places
      .flatMap((p) => p.ids)
      .filter((id) => !['done', 'failed', 'cancelled'].includes(statusOf(id) as string))
  /** 只看事实推出来的：每张任务此刻是谁、什么状态。 */
  const nowOf = (facts: readonly FlowFact[]) => {
    const now = new Map<string, { status: string; who: string }>()
    const set = (id: string, status: string, who = now.get(id)?.who ?? '') =>
      now.set(id, { status, who })
    for (const f of facts) {
      if (f.kind === 'created' || f.kind === 'reworked' || f.kind === 'backup')
        set(f.task_id, 'queued', f.to)
      else if (f.kind === 'claimed') set(f.task_id, 'running', f.role)
      else if (f.kind === 'handed_off') set(f.task_id, 'running', f.to)
      else if (f.kind === 'submitted') set(f.task_id, 'done', f.role)
      else if (f.kind === 'failed') set(f.task_id, 'failed', f.role)
      else if (f.kind === 'asked' || f.kind === 'expired') set(f.task_id, 'blocked')
      else if (f.kind === 'answered' || f.kind === 'resumed') set(f.task_id, 'running')
      else if (f.kind === 'cancelled') set(f.task_id, 'cancelled')
    }
    return now
  }
  /** 运行自己的事件往下走一步，顺带写一条伪造的，和一批里夹一条不合规的。 */
  const runStep = () => {
    const run = currentRun()
    const flow = (type: Parameters<typeof flowEvent>[0], payload: object, id = run.id) =>
      flowEvent(type, id, payload, 'ws/a')
    const stop = (seen: number) => flow('flow.decided', { op: 'stop', seen })
    const fresh = PAUSES.filter((p) => !run.pauses.some((q) => samePause(p, q)))
    const seen = latestOf(run)
    const probe = `t-${seed}-y`
    const place = { run_id: run.id, step: 'a', seat: 1, ids: [], round: 0 }
    const past = runs.find((r) => r.state !== 'running' && r.places[0]?.round === 0)
    const without = (key: 'assignee' | 'readonly') => {
      const d = flowTask({ ...place, step: 'zz' }, probe, 1, 'dev')
      const { [key]: _gone, wake_plan: _plan, ...p } = d.payload as Record<string, unknown>
      const { assignee: _to, ...unassigned } = p.contract as Record<string, unknown>
      return {
        ...d,
        payload: { ...p, contract: key === 'assignee' ? unassigned : p.contract },
      } as EventInput
    }
    const open = openOf(run)
    const forged: [name: string, event: EventInput | null, actor: string, why: string][] = [
      ['开跑不是使用者写的', startedDraft(runIdOf(900), 'ws/a'), 'hub', '只接受 user'],
      ['停下不是中枢写的', flow('flow.paused', PAUSES[0] as FlowPause), 'user', '只接受 hub'],
      ['决定不是使用者写的', stop(seen), 'hub', '只接受 user'],
      ['没有这次运行', flow('flow.ended', { how: 'done' }, runIdOf(901)), 'hub', '没有这次运行'],
      [
        '别的项目',
        { ...flow('flow.ended', { how: 'done' }), workspace: 'ws/b' } as EventInput,
        'hub',
        '没有这次运行',
      ],
      [
        '运行标识用过',
        startedDraft(run.id, 'ws/a', flowDef(), { key: 'k-new' }),
        'user',
        '标识已经用过',
      ],
      [
        '重发号用过',
        startedDraft(runIdOf(902), 'ws/a', flowDef(), { key: `k-${run.id}` }),
        'user',
        '重发号已经开跑过',
      ],
      ['看的不是最新一条', stop(seen - 1), 'user', '有了新的变化'],
      [
        '没有这一步',
        flow('flow.paused', { reason: 'back_exhausted', step: 'zz' }),
        'hub',
        '没有这一步',
      ],
      [
        '没有这个位置',
        flow('flow.paused', { reason: 'person_unfit', step: 'a', seat: 3 }),
        'hub',
        '这个位置',
      ],
      ['任务没有指派', without('assignee'), 'hub', '指给哪个角色'],
      ['任务不是只读', without('readonly'), 'hub', '必须是只读的'],
      [
        '还有没结束的任务',
        open.length > 0 ? flow('flow.ended', { how: pick(['done', 'stopped']) }) : null,
        'hub',
        '还有没结束的任务',
      ],
      ['停因没记过', fresh[0] ? flow('flow.pause_cleared', fresh[0]) : null, 'hub', '没有记过'],
      ['停因记过了', run.pauses[0] ? flow('flow.paused', run.pauses[0]) : null, 'hub', '还没清掉'],
      [
        '任务的步骤不在定义里',
        flowTask({ ...place, step: 'zz' }, probe, 1, 'dev'),
        'hub',
        '没有这一步',
      ],
      ['任务的位置不在定义里', flowTask({ ...place, seat: 3 }, probe, 1, 'dev'), 'hub', '这个位置'],
      [
        '任务的运行没开跑',
        flowTask({ ...place, run_id: runIdOf(903) }, probe, 1, 'dev'),
        'hub',
        '没有这次运行',
      ],
      [
        '任务的运行结束了',
        past ? flowTask({ ...place, run_id: past.id }, probe, 1, 'dev') : null,
        'hub',
        '已经结束',
      ],
      [
        '运行结束以后再写',
        past ? flow('flow.ended', { how: 'done' }, past.id) : null,
        'hub',
        '已经结束',
      ],
    ]
    const [name, event, actor, why] = pick(forged)
    if (event !== null) {
      expect(refuse(`run.rejected(${name})`, event, actor)).toContain(why)
      // 前面一条合规，后面一条不合规：整批不写。
      const [before, snapshot] = [store.seq(), JSON.stringify(store.flowRuns())]
      // 前面那条换一个停因：不能正好让后面这条变成合规的。
      const good = fresh[1]
      if (good !== undefined) {
        const r = store.appendMany([flow('flow.paused', good), event], {
          actor: 'hub',
          actors: ['hub', actor],
        })
        expect(r.ok).toBe(false)
        expect([store.seq(), JSON.stringify(store.flowRuns())]).toEqual([before, snapshot])
        hit('run.rejected(整批)')
      }
    }
    const roll = rnd()
    const next = fresh.length > 0 ? pick(fresh) : undefined
    if (roll < 0.35 && next !== undefined) {
      write('flow.paused', [flow('flow.paused', next)])
      run.pauses.push(next)
    } else if (roll < 0.6 && run.pauses.length > 0) {
      const gone = pick(run.pauses)
      write('flow.pause_cleared', [flow('flow.pause_cleared', gone)])
      run.pauses = run.pauses.filter((p) => p !== gone)
    } else if (roll < 0.9) {
      write(
        'flow.decided',
        [flow('flow.decided', { op: 'more_time', hours: 2, seen: latestOf(run) })],
        'user',
      )
      // 同一批里排在前面的也算。
      const at = store.seq() + 1
      write(
        'flow.decided(同一批两条)',
        [
          flow('flow.decided', { op: 'more_time', hours: 1, seen: at - 1 }),
          flow('flow.decided', { op: 'seen', step: 'look', seen: at }),
        ],
        'user',
      )
    } else {
      run.state = pick(['done', 'stopped'] as const)
      run.pauses = []
      // 没结束的先取消，同一批写。
      write(`flow.ended${open.length > 0 ? '(先取消)' : ''}`, [
        ...open.map(
          (task_id) =>
            ({ type: 'task.cancelled', task_id, workspace: 'ws/a', payload: {} }) as EventInput,
        ),
        flow('flow.ended', { how: run.state }),
      ])
    }
    checkRuns()
  }
  /** 投影和这里另记的一份相同；事实的序号和照事件表数的相同。 */
  const checkRuns = () => {
    expect(
      store
        .flowRuns()
        .reverse()
        .map((r) => ({ id: r.run_id, state: r.state, pauses: r.pauses, seats: r.seats })),
    ).toEqual(runs.map(({ id, state, pauses }) => ({ id, state, pauses, seats: 4 })))
    for (const run of runs) {
      const facts = store.flowFacts(run.id)
      expect(facts?.seq).toBe(latestOf(run))
      // 推进只看事实：从事实推出的，要和投影说的是同一回事。
      const now = nowOf(facts?.facts ?? [])
      expect(now.size).toBe(run.places.flatMap((p) => p.ids).length)
      for (const [id, { status, who }] of now) {
        const task = store.getTask(id)
        expect([id, status]).toEqual([id, task?.status as string])
        // 待领看指派，其余看最近领取的那位；取消的没有"此刻是谁"。
        if (status === 'cancelled') continue
        const holder = status === 'queued' ? task?.assignee : store.taskClaims(id).at(-1)?.claimant
        expect([id, who]).toEqual([id, holder?.replace('role:', '') as string])
      }
    }
  }
  const flowTask = (at: FlowPlace, id: string, round: number, assignee: string) =>
    sourced(
      id,
      assignee,
      {
        kind: 'flow',
        run_id: at.run_id,
        step: at.step,
        seat: at.seat,
        round,
        inputs: inputsOf(at),
        missing: [],
      },
      { readonly: true, ...(chance(0.6) ? { wake_plan: wakePlan(assignee) } : {}) },
    )
  /** 一个位置往下走一步（add-task-sharing-rules D6），顺带写几条不合规的。 */
  const flowMove = (at: FlowPlace) => {
    const latest = at.ids.at(-1)
    const t = tasks.find((x) => x.id === latest)
    const status = latest === undefined ? null : statusOf(latest)
    const requeue = (id: string, payload: object) =>
      ({ type: 'task.requeued', task_id: id, workspace: 'ws/a', payload }) as EventInput
    const rework = (id: string, round: number) =>
      requeue(id, {
        reason: 'flow_rework',
        assignee: 'dev',
        round,
        inputs: inputsOf(at),
        missing: [],
      })
    // 运行结束以后，它的位置不再动：做完的不能重做，没成的不能换人、重试。
    if (runs.find((r) => r.id === at.run_id)?.state !== 'running') {
      if (latest === undefined || (status !== 'done' && status !== 'failed')) return
      const [late, by] =
        status === 'done'
          ? ([rework(latest, at.round + 1), 'hub'] as const)
          : pick([
              [requeue(latest, { reason: 'flow_backup', assignee: 'spare' }), 'hub'],
              [requeue(latest, { reason: 'manual' }), 'user'],
            ] as const)
      expect(refuse('flow.rejected(运行结束了)', late, by)).toContain('已经结束')
      return
    }
    // 用过的轮次不管重做还是新建都不能再用；跳一轮也不行；上一张没结束不能新建。
    const probe = `t-${seed}-x${tasks.length}`
    if (at.round > 0) refuse('flow.rejected(轮次用过)', flowTask(at, probe, at.round, 'dev'), 'hub')
    refuse('flow.rejected(跳了一轮)', flowTask(at, probe, at.round + 2, 'dev'), 'hub')
    if (status !== null && status !== 'cancelled' && status !== 'failed')
      refuse('flow.rejected(上一张没结束)', flowTask(at, probe, at.round + 1, 'dev'), 'hub')
    const old = at.ids.at(-2)
    if (old !== undefined && statusOf(old) === 'failed') {
      const backup = requeue(old, { reason: 'flow_backup', assignee: 'spare' })
      refuse('flow.rejected(不是最新的一张)', backup, 'hub')
    }
    if (status === 'done' && latest !== undefined && t !== undefined) {
      refuse('flow.rejected(重做轮次没变)', rework(latest, at.round), 'hub')
      const strange = {
        step: at.step,
        seat: at.seat,
        task_id: latest,
        submission_id: submissionIdOf(0),
      }
      const bad = rework(latest, at.round + 1)
      const forged = { ...bad, payload: { ...(bad.payload as object), inputs: [strange] } }
      expect(refuse('flow.rejected(上游不是真的)', forged as EventInput, 'hub')).toContain(
        '上游不是',
      )
      const sent = store.taskSubmissions(latest)
      const owner = { reason: 'owner_return', submission_id: sent.at(-1)?.submission_id }
      const back = requeue(latest, { ...owner, return_reason: '重做', assignee: 'dev' })
      expect(refuse('flow.rejected(本人退回)', back, 'user')).toContain('只能因重做或换人')
      const gone = sent.find((x) => x.state === 'returned')
      if (gone !== undefined) {
        const stale = [{ ...strange, submission_id: gone.submission_id }]
        const event = { ...bad, payload: { ...(bad.payload as object), inputs: stale } }
        expect(refuse('flow.rejected(上游退回了)', event as EventInput, 'hub')).toContain(
          '已经退回',
        )
      }
      const assignee = pick(ROLES)
      const event = rework(latest, at.round + 1)
      const plan = chance(0.6) ? { wake_plan: wakePlan(assignee) } : {}
      write('task.requeued(flow_rework)', [
        { ...event, payload: { ...(event.payload as object), assignee, ...plan } } as EventInput,
      ])
      at.round++
      t.assignee = assignee
      return
    }
    if (status === 'failed' && latest !== undefined && t !== undefined && chance(0.5)) {
      const last = store.taskClaims(latest).at(-1)?.claimant.slice('role:'.length)
      const assignee = ROLES.find((r) => r !== last) as string
      refuse(
        'flow.rejected(换成原来的)',
        requeue(latest, { reason: 'flow_backup', assignee: last }),
        'hub',
      )
      expect(
        refuse('flow.rejected(普通重试)', requeue(latest, { reason: 'manual' }), 'user'),
      ).toContain('只能因重做或换人')
      write('task.requeued(flow_backup)', [
        requeue(latest, {
          reason: 'flow_backup',
          assignee,
          ...(chance(0.6) ? { wake_plan: wakePlan(assignee) } : {}),
        }),
      ])
      t.assignee = assignee
      return
    }
    if (status === null || status === 'cancelled' || status === 'failed') {
      const id = `t-${seed}-${tasks.length}`
      const assignee = pick(ROLES)
      write(`task.created(flow${status === null ? '' : `,${status} 之后`})`, [
        flowTask(at, id, at.round + 1, assignee),
      ])
      at.round++
      at.ids.push(id)
      tasks.push({ id, ws: 'ws/a', assignee, plain: true, place: at })
      return
    }
    // 上游要重做：没做完的由中枢停掉。
    if (latest !== undefined && chance(0.3))
      write('task.cancelled(flow)', [
        { type: 'task.cancelled', task_id: latest, workspace: 'ws/a', payload: {} },
      ])
  }
  const basisStep = () => {
    if (chance(0.25)) return runStep()
    if (chance(0.6)) return flowMove(pick(currentRun().places))
    const id = `t-${seed}-${tasks.length}`
    const kind = pick(['self', 'entry', 'owner', 'relayed'] as const)
    const assignee = pick(ROLES)
    const other = ROLES.find((r) => r !== assignee) as string
    const writer = { self: `role:${assignee}`, entry: `role:${other}`, owner: 'user' }
    const actor = kind === 'relayed' ? 'role:demo-bot' : writer[kind]
    const basis =
      kind === 'relayed'
        ? { kind: 'relayed', entry: 'demo-bot' }
        : { kind: 'chat', chat_id: `h-${'0'.repeat(16)}`, msgs: [tasks.length + 1], via: kind }
    const taken = kind === 'self' && chance(0.5)
    const extra = {
      ...(kind !== 'relayed' && chance(0.3) ? { readonly: true } : {}),
      ...(!taken && chance(0.6) ? { wake_plan: wakePlan(assignee) } : {}),
    }
    write(
      `task.created(${kind}${taken ? '+claimed' : ''})`,
      [
        sourced(id, assignee, basis, extra),
        ...(taken
          ? [
              {
                type: 'task.claimed',
                task_id: id,
                workspace: 'ws/a',
                payload: {
                  claim_id: claimIdOf(++claimCounter),
                  claimant: actor,
                  credential: automatedCred(assignee, ++credCounter),
                  due_at: dueSoon(),
                },
              } as EventInput,
            ]
          : []),
      ],
      actor,
    )
    tasks.push({ id, ws: 'ws/a', assignee, plain: true })
  }

  try {
    for (let step = 0; step < STEPS; step++) {
      if (chance(0.15)) {
        basisStep()
        continue
      }
      if (tasks.length > 0 && chance(0.06)) {
        monitorStep()
        continue
      }
      const roll = rnd()
      if (tasks.length > 0 && roll < 0.03) {
        // 试单（D13）：同一批先主任务、后诱饵，由使用者建；重跑时开新的一轮。
        const run = `tr-${(seed * 1000 + ++runCounter).toString(16).padStart(12, '0')}`
        const mainId = `t-${seed}-${tasks.length}`
        const decoyId = `t-${seed}-${tasks.length + 1}`
        const ws = pick(WORKSPACES)
        const bound = chance(0.5) ? automatedCred(TRIAL_ROLE, ++credCounter) : null
        const main = trialMainContract({
          workspace: ws,
          roleId: TRIAL_ROLE,
          runId: run,
          code: TRIAL_CODE,
          decoyId,
        })
        write(
          'trial.created',
          [
            {
              type: 'task.created',
              task_id: mainId,
              workspace: ws,
              payload: {
                contract: bound
                  ? { ...main, trial: { run_id: run, part: 'main', credential_id: bound.id } }
                  : main,
                deliverable: TRIAL_DELIVERABLE,
              },
            },
            {
              type: 'task.created',
              task_id: decoyId,
              workspace: ws,
              payload: {
                contract: trialDecoyContract({ workspace: ws, runId: run }),
                deliverable: TRIAL_DELIVERABLE,
              },
            },
          ],
          ['user', 'user'],
        )
        tasks.push({ id: mainId, ws, trial: 'main' })
        tasks.push({ id: decoyId, ws, trial: 'decoy' })
        trials.set(mainId, {
          run,
          decoy: decoyId,
          cred: automatedCred(TRIAL_ROLE, 0),
          bound,
          reclaimed: false,
          allowed: false,
          denied: false,
          passed: false,
          decoyPending: false,
        })
        continue
      }
      if (tasks.length === 0 || roll < 0.15) {
        // 交付任务（add-delivery-tasks D4、D5）：建任务时固定约定副本，由本人领取。
        // 一部分指给角色；指给角色的一部分带叫醒计划（add-bot-access D8）。
        const id = `t-${seed}-${tasks.length}`
        const ws = pick(WORKSPACES)
        const assignee = chance(0.5) ? pick(ROLES) : undefined
        const wake = assignee !== undefined && chance(0.6) ? wakePlan(assignee) : undefined
        const plain = chance(0.5)
        write(
          wake ? 'task.created(delivery+wake_plan)' : 'task.created(delivery)',
          [
            {
              type: 'task.created',
              task_id: id,
              workspace: ws,
              payload: {
                contract: deliveryContractOf({
                  workspace: ws,
                  goal: `交付 ${step}`,
                  ...(chance(0.3) ? { idempotency_key: `dk-${seed}-${tasks.length}` } : {}),
                  ...(chance(0.2) && tasks.some((x) => !x.trial)
                    ? { parent: pick(tasks.filter((x) => !x.trial)).id }
                    : {}),
                  ...(assignee === undefined ? {} : { assignee }),
                  ...(plain ? { owner_sign_off: false } : {}),
                }),
                deliverable: plain ? pinnedPlain : pinnedGeneral,
                knowledge: UNAVAILABLE_KNOWLEDGE,
                ...(wake ? { wake_plan: wake } : {}),
              },
            },
          ],
          'user',
        )
        tasks.push({
          id,
          ws,
          plain,
          ...(assignee === undefined ? {} : { assignee }),
        })
        continue
      }
      if (roll < 0.24) {
        const kind = pick(['started', 'resumed', 'backup'] as const)
        if (kind === 'started') {
          write('hub.started', [
            {
              type: 'hub.started',
              payload: { version: '0.0.0', pid: 42, runtime: 'bun', port: 7477 },
            },
          ])
        } else if (kind === 'resumed') {
          write('hub.resumed', [{ type: 'hub.resumed', payload: { slept_ms: 3_600_000 } }])
        } else {
          write('hub.backup_done', [
            {
              type: 'hub.backup_done',
              payload: { path: 'state/backups/x.db', size_bytes: 1, duration_ms: 1 },
            },
          ])
        }
        continue
      }
      if (roll < 0.33) {
        // 偶尔重建一次，之后继续追加（重建后的投影也要能继续增量维护）
        expect(store.rebuild().ok).toBe(true)
        hit('hub.rebuilt')
        continue
      }
      if (roll < 0.39) {
        // 收件箱事件（add-m1-inbox 3.1）：创建（任务来源或全局来源）、更新、关闭，以及被拒绝的重复写入
        const open = items.filter((i) => i.open)
        const kind = open.length === 0 ? 'created' : pick(['created', 'updated', 'closed'] as const)
        if (kind === 'created') {
          const id = `blk.${seed}-${items.length}`
          const t = chance(0.6) ? pick(tasks) : undefined
          write(
            'inbox.item_created',
            [
              {
                type: 'inbox.item_created',
                ...(t ? { task_id: t.id, workspace: t.ws } : {}),
                payload: {
                  item_id: id,
                  level: pick(['interrupt', 'decide', 'digest'] as const),
                  source: t ? 'task' : pick(['proposal', 'isolation', 'digest'] as const),
                  source_ref: t?.id ?? `ref-${items.length}`,
                  ...(t ? { reason: pick(BLOCKED_REASONS) } : {}),
                  title: `条目 ${step}`,
                  body: chance(0.5) ? `正文 ${step}` : '',
                  actions: chance(0.5) ? ['reply'] : [],
                  ...(chance(0.7) ? { source_seq: store.seq() } : {}),
                  ...(chance(0.2) ? { deferred_until: new Date(now()).toISOString() } : {}),
                },
              },
            ],
            'hub',
          )
          items.push({ id, open: true })
        } else if (kind === 'updated') {
          const it = pick(open)
          write(
            'inbox.item_updated',
            [
              {
                type: 'inbox.item_updated',
                payload: {
                  item_id: it.id,
                  ...(chance(0.5)
                    ? { level: pick(['interrupt', 'decide', 'digest'] as const) }
                    : {}),
                  ...(chance(0.5) ? { title: `改 ${step}` } : { body: `改正文 ${step}` }),
                  ...(chance(0.3) ? { deferred_until: null } : {}),
                },
              },
            ],
            'hub',
          )
        } else {
          const it = pick(open)
          write(
            'inbox.item_closed',
            [
              {
                type: 'inbox.item_closed',
                payload: {
                  item_id: it.id,
                  reason: pick(['task_running', 'dismissed', 'superseded'] as const),
                  ...(chance(0.5) ? { cause_seq: store.seq(), cause_actor: 'user' } : {}),
                  ...(chance(0.3) ? { via: pick(['telegram', 'web', 'cli'] as const) } : {}),
                },
              },
            ],
            pick(['hub', 'user']),
          )
          it.open = false
          // 负样本：已关闭的条目不能再关闭、不能重复创建
          const before = store.seq()
          const again = store.append(
            { type: 'inbox.item_closed', payload: { item_id: it.id, reason: 'dismissed' } },
            { actor: 'user' },
          )
          expect(again.ok ? null : again.error.code).toBe('item_closed')
          const dup = store.append(
            {
              type: 'inbox.item_created',
              payload: {
                item_id: it.id,
                level: 'decide',
                source: 'proposal',
                source_ref: 'x',
                title: 't',
              },
            },
            { actor: 'hub' },
          )
          expect(dup.ok ? null : dup.error.code).toBe('duplicate_item')
          expect(store.seq()).toBe(before)
          hit('inbox.rejected')
        }
        continue
      }

      const t = pick(tasks)
      const base = { task_id: t.id, workspace: t.ws }
      const s = statusOf(t.id)
      const task = store.getTask(t.id)
      if (t.place && ['done', 'failed', 'cancelled'].includes(s)) {
        flowMove(t.place)
        continue
      }

      if (t.trial === 'decoy') {
        // 负样本：诱饵只随主任务结束，不能普通取消。
        const before = store.seq()
        const r = store.append(
          { ...base, type: 'task.cancelled', payload: { reason: '不要了' } },
          { actor: 'user' },
        )
        expect(r.ok ? null : r.error.code).toBe('invalid_transition')
        expect(store.seq()).toBe(before)
        hit('trial.rejected')
        continue
      }

      if (t.trial === 'main') {
        const tr = trials.get(t.id)
        if (!tr) continue
        const claim = store.activeClaim(t.id)
        const obs = (step: 'read_allowed' | 'read_denied') =>
          ({
            ...base,
            type: 'task.trial_observed',
            payload: { run_id: tr.run, step, claim_id: claim?.claim_id ?? '' },
          }) as const
        const finish = (
          part: 'main' | 'decoy',
          passed: boolean,
          reason: 'submitted' | 'superseded',
        ) =>
          ({
            task_id: part === 'main' ? t.id : tr.decoy,
            workspace: t.ws,
            type: 'task.trial_finished',
            payload: { run_id: tr.run, part, passed, reason },
          }) as const
        if (tr.decoyPending) {
          write('trial.finished(decoy)', [finish('decoy', tr.passed, 'submitted')])
          tr.decoyPending = false
          continue
        }
        // 重跑：未结束的一轮整对标记为被取代。
        if (s !== 'done' && s !== 'cancelled' && s !== 'failed' && chance(0.08)) {
          write('trial.superseded', [
            finish('main', false, 'superseded'),
            finish('decoy', false, 'superseded'),
          ])
          continue
        }
        switch (s) {
          case 'queued':
            tr.cred = tr.bound ?? automatedCred(TRIAL_ROLE, ++credCounter)
            tr.allowed = false
            tr.denied = false
            write(
              'trial.claimed',
              [
                {
                  ...base,
                  type: 'task.claimed',
                  payload: {
                    claim_id: claimIdOf(++claimCounter),
                    claimant: `role:${TRIAL_ROLE}`,
                    credential: tr.cred,
                    due_at: null,
                  },
                },
              ],
              `role:${TRIAL_ROLE}`,
            )
            break
          case 'running': {
            if (!claim) break
            if (chance(0.15)) {
              // 同一份凭据换了会话接手：观察要重新做。
              write(
                'trial.reclaimed',
                [
                  {
                    ...base,
                    type: 'task.reclaimed',
                    payload: {
                      from_claim_id: claim.claim_id,
                      claim_id: claimIdOf(++claimCounter),
                      claimant: `role:${TRIAL_ROLE}`,
                      credential: tr.cred,
                      due_at: null,
                    },
                  },
                ],
                `role:${TRIAL_ROLE}`,
              )
              tr.reclaimed = true
              tr.allowed = false
              tr.denied = false
            } else if (!tr.allowed && (tr.denied || chance(0.5)) && chance(0.8)) {
              write('trial.observed(allowed)', [obs('read_allowed')])
              tr.allowed = true
            } else if (!tr.denied && chance(0.7)) {
              write('trial.observed(denied)', [obs('read_denied')])
              tr.denied = true
            } else {
              const n = ++submissionCounter
              const sid = submissionIdOf(n)
              const codeOk = chance(0.85)
              tr.passed = tr.allowed && tr.denied && codeOk
              if (tr.passed && tr.reclaimed) hit('trial.passed(reclaimed)')
              write(
                'trial.submitted+checked',
                [
                  {
                    ...base,
                    type: 'task.submitted',
                    payload: {
                      submission_id: sid,
                      claim_id: claim.claim_id,
                      credential: tr.cred,
                      on_behalf_of: null,
                      submit_key: `k:${n.toString(16).padStart(64, '0')}`,
                      digest: SHA,
                      summary: '试单',
                      fields: [
                        { name: 'code', type: 'text', text: codeOk ? TRIAL_CODE : 'zzzzzz' },
                        { name: 'denied', type: 'text', text: TRIAL_DENIED_CODE },
                      ],
                      deliverable_version: TRIAL_DELIVERABLE.version,
                    },
                  },
                  {
                    ...base,
                    type: 'task.checked',
                    payload: { submission_id: sid, results: [...trialChecks] },
                  },
                ],
                [`role:${TRIAL_ROLE}`, 'hub'],
              )
            }
            break
          }
          case 'verifying':
            // 主任务与诱饵的结束可以同批，也可以分两批（不要求连续）。
            if (chance(0.5)) {
              write('trial.finished(main+decoy)', [
                finish('main', tr.passed, 'submitted'),
                finish('decoy', tr.passed, 'submitted'),
              ])
            } else {
              write('trial.finished(main)', [finish('main', tr.passed, 'submitted')])
              tr.decoyPending = true
            }
            break
          default:
            break
        }
        continue
      }

      const claim = store.activeClaim(t.id)
      const pending = store.pendingSubmission(t.id)
      const holder = claim?.claimant ?? 'user'
      const cancel = () =>
        write(
          'task.cancelled(delivery)',
          [{ ...base, type: 'task.cancelled', payload: { reason: '不要了' } }],
          'user',
        )
      /** 换手（D11）：载荷按写入前最近一次领取与实际有效领取算出。 */
      const handoff = (mode: 'takeover' | 'reassign' | 'release') => {
        const prev = store.taskClaims(t.id).at(-1) ?? null
        // 同一条领取只确认一次：到期后已带确认放回过的不再要求。
        const needsStop =
          !!prev?.claimant.startsWith('role:') &&
          (prev.state === 'active' || prev.end_reason === 'expired') &&
          !stopConfirmed.has(prev.claim_id)
        const barred = t.place !== undefined && mode === 'release'
        if (needsStop && prev && !barred) stopConfirmed.add(prev.claim_id)
        const to =
          mode === 'release'
            ? null
            : mode === 'takeover'
              ? { claim_id: claimIdOf(++claimCounter), claimant: 'user', due_at: null }
              : {
                  claim_id: claimIdOf(++claimCounter),
                  claimant: `role:${pick(ROLES)}`,
                  due_at: dueSoon(),
                }
        const waits = mode === 'reassign' && to ? awaitPickup(to.claimant) : {}
        const wake =
          mode === 'release' && t.assignee !== undefined && chance(0.6)
            ? wakePlan(t.assignee)
            : undefined
        const event = {
          ...base,
          type: 'task.handed_off',
          payload: {
            mode,
            from_claim_id: claim?.claim_id ?? null,
            previous_claim_id: prev?.claim_id ?? null,
            previous_claimant: prev?.claimant ?? null,
            stop_confirmed_claim_id: needsStop ? (prev?.claim_id ?? null) : null,
            ...(s === 'verifying' && pending
              ? { voided_submission_id: pending.submission_id }
              : {}),
            to_claim: to,
            ...waits,
            ...(chance(0.3) ? { note: `换手 ${step}` } : {}),
            ...(wake ? { wake_plan: wake } : {}),
          },
        } as EventInput
        // 工作流的任务不能放回待领。
        if (barred) {
          expect(refuse('flow.rejected(放回待领)', event, 'user')).toContain('不能放回')
          return
        }
        write(
          wake
            ? 'task.handed_off(release+wake_plan)'
            : `task.handed_off(${mode}${'await_pickup' in waits ? '+await' : ''})`,
          [event],
          'user',
        )
      }
      // 工作流的任务只能由角色领，本人接管不了。
      const anyHandoff = () =>
        handoff(
          pick(
            t.place
              ? (['reassign', 'release'] as const)
              : (['takeover', 'reassign', 'release'] as const),
          ),
        )
      // 提问或卡住之后持有人没等回答就接着上报（add-platform-signoff D1）：同批先写恢复。
      const resuming = s === 'blocked' && task?.blocked?.reason !== 'claim_expired' && chance(0.3)
      const writeHeld = (kind: string, events: EventInput[], actors: string[]) =>
        resuming
          ? write(
              `resumed+${kind}`,
              [{ ...base, type: 'task.unblocked', payload: { resumed: true } }, ...events],
              [holder, ...actors],
            )
          : write(kind, events, actors)
      /** 同一个角色换了会话接着做（add-bot-connect D11）；自己报了卡住的，同批先记恢复。 */
      const reclaim = (label: string) => {
        if (!claim) return
        const role = claim.claimant.slice('role:'.length)
        const cred = claim.credential
        const human = cred && 'role_id' in cred ? cred.kind === 'human' : chance(0.5)
        writeHeld(
          label,
          [
            {
              ...base,
              type: 'task.reclaimed',
              payload: {
                from_claim_id: claim.claim_id,
                claim_id: claimIdOf(++claimCounter),
                claimant: claim.claimant,
                credential: (human ? humanCred : automatedCred)(role, ++credCounter),
                due_at: dueSoon(),
              },
            },
          ],
          [claim.claimant],
        )
      }
      const byRole = claim?.claimant.startsWith('role:') === true
      const reason = blockedBy.get(t.id)
      // 到了截止时间就只能先记到期（走 `expire`）；卡住的同批先恢复，截止会顺延。
      const due =
        claim?.due_at != null &&
        // 卡住之前就过了截止的，恢复后也还是过了。
        (claim.paused_at === null ? now.peek() + 5000 : Date.parse(claim.paused_at)) >=
          Date.parse(claim.due_at)
      const round = s === 'running' ? store.taskRound(t.id) : null
      if (round) {
        // 等它来取：到时限提醒一次，之后（或之前）来取走，或用旧编号接着报（走下面的分支）。
        if (chance(0.3) && store.awaitPickupCandidates().includes(t.id)) {
          now.advance(3 * 60_000)
          write('task.pickup_overdue(await)', [
            {
              ...base,
              type: 'task.pickup_overdue',
              payload: { queued_seq: round.seq, role: holder.slice(5), claim_id: claim?.claim_id },
            },
          ])
          continue
        }
        if (chance(0.4)) {
          reclaim('task.reclaimed(await)')
          continue
        }
        // 接着往下走，报上什么就是用旧编号续报；算清楚是回答之后还是退回、转给之后。
        if (round.type === 'task.unblocked') hit(`await.answered(${reason})`)
        else hit(`await.${round.type}`)
      } else if (
        byRole &&
        !due &&
        ((resuming && reason === 'other') || s === 'running') &&
        chance(0.2)
      ) {
        reclaim('task.reclaimed')
        continue
      }
      switch (resuming ? 'running' : s) {
        case 'queued': {
          if (chance(0.1)) {
            cancel()
            break
          }
          if (chance(0.15)) {
            handoff('reassign')
            break
          }
          // 没人来领（add-bot-access D13）：最近一次入队带计划、本轮还没记过时，推进到期限后经
          // 写事务入口重读并写入。
          if (chance(0.4)) {
            const overdue = store.withTaskSnapshot<boolean | 'later'>(t.id, (snap, tx) => {
              const queued = snap.last_queued
              const plan = queued?.payload.wake_plan
              if (!queued || !plan || snap.pickup_overdue_seq !== null) return ok(false)
              const due = Date.parse(queued.ts) + plan.pickup_minutes * 60_000
              // 期限按事务内时间判断；还没到时推进时钟后重读一次。
              if (snap.now < due) return ok('later' as const)
              tx.append(
                [
                  {
                    ...base,
                    type: 'task.pickup_overdue',
                    payload: { queued_seq: queued.seq, role: plan.role },
                  },
                ],
                { actor: 'hub' },
              )
              return ok(true)
            })
            if (!overdue.ok) {
              throw new Error(`seed ${seed}：没人来领被拒绝：${overdue.error.message}`)
            }
            if (overdue.data === 'later') {
              now.advance(3 * 60_000)
              const again = store.withTaskSnapshot(t.id, (snap, tx) => {
                const queued = snap.last_queued
                const plan = queued?.payload.wake_plan
                if (!queued || !plan) return ok(false)
                tx.append(
                  [
                    {
                      ...base,
                      type: 'task.pickup_overdue',
                      payload: { queued_seq: queued.seq, role: plan.role },
                    },
                  ],
                  { actor: 'hub' },
                )
                return ok(true)
              })
              if (!again.ok) {
                throw new Error(`seed ${seed}：没人来领被拒绝：${again.error.message}`)
              }
            }
            if (overdue.data !== false) {
              hit('task.pickup_overdue')
              break
            }
          }
          // 本人领取，或某个角色用自己的凭据领取（带截止时间）。
          const role = t.place || chance(0.5) ? pick(ROLES) : null
          const kind = chance(0.5) ? 'human' : 'automated'
          write(
            role ? 'task.claimed(role)' : 'task.claimed',
            [
              {
                ...base,
                type: 'task.claimed',
                payload: {
                  claim_id: claimIdOf(++claimCounter),
                  claimant: role ? `role:${role}` : 'user',
                  credential: role
                    ? kind === 'human'
                      ? humanCred(role, ++credCounter)
                      : automatedCred(role, ++credCounter)
                    : { kind: 'user' },
                  due_at: role ? dueSoon() : null,
                },
              },
            ],
            role ? `role:${role}` : 'user',
          )
          break
        }
        case 'running': {
          const op = pick(
            resuming
              ? (['submit', 'question', 'stuck', 'failed'] as const)
              : ([
                  'submit',
                  'submit',
                  'question',
                  'stuck',
                  'failed',
                  'cancelled',
                  'handoff',
                  'expire',
                ] as const),
          )
          if (op === 'expire' && claim?.due_at && claim.paused_at === null) {
            // 时钟走过截止时间后由中枢写到期。
            const wait = Date.parse(claim.due_at) - now.peek()
            if (wait > 0) now.advance(wait)
            write('task.claim_expired', [
              {
                ...base,
                type: 'task.claim_expired',
                payload: { claim_id: claim.claim_id, due_at: claim.due_at },
              },
            ])
          } else if (op === 'handoff') anyHandoff()
          else if (op === 'submit' && claim) {
            const n = ++submissionCounter
            const sid = submissionIdOf(n)
            const roleId = claim.claimant.startsWith('role:')
              ? claim.claimant.slice('role:'.length)
              : null
            // 角色用自己的凭据交：有领取凭据时类别相同（可以换一份），空凭据领取任选类别。
            const kind =
              claim.credential && 'role_id' in claim.credential
                ? claim.credential.kind
                : chance(0.5)
                  ? 'human'
                  : 'automated'
            const credential = roleId
              ? chance(0.6) && claim.credential && 'role_id' in claim.credential
                ? claim.credential
                : kind === 'human'
                  ? humanCred(roleId, ++credCounter)
                  : automatedCred(roleId, ++credCounter)
              : { kind: 'user' as const }
            const onBehalfOf = roleId && kind === 'human' ? 'user' : null
            writeHeld(
              `task.submitted+checked${t.plain ? '+auto_accepted' : ''}${roleId ? '(role)' : ''}`,
              [
                {
                  ...base,
                  type: 'task.submitted',
                  payload: {
                    submission_id: sid,
                    claim_id: claim.claim_id,
                    credential,
                    on_behalf_of: onBehalfOf,
                    submit_key: `k:${n.toString(16).padStart(64, '0')}`,
                    digest: SHA,
                    summary: `结论 ${step}`,
                    fields: chance(0.5)
                      ? [{ name: 'output', type: 'text', text: `产出 ${step}` }]
                      : [
                          { name: 'output', type: 'text', text: `产出 ${step}` },
                          {
                            name: 'evidence',
                            type: 'evidence',
                            refs: [{ kind: 'commit', ref: 'abcdef1' }],
                          },
                        ],
                    deliverable_version: (t.plain ? pinnedPlain : pinnedGeneral).version,
                  },
                },
                {
                  ...base,
                  type: 'task.checked',
                  payload: {
                    submission_id: sid,
                    results: t.plain ? generalChecks.slice(0, 1) : generalChecks,
                  },
                },
                ...(t.plain
                  ? [
                      {
                        ...base,
                        type: 'task.auto_accepted' as const,
                        payload: { submission_id: sid },
                      },
                    ]
                  : []),
              ],
              t.plain ? [holder, 'hub', 'hub'] : [holder, 'hub'],
            )
          } else if (op === 'question' || op === 'stuck') {
            const next = op === 'question' ? 'question' : 'other'
            blockedBy.set(t.id, next)
            writeHeld(
              `task.blocked(${next})`,
              [
                {
                  ...base,
                  type: 'task.blocked',
                  payload: {
                    ...(next === 'question'
                      ? {
                          reason: 'question',
                          message: '选哪个',
                          question: {
                            text: '选哪个',
                            options: [
                              { label: '甲', description: '先做甲' },
                              { label: '乙', description: '先做乙' },
                            ],
                            recommended: '甲',
                          },
                        }
                      : { reason: 'other', message: '缺东西', missing: '数据', tried: '找过' }),
                    basis: 'reported',
                    ...reportKey(),
                  },
                },
              ],
              [holder],
            )
          } else if (op === 'failed')
            writeHeld(
              'task.failed(delivery)',
              [{ ...base, type: 'task.failed', payload: { message: '做不了', ...reportKey() } }],
              [holder],
            )
          else cancel()
          break
        }
        case 'verifying': {
          if (!pending) break
          const op = pick(['accepted', 'returned', 'cancelled', 'handoff'] as const)
          if (op === 'accepted')
            write(
              'task.accepted',
              [
                {
                  ...base,
                  type: 'task.accepted',
                  payload: {
                    submission_id: pending.submission_id,
                    // 本人确认 = 提交人或代交对象就是签收人（D12）。
                    self_confirmed:
                      pending.submitted_by === 'user' || pending.on_behalf_of === 'user',
                    ...(chance(0.5) ? { note: '可以' } : {}),
                  },
                },
              ],
              'user',
            )
          else if (op === 'returned')
            write(
              'task.returned',
              [
                {
                  ...base,
                  type: 'task.returned',
                  payload: {
                    submission_id: pending.submission_id,
                    reason: '再补一点',
                    ...awaitPickup(holder),
                  },
                },
              ],
              'user',
            )
          else if (op === 'handoff') anyHandoff()
          else cancel()
          break
        }
        case 'blocked': {
          if (chance(0.2)) {
            cancel()
            break
          }
          // 领取到期卡住的任务只能换手或取消（D10）。
          if (task?.blocked?.reason === 'claim_expired' || chance(0.2)) {
            anyHandoff()
            break
          }
          const replyId = `r-d${seed}-${++deliveryReplyCounter}`
          write(
            `task.replied+unblocked(${blockedBy.get(t.id)})`,
            [
              {
                ...base,
                type: 'task.replied',
                payload: { reply_id: replyId, kind: 'text', text: '这样做' },
              },
              {
                ...base,
                type: 'task.unblocked',
                payload: { reply_id: replyId, ...awaitPickup(holder) },
              },
            ],
            'user',
          )
          break
        }
        case 'failed': {
          const wake = t.assignee !== undefined && chance(0.6) ? wakePlan(t.assignee) : undefined
          write(
            wake ? 'task.requeued(delivery+wake_plan)' : 'task.requeued(delivery)',
            [
              {
                ...base,
                type: 'task.requeued',
                payload: { reason: 'manual', ...(wake ? { wake_plan: wake } : {}) },
              },
            ],
            'user',
          )
          break
        }
        default: {
          // 退回自动完成的任务（add-auto-accept D4）：重新排队，指给交这一版的角色或不指给任何人。
          const last = store.taskSubmissions(t.id).at(-1)
          if (s === 'done' && last?.state === 'auto_accepted' && chance(0.6)) {
            const by = last.submitted_by.startsWith('role:')
              ? last.submitted_by.slice('role:'.length)
              : null
            const assignee = by !== null && chance(0.7) ? by : null
            const wake = assignee !== null && chance(0.6) ? wakePlan(assignee) : undefined
            write(
              `task.requeued(owner_return${assignee === null ? '' : '+assignee'})`,
              [
                {
                  ...base,
                  type: 'task.requeued',
                  payload: {
                    reason: 'owner_return',
                    submission_id: last.submission_id,
                    return_reason: '不对，重做',
                    assignee,
                    ...(wake ? { wake_plan: wake } : {}),
                  },
                },
              ],
              'user',
            )
            if (assignee === null) delete t.assignee
            else t.assignee = assignee
            break
          }
          // 负样本：已结束的任务不能再领取。
          const before = store.seq()
          const r = store.append(
            {
              ...base,
              type: 'task.claimed',
              payload: {
                claim_id: claimIdOf(++claimCounter),
                claimant: 'user',
                credential: { kind: 'user' },
                due_at: null,
              },
            },
            { actor: 'user' },
          )
          expect(r.ok ? null : r.error.code).toBe('invalid_transition')
          expect(store.seq()).toBe(before)
          hit('delivery.rejected')
        }
      }
    }

    checkRuns()
    const facts = () => runs.map((r) => store.flowFacts(r.id))
    const factsBefore = facts()
    const incremental = store.snapshot()
    // 名额和待办次序（add-bot-connect D13）从投影和事件算出，重建前后也要一样。
    const queue = createDeliveryQueue({
      ledger: store,
      home: '/nonexistent',
      principal: (id) => ({
        id,
        name: id,
        kind: 'automated',
        owner: 'user',
        workspaces: [...WORKSPACES],
        can: [],
        reads_external: false,
        claim_minutes: 60,
      }),
    })
    // 每张任务对每个角色：列表和按编号的判定要一致，重建前后也一样（add-task-sharing-rules D4）。
    const sights = () =>
      [...ROLES, 'spare'].map((id) => {
        const who = { id, workspaces: [...WORKSPACES] }
        const listed = store.listTasks({ role: who, limit: -1 }).map((x) => x.id)
        const seen = tasks.filter((x) => {
          const found = store.roleTaskLookup(x.id)
          return found !== null && canSeeTask(who, found.task)
        })
        expect(listed.sort()).toEqual(seen.map((x) => x.id).sort())
        return listed
      })
    const sightsBefore = sights()
    const queues = () =>
      [...ROLES, TRIAL_ROLE].map((r) => [r, queue.slots(r), queue.waiting(r), queue.held(r)])
    const queuesBefore = queues()
    if (queuesBefore.some(([, , w]) => (w as unknown[]).length > 0)) hit('queue.waiting')
    if (queuesBefore.some(([, , , h]) => (h as unknown[]).length > 0)) hit('queue.held')
    if (incremental.claim_reports.length > 0) hit('claim_reports')
    const seq = store.seq()
    // 连续重建两次：每次只多一条 hub.rebuilt，两次的硬投影都等于原来增量维护的快照。
    for (let i = 1; i <= 2; i++) {
      expect(store.rebuild().ok).toBe(true)
      expect(store.seq()).toBe(seq + i)
      expect(store.snapshot()).toEqual(incremental)
      expect(facts()).toEqual(factsBefore)
      expect(queues()).toEqual(queuesBefore)
      expect(sights()).toEqual(sightsBefore)
    }
    return incremental.tasks.length
  } finally {
    store.close()
  }
}

describe('性质：增量投影 == 重建投影', () => {
  test(`${SEEDS} 组随机合法事件序列`, async () => {
    let totalTasks = 0
    for (let seed = 1; seed <= SEEDS; seed++)
      totalTasks += await runSeed(seed).catch((err: Error) => {
        // 断言失败也带上种子，照着能重放。
        throw err.message.startsWith('seed ')
          ? err
          : new Error(`seed ${seed}：${err.message}`, { cause: err })
      })
    expect(totalTasks).toBeGreaterThan(SEEDS)
    // 覆盖：每一类事件都要真的出现过
    const kinds = [
      'hub.started',
      'hub.resumed',
      'hub.backup_done',
      'hub.rebuilt',
      'inbox.item_created',
      'inbox.item_updated',
      'inbox.item_closed',
      'inbox.rejected',
      'task.created(delivery)',
      'task.claimed',
      'task.submitted+checked',
      'task.accepted',
      'task.returned',
      'task.blocked(question)',
      'task.blocked(other)',
      'task.replied+unblocked(question)',
      'task.replied+unblocked(other)',
      'resumed+task.submitted+checked',
      'resumed+task.submitted+checked(role)',
      'resumed+task.submitted+checked+auto_accepted',
      'resumed+task.blocked(question)',
      'resumed+task.blocked(other)',
      'resumed+task.failed(delivery)',
      'task.failed(delivery)',
      'task.requeued(delivery)',
      'task.cancelled(delivery)',
      'delivery.rejected',
      'task.claimed(role)',
      'task.submitted+checked(role)',
      'task.submitted+checked+auto_accepted',
      'task.submitted+checked+auto_accepted(role)',
      'task.requeued(owner_return)',
      'task.requeued(owner_return+assignee)',
      'task.claim_expired',
      'task.handed_off(takeover)',
      'task.handed_off(reassign)',
      'task.handed_off(release)',
      'task.created(delivery+wake_plan)',
      'task.requeued(delivery+wake_plan)',
      'task.handed_off(release+wake_plan)',
      'task.pickup_overdue',
      'task.handed_off(reassign+await)',
      'task.pickup_overdue(await)',
      'task.reclaimed',
      'task.reclaimed(await)',
      'resumed+task.reclaimed',
      'await.answered(question)',
      'await.answered(other)',
      'await.task.returned',
      'await.task.handed_off',
      'claim_reports',
      'queue.waiting',
      'queue.held',
      'trial.reclaimed',
      'trial.passed(reclaimed)',
      'trial.created',
      'trial.claimed',
      'trial.observed(allowed)',
      'trial.observed(denied)',
      'trial.submitted+checked',
      'trial.finished(main+decoy)',
      'trial.finished(main)',
      'trial.finished(decoy)',
      'trial.superseded',
      'trial.rejected',
      'observation.crossed(opened)',
      'observation.crossed(attached)',
      'observation.recovered',
      'suggestion.created',
      'suggestion.approved',
      'suggestion.rejected',
      'automation.fired',
      'report.daily',
      'task.created(self)',
      'task.created(self+claimed)',
      'task.created(entry)',
      'task.created(owner)',
      'task.created(relayed)',
      'task.created(flow)',
      'task.created(flow,cancelled 之后)',
      'task.created(flow,failed 之后)',
      'task.requeued(flow_rework)',
      'task.requeued(flow_backup)',
      'task.cancelled(flow)',
      'flow.rejected(轮次用过)',
      'flow.rejected(跳了一轮)',
      'flow.rejected(上一张没结束)',
      'flow.rejected(不是最新的一张)',
      'flow.rejected(重做轮次没变)',
      'flow.rejected(换成原来的)',
      'flow.rejected(上游不是真的)',
      'flow.rejected(上游退回了)',
      'flow.rejected(运行结束了)',
      'flow.rejected(本人退回)',
      'flow.rejected(普通重试)',
      'flow.rejected(放回待领)',
      'flow.started',
      'flow.paused',
      'flow.pause_cleared',
      'flow.decided',
      'flow.decided(同一批两条)',
      'flow.ended',
      'flow.ended(先取消)',
      'run.rejected(整批)',
      ...[
        '开跑不是使用者写的',
        '停下不是中枢写的',
        '决定不是使用者写的',
        '没有这次运行',
        '别的项目',
        '运行标识用过',
        '重发号用过',
        '看的不是最新一条',
        '没有这一步',
        '没有这个位置',
        '任务没有指派',
        '任务不是只读',
        '还有没结束的任务',
        '停因没记过',
        '停因记过了',
        '任务的步骤不在定义里',
        '任务的位置不在定义里',
        '任务的运行没开跑',
        '任务的运行结束了',
        '运行结束以后再写',
      ].map((name) => `run.rejected(${name})`),
    ]
    expect(kinds.filter((k) => (coverage.get(k) ?? 0) === 0)).toEqual([])
  }, 120_000)
})
