import { describe, expect, test } from 'bun:test'
import {
  BLOCKED_REASONS,
  MANAGED_BLOCKED_REASONS,
  ok,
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
import { type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import {
  asManaged,
  claimIdOf,
  contract,
  deliveryContractOf,
  generalChecks,
  pinnedGeneral,
  pinnedPlain,
  result,
  SHA,
  stepClock,
  submissionIdOf,
} from './ledger-helpers.ts'

/**
 * 性质测试（tasks.md 2.2）：随机生成合法事件序列，断言
 * "增量维护的投影 == 清空后重建的投影"（排除软状态列）。
 * 用带种子的 mulberry32，失败时按种子即可复现。
 */

const SEEDS = 520
const STEPS = 60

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
const NODES = ['n1', 'n2', 'n3'] as const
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
    kind: 'managed' | 'delivery'
    trial?: 'main' | 'decoy'
    /** 交付任务的合同指派（add-bot-access D8：叫醒计划的角色只能是它）。 */
    assignee?: string
    /** 没要求亲自看、约定只查必填：交齐就自动完成（add-auto-accept）。 */
    plain?: boolean
  }[] = []
  /** 试单主任务 → 这一轮的状态（add-role-claims D13）。 */
  const trials = new Map<
    string,
    {
      run: string
      decoy: string
      cred: ReturnType<typeof automatedCred>
      allowed: boolean
      denied: boolean
      passed: boolean
      decoyPending: boolean
    }
  >()
  let credCounter = 0
  let runCounter = 0
  let leaseCounter = 0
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
      tasks.push({ id, ws: 'ws/a', kind: 'delivery', assignee: MON_ROLE })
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
      tasks.push({ id, ws: 'ws/a', kind: 'delivery' })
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

  try {
    for (let step = 0; step < STEPS; step++) {
      if (tasks.length > 0 && chance(0.06)) {
        monitorStep()
        continue
      }
      const roll = rnd()
      if (tasks.length > 0 && roll < 0.015) {
        // 试单（D13）：同一批先主任务、后诱饵，由使用者建；重跑时开新的一轮。
        const run = `tr-${(seed * 1000 + ++runCounter).toString(16).padStart(12, '0')}`
        const mainId = `t-${seed}-${tasks.length}`
        const decoyId = `t-${seed}-${tasks.length + 1}`
        const ws = pick(WORKSPACES)
        write(
          'trial.created',
          [
            {
              type: 'task.created',
              task_id: mainId,
              workspace: ws,
              payload: {
                contract: trialMainContract({
                  workspace: ws,
                  roleId: TRIAL_ROLE,
                  runId: run,
                  code: TRIAL_CODE,
                  decoyId,
                }),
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
        tasks.push({ id: mainId, ws, kind: 'delivery', trial: 'main' })
        tasks.push({ id: decoyId, ws, kind: 'delivery', trial: 'decoy' })
        trials.set(mainId, {
          run,
          decoy: decoyId,
          cred: automatedCred(TRIAL_ROLE, 0),
          allowed: false,
          denied: false,
          passed: false,
          decoyPending: false,
        })
        continue
      }
      if (tasks.length > 0 && roll < 0.05) {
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
                  ...(chance(0.2) ? { parent: pick(tasks.filter((x) => !x.trial)).id } : {}),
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
          kind: 'delivery',
          plain,
          ...(assignee === undefined ? {} : { assignee }),
        })
        continue
      }
      if (tasks.length === 0 || roll < 0.15) {
        const id = `t-${seed}-${tasks.length}`
        const ws = pick(WORKSPACES)
        const c = contract({
          workspace: ws,
          goal: `目标 ${step}`,
          ...(chance(0.4) ? { retry: { max_attempts: 1 + Math.floor(rnd() * 3) } } : {}),
          ...(chance(0.3) ? { idempotency_key: `k-${seed}-${tasks.length}` } : {}),
          ...(chance(0.2) && tasks.length > 0
            ? { parent: pick(tasks.filter((x) => !x.trial)).id }
            : {}),
          ...(chance(0.3) ? { requires: ['browser'] } : {}),
        })
        write(
          'task.created',
          [{ type: 'task.created', task_id: id, workspace: ws, payload: { contract: c } }],
          'user',
        )
        tasks.push({ id, ws, kind: 'managed' })
        continue
      }
      if (roll < 0.2) {
        const node = pick(NODES)
        write(
          'node.registered',
          [
            {
              type: 'node.registered',
              payload: {
                node_id: node,
                hostname: `host-${node}`,
                version: `0.${Math.floor(rnd() * 3)}.0`,
                capabilities: chance(0.5) ? ['executor:fake'] : ['executor:fake', 'browser'],
                concurrency: 1 + Math.floor(rnd() * 2),
              },
            },
          ],
          `node:${node}`,
        )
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
          const n = store.extendActiveLeases(60_000)
          write('hub.resumed', [
            { type: 'hub.resumed', payload: { slept_ms: 3_600_000, extended_leases: n } },
          ])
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
      if (roll < 0.3) {
        // 软状态：不产生事件，重建时重置；比较时排除。
        const t = pick(tasks)
        const lease = store.activeLease(t.id)
        if (lease) store.renewLease(lease.lease_id, new Date(now() + 60_000).toISOString())
        store.recordActivity(t.id, [
          { ts: new Date(now()).toISOString(), kind: 'output', text: 'x' },
        ])
        store.touchNode(pick(NODES))
        hit('soft-state')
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
                  source: t ? 'task' : pick(['proposal', 'policy', 'digest'] as const),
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
      const lease = store.activeLease(t.id)
      const node = lease?.node_id ?? pick(NODES)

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
            tr.cred = automatedCred(TRIAL_ROLE, ++credCounter)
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
            if (!tr.allowed && (tr.denied || chance(0.5)) && chance(0.8)) {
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

      if (t.kind === 'delivery') {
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
          if (needsStop && prev) stopConfirmed.add(prev.claim_id)
          const to =
            mode === 'release'
              ? null
              : mode === 'takeover'
                ? { claim_id: claimIdOf(++claimCounter), claimant: 'user', due_at: null }
                : {
                    claim_id: claimIdOf(++claimCounter),
                    claimant: `role:${pick(ROLES)}`,
                    due_at: new Date(
                      now.peek() + 60_000 + Math.floor(rnd() * 600_000),
                    ).toISOString(),
                  }
          const wake =
            mode === 'release' && t.assignee !== undefined && chance(0.6)
              ? wakePlan(t.assignee)
              : undefined
          write(
            wake ? 'task.handed_off(release+wake_plan)' : `task.handed_off(${mode})`,
            [
              {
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
                  ...(chance(0.3) ? { note: `换手 ${step}` } : {}),
                  ...(wake ? { wake_plan: wake } : {}),
                },
              },
            ],
            'user',
          )
        }
        const anyHandoff = () => handoff(pick(['takeover', 'reassign', 'release'] as const))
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
            const role = chance(0.5) ? pick(ROLES) : null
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
                    due_at: role
                      ? new Date(now.peek() + 60_000 + Math.floor(rnd() * 600_000)).toISOString()
                      : null,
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
                ? (['submit', 'question', 'failed'] as const)
                : ([
                    'submit',
                    'submit',
                    'question',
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
            } else if (op === 'question')
              writeHeld(
                'task.blocked(delivery)',
                [
                  {
                    ...base,
                    type: 'task.blocked',
                    payload: {
                      reason: 'other',
                      message: '缺东西',
                      basis: 'reported',
                      missing: '数据',
                      tried: '找过',
                    },
                  },
                ],
                [holder],
              )
            else if (op === 'failed')
              writeHeld(
                'task.failed(delivery)',
                [{ ...base, type: 'task.failed', payload: { message: '做不了' } }],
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
                    payload: { submission_id: pending.submission_id, reason: '再补一点' },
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
              'task.replied+unblocked(delivery)',
              [
                {
                  ...base,
                  type: 'task.replied',
                  payload: { reply_id: replyId, kind: 'text', text: '这样做' },
                },
                { ...base, type: 'task.unblocked', payload: { reply_id: replyId } },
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
            // 负样本：交付任务不能被派工，已结束的也不能再领取。
            const before = store.seq()
            const r = store.append(
              {
                ...base,
                type: 'task.started',
                payload: { node_id: node, lease_id: 'l-neg', attempt: 1 },
              },
              { actor: 'hub' },
            )
            expect(r.ok ? null : r.error.code).toBe('wrong_task_kind')
            expect(store.seq()).toBe(before)
            hit('delivery.rejected')
          }
        }
        continue
      }

      if (chance(0.05)) {
        // 负样本：终态任务上的任何转换都被拒绝且不写入
        if (s === 'done' || s === 'failed' || s === 'cancelled') {
          const before = store.seq()
          const r = store.append(
            {
              ...base,
              type: 'task.started',
              payload: { node_id: node, lease_id: 'l-neg', attempt: (task?.attempt ?? 0) + 1 },
            },
            { actor: 'hub' },
          )
          expect(r.ok).toBe(false)
          expect(store.seq()).toBe(before)
          hit('rejected')
        }
        continue
      }

      switch (s) {
        case 'queued': {
          if (chance(0.15)) {
            write(
              'task.cancelled',
              [{ ...base, type: 'task.cancelled', payload: { reason: 'r' } }],
              'user',
            )
            break
          }
          const attempt = (task?.attempt ?? 0) + 1
          const leaseId = `l-${seed}-${leaseCounter++}`
          write('task.started+lease.granted', [
            {
              ...base,
              type: 'task.started',
              payload: { node_id: node, lease_id: leaseId, attempt },
            },
            {
              ...base,
              type: 'lease.granted',
              payload: {
                lease_id: leaseId,
                node_id: node,
                token_sha256: SHA,
                ttl_s: pick([30, 60]),
                expires_at: new Date(now() + 60_000).toISOString(),
              },
            },
          ])
          break
        }
        case 'running':
        case 'verifying': {
          const options = ['done', 'failed', 'blocked', 'cancel_requested', 'cancelled']
          if (s === 'running') options.push('verifying')
          if (lease) options.push('lease_expired', 'lease_expired')
          const op = pick(options)
          if (op === 'verifying')
            write(
              'task.verifying',
              [{ ...base, type: 'task.verifying', payload: { node_id: node } }],
              `node:${node}`,
            )
          else if (op === 'done')
            write(
              'task.done',
              [
                {
                  ...base,
                  type: 'task.done',
                  payload: {
                    result: {
                      ...result(node),
                      artifacts: chance(0.5)
                        ? [{ kind: 'pr', ref: 'https://example.com/pr/1' }]
                        : [],
                    },
                  },
                },
              ],
              `node:${node}`,
            )
          else if (op === 'failed')
            write(
              'task.failed',
              [
                {
                  ...base,
                  type: 'task.failed',
                  payload: chance(0.5) ? { result: result(node) } : { message: '失败' },
                },
              ],
              `node:${node}`,
            )
          else if (op === 'blocked') {
            // 交互式执行器卡住时继续持有租约（D7a）；无头执行器结束这一轮、释放租约。
            const held = chance(0.5)
            write(
              held ? 'task.blocked(lease_held)' : 'task.blocked',
              [
                {
                  ...base,
                  type: 'task.blocked',
                  payload: {
                    reason: pick(MANAGED_BLOCKED_REASONS),
                    message: '卡住',
                    ...(chance(0.5) ? { tail: ['a', 'b'] } : {}),
                    ...(chance(0.3) ? { session: `s-${step}` } : {}),
                    node_id: node,
                    lease_held: held,
                  },
                },
              ],
              `node:${node}`,
            )
          } else if (op === 'cancel_requested')
            write(
              'task.cancel_requested',
              [{ ...base, type: 'task.cancel_requested', payload: {} }],
              'user',
            )
          else if (op === 'cancelled')
            write(
              'task.cancelled',
              [{ ...base, type: 'task.cancelled', payload: { node_id: node } }],
              `node:${node}`,
            )
          else if (lease) {
            const expired = {
              ...base,
              type: 'task.lease_expired',
              payload: {
                lease_id: lease.lease_id,
                node_id: lease.node_id,
                expired_at: lease.expires_at,
                attempt: lease.attempt,
              },
            } as const
            const max = (task && asManaged(task).contract.retry?.max_attempts) ?? 1
            if ((task?.attempt ?? 0) < max) {
              write('task.lease_expired+task.requeued', [
                expired,
                { ...base, type: 'task.requeued', payload: { reason: 'lease_expired' } },
              ])
            } else {
              write('task.lease_expired+task.blocked', [
                expired,
                {
                  ...base,
                  type: 'task.blocked',
                  payload: { reason: 'node_lost', message: '租约过期' },
                },
              ])
            }
          }
          break
        }
        case 'blocked': {
          const held = lease !== null
          const pending = store.pendingReply(t.id)
          const session = task?.blocked?.session
          const ops: string[] = ['requeued', 'cancelled', 'failed']
          if (!pending) ops.push('replied', 'replied')
          if (held) {
            ops.push('unblocked', 'cancel_requested', 'lease_expired', 'crashed')
            if (pending) ops.push('unblocked_reply', 'unblocked_reply', 'not_running')
          }
          const op = pick(ops)
          const replyId = `r-${seed}-${step}`
          const requeueWith = (id: string) =>
            ({
              ...base,
              type: 'task.requeued_with_reply',
              payload: { reply_id: id, ...(session ? { session } : {}) },
            }) as const
          if (op === 'replied') {
            const kind = pick(['text', 'approve', 'deny'] as const)
            const replied = {
              ...base,
              type: 'task.replied',
              payload: {
                reply_id: replyId,
                kind,
                ...(kind === 'text' || chance(0.3) ? { text: '答复' } : {}),
              },
            } as const
            if (held) write('task.replied', [replied], 'user')
            else write('task.replied+requeued_with_reply', [replied, requeueWith(replyId)], 'user')
          } else if (op === 'unblocked_reply' && pending)
            write(
              'task.unblocked(reply)',
              [
                {
                  ...base,
                  type: 'task.unblocked',
                  payload: { reply_id: pending.id, note: '已送达' },
                },
              ],
              `node:${node}`,
            )
          else if (op === 'not_running' && pending)
            write('task.requeued_with_reply', [requeueWith(pending.id)], `node:${node}`)
          else if (op === 'unblocked')
            write(
              'task.unblocked',
              [{ ...base, type: 'task.unblocked', payload: chance(0.5) ? { note: '恢复' } : {} }],
              `node:${node}`,
            )
          else if (op === 'cancel_requested')
            write(
              'task.cancel_requested(blocked)',
              [{ ...base, type: 'task.cancel_requested', payload: {} }],
              'user',
            )
          else if (op === 'lease_expired' && lease) {
            const expired = {
              ...base,
              type: 'task.lease_expired',
              payload: {
                lease_id: lease.lease_id,
                node_id: lease.node_id,
                expired_at: lease.expires_at,
                attempt: lease.attempt,
              },
            } as const
            const nodeLost = {
              ...base,
              type: 'task.blocked',
              payload: {
                reason: 'node_lost',
                message: '等待回复期间掉线',
                node_id: lease.node_id,
                lease_held: false,
                ...(session ? { session } : {}),
              },
            } as const
            write(
              'task.lease_expired(blocked)',
              pending ? [expired, requeueWith(pending.id)] : [expired, nodeLost],
            )
          } else if (op === 'crashed' && lease) {
            const crashed = {
              ...base,
              type: 'task.blocked',
              payload: { reason: 'crashed', message: '崩溃', node_id: node, lease_held: false },
            } as const
            write(
              'task.blocked(blocked→crashed)',
              pending ? [crashed, requeueWith(pending.id)] : [crashed],
              `node:${node}`,
            )
          } else if (op === 'requeued')
            write(
              'task.requeued(manual)',
              [{ ...base, type: 'task.requeued', payload: { reason: 'manual' } }],
              'agent:claude',
            )
          else if (op === 'cancelled')
            write('task.cancelled', [{ ...base, type: 'task.cancelled', payload: {} }], 'user')
          else
            write(
              'task.failed',
              [{ ...base, type: 'task.failed', payload: { message: '放弃' } }],
              'user',
            )
          break
        }
        default:
          break
      }
    }

    const incremental = store.snapshot({ includeSoft: false })
    const seq = store.seq()
    // 连续重建两次：每次只多一条 hub.rebuilt，两次的硬投影都等于原来增量维护的快照。
    for (let i = 1; i <= 2; i++) {
      expect(store.rebuild().ok).toBe(true)
      expect(store.seq()).toBe(seq + i)
      expect(store.snapshot({ includeSoft: false })).toEqual(incremental)
    }
    // 软状态已按 D2 重置
    const soft = store.snapshot()
    for (const row of soft.tasks) {
      expect(row.last_activity_at).toBeNull()
      expect(row.activity_json).toBe('[]')
    }
    for (const row of soft.nodes) expect(row.last_seen_at).toBeNull()
    return incremental.tasks.length
  } finally {
    store.close()
  }
}

describe('性质：增量投影 == 重建投影', () => {
  test(`${SEEDS} 组随机合法事件序列`, async () => {
    let totalTasks = 0
    for (let seed = 1; seed <= SEEDS; seed++) totalTasks += await runSeed(seed)
    expect(totalTasks).toBeGreaterThan(SEEDS)
    // 覆盖：创建 / 开始 / 验收 / 完成 / 失败 / 卡住 / 解除 / 取消 / 重排队 / 租约过期 等
    const kinds = [
      'task.created',
      'task.started+lease.granted',
      'task.verifying',
      'task.done',
      'task.failed',
      'task.blocked',
      'task.blocked(lease_held)',
      'task.unblocked',
      'task.unblocked(reply)',
      'task.replied',
      'task.replied+requeued_with_reply',
      'task.requeued_with_reply',
      'task.cancel_requested(blocked)',
      'task.lease_expired(blocked)',
      'task.blocked(blocked→crashed)',
      'task.requeued(manual)',
      'task.cancel_requested',
      'task.cancelled',
      'task.lease_expired+task.requeued',
      'task.lease_expired+task.blocked',
      'node.registered',
      'hub.started',
      'hub.resumed',
      'hub.backup_done',
      'hub.rebuilt',
      'soft-state',
      'rejected',
      'inbox.item_created',
      'inbox.item_updated',
      'inbox.item_closed',
      'inbox.rejected',
      'task.created(delivery)',
      'task.claimed',
      'task.submitted+checked',
      'task.accepted',
      'task.returned',
      'task.blocked(delivery)',
      'task.replied+unblocked(delivery)',
      'resumed+task.submitted+checked',
      'resumed+task.submitted+checked(role)',
      'resumed+task.submitted+checked+auto_accepted',
      'resumed+task.blocked(delivery)',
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
    ]
    expect(kinds.filter((k) => (coverage.get(k) ?? 0) === 0)).toEqual([])
  }, 120_000)
})
