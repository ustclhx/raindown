// biome-ignore-all lint/suspicious/noThenProperty: 规则的 then 是 D9 定死的字段名（做什么），这里的对象不是 Promise
import { describe, expect, test } from 'bun:test'
import {
  type AutomationRule,
  automationRule,
  automationRules,
  conditionDigest,
  type DataCheck,
  dailyLimitKey,
  deliveryContract,
  goalExpandedMaxBytes,
  groupOf,
  impossibleConditionProblem,
  type JudgeInput,
  judge,
  PLACEHOLDER_ONLY_MESSAGE,
  RULE_CHECK_ONLY_MESSAGE,
  reviewContract,
  ruleIfText,
  sampleRowsOf,
  scheduleContract,
  subjectKey,
  subjectLabel,
  triageContract,
  type WindowSample,
} from '../src/index.ts'

/** 自动化规则模式与判定登记表（add-observations-and-triage 1A.4、1A.8 构造函数）。 */

const dataRule = (over: Record<string, unknown> = {}) => ({
  id: 'site-down',
  when: { on: 'data', source: 'site' },
  if: { check: 'consecutive_failures', n: 3 },
  then: { open: 'triage', goal: '看看 {source} 为什么连续失败' },
  ...over,
})
const messages = (raw: unknown) => {
  const r = automationRule.safeParse(raw)
  return r.success ? [] : r.error.issues.map((i) => i.message)
}

