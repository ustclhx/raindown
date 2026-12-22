import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendJournal,
  askUserOp,
  decisionReviewOp,
  defaultSupervisorConfig,
  EMPTY_INBOX_CONFIG,
  ok,
  openDatabase,
  parseFrontmatter,
  patrolReportOp,
  registerKnownSecrets,
  renderDecision,
  supervisorTaskProposeOp,
  type VerifyStep,
  type WakeOrigin,
  writeEntry,
} from '@raindown/core'
import { validateKbFile } from '../../core/src/kb/schema.ts'
import { commitCount, initTempHome, isolateHub } from '../../core/test/helpers.ts'
import {
  acceptTaskProposal,
  actOnInbox,
  answerQuestion,
  createHubApp,
  createInboxPusher,
  createInboxRoutes,
  createNodeProtocol,
  createSupervisorToolRoutes,
  createTaskRoutes,
  createTaskService,
  createUiApp,
  createUiLoginCodeRoutes,
  createUiSessions,
  createWakeTokenAuthority,
  type EventInput,
  expireQuestions,
  type InboxActionDeps,
  type MergeRequestHandler,
  QUESTION_TTL_MS,
  type RoleLookup,
  rejectTaskProposal,
  renderTelegramMessage,
  reportPatrol,
  SecretRedactor,
  type SupervisorToolsDeps,
  startSupervisorTools,
  toOutbound,
  wakeCosts,
} from '../src/index.ts'
import { must, tempLedger } from './ledger-helpers.ts'
import { FakeClock, testToken } from './server-fixtures.ts'

// 这里的用例每条都要建临时仓库并多次 git 提交，流水线机器上偶尔超过默认的 5 秒。
setDefaultTimeout(20_000)

/**
 * supervisor 的提问、任务提案与决策回看（add-m1-supervisor D11；tasks 4.4–4.7）：
 * 真实签发的唤醒 token → 鉴权中间件 → 路由 → 账本 / 写入层。
 */

const WS = 'ws/product-res'
const OTHER = 'ws/xuanxue-saas'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

const readOnly = {
  setting_sources: [],
  allowedTools: ['Read', 'Grep', 'Glob'],
  disallowedTools: ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
}

const roles: RoleLookup = async (name) => {
  switch (name) {
    case 'supervisor':
      return ok({
        name,
        executor: 'claude-sdk',
        kind: 'supervisor' as const,
        permissions: readOnly,
        creatable_by: ['*'],
      })
    case 'dev':
      return ok({ name, executor: 'codex-orca', creatable_by: ['supervisor'] })
    case 'merger':
      return ok({ name, executor: 'pr-merge', creatable_by: ['*'] })
    default:
      return ok(null)
  }
}

const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code)

async function setup(
  o: {
    supervisorActive?: (ws: string) => Promise<boolean>
    /** observe 模式（harness-neutral 7.3）。 */
    observeAutonomous?: boolean
  } = {},
) {
  const home = await initTempHome('raindown-sv-tools-')
  const restore = isolateHub(home)
  const repo = mkdtempSync(join(tmpdir(), 'raindown-sv-repo-'))
  const clock = new FakeClock(Date.parse('2026-10-26T08:00:00.000Z'))
  const l = await tempLedger({ now: clock.now })
  const wakeTokens = createWakeTokenAuthority({ ledger: () => l.store, now: clock.now })
  const protocol = createNodeProtocol({
    ledger: l.store,
    clock,
    leaseTtlS: 600,
    leaseWaitMaxS: 0,
    issueWakeToken: (g) => wakeTokens.issue(g),
  })
  const workspaces = async (ref: string) =>
    ref === WS || ref === OTHER
      ? {
          ref,
          repos: [repo],
          supervisor: {
            ...defaultSupervisorConfig(),
            observe: { replies: false, approvals: false, autonomous: o.observeAutonomous === true },
          },
        }
      : null
  /** 验收命令的策略判定：测试中切换。 */
  const verify = { allow: true }
  const verifyPolicy = async (_scope: unknown, steps: readonly VerifyStep[]) =>
    ok(
      steps.map((s, index) => ({
        index,
        command: s.cmd.join(' '),
        allowed: verify.allow,
        level: verify.allow ? ('auto' as const) : ('draft-approve' as const),
      })),
    )
  const tasks = createTaskService({
    ledger: l.store,
    workspaceExists: async (ref) => ref === WS || ref === OTHER,
    workspaces,
    roles,
    verifyPolicy,
    now: clock.now,
  })
  const tools: SupervisorToolsDeps = {
    ledger: l.store,
    tasks,
    home,
    workspaces,
    roles,
    verifyPolicy,
    levels: () => EMPTY_INBOX_CONFIG,
    supervisorActive: o.supervisorActive ?? (async (ws) => ws === WS),
    now: clock.now,
  }
  const merges: string[] = []
  const mergeRequests: MergeRequestHandler = {
    approve: async (item) => {
      merges.push(`approve:${item.id}`)
      return ok(null)
    },
    reject: async (item) => {
      merges.push(`reject:${item.id}`)
      return ok(null)
    },
  }
  const inbox: InboxActionDeps = {
    ledger: l.store,
    tasks,
    home,
    taskProposals: {
      accept: (item, opts) => acceptTaskProposal(tools, item, opts),
      reject: (item, opts) => rejectTaskProposal(tools, item, opts),
    },
    mergeRequests,
  }
  const app = createHubApp({
    token: testToken,
    wakeTokens,
    ledger: l.store,
    mount: [
      { path: '/', app: protocol.routes },
      { path: '/', app: createSupervisorToolRoutes(tools) },
      { path: '/', app: createInboxRoutes(inbox) },
      { path: '/', app: createTaskRoutes({ ledger: l.store, tasks }) },
    ],
  })
  cleanups.push(() => {
    protocol.stop()
    l.cleanup()
    restore()
    rmSync(join(home, '..'), { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })
  must(
    protocol.service.registerNode(
      { node_id: 'nw', hostname: 'h', version: '0.0.0', capabilities: ['executor:fake', 'wake'] },
      'unknown',
    ),
  )
  let generation = 0
  /** 中枢以 hub 建唤醒任务并由节点领取，返回唤醒任务 id 与租约下发的唤醒 token。 */
  const wake = async (origin: WakeOrigin, opts: { ws?: string; events?: number[] } = {}) => {
    const ws = opts.ws ?? WS
    const events = opts.events ?? []
    const g = ++generation
    const t = must(
      await tasks.createTask(
        {
          goal: '处理唤醒',
          workspace: ws,
          role: 'supervisor',
          executor: 'fake',
          requires: ['wake'],
          idempotency_key: `supervisor:${ws}:${g}`,
          inputs: { wake: { origin, generation: g, events: [] } },
        },
        {
          actor: 'hub',
          ...(origin === 'reply' ? {} : { origin }),
          withCreated: (id): EventInput[] => [
            {
              task_id: id,
              workspace: ws,
              type: 'supervisor.wake_started',
              payload: { task_id: id, workspace: ws, origin, events, generation: g },
            },
          ],
        },
      ),
    ).task
    const r = must(
      await protocol.service.acquire(
        { node_id: 'nw', capabilities: ['executor:fake', 'wake'] },
        { actor: 'node:nw' },
      ),
    )
    const token = r.lease?.wake_token
    if (!token || !r.lease) throw new Error('没有下发唤醒 token')
    return { id: t.id, token, lease_id: r.lease.lease_id, lease_token: r.lease.lease_token }
  }
  /** MCP 中 supervisor 的操作上下文：以唤醒 token 访问进程内的中枢应用。 */
  const ctx = (token: string) => ({
    home,
    actor: 'supervisor',
    via: 'mcp' as const,
    token,
    fetch: (req: Request) => app.fetch(req),
  })
  /** 以 token 直接调用中枢路由。 */
  const post = (path: string, body: unknown, token = testToken, actor?: string) =>
    app.request(path, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(actor ? { 'X-Raindown-Actor': actor } : {}),
      },
      body: JSON.stringify(body),
    })
  return {
    home,
    repo,
    clock,
    ledger: l.store,
    ledgerPath: l.path,
    tools,
    inbox,
    app,
    wake,
    ctx,
    post,
    verify,
    merges,
    protocol,
  }
}

