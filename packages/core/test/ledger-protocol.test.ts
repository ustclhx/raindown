import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  CREDENTIAL_MISSING,
  cancelTaskRequest,
  createTaskData,
  ENDPOINT_ROLE_ACCESS,
  ENDPOINTS,
  type EndpointName,
  errorBody,
  eventsQuery,
  fail,
  fillPath,
  healthData,
  jsonSchemas,
  ledgerEvent as ledgerEventSchema,
  listTasksQuery,
  loadHubConfig,
  matchPath,
  okBody,
  PROTOCOL_ERRORS,
  resolveHubUrl,
  routeKey,
  taskContract,
  taskEventOut,
  toJsonDocument,
} from '../src/index.ts'
import { PINNED_GENERAL, tempHome } from './helpers.ts'

const ts = '2026-10-24T08:00:00.000Z'
const contract = taskContract.parse({
  kind: 'delivery',
  goal: 'g',
  workspace: 'ws/global',
  owner: 'user',
  deliverable: 'general',
})
const view = {
  id: 't_1',
  workspace: 'ws/global',
  status: 'queued',
  contract,
  deliverable: PINNED_GENERAL,
  claim: null,
  created_at: ts,
  updated_at: ts,
  started_at: null,
  finished_at: null,
  blocked: null,
  created_by: 'user',
  origin: null,
}

describe('请求体', () => {
  test.each([
    [
      'tasks list 查询参数（字符串 limit 被转换）',
      listTasksQuery,
      { status: 'running', limit: '10' },
      true,
    ],
    ['tasks list：未知状态', listTasksQuery, { status: 'sleeping' }, false],
    ['tasks list：limit 超上限', listTasksQuery, { limit: '1000' }, false],
    ['cancel：可带原因', cancelTaskRequest, { reason: '不需要了' }, true],
    ['cancel：未知字段', cancelTaskRequest, { force: true }, false],
    ['events：after 字符串', eventsQuery, { after: '10' }, true],
    ['events：after 为负', eventsQuery, { after: '-1' }, false],
  ] as const)('%s', (_n, schema, body, valid) => {
    expect(schema.safeParse(body).success).toBe(valid)
  })
})

describe('响应体', () => {
  test('health', () => {
    expect(
      okBody(healthData).safeParse({ ok: true, data: { version: '0', uptime: 1.5, ledger_seq: 0 } })
        .success,
    ).toBe(true)
    expect(healthData.safeParse({ version: '0', uptime: 1, ledger_seq: -1 }).success).toBe(false)
  })
  test('create task', () => {
    expect(createTaskData.safeParse({ task: view, created: true }).success).toBe(true)
    expect(
      createTaskData.safeParse({ task: { ...view, status: 'new' }, created: true }).success,
    ).toBe(false)
  })
  test('错误体与 toJsonDocument 的失败形态一致', () => {
    const doc = toJsonDocument(fail('failure', 'unauthorized', '缺少 token'))
    expect(errorBody.safeParse(doc).success).toBe(true)
    expect(errorBody.safeParse({ ok: false, error: { code: 'x', message: 'y' } }).success).toBe(
      false,
    )
  })
  test('错误码映射到 HTTP 状态', () => {
    expect(PROTOCOL_ERRORS.unauthorized.status).toBe(401)
    expect(PROTOCOL_ERRORS.invalid_transition.status).toBe(409)
  })
  test('角色领取的错误码（add-role-claims D17）：十一个登记了 HTTP 状态，credential_missing 只在本机产生', () => {
    const added = Object.fromEntries(
      [
        'role_unavailable',
        'role_mismatch',
        'role_not_found',
        'role_exists',
        'invalid_role',
        'role_kind_immutable',
        'role_not_authorized',
        'assigned_elsewhere',
        'not_handoffable',
        'stop_unconfirmed',
        'handoff_stale',
      ].map((code) => [code, PROTOCOL_ERRORS[code as keyof typeof PROTOCOL_ERRORS]]),
    )
    expect(added).toEqual({
      role_unavailable: { status: 403, kind: 'failure' },
      role_mismatch: { status: 403, kind: 'failure' },
      role_not_found: { status: 404, kind: 'failure' },
      role_exists: { status: 409, kind: 'failure' },
      invalid_role: { status: 422, kind: 'failure' },
      role_kind_immutable: { status: 409, kind: 'failure' },
      role_not_authorized: { status: 409, kind: 'failure' },
      assigned_elsewhere: { status: 409, kind: 'failure' },
      not_handoffable: { status: 409, kind: 'failure' },
      stop_unconfirmed: { status: 409, kind: 'failure' },
      handoff_stale: { status: 409, kind: 'failure' },
    })
    expect(CREDENTIAL_MISSING).toBe('credential_missing')
    expect(Object.hasOwn(PROTOCOL_ERRORS, CREDENTIAL_MISSING)).toBe(false)
    // 沿用的码不变。
    expect(PROTOCOL_ERRORS.claim_inactive).toEqual({ status: 409, kind: 'failure' })
  })
})

