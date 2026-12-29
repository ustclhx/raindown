import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ENDPOINTS,
  HEADERS,
  HubClient,
  hubStatusData,
  invokeOperation,
  kbSearchOp,
  type Result,
  raindownPaths,
  taskCancelOp,
  taskCreateDeliveryOp,
  taskListOp,
  taskShowOp,
  toJsonDocument,
  VERSION,
} from '@raindown/core'
import {
  createTaskRoutes,
  createTaskService,
  openLedger,
  type RunningHub,
  runHub,
  startHub,
} from '@raindown/hub'
import { must } from '../../hub/test/ledger-helpers.ts'
import { createdDraft } from '../../hub/test/wake-ledger-fixtures.ts'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

// 清空并还原会改变请求去向的环境（身份、中枢地址、令牌），测试只用临时数据目录和临时中枢。
useIsolatedEnv()

const contract = { goal: '验证任务操作', workspace: 'ws/product-app' }
function data<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.data
}

let home: string
let hub: RunningHub | undefined
let savedHome: string | undefined
const ctx = () => ({ home, actor: 'test-agent', via: 'cli' as const })
const owner = () => ({ ...ctx(), actor: 'user' })
const client = () => new HubClient(ctx())
/** 本人建一张任务，返回任务。 */
const made = async (o: Record<string, unknown> = {}) => {
  const r = data(await invokeOperation(taskCreateDeliveryOp, { ...contract, ...o }, owner()))
  if (!('task' in r) || !('contract' in r.task)) throw new Error('本人应拿到完整任务')
  return r.task
}
async function start() {
  hub = data(await runHub({ home, port: 0 }))
  await writeFile(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  return hub
}

beforeEach(async () => {
  home = await initTempHome('raindown-tasks-hub-')
  savedHome = process.env.RAINDOWN_HOME
  process.env.RAINDOWN_HOME = home
})
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  if (savedHome === undefined) delete process.env.RAINDOWN_HOME
  else process.env.RAINDOWN_HOME = savedHome
  await rm(home, { recursive: true, force: true })
})

