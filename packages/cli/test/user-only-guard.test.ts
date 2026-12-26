import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import {
  ENDPOINTS,
  type EndpointDef,
  type EndpointName,
  matchPath,
  type Operation,
  operations,
  RAINDOWN_TOOL_ACTIONS,
  raindownPaths,
  type WorkspaceBinding,
} from '@raindown/core'
import { callJson, connect, initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/**
 * "只给使用者本人"的守卫（add-delivery-tasks D12，tasks 5A.4）。不靠两张人工名单互相核对：
 * - 用合法的本人命令行输入逐个运行带 `userOnly` 的操作，由记录请求的临时中枢得到实际命中的接口，
 *   核对命中的接口都带 `userOnly`，且带标记的接口全部被命中；
 * - 另从 `RAINDOWN_TOOL_ACTIONS` 独立核对替人做决定的工具都是本人专用操作；
 * - 非本人的命令行与三类 MCP 会话都被拒绝，且不发请求、不写文件。
 */

const FIX = '新增只给本人的操作，在定义里加 `userOnly: true`'

/** 替人做决定的策略动作：映射到它们的工具必须只给本人（D12）。 */
const DECISION_ACTIONS = new Set([
  'task.reply',
  'resource.transfer',
  'delivery.decide',
  'delivery.handoff',
  'suggestion.decide',
  // 本人直接写可信知识（add-reviewed-knowledge D3）。
  'kb.write',
])

/** `bot try-lists` 先读这个文件再发请求，要真的有。 */
const listsDir = mkdtempSync(join(tmpdir(), 'raindown-guard-lists-'))
const listsFile = join(listsDir, 'lists.yaml')
writeFileSync(
  listsFile,
  "lists: [{ title: 日程, command: [/usr/bin/true], items: '', fields: { 名字: name } }]\n",
)
afterAll(() => rmSync(listsDir, { recursive: true, force: true }))

/** 每个本人专用操作的一份合法输入（位置参数按操作定义的顺序，其余字段作为选项）。 */
const SAMPLES: Record<string, Record<string, string>> = {
  task_accept: { id: 't-guard', submission_id: 's-0123456789abcdef' },
  task_return: { id: 't-guard', reason: '证据不全', submission_id: 's-0123456789abcdef' },
  task_reply: { id: 't-guard', text: '好的', block_seq: '1' },
  task_handoff: { id: 't-guard', mode: 'takeover', seen_claim: 'c-0123456789abcdef' },
  task_unsubscribe: { id: 't-guard', pr: 'https://github.com/acme/demo/pull/7' },
  resource_transfer: { resource: 'domains/a', workspace: 'product-res' },
  kb_write: { id: 'norms/guard', file: '/tmp/raindown-guard-missing.md' },
  kb_remove: { id: 'norms/guard' },
  // 出处是数组，命令行写成可重复的 --source（cliFlags）。
  kb_research_add: {
    workspace: 'ws/product-res',
    title: '守卫调研',
    summary: '守卫',
    body: '正文',
    source: 'https://example.com/guard',
  },
  kb_research_remove: { id: 'research/product-res/r-0123456789ab' },
  ws_create: { id: 'guard-ws', name: '守卫项目', description: '一句话', kind: 'function' },
  role_list: {},
  role_show: { id: 'bot-guard' },
  role_add: { id: 'bot-guard', name: '守卫角色', kind: 'agent', workspace: 'product-res' },
  role_edit: { id: 'bot-guard', name: '改名' },
  role_remove: { id: 'bot-guard' },
  role_credential_issue: { id: 'bot-guard', note: '给 codex 用' },
  role_credential_revoke: { id: 'tok_0123456789ab' },
  role_config: { id: 'bot-guard', tool: 'codex', credential_file: '/tmp/bot-guard.token' },
  role_trial_start: { id: 'bot-guard' },
  role_trial_show: { id: 'bot-guard', run: 'tr-0123456789ab' },
  role_wake_test: { id: 'bot-guard' },
  bot_list: {},
  bot_show: { id: 'demo-bot' },
  bot_add: { id: 'demo-bot', name: '示例 bot', root: '/tmp/raindown-guard-bot' },
  bot_edit: { id: 'demo-bot', name: '改名' },
  bot_try_lists: { file: listsFile },
  bot_remove: { id: 'demo-bot' },
  bot_sync: { id: 'demo-bot' },
  bot_history: { id: 'demo-bot' },
  bot_diff: { id: 'demo-bot' },
  bot_restore: { id: 'demo-bot', version: 'a'.repeat(40) },
  bot_export: { id: 'demo-bot', to: '/tmp/raindown-guard-out' },
  bot_check_answers: { id: 'demo-bot' },
  source_show: { id: 'site-guard' },
  source_add: {
    id: 'site-guard',
    name: '守卫数据源',
    workspace: 'ws/product-res',
    origin: 'internal',
  },
  source_edit: { id: 'site-guard', name: '改名' },
  source_remove: { id: 'site-guard' },
  source_key_issue: { id: 'site-guard', note: '给订阅系统用' },
  source_key_revoke: { key: ['tok', '0123456789ab'].join('_') },
  source_probe: { id: 'guard-site' },
  task_evidence_recheck: { id: 't_guard' },
  suggestion_approve: { id: 'sg-0123456789ab', fingerprint: '0'.repeat(64) },
  suggestion_reject: { id: 'sg-0123456789ab' },
  kb_revert: { id: 'sg-0123456789ab', kind: 'wrong' },
  kb_auto_status: {},
  kb_auto_on: {},
  kb_auto_off: {},
  report_show: { date: '2026-12-21' },
  outcome_list: {},
  outcome_show: { id: 'oc-0123456789ab' },
}

const userOnlyOps = (ops: readonly Operation<never, unknown>[] = operations) =>
  ops.filter((op) => op.userOnly)

function sampleOf(op: Operation<never, unknown>): Record<string, string> {
  const input = SAMPLES[op.name]
  if (!input) throw new Error(`本人专用操作 ${op.name} 缺少样例输入，请在 SAMPLES 中补充`)
  return input
}

const kebab = (key: string) => key.replaceAll('_', '-')

/** 一个命令按选项走两个接口的：再带上这些选项运行一次。 */
const SECOND_CALL: Record<string, string[]> = {
  bot_restore: ['--base', 'base-1', '--file', 'MEMORY.md'],
}

/** 按位置参数与选项还原命令行。 */
function argvOf(op: Operation<never, unknown>): string[] {
  const input = sampleOf(op)
  const positional = op.positional ?? []
  const options = Object.keys(input).filter((key) => !positional.includes(key))
  return [
    ...op.cli.split(' '),
    ...positional.flatMap((key) => input[key] ?? []),
    ...options.flatMap((key) => [`--${kebab(key)}`, input[key] as string]),
  ]
}

/** MCP 调用用的输入（数组字段按 schema 包成数组）。 */
function mcpInputOf(op: Operation<never, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = { ...sampleOf(op) }
  if ('ids' in input) input.ids = [input.ids]
  if (op.name === 'role_add' && 'workspace' in input) input.workspace = [input.workspace]
  return input
}

interface Recorded {
  method: string
  url: string
}

const cleanups: (() => void | Promise<void>)[] = []
useIsolatedEnv({ home: true })
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const SOURCE_DETAIL = {
  id: 'site-guard',
  file: 'config/sources/site-guard.yaml',
  source: {
    name: '守卫数据源',
    workspace: 'ws/product-res',
    origin: 'internal',
    retention_days: 7,
    max_samples: 10000,
  },
  problems: [],
  status: null,
  keys: [],
  used_by: [],
}

/** 临时 home 加一个记录请求的假中枢（除修改数据源前的那次读取外一律回 403 错误体，只看请求打到了哪个接口）。 */
async function setup(): Promise<{ home: string; requests: Recorded[] }> {
  const home = await initTempHome('raindown-user-only-')
  cleanups.push(() => rmSync(join(home, '..'), { recursive: true, force: true }))
  const requests: Recorded[] = []
  const server: Server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '' })
      // 修改数据源先读现在的内容：给这一个读取回一份合法的数据源，修改才会接着发出去。
      if (req.method === 'GET' && req.url === '/v1/sources/site-guard') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, data: SOURCE_DETAIL }))
        return
      }
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({ ok: false, error: { kind: 'failure', code: 'stub', message: 'stub' } }),
      )
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())))
  const paths = raindownPaths(home)
  writeFileSync(paths.hubConfig, `port: ${(server.address() as { port: number }).port}\n`)
  mkdirSync(paths.state, { recursive: true })
  writeFileSync(paths.hubToken, `${'t'.repeat(43)}\n`)
  process.env.RAINDOWN_HOME = home
  return { home, requests }
}