describe('规则模式（D9）', () => {
  test('三种合法组合，其他组合拒绝', () => {
    expect(automationRule.safeParse(dataRule()).success).toBe(true)
    expect(
      automationRule.safeParse({
        id: 'audit',
        when: { on: 'delivered' },
        if: { check: 'deliverable_is', names: ['general'] },
        then: { open: 'review', goal: '审查 {task} 的结果单' },
      }).success,
    ).toBe(true)
    expect(
      automationRule.safeParse({
        id: 'weekly',
        when: { on: 'schedule', workspace: 'ws/demo', weekly: { day: 'mon', at: '09:00' } },
        if: { check: 'always' },
        then: { open: 'task', goal: '每周整理' },
      }).success,
    ).toBe(true)
    expect(messages(dataRule({ if: { check: 'always' } }))[0]).toContain('只允许三种组合')
    expect(messages(dataRule({ then: { open: 'review', goal: 'x' } }))[0]).toContain(
      '只允许三种组合',
    )
  })

  test('有新的知识线索：只配定时，不带参数；写给人看的那句话不露判定名', () => {
    const rule = (over: Record<string, unknown> = {}) => ({
      id: 'tidy',
      when: { on: 'schedule', workspace: 'ws/demo', daily_at: '09:00' },
      if: { check: 'knowledge_signals' },
      then: { open: 'task', goal: '整理知识' },
      ...over,
    })
    expect(messages(rule())).toEqual([])
    expect(messages(rule({ if: { check: 'knowledge_signals', n: 3 } })).length).toBeGreaterThan(0)
    expect(messages(dataRule({ if: { check: 'knowledge_signals' } }))[0]).toContain(
      '只允许三种组合',
    )
    const delivered = { when: { on: 'delivered' }, then: { open: 'review', goal: '看 {task}' } }
    expect(messages(rule(delivered))[0]).toContain('只允许三种组合')
    const parsed = automationRule.parse(rule())
    expect(ruleIfText(parsed)).toContain('知识线索')
    expect(ruleIfText(parsed)).not.toContain('knowledge_signals')
    const contract = scheduleContract('tidy-bot', parsed as never, ['搜不到：「怎么退款」'])
    expect(contract.context).toEqual(['搜不到：「怎么退款」'])
  })

  test('写了一个表达式：条件只能从列出的几种里选（模式层）', () => {
    for (const bad of [
      'fail_count > 3',
      { check: 'expression', expr: 'value > 3' },
      { check: 'consecutive_failures', n: 3, expr: 'x' },
      { check: 'threshold', field: 'value * 2', op: 'gt', value: 1, n: 1 },
    ]) {
      const m = messages(dataRule({ if: bad }))
      expect(m.length).toBeGreaterThan(0)
    }
    expect(messages(dataRule({ if: 'fail_count > 3' }))).toEqual([RULE_CHECK_ONLY_MESSAGE])
    // spec 场景原样：check 写成一句表达式。
    expect(messages(dataRule({ if: { check: "status == 'fail' && n > 3" } }))).toEqual([
      RULE_CHECK_ONLY_MESSAGE,
    ])
    expect(messages(dataRule({ if: { check: 'expression', expr: 'value > 3' } }))).toEqual([
      RULE_CHECK_ONLY_MESSAGE,
    ])
    expect(RULE_CHECK_ONLY_MESSAGE).toContain('条件只能从列出的几种里选')
  })

  test('目标里写对象名：{subject} 被拒，只有分诊认 {source}、只有审查认 {task}', () => {
    const subject = messages(dataRule({ then: { open: 'triage', goal: '看看 {subject}' } }))
    expect(subject).toEqual([`${PLACEHOLDER_ONLY_MESSAGE}（分诊规则只认 {source}）`])
    expect(messages(dataRule({ then: { open: 'triage', goal: '看看 {task}' } }))).toHaveLength(1)
    const review = {
      id: 'audit',
      when: { on: 'delivered' },
      if: { check: 'deliverable_is', names: ['general'] },
    }
    expect(messages({ ...review, then: { open: 'review', goal: '审 {source}' } })).toEqual([
      `${PLACEHOLDER_ONLY_MESSAGE}（审查规则只认 {task}）`,
    ])
    const schedule = {
      id: 'weekly',
      when: { on: 'schedule', workspace: 'ws/demo', daily_at: '09:00' },
      if: { check: 'always' },
    }
    expect(messages({ ...schedule, then: { open: 'task', goal: '整理 {task}' } })).toEqual([
      `${PLACEHOLDER_ONLY_MESSAGE}（定时规则不认任何占位）`,
    ])
  })

  test('按最长展开检查 4000 字节', () => {
    // 1000 字节的目标最多展开到 4000 字节（占位都按 4 倍展开），恰好 4000 通过。
    const fullSource = '{source}'.repeat(125)
    expect(Buffer.byteLength(fullSource)).toBe(1000)
    expect(goalExpandedMaxBytes(fullSource)).toBe(4000)
    expect(messages(dataRule({ then: { open: 'triage', goal: fullSource } }))).toEqual([])
    const fullTask = `${'{task}'.repeat(166)}abcd`
    expect(goalExpandedMaxBytes(fullTask)).toBe(166 * 24 + 4)
    // 超过 1000 字节的目标先被目标上限拦下。
    expect(messages(dataRule({ then: { open: 'triage', goal: `${fullSource}x` } }))).toContain(
      '目标要 1–1000 字节',
    )
  })

  test('定时恰好写一种：every_minutes、daily_at、weekly', () => {
    const at = (when: Record<string, unknown>) =>
      automationRule.safeParse({
        id: 'weekly',
        when: { on: 'schedule', workspace: 'ws/demo', ...when },
        if: { check: 'always' },
        then: { open: 'task', goal: '整理' },
      }).success
    expect(at({ every_minutes: 60 })).toBe(true)
    expect(at({ every_minutes: 30 })).toBe(false)
    expect(at({})).toBe(false)
    expect(at({ every_minutes: 60, daily_at: '09:00' })).toBe(false)
  })

  test('最多 8 条、标识不重复', () => {
    const rule = automationRule.parse(dataRule())
    expect(automationRules.safeParse([rule, rule]).success).toBe(false)
    const nine = Array.from({ length: 9 }, (_, i) => ({ ...rule, id: `r-${i}` }))
    expect(automationRules.safeParse(nine).success).toBe(false)
  })

  test('不可能凑齐的条件', () => {
    const rule = automationRule.parse(dataRule({ if: { check: 'consecutive_failures', n: 100 } }))
    expect(
      impossibleConditionProblem(rule, {
        retention_days: 2,
        max_samples: 576,
        probe: { every_minutes: 60 },
      }),
    ).toBe('100 次 × 60 分钟超过保留的 2 天，这个条件永远凑不齐')
    expect(
      impossibleConditionProblem(rule, {
        retention_days: 90,
        max_samples: 576,
        probe: { every_minutes: 5 },
      }),
    ).toBeNull()
    expect(impossibleConditionProblem(rule, { retention_days: 2, max_samples: 100 })).toBeNull()
  })
})

// ---------- 判定 ----------

const LIB = '0123456789abcdef'
const SRC = { id: 'site', workspace: 'ws/demo', origin: 'internal' as const }
const T0 = Date.parse('2026-12-21T08:00:00.000Z')
const MIN = 60_000
let row = 0
const sample = (
  min: number,
  status: WindowSample['status'],
  extra: Partial<WindowSample> = {},
): WindowSample => {
  row += 1
  return {
    lib: LIB,
    row,
    received_at: T0 + min * MIN,
    observed_at: T0 + min * MIN,
    writer: 'hub',
    source: SRC.id,
    workspace: SRC.workspace,
    origin: SRC.origin,
    subject_key: subjectKey('home'),
    status,
    value: null,
    fields: null,
    ...extra,
  }
}
const failures = (n: number): DataCheck => ({ check: 'consecutive_failures', n })
const input = (
  check: DataCheck,
  samples: WindowSample[],
  over: Partial<JudgeInput> = {},
): JudgeInput => ({
  check,
  source: SRC,
  subject_key: subjectKey('home'),
  state: 'normal',
  bound: null,
  bound_observed_at: null,
  interval_ms: 5 * MIN,
  samples,
  ...over,
})
const verdict = (i: JudgeInput) => judge(i).verdict

