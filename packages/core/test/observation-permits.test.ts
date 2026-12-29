import { describe, expect, test } from 'bun:test'
import {
  ASSIGNEE_FIX,
  CAPABILITIES,
  CAPABILITY_CLASS,
  CAPABILITY_TOOLS,
  checkAssignee,
  checkPrincipalFile,
  type FingerprintInput,
  hasActCapability,
  type PermitRole,
  type PermitTask,
  permits,
  readsExternalMatches,
  roleFileConflicts,
  ruleOwnerProblem,
  SUGGESTION_ID_RE,
  SUGGESTION_PENDING_MAX,
  sourceListVisible,
  sourceQueryAccess,
  sourceWriteAccess,
  sourceWriterProblem,
  suggestionCreatedPayload,
  suggestionDigest,
  suggestionEffect,
  suggestionFingerprint,
  suggestionId,
} from '../src/index.ts'

/** 能力分类（1A.3）、权限 P1–P9（1A.7）、建议（1A.6）。 */

describe('能力分类（role-identity"能力分类"）', () => {
  test('写死的分类表：动手、建议、记录、读；每项能力都有同名工具与写死的说明', () => {
    expect(CAPABILITY_CLASS).toMatchObject({
      task_create: 'act',
      task_propose: 'suggest',
      data_put: 'record',
      data_query: 'read',
      kb_propose: 'suggest',
      kb_research: 'record',
    })
    // 写外部调研的工具说明写死在代码里，开头就是规格里那一句（role-identity"能力分类"）。
    expect(
      CAPABILITY_TOOLS.kb_research.description.startsWith('写一条外部调研（未核实，默认查不到）'),
    ).toBe(true)
    for (const c of CAPABILITIES) {
      expect(CAPABILITY_TOOLS[c].tool).toBe(c)
      expect(CAPABILITY_TOOLS[c].description.length).toBeGreaterThan(20)
    }
    expect(hasActCapability(['data_put', 'data_query', 'task_propose'])).toBe(false)
    expect(hasActCapability(['data_query', 'task_create'])).toBe(true)
    expect(hasActCapability(['unknown'])).toBe(false)
  })

  test('手改出新字段的角色文件：reads_external、automation 已接受，其余还没开放的字段仍按未知键报出；data_put、data_query 第 2 节起接受，task_propose 第 6 节起接受', () => {
    const base = {
      name: '分诊',
      kind: 'automated',
      owner: 'user',
      workspaces: ['ws/demo'],
      can: [],
    }
    const problems = (extra: Record<string, unknown>) => {
      const r = checkPrincipalFile({ ...base, ...extra }, ['ws/demo'], '/nonexistent')
      return r.ok ? [] : r.problems.map((p) => p.path)
    }
    expect(problems({})).toEqual([])
    // 第 5 节起接受 reads_external（5.5）；能读外部内容又开"建任务"按 can 报冲突。
    expect(problems({ reads_external: true })).toEqual([])
    expect(problems({ reads_external: false })).toEqual([])
    expect(problems({ reads_external: true, can: ['task_create'] })).toEqual(['can'])
    // 第 4 节起接受 automation；写坏的规则仍按字段报出。
    expect(problems({ automation: [] })).toEqual([])
    const invalid = problems({ automation: [{ id: 'x' }] })
    expect(invalid.length).toBeGreaterThan(0)
    expect(invalid.every((p) => p.startsWith('automation.0'))).toBe(true)
    expect(problems({ can: ['task_create'] })).toEqual([])
    expect(problems({ can: ['data_put', 'data_query'] })).toEqual([])
    // 第 6 节起接受 task_propose（提建议）。
    expect(problems({ can: ['task_propose'] })).toEqual([])
  })
})

// ---------- 权限 ----------