describe('读出的事件（add-role-claims D6）', () => {
  const submitted = {
    seq: 5,
    ts,
    type: 'task.submitted',
    workspace: 'ws/demo',
    task_id: 't_1',
    actor: 'user',
    payload: {
      submission_id: 's-0123456789abcdef',
      claim_id: 'c-0123456789abcdef',
      credential: { kind: 'user' },
      on_behalf_of: null,
      submit_key: `k:${'b'.repeat(64)}`,
      digest: 'a'.repeat(64),
      summary: '做完了',
      fields: [],
      deliverable_version: 'c'.repeat(16),
    },
  }
  test('task.submitted 的提交键与摘要在读出形态里可以缺省，落账形态仍然必填', () => {
    const { submit_key: _k, digest: _d, ...rest } = submitted.payload
    const stripped = { ...submitted, payload: rest }
    expect(ledgerEventSchema.safeParse(submitted).success).toBe(true)
    expect(taskEventOut.safeParse(submitted).success).toBe(true)
    expect(taskEventOut.safeParse(stripped).success).toBe(true)
    expect(ledgerEventSchema.safeParse(stripped).success).toBe(false)
    // 其余字段照样严格：未知键仍被拒。
    expect(taskEventOut.safeParse({ ...stripped, payload: { ...rest, extra: 1 } }).success).toBe(
      false,
    )
  })
  test('其他事件与落账形态相同', () => {
    const created = {
      seq: 1,
      ts,
      type: 'task.created',
      workspace: 'ws/global',
      task_id: 't_1',
      actor: 'user',
      payload: { contract },
    }
    expect(taskEventOut.safeParse(created).success).toBe(
      ledgerEventSchema.safeParse(created).success,
    )
    type Variant = { properties: { type: { const: string } } }
    const typesOf = (schema: z.ZodType) =>
      (((z.toJSONSchema(schema) as unknown as { oneOf?: Variant[] }).oneOf ?? []) as Variant[]).map(
        (v) => v.properties.type.const,
      )
    expect(typesOf(taskEventOut)).toEqual(typesOf(ledgerEventSchema))
    expect(typesOf(taskEventOut).length).toBeGreaterThan(1)
    // add-role-claims 第 1 节的四种新事件在读出形态里同样可读。
    for (const t of [
      'task.handed_off',
      'task.claim_expired',
      'task.trial_observed',
      'task.trial_finished',
    ]) {
      expect(typesOf(taskEventOut)).toContain(t)
    }
  })
})

describe('接口路径匹配（多参数，add-role-claims D4）', () => {
  test('任意个参数，按 URL 编码填入与解码', () => {
    const template = '/v1/roles/:id/trials/:run'
    expect(fillPath(template, { id: 'bot-a', run: 'r 1/2' })).toBe(
      '/v1/roles/bot-a/trials/r%201%2F2',
    )
    expect(matchPath(template, '/v1/roles/bot-a/trials/r%201%2F2')).toEqual({
      ok: true,
      params: { id: 'bot-a', run: 'r 1/2' },
    })
    expect(matchPath(template, '/v1/roles/bot-a/trials')).toBeNull()
    expect(matchPath(template, '/v1/roles/bot-a/trials/r1/extra')).toBeNull()
    expect(matchPath(template, '/v1/roles/%E0%A4%A/trials/r1')).toEqual({ ok: false })
    expect(() => fillPath(template, { id: 'bot-a' })).toThrow('缺少参数 run')
    expect(fillPath('/v1/tasks', {})).toBe('/v1/tasks')
    expect(matchPath('/v1/tasks/:id', '/v1/tasks/t_1')).toEqual({ ok: true, params: { id: 't_1' } })
    // 模板里的固定部分按字面比较。
    expect(matchPath('/v1/a.b', '/v1/aXb')).toBeNull()
  })
  test('统一参数名后比较模板', () => {
    expect(routeKey('get', '/v1/roles/:id/trials/:run')).toBe('GET /v1/roles/:/trials/:')
    expect(routeKey('GET', '/v1/tasks/:task')).toBe(routeKey('GET', '/v1/tasks/:id'))
  })
})