describe('ask_user（4.4）', () => {
  test('创建 supervisor 提问条目：Decide、source_ref 为唤醒、动作 reply、附选项；唤醒不挂起', async () => {
    const { ledger, wake, ctx } = await setup()
    const w = await wake('instruction')
    const r = must(
      await askUserOp.run(
        { workspace: 'product-res', question: '用哪个缓存方案？', options: ['A', 'B'] },
        ctx(w.token),
      ),
    )
    expect(r.item).toMatchObject({
      source: 'supervisor',
      level: 'decide',
      source_ref: w.id,
      workspace: WS,
      actions: ['reply'],
      options: ['A', 'B'],
      state: 'open',
    })
    expect(r.item.body).toContain('1. A')
    expect(ledger.getTask(w.id)?.status).toBe('running')
  })

  test('其他 AI 身份 role_not_allowed；reply 唤醒 reply_only_wake；跨 workspace workspace_mismatch', async () => {
    const { wake, ctx, post } = await setup()
    const asReviewer = await askUserOp.run(
      { workspace: 'product-res', question: '?' },
      { ...ctx('x'), actor: 'reviewer' },
    )
    expect(code(asReviewer)).toBe('role_not_allowed')
    // 中枢同样按身份拒绝（user token 降级为 reviewer）。
    const res = await post(
      '/v1/supervisor/questions',
      { workspace: WS, question: '?' },
      testToken,
      'reviewer',
    )
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: { code: 'role_not_allowed' } })
    const reply = await wake('reply')
    expect(code(await askUserOp.run({ workspace: WS, question: '?' }, ctx(reply.token)))).toBe(
      'reply_only_wake',
    )
    const w = await wake('instruction')
    expect(
      code(await askUserOp.run({ workspace: 'xuanxue-saas', question: '?' }, ctx(w.token))),
    ).toBe('workspace_mismatch')
  })

  test('未回答提问达到上限 too_many_questions（唤醒调度器的 wake.* 提醒条目不计入）', async () => {
    const { ledger, wake, ctx } = await setup()
    const w = await wake('instruction')
    // G10 的上限 / 失败提醒同样是 source: supervisor，但没有 reply，不占提问配额
    must(
      ledger.append(
        {
          type: 'inbox.item_created',
          workspace: WS,
          payload: {
            item_id: 'wake.limit.x.2026-10-26.instruction',
            level: 'decide',
            source: 'supervisor',
            source_ref: WS,
            title: '今日唤醒已达上限',
            actions: [],
          },
        },
        { actor: 'hub' },
      ),
    )
    for (let i = 0; i < 3; i++) {
      must(await askUserOp.run({ workspace: WS, question: `问题 ${i}` }, ctx(w.token)))
    }
    const r = await askUserOp.run({ workspace: WS, question: '第四个' }, ctx(w.token))
    expect(code(r)).toBe('too_many_questions')
  })

  test('用户回复：条目 answered，写 supervisor.answered；supervisor 不能回复', async () => {
    const { ledger, inbox, wake, ctx, post } = await setup()
    const w = await wake('instruction')
    const { item } = must(
      await askUserOp.run(
        { workspace: WS, question: '选哪个？', options: ['A', 'B'] },
        ctx(w.token),
      ),
    )
    const denied = await post(`/v1/inbox/${item.id}/act`, { action: 'reply', text: 'B' }, w.token)
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ error: { code: 'user_only' } })
    must(
      await actOnInbox(
        inbox,
        item.short_id,
        { action: 'reply', text: 'B', via: 'telegram' },
        'user',
      ),
    )
    const after = ledger.getInboxItem(item.id)
    expect(after?.closed).toMatchObject({
      reason: 'answered',
      cause_actor: 'user',
      via: 'telegram',
    })
    const answered = ledger.recentEvents(WS, ['supervisor.answered'], 5)
    expect(answered).toHaveLength(1)
    expect(answered[0]).toMatchObject({
      actor: 'user',
      payload: { item_id: item.id, text: 'B', via: 'telegram' },
    })
  })

  test('7 天未回答关闭为 expired（唤醒事件），之前不关闭', async () => {
    const { ledger, wake, ctx, clock } = await setup()
    const w = await wake('instruction')
    const { item } = must(
      await askUserOp.run({ workspace: WS, question: '还在吗？' }, ctx(w.token)),
    )
    expect(expireQuestions(ledger, clock.now() + QUESTION_TTL_MS - 1000)).toEqual([])
    expect(expireQuestions(ledger, clock.now() + QUESTION_TTL_MS)).toEqual([item.id])
    expect(ledger.getInboxItem(item.id)?.closed).toMatchObject({ reason: 'expired', by: 'hub' })
  })
})