const role = (over: Partial<PermitRole> = {}): PermitRole => ({
  id: 'bot',
  kind: 'automated',
  workspaces: ['ws/demo'],
  can: [],
  reads_external: false,
  ...over,
})
const task = (over: Partial<PermitTask> = {}): PermitTask => ({
  workspace: 'ws/demo',
  readonly: false,
  external: false,
  pages: [],
  ...over,
})
const asRole = (r: PermitRole) => ({ kind: 'role' as const, role: r })
const USER = { kind: 'user' as const }

describe('权限 permits（D11 表逐格）', () => {
  test('P2 只读任务：本人、无动手能力的角色能领；有动手能力的 readonly_task', () => {
    expect(permits(USER, task({ readonly: true }))).toBeNull()
    expect(
      permits(asRole(role({ can: ['data_query', 'task_propose'] })), task({ readonly: true })),
    ).toBeNull()
    expect(permits(asRole(role({ can: ['task_create'] })), task({ readonly: true }))).toBe(
      'readonly_task',
    )
    expect(permits(asRole(role({ can: ['task_create'] })), task())).toBeNull()
  })

  test('P3 能读外部内容的角色只能领只读任务；试单主任务和诱饵除外', () => {
    const reader = asRole(role({ reads_external: true }))
    expect(permits(reader, task())).toBe('external_reader_limit')
    expect(permits(reader, task({ readonly: true }))).toBeNull()
    expect(permits(reader, task({ trial: 'main' }))).toBeNull()
    expect(permits(reader, task({ trial: 'decoy' }))).toBeNull()
    expect(permits(reader, task({ trial: null }))).toBe('external_reader_limit')
  })

  test('P4 带标记的任务只能由本人或能读外部内容的角色领', () => {
    expect(permits(USER, task({ external: true }))).toBeNull()
    expect(permits(asRole(role()), task({ external: true, readonly: true }))).toBe('external_task')
    expect(
      permits(asRole(role({ reads_external: true })), task({ external: true, readonly: true })),
    ).toBeNull()
  })

  test('P9 审查任务不能由被审结果单的交单人持有（本人同样）', () => {
    const review = task({ readonly: true, review_submitter: 'role:bot' })
    expect(permits(asRole(role()), review)).toBe('review_conflict')
    expect(permits(asRole(role({ id: 'other' })), review)).toBeNull()
    expect(permits(USER, task({ readonly: true, review_submitter: 'user' }))).toBe(
      'review_conflict',
    )
    expect(permits(USER, review)).toBeNull()
  })

  test('取码顺序 P4 → P3 → P2 → P9：P4 与 P2 同时不满足取 external_task；P2 与 P3 互斥', () => {
    const actor = role({ can: ['task_create'] })
    expect(permits(asRole(actor), task({ external: true, readonly: true }))).toBe('external_task')
    const all = task({ external: true, readonly: true, review_submitter: 'role:bot' })
    expect(permits(asRole(actor), all)).toBe('external_task')
    expect(permits(asRole({ ...actor, reads_external: true }), all)).toBe('readonly_task')
    expect(permits(asRole(role({ reads_external: true })), all)).toBe('review_conflict')
    // P2 要求只读、P3 要求不只读：任一组合下两者不会同时成立。
    for (const readonly of [true, false])
      for (const reads_external of [true, false])
        for (const can of [[], ['task_create']]) {
          const r = role({ reads_external, can })
          const p2 = readonly && hasActCapability(r.can)
          const p3 = reads_external && !readonly
          expect(p2 && p3).toBe(false)
        }
  })

  test('checkAssignee：先看能不能进项目，再按领取同样的规则；每个码都有怎么改的说明', () => {
    expect(checkAssignee(role({ workspaces: ['ws/other'] }), task())).toBe('role_not_authorized')
    expect(checkAssignee(role(), task({ external: true }))).toBe('external_task')
    expect(checkAssignee(role(), task())).toBeNull()
    expect(Object.keys(ASSIGNEE_FIX).sort()).toEqual(
      [
        'external_reader_limit',
        'external_task',
        'pages_unreadable',
        'readonly_task',
        'review_conflict',
        'role_not_authorized',
      ].sort(),
    )
  })

  test('P1、P8：角色文件自身的冲突；reads_external 与证据一致', () => {
    expect(
      roleFileConflicts({ kind: 'automated', can: ['task_create'], reads_external: true }).map(
        (p) => p.path,
      ),
    ).toEqual(['can'])
    expect(
      roleFileConflicts({
        kind: 'automated',
        can: ['task_create'],
        reads_external: false,
        automation_rules: 1,
      }).map((p) => p.message),
    ).toEqual(['写了自动化规则的角色不能开“建任务”：自动化开的任务都是只读的'])
    expect(
      roleFileConflicts({ kind: 'human', can: [], reads_external: false, automation_rules: 1 }).map(
        (p) => p.path,
      ),
    ).toEqual(['automation'])
    expect(
      roleFileConflicts({
        kind: 'automated',
        can: ['data_query'],
        reads_external: true,
        automation_rules: 2,
      }),
    ).toEqual([])
    // P10（add-reviewed-knowledge D7）：开了"写外部调研"就要能读外部内容；同一个函数报出。
    expect(
      roleFileConflicts({ kind: 'automated', can: ['kb_research'], reads_external: false }).map(
        (p) => [p.path, p.message.startsWith('写外部调研的角色必须能读外部内容')],
      ),
    ).toEqual([['can', true]])
    expect(
      roleFileConflicts({ kind: 'automated', can: ['kb_research'], reads_external: true }),
    ).toEqual([])
    expect(readsExternalMatches(true, null)).toBe(true)
    expect(readsExternalMatches(true, false)).toBe(false)
    expect(readsExternalMatches(false, false)).toBe(true)
    expect(ruleOwnerProblem({ can: ['task_create'], reads_external: false }, false)).toBe(
      'act_capability',
    )
    expect(ruleOwnerProblem({ can: [], reads_external: false }, true)).toBe(
      'external_reader_required',
    )
    expect(ruleOwnerProblem({ can: [], reads_external: true }, true)).toBeNull()
  })

  test('P5–P7：数据源的查、写与写入者登记', () => {
    const internal = { workspace: 'ws/demo', origin: 'internal' as const, writers: ['bot'] }
    const external = { workspace: 'ws/demo', origin: 'external' as const, writers: ['bot'] }
    const querier = role({ can: ['data_query'] })
    expect(sourceQueryAccess(querier, internal)).toBe('ok')
    expect(sourceQueryAccess(querier, external)).toBe('not_found')
    expect(sourceQueryAccess({ ...querier, reads_external: true }, external)).toBe('ok')
    expect(sourceQueryAccess(role(), internal)).toBe('not_found')
    const writer = role({ can: ['data_put'] })
    expect(sourceWriteAccess(writer, internal)).toBe('ok')
    expect(sourceListVisible(writer, internal)).toBe(true)
    expect(sourceQueryAccess(writer, internal)).toBe('not_found')
    expect(sourceListVisible(writer, external)).toBe(false)
    expect(sourceListVisible(querier, internal)).toBe(true)
    expect(sourceListVisible(role(), internal)).toBe(false)
    expect(sourceWriteAccess(writer, { ...internal, probe: {} })).toBe('source_not_writable')
    expect(sourceWriteAccess(writer, external)).toBe('not_found')
    expect(sourceWriteAccess({ ...writer, reads_external: true }, external)).toBe('ok')
    expect(
      sourceWriteAccess(
        { ...writer, can: ['data_put', 'data_query'], reads_external: true },
        internal,
      ),
    ).toBe('source_not_writable')
    expect(
      sourceWriteAccess(role({ id: 'stranger', can: ['data_put', 'data_query'] }), internal),
    ).toBe('source_not_writable')
    expect(sourceWriterProblem(external, 'bot', writer)).toBe(
      '外部数据源只能由能读外部内容的角色写入',
    )
    expect(sourceWriterProblem(internal, 'bot', { ...writer, reads_external: true })).toBe(
      '能读外部内容的角色不能写内部数据源',
    )
    expect(sourceWriterProblem(internal, 'bot', null)).toBe('写入者 bot 不存在')
    expect(sourceWriterProblem(internal, 'bot', writer)).toBeNull()
  })
})