/** 请求对应的接口名；对不上任何接口时原样返回，便于报错。 */
function endpointOf({ method, url }: Recorded): string {
  const path = new URL(url, 'http://hub').pathname
  for (const [name, def] of Object.entries(ENDPOINTS)) {
    if (def.method === method && matchPath(def.path, path)) return name
  }
  return `${method} ${path}`
}

const flagged = (endpoints: Readonly<Record<string, EndpointDef>>) =>
  Object.entries(endpoints)
    .filter(([, def]) => def.userOnly)
    .map(([name]) => name)

/** 只给本人、又没有命令的接口：平台进度只在网页上看（add-platform-progress D6）。 */
const WITHOUT_COMMAND = ['bot-progress']

/**
 * 守卫的判定：`hits` 是每个操作实际命中的接口。返回发现的问题（空数组表示通过）。
 * 单独成函数，以便验证"删掉任一标记时守卫失败"。
 */
function guardProblems(
  ops: readonly { name: string; userOnly?: true }[],
  endpoints: Readonly<Record<string, EndpointDef>>,
  hits: Record<string, readonly string[]>,
  toolActions: Readonly<Record<string, string>>,
): string[] {
  const problems: string[] = []
  const userOnly = new Set(ops.filter((op) => op.userOnly).map((op) => op.name))
  const registered = new Set(ops.map((op) => op.name))
  const hit = new Set<string>()
  for (const [op, names] of Object.entries(hits)) {
    if (!userOnly.has(op)) {
      // 调用只给本人的接口的操作自己也必须只给本人（如 role_config 只读 roles-show，再在本地生成配置）。
      for (const name of names) {
        if (endpoints[name]?.userOnly)
          problems.push(`操作 ${op} 调用了只给本人的接口 ${name}，但自己没有 userOnly；${FIX}`)
      }
      continue
    }
    for (const name of names) {
      hit.add(name)
      if (!endpoints[name]?.userOnly)
        problems.push(`本人专用操作 ${op} 调用的接口 ${name} 没有 userOnly；${FIX}`)
    }
  }
  for (const name of flagged(endpoints)) {
    if (!hit.has(name) && !WITHOUT_COMMAND.includes(name))
      problems.push(`接口 ${name} 只给本人，但没有本人专用操作调用它；${FIX}`)
  }
  for (const [tool, action] of Object.entries(toolActions)) {
    if (!DECISION_ACTIONS.has(action)) continue
    if (!registered.has(tool))
      problems.push(`工具 ${tool} 替人做决定（${action}），但没有注册为操作`)
    else if (!userOnly.has(tool))
      problems.push(`工具 ${tool} 替人做决定（${action}），但不是本人专用操作；${FIX}`)
  }
  return problems
}