describe('任务操作与真实中枢', () => {
  test('task list 按阶段过滤、等人优先且保留组内顺序、可分页，表格与详情显示同一阶段', async () => {
    await start()
    const cli = async (...args: string[]) => {
      const out = await runCli([...args, '--json'], commands)
      expect([args.join(' '), out.exitCode]).toEqual([args.join(' '), 0])
      return JSON.parse(out.stdout).data
    }
    const kinds = ['review', 'answer', 'stuck', 'working', 'unclaimed', 'ended'] as const
    const ids = {} as Record<(typeof kinds)[number], string>
    for (const kind of kinds) {
      const id = (await cli('task', 'new', kind, '--workspace', contract.workspace, '--sign-off'))
        .task.id as string
      ids[kind] = id
      if (kind === 'unclaimed') continue
      if (kind === 'ended') {
        await cli('task', 'cancel', id)
        continue
      }
      const claim_id = (await cli('task', 'claim', id)).claim.claim_id as string
      const sheets: Partial<Record<(typeof kinds)[number], object>> = {
        review: { status: 'ready', summary: '做好了', fields: { output: 'docs/a.md' } },
        answer: {
          status: 'question',
          summary: '拿不准',
          question: '用哪个',
          options: [
            { label: 'A', description: '甲' },
            { label: 'B', description: '乙' },
          ],
          recommended: 'A',
        },
        stuck: { status: 'blocked', summary: '卡住了', missing: '账号', tried: '试过登录' },
      }
      if (!sheets[kind]) continue
      const file = join(home, `${kind}.json`)
      await writeFile(file, JSON.stringify({ id, claim_id, ...sheets[kind] }))
      await cli('report', '--file', file)
    }
    const list = async (...args: string[]) =>
      (await cli('task', 'list', ...args)).tasks.map((t: { id: string }) => t.id)
    // 等人的任务按创建倒序；待领、在做、结束的排在后面。
    const waiting = [ids.stuck, ids.answer, ids.review]
    expect(await list('--stage', 'waiting-human')).toEqual(waiting)
    expect(await list('--stage', 'waiting-human', '--limit', '2')).toEqual(waiting.slice(0, 2))
    expect(await list('--stage', 'waiting-human', '--offset', '2', '--limit', '2')).toEqual(
      waiting.slice(2),
    )
    expect(await list()).toEqual([...waiting, ids.ended, ids.unclaimed, ids.working])
    expect(await list('--stage', 'waiting-human-review')).toEqual([ids.review])
    expect(await list('--stage', 'waiting-human-answer')).toEqual([ids.stuck, ids.answer])
    expect(await list('--stage', 'unclaimed')).toEqual([ids.unclaimed])
    expect(await list('--stage', 'working')).toEqual([ids.working])
    const all = data(await client().listTasks())
    expect(all.tasks.find((t) => t.id === ids.ended)?.stage).toBeNull()
    const table = await runCli(['task', 'list', '--stage', 'waiting-human'], commands)
    for (const text of ['阶段', '等人回答', '等人审阅']) expect(table.stdout).toContain(text)
    expect((await runCli(['task', 'list', '--stage', 'unclaimed'], commands)).stdout).toContain(
      '待领',
    )
    const shown = await runCli(['task', 'show', ids.review], commands)
    expect(shown.stdout).toContain('阶段：等人审阅')
    expect(data(await client().showTask(ids.review)).task.stage).toBe('waiting-human-review')
    for (const stage of ['unknown', 'stalled', 'waiting-human-approval'])
      expect((await runCli(['task', 'list', '--stage', stage, '--json'], commands)).exitCode).toBe(
        2,
      )
  })

  test('四个操作共享 HTTP 协议、保留 actor，并支持筛选和幂等创建', async () => {
    await start()
    const denied = await invokeOperation(taskCreateDeliveryOp, contract, ctx())
    expect(toJsonDocument(denied)).toMatchObject({ ok: false, error: { code: 'user_only' } })
    const created = data(
      await invokeOperation(
        taskCreateDeliveryOp,
        { ...contract, idempotency_key: 'same-task' },
        owner(),
      ),
    )
    if (!('task' in created) || !('contract' in created.task)) throw new Error('本人应拿到完整任务')
    const { task } = created
    expect([created.created, task.created_by]).toEqual([true, 'user'])
    expect((await made({ idempotency_key: 'same-task' })).id).toBe(task.id)
    const listed = data(
      await invokeOperation(taskListOp, { workspace: contract.workspace, status: 'queued' }, ctx()),
    )
    expect(listed.tasks.map((t) => t.id)).toEqual([task.id])
    expect(data(await client().listTasks({ status: 'done' })).tasks).toEqual([])
    const shown = data(await invokeOperation(taskShowOp, { id: task.id }, ctx()))
    if ('section' in shown || !('events' in shown)) throw new Error('默认 task_show 应返回完整详情')
    expect(shown.events[0]?.actor).toBe('user')
    expect(shown.task.mandate).toMatchObject({ created_by: 'user', matched_rules: [] })
    expect(taskShowOp.human?.(shown)).toContain(
      `授权依据：${JSON.stringify(shown.task.mandate, null, 2)}`,
    )
    expect(taskShowOp.human?.({ ...shown, task: { ...shown.task, mandate: undefined } })).toContain(
      '授权依据：未记录（旧任务）',
    )
    // 试单任务由 Raindown 自己建，没有授权依据不是因为旧：按任务上已有的试单标记写"不适用"。
    const trialShown = taskShowOp.human?.({
      ...shown,
      task: {
        ...shown.task,
        mandate: undefined,
        contract: {
          ...shown.task.contract,
          deliverable: 'trial',
          assignee: 'helper',
          trial: { run_id: 'tr-0123456789ab', part: 'main' },
        },
      },
    } as unknown as Parameters<NonNullable<typeof taskShowOp.human>>[0])
    expect(trialShown).toContain('授权依据：不适用（练习任务由 Raindown 自动建立）')
    expect(trialShown).not.toContain('未记录（旧任务）')
    const cancelled = data(
      await invokeOperation(taskCancelOp, { id: task.id, reason: '测试取消' }, owner()),
    )
    expect(cancelled.task.status).toBe('cancelled')
    expect(data(await client().showTask(task.id)).events.at(-1)?.actor).toBe('user')
    expect(taskListOp.human?.(listed)).toContain('项目')
    expect(taskCreateDeliveryOp.human?.(created)).toContain(contract.goal)
    expect(taskCancelOp.human?.(cancelled)).toContain('已取消')
  })

  test('9A.1：task_list 的 trial、mine 与 task_show 的 section 与游标原样交给中枢，由中枢判定', async () => {
    await start()
    const task = await made()
    // 本人带 trial：只列试单，没有试单就是空列表；本人带 mine 由中枢拒绝（不是操作自己判身份）。
    const userCtx = { ...ctx(), actor: 'user' }
    expect(data(await invokeOperation(taskListOp, { trial: true }, userCtx)).tasks).toEqual([])
    // 非本人带 trial 同样由中枢拒绝。
    const agentTrial = await invokeOperation(taskListOp, { trial: true }, ctx())
    expect(toJsonDocument(agentTrial)).toMatchObject({
      ok: false,
      error: { code: 'invalid_arguments' },
    })
    const mine = await invokeOperation(taskListOp, { mine: true }, userCtx)
    expect(toJsonDocument(mine)).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } })
    // 历史与合同两段只给角色：本人带它们、带游标三个标量，都由中枢返回 invalid_arguments（用本人上下文发）。
    for (const query of [
      { section: 'history' as const },
      { section: 'history' as const, until_seq: 3, seq: 2, part: 0 },
      { section: 'contract' as const },
    ]) {
      const shown = await invokeOperation(taskShowOp, { id: task.id, ...query }, userCtx)
      expect(toJsonDocument(shown)).toMatchObject({
        ok: false,
        error: { code: 'invalid_arguments' },
      })
    }
  })

  test('四个操作的错误路径：未知 workspace、非法筛选、不存在任务、终态取消', async () => {
    await start()
    const created = await invokeOperation(
      taskCreateDeliveryOp,
      { ...contract, workspace: 'ws/unknown' },
      owner(),
    )
    expect(toJsonDocument(created)).toMatchObject({
      ok: false,
      error: { kind: 'failure', code: 'unknown_workspace' },
    })
    const listed = await invokeOperation(taskListOp, { status: 'unknown' }, ctx())
    expect(toJsonDocument(listed)).toMatchObject({
      ok: false,
      error: { kind: 'usage', code: 'invalid_arguments' },
    })
    const shown = await invokeOperation(taskShowOp, { id: 'missing' }, ctx())
    expect(toJsonDocument(shown)).toMatchObject({
      ok: false,
      error: { kind: 'failure', code: 'not_found' },
    })
    const task = await made()
    data(await invokeOperation(taskCancelOp, { id: task.id }, owner()))
    const cancelled = await invokeOperation(taskCancelOp, { id: task.id }, owner())
    expect(toJsonDocument(cancelled)).toMatchObject({
      ok: false,
      error: { kind: 'failure', code: 'invalid_transition' },
    })
  })

  test('中枢停止后任务可重试且 CLI 退出码 3，kb_search 仍可检索本地内容', async () => {
    const running = await start()
    await running.stop()
    await mkdir(join(home, 'brain', 'internal'), { recursive: true })
    await writeFile(
      join(home, 'brain', 'internal', 'offline.md'),
      '---\ntype: note\ntitle: 离线知识\nsummary: 中枢停止也能检索\n---\n离线知识正文\n',
    )
    const result = await invokeOperation(taskCreateDeliveryOp, contract, owner())
    expect(toJsonDocument(result)).toMatchObject({
      ok: false,
      error: { code: 'hub_unavailable', kind: 'retryable', retryable: true },
    })
    if (!result.ok) expect(result.error.message).toContain('运行 raindown daemon status 检查')
    const cli = await runCli(
      ['task', 'new', contract.goal, '--workspace', contract.workspace, '--json'],
      commands,
    )
    expect(cli.exitCode).toBe(3)
    const search = data(await invokeOperation(kbSearchOp, { query: '离线知识' }, ctx()))
    expect(search.results.some((r) => r.title === '离线知识')).toBe(true)
  })

  test('四个任务操作在 token 缺失时都返回 hub_unavailable', async () => {
    const inputs = [contract, {}, { id: 'missing' }, { id: 'missing' }]
    const ops = [taskCreateDeliveryOp, taskListOp, taskShowOp, taskCancelOp]
    for (let i = 0; i < ops.length; i++) {
      const result = await invokeOperation(ops[i] as never, inputs[i], owner())
      expect(toJsonDocument(result)).toMatchObject({
        ok: false,
        error: { code: 'hub_unavailable', retryable: true },
      })
    }
  })
})