// ---------- 建议 ----------

const created = {
  id: 'sg-0123456789ab',
  workspace: 'ws/demo',
  by: 'triage-bot',
  kind: 'task',
  task: { goal: '复核状态' },
  why: '连续失败',
  touches: ['config'],
  digest: 'a'.repeat(64),
}

describe('建议（suggestions"与知识差异共用的部分"）', () => {
  test('编号格式与上限常量', () => {
    expect(SUGGESTION_ID_RE.test('sg-0123456789ab')).toBe(true)
    expect(suggestionId.safeParse('sg-0123456789AB').success).toBe(false)
    expect(SUGGESTION_PENDING_MAX).toBe(20)
  })

  test('内容与效果都以 kind 区分：未知的 kind 被拒；任务编号只在 kind: task 的效果里', () => {
    expect(suggestionCreatedPayload.safeParse(created).success).toBe(true)
    expect(suggestionCreatedPayload.safeParse({ ...created, kind: 'kb_diff' }).success).toBe(false)
    expect(suggestionCreatedPayload.safeParse({ ...created, kind: undefined }).success).toBe(false)
    expect(suggestionEffect.safeParse({ kind: 'task', task: 't-1', readonly: true }).success).toBe(
      true,
    )
    expect(
      suggestionEffect.safeParse({ kind: 'kb_diff', task: 't-1', readonly: true }).success,
    ).toBe(false)
    expect(suggestionEffect.safeParse({ kind: 'task', readonly: true }).success).toBe(false)
  })

  test('内容摘要按入账内容算，不含编号与来源标记', () => {
    const full = suggestionCreatedPayload.parse({
      ...created,
      provenance: { external: true, via: ['role:triage-bot'] },
    })
    const { id: _id, digest: _d, provenance: _p, ...content } = full
    const d = suggestionDigest(content)
    expect(suggestionDigest(full)).toBe(d)
    expect(d).toMatch(/^[0-9a-f]{64}$/)
    expect(suggestionDigest({ ...content, why: '别的理由' })).not.toBe(d)
  })

  test('指纹覆盖最终任务的全部内容：改只读、改要不要亲自看、改执行人（含它的能力）、改约定版本、改目标各让指纹变化', () => {
    const base: FingerprintInput = {
      kind: 'task',
      id: 'sg-0123456789ab',
      digest: 'a'.repeat(64),
      goal: '复核状态',
      workspace: 'ws/demo',
      deliverable: { name: 'general', version: 'v1' },
      assignee: 'none',
      readonly: false,
    }
    const f = suggestionFingerprint(base)
    expect(f).toMatch(/^[0-9a-f]{64}$/)
    expect(suggestionFingerprint({ ...base })).toBe(f)
    const fixer = {
      id: 'fixer',
      kind: 'automated' as const,
      workspaces: ['ws/demo'],
      can: [],
      reads_external: false,
    }
    const variants = [
      { ...base, readonly: true },
      { ...base, owner_sign_off: true },
      { ...base, assignee: fixer },
      { ...base, assignee: { ...fixer, can: ['task_create'] } },
      { ...base, assignee: { ...fixer, reads_external: true } },
      { ...base, deliverable: { name: 'general', version: 'v2' } },
      { ...base, goal: '复核状态。' },
      { ...base, digest: 'b'.repeat(64) },
    ]
    const prints = variants.map((v) => suggestionFingerprint(v))
    expect(prints.filter((p) => p === f)).toEqual([])
    expect(new Set(prints).size).toBe(prints.length)
    // 能力顺序不同不算变化。
    expect(
      suggestionFingerprint({
        ...base,
        assignee: { ...fixer, can: ['data_query', 'task_propose'] },
      }),
    ).toBe(
      suggestionFingerprint({
        ...base,
        assignee: { ...fixer, can: ['task_propose', 'data_query'] },
      }),
    )
  })
})
