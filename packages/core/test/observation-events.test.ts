import { describe, expect, test } from 'bun:test'
import {
  CHECKERS,
  checkDeliverableSpec,
  checkResult,
  DATA_FIELD_HINT,
  DAY_COUNTED_EVENTS,
  decodeDataCursor,
  ENDPOINTS,
  EVENT_TYPES,
  EXIT_CODES,
  encodeDataCursor,
  eventPayloads,
  evidenceAck,
  HUB_PROBE_CHECKER,
  hubProbeCheckSpec,
  hubProbePendingResult,
  NO_REGISTERED_SECRETS,
  OBSERVATION_ERROR_CODES,
  OBSERVATION_EVENT_PAYLOADS,
  OBSERVATION_EVENT_SCOPES,
  OBSERVATION_EVENT_TYPES,
  OBSERVATION_EVENT_WRITERS,
  PENDING_ENDPOINTS,
  type PendingEndpointDef,
  PROTOCOL_ERRORS,
  PROVENANCE_EXTENSION,
  TASK_ACCEPTED_EXTENSION,
  TASK_CREATED_EXTENSION,
} from '../src/index.ts'
import {
  CROSS_BRANCH,
  MISSING_FIELD,
  PROBE_SNAPSHOT,
  PROVENANCE,
  VALID_PAYLOADS,
} from './fixtures/observation-events.ts'

/** 新事件载荷与扩展字段（1A.8）、13 个错误码与 17 个接口的预期表（1A.9）。 */

const parses = (type: keyof typeof OBSERVATION_EVENT_PAYLOADS, payload: unknown) =>
  OBSERVATION_EVENT_PAYLOADS[type].safeParse(payload).success

describe('11 种新事件的载荷（D17）', () => {
  test('恰好 11 种，都已进账本的事件表', () => {
    expect(OBSERVATION_EVENT_TYPES).toHaveLength(11)
    expect(OBSERVATION_EVENT_TYPES.filter((t) => !(EVENT_TYPES as string[]).includes(t))).toEqual(
      [],
    )
  })

  test('每种事件的每个分支都有完整的合法夹具，都能被严格模式解析', () => {
    const covered = new Set(VALID_PAYLOADS.map((f) => f.type))
    expect([...covered].sort()).toEqual([...OBSERVATION_EVENT_TYPES].sort())
    const failed = VALID_PAYLOADS.filter((f) => !parses(f.type, f.payload)).map(
      (f) => `${f.type} ${f.branch}`,
    )
    expect(failed).toEqual([])
    // 三类 fired 的每种结果、取证的开始与三种完成、越线的两种结果都有。
    const branches = (t: string) => VALID_PAYLOADS.filter((f) => f.type === t).map((f) => f.branch)
    expect(branches('automation.fired')).toHaveLength(9)
    expect(branches('task.evidence_checked')).toEqual([
      'started',
      'finished/fail',
      'finished/unknown',
      'finished/pass',
    ])
    expect(branches('observation.recovered')).toEqual(['with-task', 'without-task'])
    expect(branches('observation.crossed')).toEqual(['opened', 'attached'])
  })

  test('每种事件缺一个必填字段都被拒绝', () => {
    expect(new Set(MISSING_FIELD.map((f) => f.type)).size).toBe(11)
    const accepted = MISSING_FIELD.filter((f) => parses(f.type, f.payload)).map(
      (f) => `${f.type} ${f.branch}`,
    )
    expect(accepted).toEqual([])
  })

  test('跨分支串字段一律拒绝', () => {
    const accepted = CROSS_BRANCH.filter((f) => parses(f.type, f.payload)).map(
      (f) => `${f.type} ${f.branch}`,
    )
    expect(accepted).toEqual([])
    expect(CROSS_BRANCH.length).toBeGreaterThanOrEqual(20)
  })

  test('作用域按类型固定：三个 task.* 用 task，日报全局，其余用 workspace；写入者', () => {
    const by = (scope: string) =>
      Object.entries(OBSERVATION_EVENT_SCOPES)
        .filter(([, s]) => s === scope)
        .map(([t]) => t)
        .sort()
    expect(by('task')).toEqual(['task.auto_closed', 'task.evidence_checked', 'task.observed'])
    expect(by('none')).toEqual(['report.daily'])
    expect(by('workspace')).toHaveLength(7)
    expect(OBSERVATION_EVENT_WRITERS['suggestion.created']).toBe('role')
    expect(OBSERVATION_EVENT_WRITERS['suggestion.approved']).toBe('user')
    // 参与当日计数的都必须带 day。
    for (const type of DAY_COUNTED_EVENTS) {
      const f = VALID_PAYLOADS.find((v) => v.type === type)
      const { day: _day, ...rest } = f?.payload ?? {}
      expect(parses(type, rest)).toBe(false)
    }
  })
})

