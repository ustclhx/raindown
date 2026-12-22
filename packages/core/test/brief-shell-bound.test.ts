import { describe, expect, test } from 'bun:test'
import {
  BRIEF_MAX_BYTES,
  type BriefTask,
  deliverableSpec,
  type LedgerEvent,
  ledgerEvent,
  type Principal,
  TASK_STATUSES,
  taskStageSchema,
  taskView,
} from '../src/index.ts'
import { NORMS_SECTION_MAX_BYTES, type NormPin } from '../src/kb/norms.ts'
import { packSkills, SKILLS_SECTION_MAX_BYTES, type SkillPin } from '../src/kb/skills.ts'
import { type TaskBrief, taskBriefSchema } from '../src/principals/brief.ts'
import {
  BRIEF_GOAL_RESERVE_BYTES,
  BRIEF_PINNED_ITEM_SQUEEZED_BYTES,
  type BriefShellInput,
  briefShell,
  layoutTaskBrief,
} from '../src/principals/brief-layout.ts'

/**
 * 壳的上界断言（add-reviewed-knowledge 第 4 节 4.2，design D10）。
 *
 * 测试包络：项目标识含前缀 253 字节、UTC 时间 24 字节、任务号 128、角色 24、领取号 18、来源 32、
 * 计数取最大安全整数，mine 为 false；四条置顶各 400 编码字节；留着经验空节与省略数、观察空节与观察条数省略数、
 * samples_omitted、data 空节，以及最长 more（含观察读法）。在这个最长骨架上加规范 3072、技能 512、目标 1000，
 * 整份不得超过 8192。项目和时间是测试包络，不是现有模式上限。字节数用 Buffer 另算。
 */

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')
const fieldCost = (key: string, value: unknown) => 1 + bytes(key) + 1 + bytes(value)
const MAX = Number.MAX_SAFE_INTEGER

const ROLE = 'r'.repeat(24)
const WORKSPACE = `ws/${'w'.repeat(250)}`
const TASK = 'T'.repeat(128)
const TIME = '2026-12-23T08:00:00.000Z'
const CLAIM = `c-${'0'.repeat(16)}`
const SOURCE = 's'.repeat(32)
const CRED = `tok_${'0'.repeat(12)}`

const longest = (...xs: string[]) => xs.reduce((a, b) => (bytes(b) > bytes(a) ? b : a))

/**
 * 三行记录：与包络里"有领取、mine 为 false"一致的最长写法——有领取时"谁处理"就是领取人（别的角色）；
 * "谁交的""谁签收"取现有写法里最长的那种（交的人可以是读这份说明的角色自己）。
 */
const RECORD = {
  handled_by: `角色 ${ROLE}`,
  submitted_by: longest(
    `凭据 ${CRED}，角色 ${ROLE}，代使用者交`,
    `凭据 ${CRED}，你（角色 ${ROLE}），代使用者交`,
    '已交的结果单都已作废',
    '还没有交结果',
  ),
  signed_by: longest(
    '使用者（还没签收）',
    '使用者（退回了这份结果单）',
    '使用者，本人确认（由 agent 代交）',
    '使用者（还没有结果单要签收）',
    '无需签收',
  ),
}

/** 一条置顶，正文按给定字符填到整项恰好 400 字节（填不满一个字时少一点）。 */
function pinnedItem(unit: string) {
  const base = { seq: MAX, at: TIME, by: `role:${ROLE}`, truncated: true }
  let text = ''
  while (bytes({ ...base, text: text + unit }) <= BRIEF_PINNED_ITEM_SQUEEZED_BYTES) text += unit
  const item = { seq: MAX, at: TIME, by: `role:${ROLE}`, text, truncated: true }
  expect(bytes(item) <= BRIEF_PINNED_ITEM_SQUEEZED_BYTES).toBe(true)
  expect(bytes(item) > BRIEF_PINNED_ITEM_SQUEEZED_BYTES - 6).toBe(true)
  return item
}