describe('判定（D9、D10）：先截断、再去缺字段、最后取 n', () => {
  test('n=3 连续失败越线；已越线收到一条 ok 为 hold；凑够 3 条 ok 才恢复', () => {
    const f = [sample(0, 'fail'), sample(5, 'fail'), sample(10, 'fail')]
    const crossed = judge(input(failures(3), f))
    expect(crossed.verdict).toBe('crossed')
    const bound = crossed.bound ?? null
    const after = [...f, sample(15, 'ok')]
    expect(
      verdict(
        input(failures(3), after, {
          state: 'crossed',
          bound,
          bound_observed_at: crossed.observed_at ?? null,
        }),
      ),
    ).toBe('hold')
    const more = [...after, sample(20, 'ok'), sample(25, 'ok')]
    expect(
      verdict(
        input(failures(3), more, {
          state: 'crossed',
          bound,
          bound_observed_at: crossed.observed_at ?? null,
        }),
      ),
    ).toBe('recovered')
  })

  test('反例一：n=2，fail、unknown、fail 应保持（先丢无效状态会误越线）', () => {
    const s = [sample(0, 'fail'), sample(5, 'unknown'), sample(10, 'fail')]
    expect(verdict(input(failures(2), s))).toBe('hold')
    expect(judge(input(failures(2), s)).used.map((x) => x.status)).toEqual(['fail'])
  })

  test('反例二：n=2，fail、缺 status 的文本、fail 在无缺口时应越线（先取 n 会漏开）', () => {
    const s = [sample(0, 'fail'), sample(5, null, { writer: 'key' }), sample(10, 'fail')]
    expect(verdict(input(failures(2), s))).toBe('crossed')
  })

  test('时间缺口处截断：相邻超过 2.5 倍间隔', () => {
    const s = [sample(0, 'fail'), sample(13, 'fail'), sample(15, 'fail')]
    // 0 → 13 分钟相隔 13 > 12.5，截断后只剩两条。
    expect(verdict(input(failures(3), s))).toBe('hold')
    const tight = [sample(0, 'fail'), sample(12.5, 'fail'), sample(15, 'fail')]
    expect(verdict(input(failures(3), tight))).toBe('crossed')
  })

  test('带耗时的 unknown 不能触发 threshold', () => {
    const slow: DataCheck = { check: 'threshold', field: 'value', op: 'gt', value: 1000, n: 1 }
    expect(verdict(input(slow, [sample(0, 'unknown', { value: 10_000 })]))).toBe('hold')
    expect(verdict(input(slow, [sample(0, 'ok', { value: 10_000 })]))).toBe('crossed')
    const byField: DataCheck = { check: 'threshold', field: 'fields.ms', op: 'gte', value: 5, n: 2 }
    expect(
      verdict(
        input(byField, [
          sample(0, null, { fields: { ms: 5 } }),
          sample(1, null, { fields: { ms: 'x' } }),
          sample(2, null, { fields: { ms: 9 } }),
        ]),
      ),
    ).toBe('crossed')
  })

  test('边界：库标识不同的边界视为没有；同库只看边界之后的；迟到（观测早于上次翻转）不参与', () => {
    const f = [sample(0, 'fail'), sample(5, 'fail'), sample(10, 'fail')]
    const otherLib = { received_at: T0 + 20 * MIN, lib: 'ffffffffffffffff', row: 999 }
    expect(verdict(input(failures(3), f, { bound: otherLib }))).toBe('crossed')
    const sameLib = { received_at: T0 + 5 * MIN, lib: LIB, row: (f[1] as WindowSample).row }
    expect(verdict(input(failures(3), f, { bound: sameLib }))).toBe('hold')
    const late = [sample(20, 'fail', { observed_at: T0 }), sample(25, 'fail'), sample(30, 'fail')]
    expect(verdict(input(failures(3), late, { bound_observed_at: T0 + 15 * MIN }))).toBe('hold')
  })

  test('窗口：别的对象、别的数据源快照、不能触发的写入者（角色）都不算', () => {
    const f = (extra: Partial<WindowSample>) => [
      sample(0, 'fail', extra),
      sample(5, 'fail'),
      sample(10, 'fail'),
    ]
    expect(verdict(input(failures(3), f({ subject_key: subjectKey('other') })))).toBe('hold')
    expect(verdict(input(failures(3), f({ workspace: 'ws/other' })))).toBe('hold')
    expect(verdict(input(failures(3), f({ origin: 'external' })))).toBe('hold')
    expect(verdict(input(failures(3), f({ writer: 'role' })))).toBe('hold')
    expect(verdict(input(failures(3), f({ writer: 'user' })))).toBe('crossed')
    // 写了对象名的规则只看那一个对象。
    expect(verdict(input({ check: 'consecutive_failures', n: 3, subject: 'other' }, f({})))).toBe(
      'hold',
    )
  })

  test('事件里的采样引用：最近至多 10 行与实际总数', () => {
    const many = Array.from({ length: 12 }, (_, i) => sample(i, 'fail'))
    const r = judge(input(failures(12), many))
    expect(r.verdict).toBe('crossed')
    const refs = sampleRowsOf(r.used)
    expect(refs.rows).toHaveLength(10)
    expect(refs.total).toBe(12)
    expect(refs.rows.at(-1)).toBe((many.at(-1) as WindowSample).row)
  })
})