describe('已有事件的扩展字段（D12、D14、D22）', () => {
  const createdBase = {
    contract: {
      kind: 'delivery',
      goal: '看看 site',
      workspace: 'ws/demo',
      owner: 'user',
      deliverable: 'triage',
      assignee: 'triage-bot',
      context: ['source:site'],
    },
  }
  const created = eventPayloads['task.created'].safeExtend(TASK_CREATED_EXTENSION)

  test('task.created 新字段并进去后能解析；旧事件不带它们照样合法；账本事件表也接受', () => {
    const full = {
      ...createdBase,
      readonly: true,
      automation: {
        role: 'triage-bot',
        rule: 'site-down',
        open: 'triage',
        group: 'triage:triage-bot:site-down:0123456789abcdef',
        cond: '0123456789abcdef',
      },
      provenance: PROVENANCE,
    }
    expect(created.safeParse(full).success).toBe(true)
    // 分别验证字段，不把本人批准与中枢建单拼到同一份样例里。写入者和同批关系由 1B 核对。
    const review_of = { task: 't-20261221-080000-abc123', submission_id: 's-0123456789abcdef' }
    expect(
      created.safeParse({
        ...full,
        contract: { ...full.contract, deliverable: 'review', context: [`task:${review_of.task}`] },
        automation: {
          ...full.automation,
          open: 'review',
          group: `review:triage-bot:site-down:${review_of.task}:${review_of.submission_id}`,
        },
        review_of,
      }).success,
    ).toBe(true)
    expect(
      created.safeParse({
        ...createdBase,
        suggestion: { id: 'sg-0123456789ab', fingerprint: 'a'.repeat(64) },
      }).success,
    ).toBe(true)
    expect(created.safeParse({ ...createdBase, probe_snapshot: PROBE_SNAPSHOT }).success).toBe(true)
    expect(created.safeParse(createdBase).success).toBe(true)
    expect(created.safeParse({ ...createdBase, readonly: false }).success).toBe(false)
    expect(
      created.safeParse({
        ...createdBase,
        probe_snapshot: { ...PROBE_SNAPSHOT, origin: 'external' },
      }).success,
    ).toBe(false)
    expect(
      created.safeParse({ ...createdBase, probe_snapshot: { ...PROBE_SNAPSHOT, url: 'https://x' } })
        .success,
    ).toBe(false)
    // 1B 起账本的 task.created 已并入这些字段。
    expect(eventPayloads['task.created'].safeParse(full).success).toBe(true)
  })

  test('上报与收件箱的可选来源标记；签收的取证确认只接受 pending、fail、unknown', () => {
    const blocked = eventPayloads['task.blocked'].safeExtend(PROVENANCE_EXTENSION)
    expect(
      blocked.safeParse({ reason: 'question', message: '问一下', provenance: PROVENANCE }).success,
    ).toBe(true)
    expect(
      blocked.safeParse({
        reason: 'question',
        message: '问一下',
        provenance: { external: true, via: [] },
      }).success,
    ).toBe(false)
    const accepted = eventPayloads['task.accepted'].safeExtend(TASK_ACCEPTED_EXTENSION)
    const base = { submission_id: 's-0123456789abcdef', self_confirmed: false }
    expect(
      accepted.safeParse({ ...base, evidence_ack: { attempt: 2, outcome: 'fail' } }).success,
    ).toBe(true)
    expect(accepted.safeParse(base).success).toBe(true)
    expect(evidenceAck.safeParse({ attempt: 1, outcome: 'pass' }).success).toBe(false)
    expect(evidenceAck.safeParse({ attempt: 0, outcome: 'pending' }).success).toBe(false)
  })

  test('task.checked 的取证在途项只有 hub_probe 能用 pending；现有检查结果不接受 pending', () => {
    const pending = { index: 2, checker: HUB_PROBE_CHECKER, phase: 'review', outcome: 'pending' }
    expect(hubProbePendingResult.safeParse(pending).success).toBe(true)
    expect(hubProbePendingResult.safeParse({ ...pending, checker: 'human_confirm' }).success).toBe(
      false,
    )
    // 1B 起账本的检查结果接受这一项；别的检查器仍不能用 pending。
    expect(checkResult.safeParse(pending).success).toBe(true)
    expect(checkResult.safeParse({ ...pending, checker: 'human_confirm' }).success).toBe(false)
  })

  test('中枢取证检查器的写法只有数据源标识；约定加载器接受它，但不接受地址、也不接受两项', () => {
    expect(
      hubProbeCheckSpec.safeParse({ checker: 'hub_probe', params: { source: 'site' } }).success,
    ).toBe(true)
    expect(
      hubProbeCheckSpec.safeParse({
        checker: 'hub_probe',
        params: { source: 'site', url: 'https://x' },
      }).success,
    ).toBe(false)
    // 第 3 节起登记进检查器表（D22）；地址只能来自数据源文件。
    expect(Object.hasOwn(CHECKERS, HUB_PROBE_CHECKER)).toBe(true)
    const spec = (checks: unknown[]) =>
      checkDeliverableSpec(
        { title: '测试', fields: [{ name: 'output', label: '产出', type: 'text' }], checks },
        { registeredSecrets: NO_REGISTERED_SECRETS },
      )
    const one = { checker: 'hub_probe', params: { source: 'site' } }
    expect(spec([one]).ok).toBe(true)
    const withUrl = spec([{ checker: 'hub_probe', params: { source: 'site', url: 'https://x' } }])
    expect(withUrl.ok).toBe(false)
    expect(spec([one, { checker: 'hub_probe', params: { source: 'other' } }]).ok).toBe(false)
  })
})