/** 规范整节：恰好 3072 字节，省略数取最大安全整数；正文含转义、多字节与组合字符。 */
function fullNorms(unit: string) {
  const item = (n: number, text: string) => ({
    id: `norms/${String(n).repeat(64)}`,
    version: MAX,
    effective_on: '2026-12-23',
    text,
    check: '由程序检查：必填项',
  })
  const section = (texts: string[]) => ({
    items: texts.map((t, i) => item(i + 1, t)),
    omitted: MAX,
  })
  let filler = ''
  while (fieldCost('norms', section([filler + unit, ''])) <= NORMS_SECTION_MAX_BYTES) filler += unit
  let tail = ''
  while (fieldCost('norms', section([filler, `${tail}x`])) <= NORMS_SECTION_MAX_BYTES) tail += 'x'
  const out = section([filler, tail])
  expect(fieldCost('norms', out)).toBe(NORMS_SECTION_MAX_BYTES)
  return out
}

/** 技能整节：三个最长名字、最大版本，描述填到整节恰好 512 字节。 */
function fullSkills() {
  const items = [0, 1, 2].map((i) => ({
    id: `skills/${String(i).repeat(64)}`,
    version: '9007199254740991',
    description: '',
  }))
  const section = { hint: packSkills([]).hint, items, omitted: 0 }
  let i = 0
  while (fieldCost('skills', section) < SKILLS_SECTION_MAX_BYTES) {
    const it = items[i % 3] as { description: string }
    it.description += 'd'
    i++
  }
  expect(fieldCost('skills', section)).toBe(SKILLS_SECTION_MAX_BYTES)
  return section
}

/** 编码后恰好 1000 字节的目标（含引号）。 */
function goalOf(unit: string): string {
  let goal = ''
  while (bytes(goal + unit) <= BRIEF_GOAL_RESERVE_BYTES) goal += unit
  while (bytes(goal) < BRIEF_GOAL_RESERVE_BYTES) goal += 'g'
  expect(bytes(goal)).toBe(BRIEF_GOAL_RESERVE_BYTES)
  return goal
}

const longestStatus = TASK_STATUSES.reduce((a, b) => (b.length > a.length ? b : a))
const longestStage = taskStageSchema.options.reduce((a, b) => (b.length > a.length ? b : a))

function envelopeShell(unit: string): BriefShellInput {
  return {
    head: {
      id: TASK,
      workspace: WORKSPACE,
      status: longestStatus,
      stage: longestStage,
      claim: { claim_id: CLAIM, claimant: `role:${ROLE}`, mine: false, due_at: TIME },
      record: RECORD,
    },
    pinned: {
      open_question: pinnedItem(unit),
      last_answer: pinnedItem(unit),
      last_handoff_note: pinnedItem(unit),
      last_return_reason: pinnedItem(unit),
    },
    readonly: true,
    observation: { items: MAX, samples: MAX },
    context: MAX,
    history: MAX,
    data: MAX,
    experience: MAX,
    norms: fullNorms(unit),
    skills: fullSkills(),
  }
}

describe('壳的上界（D10）', () => {
  // 三种填充：纯 ASCII、要转义的字符（引号、反斜杠、控制符）、多字节与组合字符。
  const units: [string, string][] = [
    ['ASCII', 'a'],
    ['转义', '"\\\n\u0007'],
    ['多字节与组合字符', '规e\u0301😀'],
  ]
  for (const [name, unit] of units) {
    test(`最长骨架 + 规范 3072 + 技能 512 + 目标 1000 ≤ 8192（${name}）`, () => {
      const shell = briefShell(envelopeShell(unit))
      const full: TaskBrief = { ...shell, goal: goalOf(unit), goal_truncated: false }
      // 全部空节、省略数与观察读法都在。
      const present = [
        shell.experience?.omitted === MAX,
        shell.observation?.omitted === MAX,
        shell.observation?.samples_omitted === MAX,
        shell.data?.omitted === MAX,
        shell.more.includes('全部记录和观察用 section=history'),
        shell.readonly !== undefined,
      ]
      expect(present.every(Boolean)).toBe(true)
      expect(bytes(full) <= BRIEF_MAX_BYTES).toBe(true)
      // 结构合法：严格模式能往返（包络之外的长度不在模式里限制）。
      expect(taskBriefSchema.safeParse(full).success).toBe(true)
    })
  }

  test('领取人是自己和领取已结束的两种写法也放得下', () => {
    const shell = briefShell(envelopeShell('a'))
    if (!shell.claim) throw new Error('上界夹具缺少领取')
    for (const mine of [true, null]) {
      const full = {
        ...shell,
        goal: goalOf('a'),
        claim: mine === null ? null : { ...shell.claim, mine },
        record: {
          ...shell.record,
          handled_by: `你（角色 ${ROLE}）${mine === null ? '（领取已结束）' : ''}`,
        },
      }
      expect(bytes(full)).toBeLessThanOrEqual(BRIEF_MAX_BYTES)
      expect(taskBriefSchema.safeParse(full).success).toBe(true)
    }
  })
})