describe('端点清单与 JSON Schema 导出', () => {
  test('端点', () => {
    const list = Object.entries(ENDPOINTS).map(([, d]) => `${d.method} ${d.path}`)
    expect(list).toEqual([
      'GET /v1/binding',
      'POST /v1/tasks/:id/report',
      'GET /v1/inbox',
      'POST /v1/inbox/:id/act',
      'GET /v1/health',
      'GET /v1/hub/status',
      'POST /v1/hub/rebuild',
      'GET /v1/hub/tokens',
      'POST /v1/hub/tokens/:id/revoke',
      'POST /v1/workspaces',
      'GET /v1/roles',
      'GET /v1/roles/:id',
      'POST /v1/roles',
      'POST /v1/roles/:id',
      'POST /v1/roles/:id/remove',
      'GET /v1/bot-progress',
      'GET /v1/bots',
      'GET /v1/bots/:id',
      'POST /v1/bots',
      'POST /v1/bots/:id',
      'POST /v1/bots/lists/try',
      'POST /v1/bots/:id/remove',
      'POST /v1/bots/:id/sync',
      'GET /v1/bots/:id/versions',
      'GET /v1/bots/:id/versions/:commit',
      'POST /v1/bots/:id/export',
      'GET /v1/bots/:id/versions/:commit/restore',
      'POST /v1/bots/:id/restore',
      'POST /v1/bots/:id/check-answers',
      'POST /v1/roles/:id/credentials',
      'POST /v1/role-credentials/:id/revoke',
      'POST /v1/roles/:id/trials',
      'GET /v1/roles/:id/trials/:run',
      'POST /v1/roles/:id/wake-test',
      'POST /v1/sources/:id/probe',
      'POST /v1/ui/login-code',
      'POST /v1/telegram/link-code',
      'POST /v1/telegram/unlink',
      'POST /v1/delivery-tasks',
      'GET /v1/tasks',
      'GET /v1/tasks/:id',
      'GET /v1/events/:id',
      'POST /v1/kb/search',
      'POST /v1/kb/get',
      'POST /v1/kb/research',
      'POST /v1/tasks/:id/cancel',
      'POST /v1/tasks/:id/retry',
      'POST /v1/tasks/:id/reply',
      'POST /v1/tasks/:id/claim',
      'POST /v1/tasks/claim-next',
      'POST /v1/tasks/:id/handoff',
      'POST /v1/tasks/:id/accept',
      'POST /v1/tasks/:id/evidence',
      'POST /v1/tasks/:id/return',
      'GET /v1/events',
      'POST /v1/mcp',
      'GET /v1/mcp',
      'POST /v1/mcp/:code',
      'GET /v1/mcp/:code',
      'POST /v1/data/:source',
      'GET /v1/data/:source',
      'GET /v1/sources',
      'GET /v1/sources/:id',
      'POST /v1/sources',
      'POST /v1/sources/:id',
      'POST /v1/sources/:id/remove',
      'POST /v1/sources/:id/keys',
      'POST /v1/source-keys/:key/revoke',
      'POST /v1/suggestions',
      'GET /v1/suggestions',
      'GET /v1/suggestions/:id',
      'POST /v1/suggestions/:id/approve',
      'POST /v1/suggestions/:id/reject',
      'POST /v1/suggestions/:id/revert',
      'GET /v1/knowledge/auto-apply',
      'POST /v1/knowledge/auto-apply',
      'GET /v1/reports/daily',
      'GET /v1/outcomes',
      'GET /v1/outcomes/:id',
    ])
    expect(Object.values(ENDPOINTS).filter((d) => !d.auth)).toHaveLength(1)
  })

  test('每个接口都声明角色凭据能否调用；按范围放行的只有二十个（add-role-claims D4，add-bot-access 加网络入口两条，add-observations-and-triage 加数据三条、建议三条，add-reviewed-knowledge 加写外部调研一条，add-bot-connect 加领下一件与专用地址三条）', () => {
    for (const def of Object.values(ENDPOINTS)) {
      expect(ENDPOINT_ROLE_ACCESS).toContain(def.role)
    }
    const scoped = Object.entries(ENDPOINTS)
      .filter(([, def]) => def.role === 'scoped')
      .map(([name]) => name)
    expect(scoped.sort()).toEqual(
      [
        'session-binding',
        'tasks-list',
        'tasks-show',
        'tasks-claim',
        'tasks-report',
        'delivery-tasks-create',
        'kb-search',
        'kb-get',
        'kb-research-write',
        'mcp',
        'mcp-stream',
        'mcp-connect',
        'mcp-connect-stream',
        'tasks-claim-next',
        'data-put',
        'data-query',
        'sources-list',
        'suggestions-create',
        'suggestions-list',
        'suggestions-show',
      ].sort(),
    )
  })

  test('schemas/ 下包含 tasks、events、protocol、config', () => {
    const files = Object.keys(jsonSchemas())
    for (const f of [
      'tasks/task.schema.json',
      'events/event.schema.json',
      'events/task.created.schema.json',
      'protocol/error.schema.json',
      'config/hub.schema.json',
      'config/principal.schema.json',
    ]) {
      expect(files).toContain(f)
    }
    for (const [name, def] of Object.entries(ENDPOINTS) as [
      EndpointName,
      { envelope?: string },
    ][]) {
      // 网络入口（envelope: 'mcp'）不用 /v1 信封，只导出一条指向 MCP 规范的说明
      if (def.envelope === 'mcp') {
        expect(files).toContain(`protocol/${name}.schema.json`)
        expect(files).not.toContain(`protocol/${name}.response.schema.json`)
      } else {
        expect(files).toContain(`protocol/${name}.response.schema.json`)
      }
    }
  })

  test('任务视图里的合同只有真正必填的字段', () => {
    const view = jsonSchemas()['tasks/task.schema.json'] as {
      properties: { contract: { required: string[] } }
    }
    const s = view.properties.contract
    expect(s.required.sort()).toEqual(['deliverable', 'goal', 'kind', 'owner', 'workspace'])
  })
})