describe('13 个错误码（D17）', () => {
  test('状态码与 D17 一致；都是 failure，命令行退出码 1', () => {
    expect(OBSERVATION_ERROR_CODES).toHaveLength(13)
    const got = Object.fromEntries(
      OBSERVATION_ERROR_CODES.map((c) => [c, PROTOCOL_ERRORS[c].status]),
    )
    expect(got).toEqual({
      source_not_writable: 403,
      readonly_task: 403,
      external_reader_limit: 403,
      external_task: 403,
      review_conflict: 403,
      invalid_data_source: 422,
      source_in_use: 409,
      probe_not_configured: 409,
      suggestion_changed: 409,
      suggestion_closed: 409,
      too_many_suggestions: 409,
      group_busy: 409,
      evidence_not_passed: 409,
    })
    for (const c of OBSERVATION_ERROR_CODES)
      expect(`${c} ${EXIT_CODES[PROTOCOL_ERRORS[c].kind]}`).toBe(`${c} 1`)
  })
})

describe('预期表（D17 里还没挂载的接口）', () => {
  test('0 行（第 2 节挂了 9 个，第 3 节挂了再探一次与再查一次，第 6 节挂了建议五个，第 8 节挂了日报）、都不在 ENDPOINTS；每行有请求或响应模式与错误码，错误码都登记过', () => {
    const names = Object.keys(PENDING_ENDPOINTS)
    expect(names).toHaveLength(0)
    expect(Object.hasOwn(ENDPOINTS, 'reports-daily')).toBe(true)
    expect(names.filter((n) => Object.hasOwn(ENDPOINTS, n))).toEqual([])
    const pending: Readonly<Record<string, PendingEndpointDef>> = PENDING_ENDPOINTS
    for (const [name, def] of Object.entries(pending)) {
      expect(`${name} ${def.method === 'GET' || def.method === 'POST'}`).toBe(`${name} true`)
      for (const code of def.errors) expect(Object.hasOwn(PROTOCOL_ERRORS, code)).toBe(true)
    }
    // 13 个新码每个至少出现在一个接口里，或是只在领取与自动化里出现的那几个，或已随第 2 节挂载的接口用上。
    const used = new Set<string>(Object.values(pending).flatMap((d) => [...d.errors]))
    const elsewhere = ['readonly_task', 'review_conflict', 'group_busy', 'evidence_not_passed']
    elsewhere.push('source_not_writable', 'source_in_use')
    // probe_not_configured 与 invalid_data_source 也由已挂载的再探一次返回。
    elsewhere.push('probe_not_configured', 'invalid_data_source')
    // 建议的三个码随第 6 节挂载的建议接口用上。
    elsewhere.push('suggestion_changed', 'suggestion_closed', 'too_many_suggestions')
    // 指派检查的两个码由已挂载的建任务、批准建议与领取返回。
    elsewhere.push('external_reader_limit', 'external_task')
    expect(OBSERVATION_ERROR_CODES.filter((c) => !used.has(c) && !elsewhere.includes(c))).toEqual(
      [],
    )
  })

  test('实际请求样例：收数据、查数据（游标与上限）、建议候选参数、批准、日报、取证确认', () => {
    const P = { ...ENDPOINTS, ...PENDING_ENDPOINTS }
    expect(
      P['data-put'].request.safeParse({
        samples: [{ subject: 'home', status: 'fail', value: 503 }],
      }).success,
    ).toBe(true)
    expect(
      P['data-put'].request.safeParse({ samples: [{ status: 'fail' }], source: 'x' }).success,
    ).toBe(false)
    const cursor = encodeDataCursor({ lib: '0123456789abcdef', row: 42 })
    expect(decodeDataCursor(cursor)).toEqual({ lib: '0123456789abcdef', row: 42 })
    expect(decodeDataCursor('0123456789abcdef.0')).toBeNull()
    expect(
      P['data-query'].request.safeParse({ cursor: '0123456789abcdef.9999999999999999' }).success,
    ).toBe(false)
    const input = {
      workspace: 'ws/demo',
      kind: 'task',
      task: { goal: '复核' },
      why: '异常',
      touches: ['code'],
    }
    expect(P['suggestions-create'].request.safeParse(input).success).toBe(true)
    for (const bad of [
      { touches: ['code', 'code'] },
      { why: ' ' },
      { task: { goal: 'a'.repeat(4001) } },
    ])
      expect(P['suggestions-create'].request.safeParse({ ...input, ...bad }).success).toBe(false)
    expect(P['suggestions-show'].request.parse({ assignee: 'role:none' }).assignee).toBe(
      'role:none',
    )
    expect(P['suggestions-reject'].request.safeParse({ reason: '😀'.repeat(2000) }).success).toBe(
      true,
    )
    expect(P['data-query'].request.parse({ cursor, limit: '50' }).limit).toBe(50)
    expect(P['data-query'].request.safeParse({ limit: '51' }).success).toBe(false)
    expect(P['data-query'].request.parse({}).limit).toBe(20)
    expect(P['suggestions-show'].request.parse({ assignee: 'none', readonly: 'true' })).toEqual({
      assignee: 'none',
      readonly: true,
    })
    expect(
      P['suggestions-approve'].request.safeParse({
        fingerprint: 'a'.repeat(64),
        assignee: 'fixer',
        readonly: true,
      }).success,
    ).toBe(true)
    expect(
      P['suggestions-approve'].request.safeParse({ fingerprint: 'a'.repeat(64), readonly: true })
        .success,
    ).toBe(true) // 没写的执行人由中枢按"不指派"核指纹，与看到的不同就 suggestion_changed
    expect(
      [{ readonly: true }, { fingerprint: 'a'.repeat(64), after: '正文' }].map(
        (body) => P['suggestions-approve'].request.safeParse(body).success,
      ),
    ).toEqual([false, false])
    expect(
      P['reports-daily'].request.safeParse({ date: '2026-12-20', today: 'true' }).success,
    ).toBe(false)
    expect(ENDPOINTS['task-evidence-recheck'].request.safeParse({}).success).toBe(true)
    // 收数据与建议的请求都不接受来源标记：只由中枢计算。
    expect(
      P['suggestions-create'].request.safeParse({
        workspace: 'ws/demo',
        kind: 'task',
        task: { goal: 'x' },
        why: 'y',
        touches: ['code'],
        provenance: PROVENANCE,
      }).success,
    ).toBe(false)
  })

  test('实际响应样例：日报复用事件载荷、取证状态、探测结果', () => {
    const P = { ...ENDPOINTS, ...PENDING_ENDPOINTS }
    const ref = { lib: '0123456789abcdef', row: 1 }
    const sample = {
      ref,
      received_at: '2026-12-21T08:00:00.000Z',
      writer: 'user',
      fields: [
        { key: 0, value: false },
        { key: 1, value: 7 },
        { key: 2, value: [3] },
      ],
      text: [4, 5],
    }
    const query = {
      source: 'feed',
      samples: [
        sample,
        {
          ref: { ...ref, row: 2 },
          received_at: sample.received_at,
          writer: 'hub',
          status: 'unknown',
          code: 'secret_missing',
        },
      ],
      data: Array.from({ length: 6 }, (_, i) => ({ text: String(i), external: false })),
      hint: DATA_FIELD_HINT,
      next_cursor: null,
    }
    expect(P['data-query'].response.safeParse(query).success).toBe(true)
    expect(
      P['data-query'].response.safeParse({
        ...query,
        samples: [{ ...sample, fields: [{ key: 0, value: 'text' }] }],
      }).success,
    ).toBe(false)
    expect(
      ENDPOINTS['sources-probe'].response.safeParse({
        outcome: 'ok',
        code: 'timeout',
        duration_ms: 30,
        ref,
      }).success,
    ).toBe(false)
    const report = VALID_PAYLOADS.find((f) => f.type === 'report.daily')?.payload
    expect(
      P['reports-daily'].response.safeParse({
        report,
        stored: true,
        digest_time: '08:30',
        task_titles: {},
        task_questions: {},
        knowledge_changes: {},
        playbook_titles: {},
      }).success,
    ).toBe(true)
    expect(
      P['reports-daily'].response.safeParse({
        report: null,
        stored: false,
        digest_time: '08:30',
        task_titles: {},
        task_questions: {},
        knowledge_changes: {},
        playbook_titles: {},
      }).success,
    ).toBe(true)
    expect(
      ENDPOINTS['task-evidence-recheck'].response.safeParse({
        task: 't-20261221-080000-abc123',
        evidence: { submission_id: 's-0123456789abcdef', attempt: 2, state: 'running' },
        reused: false,
      }).success,
    ).toBe(true)
    expect(
      ENDPOINTS['sources-probe'].response.safeParse({
        outcome: 'fail',
        code: 'http_503',
        duration_ms: 30,
        http_status: 503,
        ref: { lib: '0123456789abcdef', row: 9 },
      }).success,
    ).toBe(true)
    expect(
      ENDPOINTS['sources-probe'].response.safeParse({
        outcome: 'fail',
        code: 'nope',
        duration_ms: 30,
        ref: { lib: '0123456789abcdef', row: 9 },
      }).success,
    ).toBe(false)
  })
})