describe('摘要与键', () => {
  const rule = automationRule.parse(dataRule()) as AutomationRule & { when: { on: 'data' } }

  test('条件摘要随条件、数据源快照变；对象摘要 12 位', () => {
    const a = conditionDigest(rule, SRC)
    expect(a).toMatch(/^[0-9a-f]{16}$/)
    expect(conditionDigest(rule, { ...SRC, workspace: 'ws/other' })).not.toBe(a)
    expect(conditionDigest({ ...rule, if: { check: 'consecutive_failures', n: 4 } }, SRC)).not.toBe(
      a,
    )
    expect(subjectKey('home')).toMatch(/^[0-9a-f]{12}$/)
    expect(subjectKey(undefined)).not.toBe(subjectKey('home'))
  })

  test('分组键：定时含项目、审查含提交编号；每日上限键按日期', () => {
    const sched = automationRule.parse({
      id: 'weekly',
      when: { on: 'schedule', workspace: 'ws/demo', daily_at: '09:00' },
      if: { check: 'always' },
      then: { open: 'task', goal: '整理' },
    })
    expect(groupOf('bot', sched, {})).toBe('task:bot:weekly:ws/demo')
    const review = automationRule.parse({
      id: 'audit',
      when: { on: 'delivered' },
      if: { check: 'deliverable_is', names: ['general'] },
      then: { open: 'review', goal: '审 {task}' },
    })
    expect(
      groupOf('bot', review, { review: { task: 't-1', submission_id: 's-0123456789abcdef' } }),
    ).toBe('review:bot:audit:t-1:s-0123456789abcdef')
    expect(groupOf('bot', rule, { source: SRC })).toBe(
      `triage:bot:site-down:${conditionDigest(rule, SRC)}`,
    )
    expect(dailyLimitKey('bot', 'site-down', '2026-12-21')).toBe('bot:site-down:2026-12-21')
  })
})

describe('合同形状构造函数（D14）', () => {
  test('分诊、审查、定时：目标填好占位、负责人本人、指给主人、项目与上下文按 D9', () => {
    const triage = triageContract('triage-bot', automationRule.parse(dataRule()) as never, {
      id: 'site',
      workspace: 'ws/demo',
    })
    expect(triage).toEqual({
      kind: 'delivery',
      goal: '看看 site 为什么连续失败',
      workspace: 'ws/demo',
      owner: 'user',
      deliverable: 'triage',
      assignee: 'triage-bot',
      context: ['source:site'],
    })
    const review = reviewContract(
      'reviewer',
      automationRule.parse({
        id: 'audit',
        when: { on: 'delivered' },
        if: { check: 'deliverable_is', names: ['general'] },
        then: { open: 'review', goal: '审 {task}' },
      }) as never,
      { task: 't-20261221-080000-abc123', workspace: 'ws/other' },
    )
    expect(review.goal).toBe('审 t-20261221-080000-abc123')
    expect(review.context).toEqual(['task:t-20261221-080000-abc123'])
    expect(review.deliverable).toBe('review')
    expect(review.workspace).toBe('ws/other')
    const sched = scheduleContract(
      'weekly-bot',
      automationRule.parse({
        id: 'weekly',
        when: { on: 'schedule', workspace: 'ws/demo', daily_at: '09:00' },
        if: { check: 'always' },
        then: { open: 'task', goal: '每天整理', deliverable: 'general' },
      }) as never,
    )
    expect(sched.context).toEqual([])
    expect(sched.deliverable).toBe('general')
    for (const c of [triage, review, sched])
      expect(deliveryContract.safeParse(c).success).toBe(true)
  })
})

test('对象给人看的写法：没写对象名的是整个数据源，不写成"某个对象"', () => {
  expect(subjectLabel(subjectKey(undefined))).toBe('整个数据源')
  expect(subjectLabel(subjectKey('home'))).toBe(`某个对象（${subjectKey('home').slice(0, 6)}）`)
})