describe('守护进程配置', () => {
  const setup = (files: Record<string, string>) => {
    const home = tempHome()
    mkdirSync(join(home, 'config'), { recursive: true })
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(home, 'config', name), content)
    return home
  }

  test('文件不存在时取默认值', async () => {
    const home = setup({})
    expect(await loadHubConfig(home)).toEqual({
      ok: true,
      data: {
        port: 7477,
        heartbeat_interval_s: 300,
        backup_keep: 14,
        backup_at: '03:30',
      },
    })
  })

  test('合法配置', async () => {
    const home = setup({
      'hub.yaml': 'port: 8000\nheartbeat_url: https://hc-ping.com/abc\nbackup_at: "23:05"\n',
    })
    const hub = await loadHubConfig(home)
    expect(hub.ok && hub.data.port).toBe(8000)
    expect(hub.ok && resolveHubUrl(hub.data)).toBe('http://127.0.0.1:8000')
  })

  test.each([
    ['hub.yaml', 'port: 70000\n', 'port'],
    ['hub.yaml', 'backup_at: "3:30"\n', 'backup_at'],
    ['hub.yaml', 'heartbeat_url: ftp://x\n', 'heartbeat_url'],
    ['hub.yaml', 'backup_kep: 3\n', ''],
  ])('非法 %s：%s 错误带字段路径', async (file, content, field) => {
    const home = setup({ [file]: content })
    const r = await loadHubConfig(home)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.code).toBe('invalid_config')
      const issues = r.error.details as { file: string; field?: string }[]
      expect(issues[0]?.file).toBe(`config/${file}`)
      expect(issues[0]?.field ?? '').toBe(field)
    }
  })

  test('不认识的字段：报错写明是哪一个，列出能写的设置项', async () => {
    const hub = await loadHubConfig(setup({ 'hub.yaml': 'backup_kep: 3\n' }))
    if (hub.ok) throw new Error('应当报错')
    expect(hub.error.message).toContain('不认识的设置项 backup_kep，请删掉或改对名字')
    expect(hub.error.message).toContain('backup_keep')
  })

  test('以前给执行节点用的两项还写着：照常启动，读到了也不用', async () => {
    const hub = await loadHubConfig(
      setup({ 'hub.yaml': 'port: 8000\nlease_ttl_s: 60\nlease_wait_max_s: 30\n' }),
    )
    expect(hub.ok && hub.data.port).toBe(8000)
  })

  test('YAML 语法错误', async () => {
    const r = await loadHubConfig(setup({ 'hub.yaml': 'port: [1\n' }))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe('invalid_config')
  })
})