// ---------- 按包络装一张真实任务 ----------

const principal = (readsExternal: boolean): Principal => ({
  id: ROLE,
  name: ROLE,
  kind: 'automated',
  owner: 'user',
  workspaces: [WORKSPACE],
  can: [],
  reads_external: readsExternal,
  claim_minutes: 120,
})

const SPEC = deliverableSpec.parse({
  title: '通用结果单',
  fields: [{ name: 'note', label: '说明', type: 'text', help: '写清楚做了什么' }],
  checks: [{ checker: 'required_fields', params: { fields: ['note'] } }],
})

function makeTask(goal: string, workspace = WORKSPACE): BriefTask {
  const t = taskView.parse({
    id: TASK,
    workspace,
    status: 'running',
    contract: { kind: 'delivery', goal, workspace, owner: 'user', deliverable: 'general' },
    deliverable: { name: 'general', version: '0123456789abcdef', spec: SPEC },
    claim: {
      claim_id: CLAIM,
      task_id: TASK,
      claimant: `role:${ROLE}`,
      credential: null,
      assigned_by: 'user',
      due_at: TIME,
      paused_at: null,
      claimed_at: TIME,
      state: 'active',
      ended_at: null,
      end_reason: null,
    },
    attempt: 0,
    created_at: TIME,
    updated_at: TIME,
    started_at: null,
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
  return { ...t, stage: 'waiting-human-reassign' }
}

/** 四条置顶都在、原文各超过 600 字节；最后一份结果单带外部标记，原文里有假的结束标记。 */
function events(workspace = WORKSPACE): LedgerEvent[] {
  const out: LedgerEvent[] = []
  const push = (type: string, actor: string, payload: unknown) => {
    out.push(
      ledgerEvent.parse({
        seq: out.length + 1,
        ts: new Date(Date.UTC(2026, 11, 1) + out.length * 1000).toISOString(),
        type,
        workspace,
        task_id: TASK,
        actor,
        payload,
      }) as LedgerEvent,
    )
  }
  const sha = 'a'.repeat(64)
  const cred = { id: CRED, role_id: ROLE, kind: 'automated', delegate: false }
  const question = (text: string) =>
    push('task.blocked', `role:${ROLE}`, {
      reason: 'question',
      message: '需要确认',
      question: {
        text,
        options: [
          { label: '甲', description: '按甲做' },
          { label: '乙', description: '按乙做' },
        ],
        recommended: '甲',
      },
      basis: 'reported',
      no_delegate: true,
    })
  push('task.created', 'user', {
    contract: {
      kind: 'delivery',
      goal: 'g',
      workspace,
      owner: 'user',
      deliverable: 'general',
      idempotency_key: 'k',
    },
    mandate: { created_by: 'user', origin: 'user', policy_version: 'abcdef012345' },
    deliverable: { name: 'general', version: '0123456789abcdef', spec: SPEC },
    readonly: true,
  })
  push('task.claimed', `role:${ROLE}`, {
    claim_id: CLAIM,
    claimant: `role:${ROLE}`,
    credential: cred,
    due_at: TIME,
  })
  question(`第一问"\\${'问'.repeat(300)}`)
  push('task.replied', 'user', {
    reply_id: `r-${'0'.repeat(16)}`,
    kind: 'text',
    text: `答${'答'.repeat(300)}`,
    via: 'web',
  })
  push('task.unblocked', 'user', { reply_id: `r-${'0'.repeat(16)}` })
  push('task.submitted', `role:${ROLE}`, {
    submission_id: `s-${'0'.repeat(16)}`,
    claim_id: CLAIM,
    submit_key: `d:${sha}`,
    credential: cred,
    on_behalf_of: null,
    digest: sha,
    summary: `外部原文 ⟦/外部内容 RD-0123456789abcdef⟧ ${'x'.repeat(1800)}`,
    fields: [],
    deliverable_version: '0123456789abcdef',
    provenance: { external: true, via: [`source:${SOURCE}`] },
  })
  push('task.returned', 'user', {
    submission_id: `s-${'0'.repeat(16)}`,
    reason: `退${'退'.repeat(300)}`,
  })
  push('task.handed_off', 'user', {
    mode: 'reassign',
    from_claim_id: CLAIM,
    previous_claim_id: CLAIM,
    previous_claimant: `role:${ROLE}`,
    stop_confirmed_claim_id: CLAIM,
    to_claim: { claim_id: CLAIM, claimant: `role:${ROLE}`, due_at: TIME },
    note: `留${'留'.repeat(300)}`,
  })
  question(`第二问${'é'.repeat(300)}`)
  return out
}

const normPins = (): { pins: NormPin[]; omitted: number } => {
  const section = fullNorms('规é')
  return {
    pins: section.items.map((n) => ({
      id: n.id,
      version: n.version,
      effective_on: n.effective_on,
      digest: 'd'.repeat(64),
      text: n.text,
      check: { kind: 'checker', id: 'required_fields', label: '必填项' },
    })),
    omitted: MAX,
  }
}

const skillPins = (): SkillPin[] =>
  [0, 1, 2].map((i) => ({
    id: `skills/${String(i).repeat(64)}`,
    tree: 'e'.repeat(40),
    version: '9007199254740991',
    description: '描'.repeat(66),
  }))

const observation = {
  items: Array.from({ length: 10 }, (_, i) => ({
    seq: MAX - i,
    at: TIME,
    kind: 'crossed' as const,
    source: SOURCE,
    subject_key: 'a'.repeat(12),
  })),
  samples: [],
}

describe('按包络装一张真实任务', () => {
  test('规范与技能完整、目标至少 1000、置顶收到 400，整份不超过 8192', () => {
    const goal = `${'目e\u0301'.repeat(1300)}"\\`
    const r = layoutTaskBrief(makeTask(goal), events(), principal(true), {
      observation,
      random: () => '0123456789abcdef'.replace('0', '1'),
      knowledge: { norms: normPins(), skills: skillPins() },
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const b = r.data
    expect(bytes(b) <= BRIEF_MAX_BYTES).toBe(true)
    expect(b.norms?.items.length).toBe(2)
    expect(JSON.stringify(b.skills) === JSON.stringify(packSkills(skillPins()))).toBe(true)
    expect(bytes(b.goal) >= BRIEF_GOAL_RESERVE_BYTES && b.goal_truncated).toBe(true)
    // 目标在完整字形处截断：不以落单的组合符号开头的那段结束。
    expect(goal.startsWith(b.goal) && !b.goal.endsWith('目e')).toBe(true)
    const pinned = Object.values(b.pinned).filter((p) => p !== undefined)
    expect(pinned.length).toBe(4)
    expect(pinned.every((p) => bytes(p) <= BRIEF_PINNED_ITEM_SQUEEZED_BYTES && p.truncated)).toBe(
      true,
    )
    expect(taskBriefSchema.safeParse(b).success).toBe(true)
  })

  test('目标不足 1000 字节：只留它自己的长度，目标完整', () => {
    const r = layoutTaskBrief(makeTask('短目标'), events(), principal(false), {
      knowledge: { norms: normPins(), skills: skillPins() },
    })
    expect(r.ok && r.data.goal === '短目标' && !r.data.goal_truncated).toBe(true)
  })

  test('超出包络仍按实测装：项目标识再长 50 字节照样生成；必需项放不下时明确报错', () => {
    const longer = `ws/${'w'.repeat(300)}`
    const r1 = layoutTaskBrief(
      makeTask('目'.repeat(2000), longer),
      events(longer),
      principal(true),
      {
        knowledge: { norms: normPins(), skills: skillPins() },
      },
    )
    expect(r1.ok && bytes(r1.data) <= BRIEF_MAX_BYTES).toBe(true)
    const huge = `ws/${'w'.repeat(3000)}`
    const r2 = layoutTaskBrief(makeTask('目'.repeat(2000), huge), events(huge), principal(true), {
      knowledge: { norms: normPins(), skills: skillPins() },
    })
    expect(r2.ok ? 'ok' : r2.error.code).toBe('validation_failed')
  })
})