describe('HubClient 协议边界', () => {
  test('health 无需本地 token，保持启动就绪探测与服务端免认证契约一致', async () => {
    const probe = new HubClient({
      ...ctx(),
      fetch: async (request) => {
        expect(request.headers.has(HEADERS.authorization)).toBe(false)
        expect(new URL(request.url).pathname).toBe('/v1/health')
        return Response.json({ ok: true, data: { version: VERSION, uptime: 0, ledger_seq: 0 } })
      },
    })
    expect(data(await probe.health())).toEqual({ version: VERSION, uptime: 0, ledger_seq: 0 })
  })

  test('认证失败保留中枢错误类别和错误码', async () => {
    await start()
    await writeFile(raindownPaths(home).hubToken, randomUUID())
    expect(toJsonDocument(await client().listTasks())).toMatchObject({
      ok: false,
      error: { kind: 'failure', code: 'unauthorized', retryable: false },
    })
  })

  test('每个请求传 token 与 actor；中枢错误的 details 和类别原样转换', async () => {
    await mkdir(raindownPaths(home).state, { recursive: true })
    const token = randomUUID()
    await writeFile(raindownPaths(home).hubToken, token)
    const error = {
      kind: 'retryable' as const,
      code: 'hub_busy',
      message: '稍后再试',
      details: { queue: 2 },
    }
    const probe = new HubClient({
      ...ctx(),
      fetch: async (request) => {
        expect(request.headers.get(HEADERS.authorization)).toBe(`Bearer ${token}`)
        expect(request.headers.get(HEADERS.actor)).toBe('test-agent')
        expect(new URL(request.url).pathname).toBe(ENDPOINTS['tasks-list'].path)
        return Response.json(toJsonDocument({ ok: false, error }), { status: 503 })
      },
    })
    expect(await probe.listTasks()).toEqual({ ok: false, error })
  })

  test('超时覆盖响应体读取，返回可重试错误', async () => {
    await mkdir(raindownPaths(home).state, { recursive: true })
    await writeFile(raindownPaths(home).hubToken, randomUUID())
    const probe = new HubClient({
      ...ctx(),
      timeoutMs: 10,
      fetch: async (request) =>
        new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener(
                'abort',
                () => controller.error(request.signal.reason),
                { once: true },
              )
            },
          }),
        ),
    })
    expect(toJsonDocument(await probe.health())).toMatchObject({
      ok: false,
      error: {
        code: 'hub_unavailable',
        retryable: true,
        // 请求已经发出：不能说成连不上，写入可能已经做成。
        message: expect.stringMatching(/没有回应.*可能已经做成/),
      },
    })
  })

  test('非法 JSON 或不符合 schema 的响应不能当作成功', async () => {
    await mkdir(raindownPaths(home).state, { recursive: true })
    await writeFile(raindownPaths(home).hubToken, randomUUID())
    for (const response of [
      new Response('invalid'),
      Response.json({ ok: true, data: { tasks: [{}] } }),
    ]) {
      const probe = new HubClient({ ...ctx(), fetch: async () => response })
      expect(toJsonDocument(await probe.listTasks())).toMatchObject({
        ok: false,
        error: { code: 'invalid_hub_response', retryable: false },
      })
    }
  })

  test('status 有端点时使用协议响应，不再有策略一行', async () => {
    await mkdir(raindownPaths(home).state, { recursive: true })
    await writeFile(raindownPaths(home).hubToken, randomUUID())
    const status = hubStatusData.parse({
      version: VERSION,
      uptime: 10,
      ledger_seq: 7,
      pid: process.pid,
      started_at: new Date().toISOString(),
      runtime: 'bun',
      last_backup: null,
    })
    const probe = new HubClient({
      ...ctx(),
      fetch: async (request) => {
        expect(new URL(request.url).pathname).toBe(ENDPOINTS['hub-status'].path)
        return Response.json({ ok: true, data: status })
      },
    })
    expect(data(await probe.status())).toEqual(status)
    const command = commands.find((c) => c.name === 'hub status')
    expect(command?.human?.(status)).not.toContain('策略')
  })

  test('本人的状态显示叫醒引用缺少的密钥（add-bot-access D17）；没有这一项时不显示这一行', async () => {
    const base = {
      version: VERSION,
      uptime: 1,
      ledger_seq: 1,
      pid: process.pid,
      started_at: new Date().toISOString(),
      runtime: 'bun',
      last_backup: null,
    }
    const command = commands.find((c) => c.name === 'hub status')
    const render = (extra: Record<string, unknown>) =>
      command?.human?.(hubStatusData.parse({ ...base, ...extra })) ?? ''
    const missing = render({
      wake_secrets: {
        library: 'not_initialized',
        last_load: 'never',
        missing: [{ role: 'aa', path: 'bots/only-aa' }],
      },
    })
    expect(missing).toContain('通知用的密钥')
    expect(missing).toContain('密钥库未初始化')
    expect(missing).toContain('secret://bots/only-aa（角色 aa）')
    // 首次解密就失败：不说曾经成功，列出取不到的路径。
    const first = render({
      wake_secrets: {
        library: 'initialized',
        last_load: 'failed',
        missing: [{ role: 'aa', path: 'bots/only-aa' }],
      },
    })
    expect(first.includes('沿用上次成功的值')).toBe(false)
    expect(first.includes('上次解密失败；之前成功加载过的值仍可用')).toBe(true)
    expect(first.includes('secret://bots/only-aa（角色 aa）')).toBe(true)
    // 成功后失败、没有缺失。
    const later = render({
      wake_secrets: { library: 'initialized', last_load: 'failed', missing: [] },
    })
    expect(later.includes('上次解密失败；之前成功加载过的值仍可用')).toBe(true)
    expect(later.includes('（无缺失）')).toBe(false)
    // 成功加载后库文件被移走、没有缺失：提示库不可用，不显示"无缺失"。
    const gone = render({
      wake_secrets: { library: 'not_initialized', last_load: 'ok', missing: [] },
    })
    expect(
      gone.includes('找不到密钥库文件。如有已加载的值，重启后将取不到。请检查并恢复密钥库'),
    ).toBe(true)
    expect(gone.includes('（无缺失）')).toBe(false)
    const absent = render({
      wake_secrets: {
        library: 'not_initialized',
        last_load: 'failed',
        missing: [{ role: 'aa', path: 'bots/only-aa' }],
      },
    })
    expect(absent.includes('上次解密失败')).toBe(true)
    expect(absent.includes('如有已加载的值')).toBe(true)
    expect(absent.includes('secret://bots/only-aa')).toBe(true)
    expect(absent.includes('当前用的是内存里的值')).toBe(false)
    expect(
      render({ wake_secrets: { library: 'initialized', last_load: 'ok', missing: [] } }),
    ).toContain('没有缺少的。角色用到密钥库时，能否发送请试一次通知')
    // 非本人的响应没有这一项：不显示这一行。
    expect(render({}).includes('通知用的密钥')).toBe(false)
  })

  test('旧中枢缺少 status 路由时回退显示 health、pid、最新备份，rebuild 显示事件数和耗时', async () => {
    // 显式构造没有 status 路由的旧服务，保留客户端回退与 CLI 渲染的回归覆盖。
    let routes: ReturnType<typeof createTaskRoutes>
    hub = data(
      await startHub({
        home,
        port: 0,
        openLedger: async () => {
          const ledger = await openLedger(raindownPaths(home).ledgerDb)
          must(ledger.append(createdDraft('t-old'), { actor: 'user' }))
          routes = createTaskRoutes({
            runs: null,
            chat: null,
            ledger,
            tasks: createTaskService({ ledger, home }),
          })
          return ledger
        },
        routes: () => ({ mount: [{ path: '/', app: routes }] }),
      }),
    )
    await writeFile(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
    const backups = raindownPaths(home).backups
    await mkdir(backups, { recursive: true })
    await writeFile(join(backups, 'old.db'), '')
    await utimes(join(backups, 'old.db'), new Date(0), new Date(0))
    const latest = join(backups, 'new.db')
    await writeFile(latest, '')
    await utimes(latest, new Date('2100-01-01'), new Date('2100-01-01'))
    const status = data(await client().status())
    expect(status).toMatchObject({
      version: VERSION,
      pid: process.pid,
      last_backup: { path: latest },
    })
    expect(status.uptime).toBeGreaterThanOrEqual(0)
    expect(status.ledger_seq).toBeGreaterThan(0)
    const out = await runCli(['hub', 'status'], commands)
    for (const field of ['版本', '运行时长', '账本序号', latest])
      expect(out.stdout).toContain(field)
    const rebuilt = await runCli(['hub', 'rebuild'], commands)
    expect(rebuilt.exitCode).toBe(0)
    expect(rebuilt.stdout).toMatch(/已重放 \d+ 条事件，耗时 \d+ 毫秒/)
  })

  test('status 与 rebuild 不吞掉中枢不可用错误', async () => {
    for (const command of ['status', 'rebuild']) {
      const out = await runCli(['hub', command, '--json'], commands)
      expect(out.exitCode).toBe(3)
      expect(JSON.parse(out.stdout).error.code).toBe('hub_unavailable')
    }
  })
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`hub start 前台存活、拒绝重复启动并在 ${signal} 时释放 pid 锁`, async () => {
    const portProbe = data(await runHub({ home, port: 0 }))
    const port = portProbe.port
    await portProbe.stop()
    await writeFile(raindownPaths(home).hubConfig, `port: ${port}\n`)
    const proc = Bun.spawn(
      [
        process.execPath,
        'packages/cli/src/main.ts',
        'hub',
        'start',
        ...(signal === 'SIGTERM' ? ['--json'] : []),
      ],
      {
        cwd: join(import.meta.dir, '../../..'),
        env: { ...process.env, RAINDOWN_HOME: home },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    try {
      const reader = proc.stderr.getReader()
      let startup = ''
      while (!startup.includes('中枢监听于')) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error('中枢在监听前退出')
        startup += new TextDecoder().decode(chunk.value)
      }
      reader.releaseLock()
      expect(proc.exitCode).toBeNull()
      const pid = JSON.parse(await readFile(raindownPaths(home).hubPid, 'utf8')).pid
      expect(pid).toBe(proc.pid)
      const duplicate = await runCli(['hub', 'start', '--json'], commands)
      expect(duplicate.exitCode).toBe(1)
      expect(JSON.parse(duplicate.stdout).error.message).toContain(String(proc.pid))
      proc.kill(signal)
      expect(await proc.exited).toBe(0)
      expect(existsSync(raindownPaths(home).hubPid)).toBe(false)
      const stdout = await new Response(proc.stdout).text()
      if (signal === 'SIGTERM') expect(JSON.parse(stdout)).toMatchObject({ ok: true })
      else expect(stdout).toContain('中枢已停止')
    } finally {
      if (proc.exitCode === null) proc.kill('SIGKILL')
      await proc.exited
    }
  }, 15000)
}