/** 整个 home 的文件与内容。 */
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else files[relative(root, path)] = readFileSync(path, 'utf8')
    }
  }
  walk(root)
  return files
}

/**
 * 用本人命令行逐个运行操作，记下每个操作实际命中的接口。范围是带 `userOnly` 的操作与 `SAMPLES` 里列出的
 * 操作的并集：某个已有操作丢了标记时它仍被运行，守卫报的是"调用了只给本人的接口却没有 userOnly"及修法，
 * 而不是命中清单少了一行。
 */
async function collectHits(): Promise<Record<string, string[]>> {
  const { requests } = await setup()
  const hits: Record<string, string[]> = {}
  for (const op of operations.filter((o) => o.userOnly || o.name in SAMPLES)) {
    const from = requests.length
    const out = await runCli([...argvOf(op), '--json'], commands)
    // 本人通过了操作自己的检查：要么发到了中枢（假中枢回 stub），要么是本地操作的业务错误。
    expect(JSON.parse(out.stdout).error?.code).not.toBe('user_only')
    const also = SECOND_CALL[op.name]
    if (also) await runCli([...argvOf(op), ...also, '--json'], commands)
    hits[op.name] = requests.slice(from).map(endpointOf)
  }
  return hits
}

describe('本人专用守卫', () => {
  test('本人命令行实际命中的接口都带 userOnly，带标记的接口都被命中；决定类工具都是本人专用', async () => {
    const hits = await collectHits()
    // 先报守卫发现的问题（带修改方法），再核对具体命中。
    expect(guardProblems(operations, ENDPOINTS, hits, RAINDOWN_TOOL_ACTIONS)).toEqual([])
    // 签收、退回、回复、取消订阅四个接口都被实际命中；本地操作不发请求。
    expect(hits).toEqual({
      task_accept: ['tasks-accept'],
      task_return: ['tasks-return'],
      task_reply: ['tasks-reply'],
      // 换手（add-role-claims 第 5 节）。
      task_handoff: ['tasks-handoff'],
      task_unsubscribe: ['tasks-unsubscribe'],
      resource_transfer: [],
      // 本人直接写、删可信知识（add-reviewed-knowledge 第 6 节）：在本机写，不经中枢。
      kb_write: [],
      kb_remove: [],
      // 本人写、删外部调研（第 7 节）：同样在本机经写入函数，不经中枢。
      kb_research_add: [],
      kb_research_remove: [],
      // 新建项目（add-workspace-create）。
      ws_create: ['workspaces-create'],
      // 角色管理（add-role-claims 第 2 节）：六个操作各命中自己的接口。
      role_list: ['roles-list'],
      role_show: ['roles-show'],
      role_add: ['roles-add'],
      role_edit: ['roles-edit'],
      role_remove: ['roles-remove'],
      role_credential_revoke: ['role-credentials-revoke'],
      // 签发与生成配置（第 9B 节）：签发命中自己的接口；生成配置先经 roles-show 取已校验的角色。
      role_credential_issue: ['role-credentials-issue'],
      role_config: ['roles-show'],
      // 试单（add-role-claims 第 6 节）：两个操作各命中自己的接口。
      role_trial_start: ['role-trials-create'],
      role_trial_show: ['role-trials-show'],
      // 试一次叫醒（add-bot-access 3B-1）。
      role_wake_test: ['role-wake-test'],
      // bot 存档（add-bot-archive D9）：每个操作各命中自己的接口。
      bot_list: ['bots-list'],
      bot_show: ['bots-show'],
      bot_add: ['bots-add'],
      bot_edit: ['bots-edit'],
      bot_try_lists: ['bots-lists-try'],
      bot_remove: ['bots-remove'],
      bot_sync: ['bots-sync'],
      bot_history: ['bots-versions'],
      bot_diff: ['bots-version-show'],
      bot_export: ['bots-export'],
      // 退回（add-bot-restore D6）：看走这个接口；带上 base 才写，见 bot-cli.test.ts。
      bot_restore: ['bots-restore-plan', 'bots-restore'],
      bot_check_answers: ['bots-check-answers'],
      // 数据源管理（add-observations-and-triage 第 2 节）：修改先经 sources-show 取现在的内容，再整份提交。
      source_show: ['sources-show'],
      source_add: ['sources-add'],
      source_edit: ['sources-show', 'sources-edit'],
      source_remove: ['sources-remove'],
      source_key_issue: ['source-keys-issue'],
      source_key_revoke: ['source-keys-revoke'],
      // 中枢自己去查（add-observations-and-triage 第 3 节）。
      source_probe: ['sources-probe'],
      task_evidence_recheck: ['task-evidence-recheck'],
      // 批、驳建议（add-observations-and-triage 第 6 节）。
      suggestion_approve: ['suggestions-approve'],
      suggestion_reject: ['suggestions-reject'],
      // 自动生效的开关（add-knowledge-evolution D5）。
      kb_revert: ['suggestions-revert'],
      kb_auto_status: ['auto-apply-show'],
      kb_auto_on: ['auto-apply-set'],
      kb_auto_off: ['auto-apply-set'],
      // 看日报（add-observations-and-triage 第 8 节）。
      report_show: ['reports-daily'],
      // 看成效（add-decision-outcomes 第 6 节）。
      outcome_list: ['outcomes-list'],
      outcome_show: ['outcomes-show'],
    })
    const hit = new Set(Object.values(hits).flat())
    expect(flagged(ENDPOINTS).sort()).toEqual(
      [
        'tasks-accept',
        'tasks-handoff',
        'tasks-reply',
        'tasks-return',
        'tasks-unsubscribe',
        'workspaces-create',
        'roles-list',
        'roles-show',
        'roles-add',
        'roles-edit',
        'roles-remove',
        'role-credentials-issue',
        'role-credentials-revoke',
        'role-trials-create',
        'role-trials-show',
        'role-wake-test',
        'bot-progress',
        'bots-list',
        'bots-show',
        'bots-add',
        'bots-edit',
        'bots-lists-try',
        'bots-remove',
        'bots-sync',
        'bots-versions',
        'bots-version-show',
        'bots-export',
        'bots-restore-plan',
        'bots-restore',
        'bots-check-answers',
        'sources-show',
        'sources-add',
        'sources-edit',
        'sources-remove',
        'source-keys-issue',
        'source-keys-revoke',
        'sources-probe',
        'task-evidence-recheck',
        'suggestions-approve',
        'suggestions-reject',
        'suggestions-revert',
        'auto-apply-show',
        'auto-apply-set',
        'reports-daily',
        'outcomes-list',
        'outcomes-show',
      ].sort(),
    )
    expect(flagged(ENDPOINTS).filter((name) => !hit.has(name))).toEqual(WITHOUT_COMMAND)
    // 决定类映射里的新工具（签收、退回、换手）也已注册为本人专用操作。
    for (const tool of ['task_accept', 'task_return']) {
      expect(RAINDOWN_TOOL_ACTIONS[tool]).toBe('delivery.decide')
      expect(operations.find((op) => op.name === tool)?.userOnly).toBe(true)
    }
    expect(RAINDOWN_TOOL_ACTIONS.task_handoff).toBe('delivery.handoff')
    expect(operations.find((op) => op.name === 'task_handoff')?.userOnly).toBe(true)
  }, 30_000)

  test('删掉任一操作（含 task_accept、task_return）或接口上的 userOnly，守卫都会失败，并写明怎么改', async () => {
    const hits = await collectHits()
    for (const op of userOnlyOps()) {
      const ops = operations.map((o) => (o.name === op.name ? { name: o.name } : o))
      const problems = guardProblems(ops, ENDPOINTS, hits, RAINDOWN_TOOL_ACTIONS)
      expect(problems.length).toBeGreaterThan(0)
      // 定向提示：点名丢了标记的操作，并写明怎么改。
      expect(problems.find((p) => p.includes(op.name) && p.includes(FIX))).toBeDefined()
    }
    // SAMPLES 里的每个操作现在都是本人专用（丢了标记时上面的守卫先给出定向提示）。
    for (const name of Object.keys(SAMPLES)) {
      expect([name, operations.find((o) => o.name === name)?.userOnly]).toEqual([name, true])
    }
    expect(userOnlyOps().map((op) => op.name)).toEqual(
      expect.arrayContaining(['task_accept', 'task_return']),
    )
    for (const name of new Set(Object.values(hits).flat())) {
      const { userOnly: _drop, ...rest }: EndpointDef = ENDPOINTS[name as EndpointName]
      const problems = guardProblems(
        operations,
        { ...ENDPOINTS, [name]: rest },
        hits,
        RAINDOWN_TOOL_ACTIONS,
      )
      expect(problems.join('\n')).toContain(FIX)
    }
  }, 30_000)

  test('本人用 --file 写调研：拒绝坏编码，不把损坏的字节当成正文保存', async () => {
    const { home } = await setup()
    const file = join(home, '..', 'research.json')
    const input = {
      workspace: 'ws/product-res',
      title: '样例',
      summary: '摘要',
      body: '正文',
      sources: ['出处'],
    }
    const bytes = Buffer.from(JSON.stringify(input))
    bytes[bytes.indexOf('正文')] = 0xff
    const add = () => runCli(['kb', 'research', 'add', '--file', file, '--json'], commands)
    const before = snapshot(home)
    writeFileSync(file, bytes)
    const bad = await add()
    expect([bad.exitCode, JSON.parse(bad.stdout).error?.code]).toEqual([2, 'invalid_arguments'])
    expect(snapshot(home)).toEqual(before)
    writeFileSync(file, JSON.stringify(input))
    expect((await add()).exitCode).toBe(0)
  })

  test('非本人经命令行：user_only，退出码 1，不发请求、不写文件', async () => {
    const { home, requests } = await setup()
    for (const op of userOnlyOps()) {
      const before = snapshot(home)
      for (const actor of ['claude', 'codex']) {
        const out = await runCli([...argvOf(op), '--json', '--actor', actor], commands)
        expect(out.exitCode).toBe(1)
        expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, error: { code: 'user_only' } })
      }
      expect(requests).toEqual([])
      expect(snapshot(home)).toEqual(before)
    }
  }, 30_000)

  const SESSIONS: Array<[string, WorkspaceBinding | undefined, 'listed' | 'hidden']> = [
    ['未绑定', undefined, 'listed'],
    ['只绑定项目', { workspace: 'ws/product-res', task: 't-1' }, 'listed'],
    ['派工绑定', { kind: 'task', workspace: 'ws/product-res', task: 't-work' }, 'hidden'],
  ]

  test.each(SESSIONS)(
    'MCP 会话（%s）：不列出本人专用操作，按名调用 unknown_tool，不发请求、不写文件',
    async (_name, binding, inbox) => {
      const { home, requests } = await setup()
      const client = await connect({ actor: 'claude', home, ...(binding ? { binding } : {}) })
      try {
        const before = snapshot(home)
        const names = (await client.listTools()).tools.map((t) => t.name)
        for (const op of userOnlyOps()) {
          expect(names).not.toContain(op.name)
          expect(await callJson(client, op.name, mcpInputOf(op))).toMatchObject({
            isError: true,
            doc: { ok: false, error: { code: 'unknown_tool' } },
          })
        }
        // inbox_act 不是本人专用：未绑定与只绑定项目的会话照常列出；派工绑定不列出。
        const act = await callJson(client, 'inbox_act', { id: 'blk.42', action: 'dismiss' })
        if (inbox === 'hidden') {
          expect(names).not.toContain('inbox_act')
          expect(act.doc).toMatchObject({ ok: false, error: { code: 'unknown_tool' } })
        } else {
          expect(names).toContain('inbox_act')
        }
        if (inbox !== 'listed') expect(requests).toEqual([])
        else expect(requests.map(endpointOf)).toEqual(['inbox-act'])
        expect(snapshot(home)).toEqual(before)
      } finally {
        await client.close()
      }
    },
  )
})