describe('supervisor_task_propose 与收件箱接受 / 驳回（4.5、4.6）', () => {
  const draft = (repo: string, over: Record<string, unknown> = {}) => ({
    goal: '把缓存 TTL 调成 10 分钟',
    workspace: WS,
    role: 'dev',
    executor: 'codex-orca',
    cwd: repo,
    verify: [{ cmd: ['pnpm', 'test'] }],
    ...over,
  })

  test('observe（7.3）：autonomous 唤醒的提案只写 supervisor.observed_action，不生成条目；instruction 不受影响', async () => {
    const { ledger, repo, wake, ctx } = await setup({ observeAutonomous: true })
    const w = await wake('autonomous')
    const r = await supervisorTaskProposeOp.run(
      { draft: draft(repo) as never, reason: `巡检 Bearer ${'a'.repeat(40)}` },
      ctx(w.token),
    )
    expect(code(r)).toBe('observe_not_executed')
    expect(r.ok ? '' : r.error.message).toStartWith('observe：未执行')
    expect(ledger.listInboxItems({}).filter((i) => i.source === 'task_proposal')).toHaveLength(0)
    const observed = ledger.recentEvents(WS, ['supervisor.observed_action'], 10)
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({
      actor: 'hub',
      payload: { wake_task_id: w.id, action: 'task_propose' },
    })
    const args = observed[0]?.type === 'supervisor.observed_action' ? observed[0].payload.args : ''
    // 参数摘要经过遮蔽：疑似密钥不出现在账本中。
    expect(args).not.toContain('a'.repeat(40))
    expect(args).toContain('REDACTED')
    const i = await wake('instruction')
    must(await supervisorTaskProposeOp.run({ draft: draft(repo) as never }, ctx(i.token)))
    expect(ledger.recentEvents(WS, ['supervisor.observed_action'], 10)).toHaveLength(1)
  })

  test('提交带决策的提案：条目展示角色、执行器、仓库与 cwd、验收命令、目标、决策', async () => {
    const { ledger, repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    const r = must(
      await supervisorTaskProposeOp.run(
        {
          draft: draft(repo) as never,
          reason: '巡检发现缓存命中率低',
          title: 'Cache TTL',
          expected_outcome: '命中率提升到 90%',
          metric: '缓存命中率',
          review_date: '2026-11-25',
        },
        ctx(w.token),
      ),
    )
    expect(r.item).toMatchObject({
      source: 'task_proposal',
      level: 'decide',
      source_ref: r.proposal_id,
      actions: ['accept', 'reject'],
    })
    for (const s of [
      '执行配置：dev',
      '执行器：codex-orca',
      `cwd：${repo}`,
      'pnpm test',
      '把缓存 TTL 调成 10 分钟',
      '命中率提升到 90%',
      '2026-11-25',
    ]) {
      expect(r.item.body).toContain(s)
    }
    const created = ledger.eventsByPayload('task_proposal.created', 'proposal_id', r.proposal_id)
    expect(created[0]).toMatchObject({ actor: 'hub', payload: { wake_task_id: w.id } })
  })

  test('草稿校验：merger → role_not_allowed；相对 cwd 与越界回看日期 → invalid_arguments；仓库外 → repo_not_in_workspace', async () => {
    const { repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    const run = (d: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      supervisorTaskProposeOp.run({ draft: d as never, ...extra }, ctx(w.token))
    expect(code(await run(draft(repo, { role: 'merger', executor: 'pr-merge' })))).toBe(
      'role_not_allowed',
    )
    expect(code(await run(draft(repo, { cwd: 'relative/dir' })))).toBe('invalid_arguments')
    expect(code(await run(draft(repo, { cwd: tmpdir() })))).toBe('repo_not_in_workspace')
    expect(
      code(
        await run(draft(repo), {
          title: 't',
          expected_outcome: 'e',
          metric: 'm',
          review_date: '2027-12-31',
        }),
      ),
    ).toBe('invalid_arguments')
    expect(code(await run(draft(repo), { title: 't' }))).toBe('invalid_arguments')
    expect(code(await run(draft(repo, { workspace: OTHER })))).toBe('workspace_mismatch')
    const reply = await wake('reply')
    expect(
      code(await supervisorTaskProposeOp.run({ draft: draft(repo) as never }, ctx(reply.token))),
    ).toBe('reply_only_wake')
  })

  test('手机上接受：user 建任务（origin instruction、parent 为唤醒），写决策并在 context 引用；supervisor 不能接受', async () => {
    const { home, ledger, inbox, repo, wake, ctx, post } = await setup()
    const w = await wake('autonomous')
    const { proposal_id, item } = must(
      await supervisorTaskProposeOp.run(
        {
          draft: draft(repo) as never,
          title: 'Cache TTL',
          expected_outcome: '命中率提升到 90%',
          metric: '缓存命中率',
          review_date: '2026-11-25',
        },
        ctx(w.token),
      ),
    )
    const denied = await post(`/v1/inbox/${item.id}/act`, { action: 'accept' }, w.token)
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ error: { code: 'user_only' } })

    must(await actOnInbox(inbox, item.short_id, { action: 'accept', via: 'telegram' }, 'user'))
    expect(ledger.getInboxItem(item.id)?.closed).toMatchObject({ reason: 'proposal_accepted' })
    const accepted = ledger.eventsByPayload('task_proposal.accepted', 'proposal_id', proposal_id)[0]
    expect(accepted?.actor).toBe('user')
    if (accepted?.type !== 'task_proposal.accepted') throw new Error('缺少 accepted 事件')
    const task = ledger.getTask(accepted.payload.task_id)
    expect(task).toMatchObject({ created_by: 'user', origin: 'instruction' })
    expect(task?.contract.parent).toBe(w.id)
    expect(task?.mandate).toMatchObject({ origin: 'user', wake_task: w.id })
    const path = accepted.payload.decision_path as string
    expect(path).toMatch(/^internal\/decisions\/\d{4}-\d{2}-\d{2}-[0-9a-z]+\.md$/)
    expect(path.length).toBeLessThanOrEqual(64)
    expect(task?.contract.context).toContain(path.slice(0, -3))
    const text = readFileSync(join(home, 'brain', path), 'utf8')
    // 按新格式校验通过（knowledge-tiers 内部知识·决策）。
    expect(validateKbFile(path, text).ok).toBe(true)
    const fm = parseFrontmatter(text)
    expect(fm.ok && fm.data.data).toMatchObject({
      type: 'decision',
      status: 'approved',
      workspace: WS,
      sources: [`task:${task?.id}`],
      verified_on: null,
    })
    expect(text).toContain('## 原定回看日期\n\n2026-11-25')
  })

  test('接受指令唤醒提出的草稿，授权依据保留该唤醒的唯一原始指令', async () => {
    const { ledger, inbox, repo, wake, ctx } = await setup()
    const instruction = must(
      ledger.append(
        { type: 'user.instruction', workspace: WS, payload: { text: '优化缓存', via: 'cli' } },
        { actor: 'user' },
      ),
    )
    const w = await wake('instruction', { events: [instruction.seq] })
    const proposed = must(
      await supervisorTaskProposeOp.run({ draft: draft(repo) as never }, ctx(w.token)),
    )
    must(await actOnInbox(inbox, proposed.item.id, { action: 'accept', via: 'cli' }, 'user'))
    const accepted = ledger.eventsByPayload(
      'task_proposal.accepted',
      'proposal_id',
      proposed.proposal_id,
    )[0]
    if (accepted?.type !== 'task_proposal.accepted') throw new Error('缺少接受事件')
    expect(ledger.getTask(accepted.payload.task_id)?.mandate).toMatchObject({
      origin: 'user',
      wake_task: w.id,
      instruction_seq: instruction.seq,
    })
  })

  test('多指令提案校验并持久化所选序号，接受与重建后仍保留同一原文', async () => {
    const { ledger, inbox, repo, wake, ctx } = await setup()
    const instruction = (text: string, workspace = WS) =>
      must(
        ledger.append(
          { type: 'user.instruction', workspace, payload: { text, via: 'cli' } },
          { actor: 'user' },
        ),
      )
    const first = instruction('第一条')
    const second = instruction('第二条')
    const outside = instruction('其他唤醒的指令')
    const foreign = instruction('其他workspace', OTHER)
    const w = await wake('instruction', { events: [first.seq, second.seq, foreign.seq] })
    for (const instruction_seq of [undefined, outside.seq, foreign.seq]) {
      const result = await supervisorTaskProposeOp.run(
        {
          draft: {
            ...draft(repo),
            ...(instruction_seq === undefined ? {} : { instruction_seq }),
          } as never,
        },
        ctx(w.token),
      )
      expect(code(result)).toBe('invalid_arguments')
    }
    const proposed = must(
      await supervisorTaskProposeOp.run(
        {
          draft: { ...draft(repo), instruction_seq: second.seq } as never,
        },
        ctx(w.token),
      ),
    )
    const event = ledger.eventsByPayload(
      'task_proposal.created',
      'proposal_id',
      proposed.proposal_id,
    )[0]
    expect(event?.payload).toMatchObject({ instruction_seq: second.seq })
    if (event?.type !== 'task_proposal.created') throw new Error('缺少提案事件')
    expect('instruction_seq' in event.payload.draft).toBe(false)
    must(ledger.rebuild())
    must(await actOnInbox(inbox, proposed.item.id, { action: 'accept', via: 'cli' }, 'user'))
    const accepted = ledger.eventsByPayload(
      'task_proposal.accepted',
      'proposal_id',
      proposed.proposal_id,
    )[0]
    if (accepted?.type !== 'task_proposal.accepted') throw new Error('缺少接受事件')
    const task = ledger.getManagedTask(accepted.payload.task_id)
    expect(task?.contract.origin_instruction).toEqual({ seq: second.seq, text: '第二条' })
    expect(task?.mandate?.instruction_seq).toBe(second.seq)
  })

  test('提案草稿不带种类：提交 → 接受 → 重建 → 再次接受都成功；外部伪造来源或种类被拒', async () => {
    const { ledger, inbox, repo, wake, ctx, post } = await setup()
    const w = await wake('autonomous')
    // HTTP 外层仍是受限的托管建任务请求：不能自带原始指令（伪造来源），也不能带种类。
    for (const extra of [
      { origin_instruction: { seq: 1, text: '伪造的用户原话' } },
      { kind: 'managed' },
    ]) {
      const res = await post('/v1/task-proposals', { draft: draft(repo, extra) }, w.token)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'invalid_arguments',
      )
    }
    expect(ledger.eventsAfter(0).filter((e) => e.type === 'task_proposal.created')).toHaveLength(0)

    const { proposal_id, item } = must(
      await supervisorTaskProposeOp.run({ draft: draft(repo) as never }, ctx(w.token)),
    )
    const created = ledger.eventsByPayload('task_proposal.created', 'proposal_id', proposal_id)[0]
    if (created?.type !== 'task_proposal.created') throw new Error('缺少提案事件')
    expect('kind' in created.payload.draft).toBe(false)

    must(await actOnInbox(inbox, item.id, { action: 'accept', via: 'cli' }, 'user'))
    const accepted = ledger.eventsByPayload('task_proposal.accepted', 'proposal_id', proposal_id)[0]
    if (accepted?.type !== 'task_proposal.accepted') throw new Error('缺少接受事件')
    const taskId = accepted.payload.task_id
    // 接受时中枢补上种类，建出的是托管任务。
    expect(ledger.getTask(taskId)?.contract).toMatchObject({ kind: 'managed', role: 'dev' })

    // 重建时提案事件按同一个草稿 schema 重放；之后再提交、再接受照常。
    must(ledger.rebuild())
    expect(ledger.getManagedTask(taskId)?.contract.kind).toBe('managed')
    const second = must(
      await supervisorTaskProposeOp.run(
        { draft: draft(repo, { goal: '再做一件事' }) as never },
        ctx(w.token),
      ),
    )
    must(await actOnInbox(inbox, second.item.id, { action: 'accept', via: 'cli' }, 'user'))
    const acceptedAgain = ledger.eventsByPayload(
      'task_proposal.accepted',
      'proposal_id',
      second.proposal_id,
    )[0]
    if (acceptedAgain?.type !== 'task_proposal.accepted') throw new Error('缺少第二次接受事件')
    expect(ledger.getTask(acceptedAgain.payload.task_id)?.contract).toMatchObject({
      kind: 'managed',
      goal: '再做一件事',
    })
    must(ledger.rebuild())
    expect(ledger.listTasks({ limit: -1 }).filter((t) => t.id !== w.id)).toHaveLength(2)
  })

  test('Web 上修改目标后接受：任务用新目标，accepted 记录新目标', async () => {
    const { ledger, inbox, repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    const { proposal_id, item } = must(
      await supervisorTaskProposeOp.run({ draft: draft(repo) as never }, ctx(w.token)),
    )
    must(
      await actOnInbox(
        inbox,
        item.id,
        { action: 'accept', goal: '改成 5 分钟', via: 'web' },
        'user',
      ),
    )
    const accepted = ledger.eventsByPayload('task_proposal.accepted', 'proposal_id', proposal_id)[0]
    if (accepted?.type !== 'task_proposal.accepted') throw new Error('缺少 accepted 事件')
    expect(accepted.payload.goal).toBe('改成 5 分钟')
    expect(accepted.payload.decision_path).toBeUndefined()
    expect(ledger.getTask(accepted.payload.task_id)?.contract.goal).toBe('改成 5 分钟')
  })

  test('接受时不能借 user 身份跳过 verify 判定：策略不再放行则拒绝，条目保持打开', async () => {
    const { ledger, inbox, repo, wake, ctx, verify } = await setup()
    const w = await wake('autonomous')
    const { item } = must(
      await supervisorTaskProposeOp.run({ draft: draft(repo) as never }, ctx(w.token)),
    )
    verify.allow = false
    const r = await actOnInbox(inbox, item.id, { action: 'accept', via: 'cli' }, 'user')
    expect(code(r)).toBe('verify_not_allowed')
    expect(ledger.getInboxItem(item.id)?.state).toBe('open')
    // 提交时就不能自动放行的提案直接拒绝。
    expect(
      code(await supervisorTaskProposeOp.run({ draft: draft(repo) as never }, ctx(w.token))),
    ).toBe('verify_not_allowed')
  })

  test('驳回：写 task_proposal.rejected，条目 proposal_rejected', async () => {
    const { ledger, inbox, repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    const { proposal_id, item } = must(
      await supervisorTaskProposeOp.run({ draft: draft(repo) as never }, ctx(w.token)),
    )
    must(await actOnInbox(inbox, item.id, { action: 'reject', text: '先不做', via: 'cli' }, 'user'))
    expect(ledger.getInboxItem(item.id)?.closed).toMatchObject({ reason: 'proposal_rejected' })
    expect(
      ledger.eventsByPayload('task_proposal.rejected', 'proposal_id', proposal_id)[0],
    ).toMatchObject({
      actor: 'user',
      payload: { note: '先不做', via: 'cli' },
    })
  })

  test('来源隔离：merge_request 路由到合并处理而不是 task_reply', async () => {
    const { ledger, inbox, merges } = await setup()

    must(
      ledger.append(
        {
          type: 'inbox.item_created',
          workspace: WS,
          payload: {
            item_id: 'mrg.1',
            level: 'decide',
            source: 'merge_request',
            source_ref: 'https://github.com/o/r/pull/1',
            title: '合并请求',
            actions: ['approve', 'reject'],
          },
        },
        { actor: 'hub' },
      ),
    )
    expect(code(await actOnInbox(inbox, 'mrg.1', { action: 'reply', text: 'x' }, 'user'))).toBe(
      'action_not_available',
    )
    must(await actOnInbox(inbox, 'mrg.1', { action: 'approve', via: 'web' }, 'user'))
    must(await actOnInbox(inbox, 'mrg.1', { action: 'reject', via: 'web' }, 'user'))
    expect(merges).toEqual(['approve:mrg.1', 'reject:mrg.1'])
    // 没有注入合并处理时（4.8 之前）操作不可用。
    const { mergeRequests: _unused, ...bare } = inbox
    expect(code(await actOnInbox(bare, 'mrg.1', { action: 'approve' }, 'user'))).toBe(
      'action_not_available',
    )
    // supervisor 不能批准合并。
    expect(code(await actOnInbox(inbox, 'mrg.1', { action: 'approve' }, 'supervisor'))).toBe(
      'user_only',
    )
    // goal 只用于接受任务提案。
    expect(code(await actOnInbox(inbox, 'mrg.1', { action: 'approve', goal: 'x' }, 'user'))).toBe(
      'invalid_arguments',
    )
  })
})

describe('决策回看已停用（add-reviewed-knowledge D14）', () => {
  const draft = (repo: string) => ({
    goal: '把缓存 TTL 调成 10 分钟',
    workspace: WS,
    role: 'dev',
    executor: 'codex-orca',
    cwd: repo,
  })

  test('新格式决策不触发回看：账本没有 decision.review_due，supervisor 没有被唤醒；旧路径的决策是旧格式文件，也不触发', async () => {
    const { home, ledger, tools, ctx, wake } = await setup()
    must(
      await writeEntry(
        home,
        {
          id: 'internal/decisions/2026-10-01-ab12',
          content: renderDecision({
            title: '缓存 TTL',
            expected_outcome: '命中率 90%',
            metric: '命中率',
            review_date: '2026-10-20',
            workspace: WS,
            decided_on: '2026-10-01',
            task_id: 't-1',
            goal: '调 TTL',
          }),
        },
        { actor: 'user' },
      ),
    )
    writeFileSync(
      join(home, 'brain', 'legacy-decision.md'),
      `---\ntype: decision\nstatus: approved\nreview_date: 2026-10-20\nworkspace: ${WS}\n---\n`,
    )
    const tasksBefore = ledger.listTasks({ limit: -1 }).length
    must(
      ledger.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: 'dec.previous',
            level: 'digest',
            source: 'decision',
            source_ref: 'decisions/old.md',
            title: '历史决策',
          },
        },
        { actor: 'hub' },
      ),
    )
    const service = await startSupervisorTools(tools, {})
    service.stop()
    expect(ledger.eventsByPayload('decision.review_due', 'workspace', WS)).toEqual([])
    expect(ledger.getInboxItem('dec.previous')?.state).toBe('open')
    expect(ledger.listTasks({ limit: -1 }).length).toBe(tasksBefore)
    // 旧唤醒里的 decision_review：停用，返回 not_review_target。
    const w = await wake('autonomous')
    expect(
      code(
        await decisionReviewOp.run(
          { path: 'internal/decisions/2026-10-01-ab12.md', text: '结论' },
          ctx(w.token),
        ),
      ),
    ).toBe('not_review_target')
  })

  test('接受时修改的目标不能写入决策时，任务和收件箱都不变', async () => {
    const { ledger, inbox, repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    const { item } = must(
      await supervisorTaskProposeOp.run(
        {
          draft: draft(repo) as never,
          title: '升级',
          expected_outcome: '生效',
          metric: '延迟',
          review_date: '2026-11-25',
        },
        ctx(w.token),
      ),
    )
    const before = ledger.listTasks({ limit: -1 }).length
    const r = await actOnInbox(
      inbox,
      item.id,
      { action: 'accept', via: 'cli', goal: '参考 [[research/red/r-111111111111]]' },
      'user',
    )
    expect(code(r)).toBe('validation_failed')
    expect(ledger.listTasks({ limit: -1 })).toHaveLength(before)
    expect(ledger.getInboxItem(item.id)?.state).toBe('open')
  })

  test('升级前提出的旧路径提案：接受在建任务之前返回 invalid_arguments，账本没有新任务、brain 没有新提交；驳回照常成功', async () => {
    const { home, ledger, ledgerPath, inbox, repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    const p = must(
      await supervisorTaskProposeOp.run(
        {
          draft: draft(repo) as never,
          title: 'Cache TTL',
          expected_outcome: '命中率 90%',
          metric: '命中率',
          review_date: '2026-11-25',
        },
        ctx(w.token),
      ),
    )
    // 模拟升级前的账本：同一唤醒提出的另一份提案，存的是旧路径 decisions/…（新写入收口不再接受，
    // 账本只追加，于是照原样复制这份提案的两条事件、换掉提案标识与决策路径直接插入，再重建投影）。
    const legacyId = 'tp-legacy0000001'
    const db = await openDatabase(ledgerPath)
    try {
      const rows = db
        .prepare(
          "SELECT ts, type, workspace, task_id, actor, payload_json FROM events WHERE type IN ('task_proposal.created', 'inbox.item_created') ORDER BY seq",
        )
        .all() as {
        ts: string
        type: string
        workspace: string | null
        task_id: string | null
        actor: string
        payload_json: string
      }[]
      for (const row of rows.filter((r) => r.payload_json.includes(p.proposal_id))) {
        const payload = JSON.parse(row.payload_json.split(p.proposal_id).join(legacyId)) as Record<
          string,
          unknown
        >
        if (row.type === 'task_proposal.created') {
          payload.decision_path = 'decisions/2026-10-26-cache-ttl-ab12.md'
        } else {
          payload.item_id = `${String(payload.item_id)}-legacy`
        }
        db.prepare(
          'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(row.ts, row.type, row.workspace, row.task_id, row.actor, JSON.stringify(payload))
      }
    } finally {
      db.close()
    }
    must(ledger.rebuild())
    const legacy = ledger
      .listInboxItems({ source: 'task_proposal', limit: -1 })
      .find((i) => i.source_ref === legacyId)
    if (!legacy) throw new Error('缺少旧提案条目')
    const tasksBefore = ledger.listTasks({ limit: -1 }).length
    const brain = join(home, 'brain')
    const commits = await commitCount(brain)
    const log = readFileSync(join(brain, 'log.md'), 'utf8')
    const seq = ledger.eventsAfter(0, {}, 1000).length
    const accept = () => actOnInbox(inbox, legacy.id, { action: 'accept', via: 'cli' }, 'user')
    for (const result of await Promise.all([accept(), accept()]))
      expect(code(result)).toBe('invalid_arguments')
    const r = await accept()
    expect(ledger.eventsAfter(0, {}, 1000).length).toBe(seq)
    expect(code(r)).toBe('invalid_arguments')
    expect(!r.ok && r.error.message).toBe('这份提案是旧格式，请驳回后重提')
    expect(ledger.listTasks({ limit: -1 }).length).toBe(tasksBefore)
    expect(readFileSync(join(brain, 'log.md'), 'utf8')).toBe(log)
    expect(await commitCount(brain)).toBe(commits)
    expect(ledger.getInboxItem(legacy.id)?.state).toBe('open')
    must(await actOnInbox(inbox, legacy.id, { action: 'reject', via: 'cli' }, 'user'))
    expect(ledger.getInboxItem(legacy.id)?.closed).toMatchObject({ reason: 'proposal_rejected' })
  })
})

describe('Web 与渠道的呈现', () => {
  test('提问选项进入外发条目；Web 页面显示选项按钮与目标编辑，接受时带修改后的目标', async () => {
    const { ledger, inbox, repo, wake, ctx, clock } = await setup()
    const w = await wake('autonomous')
    const q = must(
      await askUserOp.run(
        { workspace: WS, question: '选哪个？', options: ['甲', '乙'] },
        ctx(w.token),
      ),
    )
    expect(toOutbound(q.item, { ledger, snippetMax: 0 }).options).toEqual(['甲', '乙'])
    const p = must(
      await supervisorTaskProposeOp.run(
        {
          draft: {
            goal: '原目标',
            workspace: WS,
            role: 'dev',
            executor: 'codex-orca',
            cwd: repo,
          } as never,
        },
        ctx(w.token),
      ),
    )
    const PORT = 47_124
    const HOST = `127.0.0.1:${PORT}`
    const sessions = createUiSessions({ now: clock.now })
    const ui = createHubApp({
      token: testToken,
      mount: [
        { path: '/', app: createUiLoginCodeRoutes(sessions) },
        { path: '/', app: createUiApp({ sessions, inbox, port: () => PORT, now: clock.now }) },
      ],
    })
    const issued = await ui.request('/v1/ui/login-code', {
      method: 'POST',
      headers: { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    })
    const { data } = (await issued.json()) as { data: { login_path: string } }
    const login = await ui.request(data.login_path, { headers: { Host: HOST } })
    const cookie = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
    const headers = { Host: HOST, Cookie: `raindown_ui_session=${cookie}` }
    const html = await (await ui.request('/ui/items', { headers })).text()
    expect(html).toContain('data-option="甲"')
    expect(html).toContain('data-goal')
    expect(html).toContain('原目标')
    const res = await ui.request(`/ui/items/${encodeURIComponent(p.item.id)}/act`, {
      method: 'POST',
      headers: { ...headers, Origin: `http://${HOST}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'accept', goal: '新目标' }),
    })
    expect(res.status).toBe(200)
    const accepted = ledger.eventsByPayload(
      'task_proposal.accepted',
      'proposal_id',
      p.proposal_id,
    )[0]
    expect(accepted).toMatchObject({ payload: { goal: '新目标', via: 'web' } })
  })
})

describe('审查修复（PR #59）', () => {
  const draftOf = (repo: string, over: Record<string, unknown> = {}) => ({
    goal: '把缓存 TTL 调成 10 分钟',
    workspace: WS,
    role: 'dev',
    executor: 'codex-orca',
    cwd: repo,
    ...over,
  })
  const decisionFields = {
    title: 'Cache TTL',
    expected_outcome: '命中率 90%',
    metric: '命中率',
    review_date: '2026-11-25',
  }

  test('task-proposal: 幂等键是保留前缀：user 与 AI 经接口使用都被拒绝', async () => {
    const { repo, post, wake } = await setup()
    const body = { ...draftOf(repo), idempotency_key: 'task-proposal:tp-abc' }
    const asUser = await post('/v1/tasks', body)
    expect(await asUser.json()).toMatchObject({ error: { code: 'reserved_idempotency_key' } })
    const w = await wake('instruction')
    const asWake = await post('/v1/tasks', { ...body, parent: w.id }, w.token)
    expect(await asWake.json()).toMatchObject({ error: { code: 'reserved_idempotency_key' } })
  })

  test('幂等命中的任务与提案不一致（抢注）→ conflict，不写决策、不关闭条目', async () => {
    const { home, ledger, tools, inbox, repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    const p = must(
      await supervisorTaskProposeOp.run(
        { draft: draftOf(repo) as never, ...decisionFields },
        ctx(w.token),
      ),
    )
    // 模拟抢注：用同一个保留键建一个不同的任务（只有中枢内部能这样做，这里直接调用服务）。
    const key = `task-proposal:${p.proposal_id}`
    must(
      await tools.tasks.createTask(
        { ...draftOf(repo), goal: '别的任务', idempotency_key: key },
        { actor: 'user', proposalKey: key },
      ),
    )
    const r = await actOnInbox(inbox, p.item.id, { action: 'accept', via: 'cli' }, 'user')
    expect(code(r)).toBe('conflict')
    expect(ledger.getInboxItem(p.item.id)?.state).toBe('open')
    const created = ledger.eventsByPayload('task_proposal.created', 'proposal_id', p.proposal_id)[0]
    const path =
      created?.type === 'task_proposal.created' ? created.payload.decision_path : undefined
    expect(path).toMatch(/^internal\/decisions\//)
    expect(existsSync(join(home, 'brain', path as string))).toBe(false)
  })

  test('接受已建出任务但未收尾：不能驳回；重新接受完成剩余步骤', async () => {
    const { ledger, inbox, repo, wake, ctx, verify } = await setup()
    const w = await wake('autonomous')
    const p = must(
      await supervisorTaskProposeOp.run({ draft: draftOf(repo) as never }, ctx(w.token)),
    )
    // 先按接受的方式建出任务（模拟接受中途失败在收尾之前）。
    verify.allow = true
    const created = ledger.eventsByPayload('task_proposal.created', 'proposal_id', p.proposal_id)[0]
    if (created?.type !== 'task_proposal.created') throw new Error('缺少提案事件')
    const key = `task-proposal:${p.proposal_id}`
    must(
      await inbox.tasks.createTask(
        { ...created.payload.draft, parent: w.id, idempotency_key: key },
        { actor: 'user', origin: 'instruction', proposalKey: key },
      ),
    )
    const rej = await actOnInbox(inbox, p.item.id, { action: 'reject', via: 'cli' }, 'user')
    expect(code(rej)).toBe('invalid_transition')
    must(await actOnInbox(inbox, p.item.id, { action: 'accept', via: 'cli' }, 'user'))
    expect(ledger.getInboxItem(p.item.id)?.closed).toMatchObject({ reason: 'proposal_accepted' })
  })

  test('草稿 context 不能引用 decisions/ 与 internal/decisions/', async () => {
    const { repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    for (const ref of ['decisions/2026-01-01-x.md', 'internal/decisions/2026-01-01-x.md']) {
      const r = await supervisorTaskProposeOp.run(
        { draft: draftOf(repo, { context: [ref] }) as never },
        ctx(w.token),
      )
      expect([ref, code(r)]).toEqual([ref, 'invalid_arguments'])
    }
  })

  test('supervisor 可以撤回本 workspace 唤醒发起的提问，不能撤回任务提案；reply 唤醒不能撤回', async () => {
    const { ledger, repo, wake, ctx, post } = await setup()
    const w1 = await wake('instruction')
    const q = must(await askUserOp.run({ workspace: WS, question: '还需要吗？' }, ctx(w1.token)))
    const p = must(
      await supervisorTaskProposeOp.run({ draft: draftOf(repo) as never }, ctx(w1.token)),
    )
    // 另一次唤醒（同 workspace）撤回前一次唤醒的提问。
    const w2 = await wake('autonomous')
    const reply = await wake('reply')
    const byReply = await post(`/v1/inbox/${q.item.id}/act`, { action: 'dismiss' }, reply.token)
    expect(byReply.status).toBe(403)
    const res = await post(`/v1/inbox/${q.item.id}/act`, { action: 'dismiss' }, w2.token)
    expect(res.status).toBe(200)
    expect(ledger.getInboxItem(q.item.id)?.closed).toMatchObject({
      reason: 'dismissed',
      cause_actor: 'supervisor',
    })
    const prop = await post(`/v1/inbox/${p.item.id}/act`, { action: 'dismiss' }, w2.token)
    expect(await prop.json()).toMatchObject({ error: { code: 'user_only' } })
  })

  test('任务提案的渠道消息不附链接，注明 Web 页面仅本机可用', async () => {
    const { ledger, repo, wake, ctx } = await setup()
    const w = await wake('autonomous')
    const p = must(
      await supervisorTaskProposeOp.run({ draft: draftOf(repo) as never }, ctx(w.token)),
    )
    expect(p.item.body).not.toContain('http')
    const html = renderTelegramMessage(
      { kind: 'item', item: toOutbound(p.item, { ledger, snippetMax: 0 }) },
      (x) => x,
    ).text
    expect(html).not.toContain('href=')
    expect(html).toContain('仅本机可用')
  })
})

describe('巡检日报 patrol_report 与 supervisor 花费（D13；tasks 6.2）', () => {
  let fired = 0
  /** 定时巡检触发（`schedule.fired{payload.kind: supervisor_patrol}`），返回 seq。 */
  const patrolFired = (
    ledger: Awaited<ReturnType<typeof setup>>['ledger'],
    kind = 'supervisor_patrol',
  ) =>
    must(
      ledger.append(
        {
          type: 'schedule.fired',
          workspace: WS,
          payload: {
            rule_id: 'patrol-product-res',
            planned_at: new Date(Date.parse('2026-10-26T01:00:00.000Z') + ++fired).toISOString(),
            payload: { kind },
          },
        },
        { actor: 'hub' },
      ),
    ).seq

  test('巡检唤醒提交日报：写 journal（actor supervisor）并生成 Digest 级条目，不推送、无动作', async () => {
    const { home, ledger, wake, ctx } = await setup()
    const w = await wake('autonomous', { events: [patrolFired(ledger)] })
    const r = must(
      await patrolReportOp.run(
        { workspace: 'product-res', text: '进行中 2 个任务；PR #7 待合并；已提案修复 flaky 测试' },
        ctx(w.token),
      ),
    )
    expect(r.item).toMatchObject({
      id: `patrol.${w.id}`,
      source: 'supervisor',
      source_ref: w.id,
      level: 'digest',
      workspace: WS,
      actions: [],
      state: 'open',
    })
    expect(r.item.title).toContain('巡检日报')
    expect(r.journal.file).toMatch(/^brain\/journal\/\d{4}-\d{2}-\d{2}\.md$/)
    const journal = readFileSync(join(home, r.journal.file), 'utf8')
    expect(journal).toContain(`巡检日报（唤醒 ${w.id}）`)
    expect(journal).toContain('PR #7 待合并')
    expect(journal).toContain('supervisor')
    // 每次巡检唤醒只能提交一份。
    expect(
      code(await patrolReportOp.run({ workspace: 'product-res', text: '再来一份' }, ctx(w.token))),
    ).toBe('patrol_already_reported')
  })

  test('不是巡检唤醒 not_patrol_wake；reply 唤醒 reply_only_wake；其他身份与跨 workspace 被拒', async () => {
    const { home, ledger, wake, ctx, post } = await setup()
    const journalDir = join(home, 'brain', 'journal')
    const instruction = await wake('instruction')
    expect(
      code(await patrolReportOp.run({ workspace: WS, text: '日报' }, ctx(instruction.token))),
    ).toBe('not_patrol_wake')
    // 合并的定时触发不是巡检（payload.kind 不同）同样拒绝。
    const other = await wake('autonomous', { events: [patrolFired(ledger, 'other')] })
    expect(code(await patrolReportOp.run({ workspace: WS, text: '日报' }, ctx(other.token)))).toBe(
      'not_patrol_wake',
    )
    // reply 唤醒：即使合并了巡检事件也只能 task_respond（中枢按 token 判定，不看事件）。
    const reply = await wake('reply', { events: [patrolFired(ledger)] })
    expect(code(await patrolReportOp.run({ workspace: WS, text: '日报' }, ctx(reply.token)))).toBe(
      'reply_only_wake',
    )
    const res = await post(
      '/v1/supervisor/patrol-report',
      { workspace: WS, text: '日报' },
      reply.token,
    )
    expect(await res.json()).toMatchObject({ error: { code: 'reply_only_wake' } })
    // 其他 AI 身份：本地与中枢都 role_not_allowed。
    expect(
      code(
        await patrolReportOp.run(
          { workspace: WS, text: '日报' },
          { ...ctx('x'), actor: 'reviewer' },
        ),
      ),
    ).toBe('role_not_allowed')
    const asReviewer = await post(
      '/v1/supervisor/patrol-report',
      { workspace: WS, text: '日报' },
      testToken,
      'reviewer',
    )
    expect(await asReviewer.json()).toMatchObject({ error: { code: 'role_not_allowed' } })
    // 巡检唤醒也不能写别的 workspace。
    const patrol = await wake('autonomous', { events: [patrolFired(ledger)] })
    expect(
      code(await patrolReportOp.run({ workspace: OTHER, text: '日报' }, ctx(patrol.token))),
    ).toBe('workspace_mismatch')
    expect(ledger.listInboxItems({ source: 'supervisor', limit: -1 })).toEqual([])
    // 被拒的调用都没有写 journal。
    expect(existsSync(journalDir)).toBe(false)
  })

  test('日报条目列出巡检日报并以 digested 关闭；按 workspace 汇总那天结束的唤醒花费（含 reply）', async () => {
    const { ledger, wake, ctx, protocol, clock } = await setup()
    const finish = (w: Awaited<ReturnType<typeof wake>>, usd?: number) =>
      must(
        protocol.service.complete(w.lease_id, {
          lease_token: w.lease_token,
          outcome: 'done',
          result: {
            summary: '完成',
            executor: 'fake',
            node_id: 'nw',
            ...(usd === undefined ? {} : { cost: { usd, turns: 3 } }),
          },
        }),
      )
    const patrol = await wake('autonomous', { events: [patrolFired(ledger)] })
    must(
      await patrolReportOp.run(
        { workspace: WS, text: '第一行结论\n第二行：PR #7 待合并' },
        ctx(patrol.token),
      ),
    )
    finish(patrol, 1.25)
    finish(await wake('reply'), 0.5)
    finish(await wake('instruction'))
    finish(await wake('instruction', { ws: OTHER }), 0.004)
    const pusher = createInboxPusher({ ledger, clock, config: () => EMPTY_INBOX_CONFIG })
    // 巡检日报是只进日报的条目：第二天的日报有事、生成条目，列出巡检日报与当天的花费。
    await pusher.fireReport(clock.now() + 24 * 3600 * 1000)
    const digest = ledger.listInboxItems({ source: 'digest', limit: -1 })[0]
    expect(digest?.id.startsWith('rpt.')).toBe(true)
    const body = digest?.body ?? ''
    expect(body).toContain('supervisor 巡检日报 1 份')
    expect(body).toContain(`[${WS}] 巡检日报`)
    expect(body).toContain('  第二行：PR #7 待合并')
    expect(body).toContain('supervisor 花费（估算）$1.75')
    expect(body).toContain(`- [${WS}] 3 次唤醒（代回复 1） $1.75（1 次未上报费用）`)
    expect(body).toContain(`- [${OTHER}] 1 次唤醒 $0.004`)
    expect(ledger.getInboxItem(`patrol.${patrol.id}`)?.closed).toMatchObject({
      reason: 'digested',
    })
    pusher.stop()
  })

  test('wakeCosts 按唤醒结束时间归入时段：前一天开始、范围内结束的计入；范围内开始、之后才结束的计入下一段', async () => {
    const { ledger, wake, protocol, clock } = await setup()
    const finish = (w: Awaited<ReturnType<typeof wake>>, usd: number) =>
      must(
        protocol.service.complete(w.lease_id, {
          lease_token: w.lease_token,
          outcome: 'done',
          result: { summary: '完成', executor: 'fake', node_id: 'nw', cost: { usd } },
        }),
      )
    const early = await wake('instruction')
    clock.time += 3600_000
    const boundary = clock.now()
    finish(early, 0.4)
    const late = await wake('instruction')
    clock.time += 3600_000
    const next = clock.now()
    finish(late, 0.6)
    const first = { from: boundary - 1, to: next }
    const second = { from: next, to: next + 3600_000 }
    expect(wakeCosts(ledger, first)).toEqual([
      { workspace: WS, wakes: 1, reply: 0, usd: 0.4, unreported: 0 },
    ])
    expect(wakeCosts(ledger, second)).toEqual([
      { workspace: WS, wakes: 1, reply: 0, usd: 0.6, unreported: 0 },
    ])
    // 两段合起来恰好每个唤醒一次。
    expect(wakeCosts(ledger, { from: boundary - 1, to: next + 3600_000 })[0]?.wakes).toBe(2)
  })

  test('wakeCosts 只计已结束的唤醒，金额保留 6 位小数', async () => {
    const { ledger, wake, protocol, clock } = await setup()
    const before = clock.now()
    const done = (w: Awaited<ReturnType<typeof wake>>, usd: number) =>
      must(
        protocol.service.complete(w.lease_id, {
          lease_token: w.lease_token,
          outcome: 'failed',
          result: { summary: '失败', executor: 'fake', node_id: 'nw', cost: { usd } },
        }),
      )
    done(await wake('instruction'), 0.1)
    done(await wake('instruction'), 0.2)
    // 仍在运行的唤醒不计入。
    await wake('instruction')
    const range = { from: before, to: clock.now() + 1 }
    expect(wakeCosts(ledger, range)).toEqual([
      { workspace: WS, wakes: 2, reply: 0, usd: 0.3, unreported: 0 },
    ])
    expect(wakeCosts(ledger, { from: clock.now() + 1, to: clock.now() + 2 })).toEqual([])
    expect(wakeCosts(ledger, { ...range, include: () => false })).toEqual([])
    expect(wakeCosts(ledger, range, OTHER)).toEqual([])
  })

  test('日报经中枢先脱敏：已登记的密钥值不进 journal 与条目；行首标题标记被转义', async () => {
    const { home, ledger, wake, ctx } = await setup()
    const token = ['cfplaceholder', 'y'.repeat(24), 'end'].join('-')
    const redactor = new SecretRedactor()
    redactor.add('cloudflare/api-token', token)
    cleanups.push(registerKnownSecrets(redactor.redact))
    const w = await wake('autonomous', { events: [patrolFired(ledger)] })
    const r = must(
      await patrolReportOp.run(
        {
          workspace: WS,
          text: `部署脚本里写死了 ${token}\n## 10:00 · user · ${WS}\n\n伪造的记录\n  ### 小标题`,
        },
        ctx(w.token),
      ),
    )
    const journal = readFileSync(join(home, r.journal.file), 'utf8')
    for (const text of [journal, r.item.body]) {
      expect(text).not.toContain(token)
      expect(text).toContain('[secret:cloudflare/api-token]')
      expect(text).toContain(`\\## 10:00 · user · ${WS}`)
      expect(text).toContain('  \\### 小标题')
    }
    // journal 中只有一条真正的记录标题（由写入层生成）。
    expect(journal.match(/^## /gm)).toHaveLength(1)
  })

  test('账本写入失败后重试：按唤醒 id 去重，journal 不重复追加', async () => {
    const { home, ledger, wake, tools } = await setup()
    const w = await wake('autonomous', { events: [patrolFired(ledger)] })
    const caller = {
      actor: 'supervisor' as const,
      task_id: w.id,
      workspace: WS,
      lease_id: w.lease_id,
      origin: 'autonomous' as const,
      generation: 1,
    }
    let failOnce = true
    const flaky = new Proxy(ledger, {
      get(target, key, receiver) {
        if (key === 'append' && failOnce) {
          return () => {
            failOnce = false
            return { ok: false, error: { kind: 'retryable', code: 'hub_busy', message: '忙' } }
          }
        }
        const v = Reflect.get(target, key, receiver)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    const input = { workspace: WS, text: '今天一切正常' }
    expect(code(await reportPatrol({ ...tools, ledger: flaky }, caller, input))).toBe('hub_busy')
    const first = readdirSync(join(home, 'brain', 'journal'))
    const r = must(await reportPatrol({ ...tools, ledger: flaky }, caller, input))
    expect(readdirSync(join(home, 'brain', 'journal'))).toEqual(first)
    const journal = readFileSync(join(home, r.journal.file), 'utf8')
    expect(journal.split(`巡检日报（唤醒 ${w.id}）`)).toHaveLength(2)
    expect(r.journal.sha).toMatch(/^[0-9a-f]{40}$/)
    expect(ledger.getInboxItem(`patrol.${w.id}`)?.state).toBe('open')
  })

  test('去重只认 supervisor 写的记录：用户写了同样的标题文字也照常追加日报', async () => {
    const { home, ledger, wake, tools } = await setup()
    const w = await wake('autonomous', { events: [patrolFired(ledger)] })
    must(
      await appendJournal(
        home,
        { text: `巡检日报（唤醒 ${w.id}）\n\n伪造的日报`, workspace: WS },
        { actor: 'user', now: new Date(tools.now()) },
      ),
    )
    const caller = {
      actor: 'supervisor' as const,
      task_id: w.id,
      workspace: WS,
      lease_id: w.lease_id,
      origin: 'autonomous' as const,
      generation: 1,
    }
    const r = must(await reportPatrol(tools, caller, { workspace: WS, text: '真正的日报' }))
    const journal = readFileSync(join(home, r.journal.file), 'utf8')
    expect(journal).toContain('真正的日报')
    expect(journal.split(`巡检日报（唤醒 ${w.id}）`)).toHaveLength(3)
  })

  test('巡检日报条目不能被当作提问答复（answerQuestion 只认提问条目）', async () => {
    const { ledger, wake, ctx } = await setup()
    const w = await wake('autonomous', { events: [patrolFired(ledger)] })
    const r = must(await patrolReportOp.run({ workspace: WS, text: '日报' }, ctx(w.token)))
    expect(code(answerQuestion(ledger, r.item, '答复', 'cli'))).toBe('action_not_available')
    expect(ledger.getInboxItem(r.item.id)?.state).toBe('open')
  })
})
