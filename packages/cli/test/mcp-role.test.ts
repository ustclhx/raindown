import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  HEADERS,
  historyCursorQuery,
  operations,
  ROLE_CLIENT_PROTOCOL,
  ROLE_SESSION_TOOLS,
  raindownPaths,
  searchIndex,
  trialMainGoal,
  trialPrompt,
} from '@raindown/core'
import { writeKbFile } from '../../core/test/helpers.ts'
import { type RunningHub, runHub } from '../../hub/src/index.ts'
import { entryInFile } from '../../hub/test/entry-file.ts'
import {
  boundRecord,
  boundSecret,
  cleanRoots,
  principalPath,
  principalYaml,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import {
  baseEnv,
  counterHome,
  errorCode,
  main,
  roleSession,
  type Seen,
  type Session,
  SIX,
  SIX_CALLS,
  startCounter,
  type Track,
  tempDirIn,
} from './role-session-fixtures.ts'

/**
 * MCP 角色会话（add-role-claims 第 8 节；role-session 全部 Scenario、knowledge-access 角色会话部分、
 * delivery-tasks "签收与退回不给 agent"的"列出工具"）。会话一律是真实子进程
 * `bun packages/cli/src/main.ts mcp --role <标识>`，经 stdio 连接。
 *
 * 会话有自己的临时数据目录，`config/hub.yaml` 指到本测试的请求计数器，计数器再转给测试中枢；
 * 计数器记下每个请求的方法、路径与请求头。角色凭据由夹具直接写进中枢的登记表（签发入口在 9B）：
 * 1 是 helper（human），2 是 bot（automated），3 是 maker（automated，能建任务），4 是 other（human）。
 */

const roots: string[] = []
const closers: (() => Promise<unknown> | unknown)[] = []
const track: Track = { roots, closers }
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  cleanRoots(roots)
})

const tempDir = (prefix: string) => tempDirIn(track, prefix)

interface Env {
  hub: RunningHub
  hubHome: string
  userToken: string
  /** 直接请求中枢（不经计数器）。 */
  call(
    path: string,
    o?: { token?: string; method?: string; body?: unknown; headers?: Record<string, string> },
  ): Promise<{ status: number; body: Record<string, unknown> & { ok: boolean } }>
  /** 计数器看到的请求。 */
  seen: Seen[]
  /** 计数器端口。 */
  counterPort: number
  /** 改写某个请求的响应（拿到中枢的原响应）。 */
  setOverride(fn: ((path: string, body: string) => string | undefined) | undefined): void
  stopCounter(): void
  ledgerSeq(): Promise<number>
  /** 会话的数据目录：只有 config/hub.yaml 指到计数器，和一份有效的使用者令牌。 */
  sessionHome(o?: { brain?: boolean }): Promise<string>
  /** 写一份凭据文件（第 n 份角色凭据，或任意内容），返回路径。 */
  credFile(content: string | number): string
}

/** 起中枢、计数器，写好四个角色和它们的凭据。 */
async function setup(): Promise<Env> {
  const hubHome = await roleHome(roots, 'raindown-mcp-role-hub-')
  writePrincipal(hubHome, 'helper', { name: '写作助手' })
  writePrincipal(hubHome, 'bot', { name: '自动评审', kind: 'automated' })
  writePrincipal(hubHome, 'maker', { name: '建单员', kind: 'automated', can: ['task_create'] })
  writePrincipal(hubHome, 'other', { name: '另一个角色', workspaces: ['ws/demo-other'] })
  writeRegistry(hubHome, [
    roleRecord(1, 'helper', 'human'),
    roleRecord(2, 'bot', 'automated'),
    roleRecord(3, 'maker', 'automated'),
    roleRecord(4, 'other', 'human'),
    // 普通本机绑定令牌的历史记录（现行签发不能生成）。
    boundRecord(1, 'claude'),
  ])
  // 中枢的知识库：全局一条、ws/demo 一条、别的项目一条，都含"发布清单"。
  writeKbFile(hubHome, 'internal/release.md', {
    type: 'note',
    title: '发布清单 中枢全局',
    summary: '中枢上的全局条目',
  })
  writeKbFile(hubHome, 'internal/release-demo.md', {
    type: 'note',
    title: '发布清单 中枢项目',
    summary: '中枢上 ws/demo 的条目',
    workspace: 'ws/demo',
  })
  writeKbFile(hubHome, 'internal/release-other.md', {
    type: 'note',
    title: '发布清单 别的项目',
    summary: '中枢上 ws/demo-other 的条目',
    workspace: 'ws/demo-other',
  })
  // 中枢上还有一篇含"发布清单"的日志：角色读不到。
  mkdirSync(raindownPaths(hubHome).journal, { recursive: true })
  writeFileSync(
    join(raindownPaths(hubHome).journal, '2026-12-01.md'),
    '# 2026-12-01\n\n## 09:00:00 · claude · ws/demo\n\n发布清单 日志\n',
  )
  const started = await runHub({
    home: hubHome,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub = started.data
  const realStop = hub.stop.bind(hub)
  let hubStopped = false
  const stopHub = async () => {
    if (hubStopped) return
    hubStopped = true
    await realStop()
  }
  closers.push(stopHub)
  const userToken = readFileSync(raindownPaths(hubHome).hubToken, 'utf8').trim()

  const counter = startCounter(track, () => hub.url)

  const call: Env['call'] = async (path, o = {}) => {
    const method = o.method ?? (o.body === undefined ? 'GET' : 'POST')
    const res = await fetch(`${hub.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${o.token ?? userToken}`,
        'Content-Type': 'application/json',
        ...o.headers,
      },
      ...(method === 'POST' ? { body: JSON.stringify(o.body ?? {}) } : {}),
    })
    return { status: res.status, body: (await res.json()) as never }
  }
  const credDir = tempDir('raindown-mcp-role-cred-')
  let credN = 0
  return {
    hub: { ...hub, stop: stopHub },
    hubHome,
    userToken,
    call,
    seen: counter.seen,
    counterPort: counter.port,
    setOverride: counter.setOverride,
    stopCounter: counter.stop,
    ledgerSeq: async () => {
      const r = await fetch(`${hub.url}/v1/health`)
      return ((await r.json()) as { data: { ledger_seq: number } }).data.ledger_seq
    },
    sessionHome: (o = {}) => counterHome(track, counter.port, userToken, o),
    credFile: (content) => {
      credN += 1
      const path = join(credDir, `cred-${credN}.token`)
      writeFileSync(path, typeof content === 'number' ? `${roleSecret(content)}\n` : content, {
        mode: 0o600,
      })
      return path
    },
  }
}

const session = (
  home: string,
  o: { role?: string; env?: Record<string, string>; stub?: boolean } = {},
): Promise<Session> => roleSession(track, home, o)

/** 本人建一张 ws/demo 的交付任务。 */
async function newTask(env: Env, body: Record<string, unknown> = {}) {
  const r = await env.call('/v1/delivery-tasks', {
    body: { goal: '整理周报', workspace: 'ws/demo', ...body },
  })
  expect(r.status).toBe(201)
  return (r.body.data as { task: { id: string } }).task.id
}

describe('启动（role-session "角色会话的启动"）', () => {
  test('参数冲突：--role 与命令行上显式写的 --actor、--workspace 一起用是用法错误，退出码 2', async () => {
    const home = join(tempDir('raindown-mcp-role-args-'), 'home')
    for (const extra of [
      ['--actor', 'claude'],
      ['--workspace', 'ws/demo'],
    ]) {
      const r = spawnSync(process.execPath, [main, 'mcp', '--role', 'helper', ...extra], {
        env: { ...baseEnv(), RAINDOWN_HOME: home },
        input: '',
        encoding: 'utf8',
      })
      expect(r.status).toBe(2)
      expect(r.stdout).toBe('')
      expect(r.stderr).toContain('role_conflict')
      expect(r.stderr).toContain(`--role 不能和 ${extra[0]} 一起用`)
    }
    // 角色标识不合法；--actor 写成角色身份时提示改用 --role。
    const bad = spawnSync(process.execPath, [main, 'mcp', '--role', 'Bad Name'], {
      env: { ...baseEnv(), RAINDOWN_HOME: home },
      input: '',
      encoding: 'utf8',
    })
    expect(bad.status).toBe(2)
    expect(bad.stderr).toContain('invalid_role')
    const asActor = spawnSync(process.execPath, [main, 'mcp', '--actor', 'role:helper'], {
      env: { ...baseEnv(), RAINDOWN_HOME: home },
      input: '',
      encoding: 'utf8',
    })
    expect(asActor.status).toBe(2)
    expect(asActor.stderr).toContain('raindown mcp --role <标识>')
  })

  test('继承了身份和别的凭据变量：照常以角色身份工作，请求只带预期角色头', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const userTokenFile = env.credFile(`${env.userToken}\n`)
    const s = await session(home, {
      env: {
        RAINDOWN_HUB_TOKEN_FILE: env.credFile(1),
        // 两个不同的非 user 身份：普通会话在这里就会因 actor_conflict 起不来。
        RAINDOWN_ACTOR: 'claude',
        FLOW_ACTOR: 'codex',
        FLOW_HUB_TOKEN_FILE: userTokenFile,
        RAINDOWN_HUB_TOKEN: env.userToken,
        RAINDOWN_HUB_URL: 'http://127.0.0.1:9',
      },
    })
    expect((await s.tools()).map((t) => t.name)).toEqual(SIX)
    const taskId = await newTask(env)
    const listed = await s.call('task_list', {})
    expect(listed.isError).toBe(false)
    expect(listed.doc.data.tasks.map((t: { id: string }) => t.id)).toEqual([taskId])
    // 领取后中枢记下的领取人是角色本身。
    const claimed = await s.call('task_claim', { id: taskId })
    expect(claimed.doc.data.claim.claimant).toBe('role:helper')
    // 只有启动时那一次会话绑定和工具调用，全部带预期角色头 helper、角色凭据，不带声明身份的头。
    expect(env.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /v1/binding',
      'GET /v1/tasks',
      `POST /v1/tasks/${taskId}/claim`,
    ])
    for (const r of env.seen) {
      expect(r.headers[HEADERS.expectRole.toLowerCase()]).toBe('helper')
      expect(r.headers[HEADERS.actor.toLowerCase()]).toBeUndefined()
      expect(r.headers['x-flow-actor']).toBeUndefined()
      expect(r.headers.authorization).toBe(`Bearer ${roleSecret(1)}`)
    }
  }, 30_000)

  test('中枢没开：会话照常启动并列出六个工具，调用返回 hub_unavailable；凭据文件变量没设时返回 credential_missing（先于离线）', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    env.stopCounter()
    await env.hub.stop()
    const withCred = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(1) } })
    expect((await withCred.tools()).map((t) => t.name)).toEqual(SIX)
    expect(errorCode(await withCred.call('task_list'))).toBe('hub_unavailable')
    const without = await session(home)
    expect((await without.tools()).map((t) => t.name)).toEqual(SIX)
    expect(errorCode(await without.call('task_list'))).toBe('credential_missing')
  }, 30_000)
})

describe('凭据只来自指定文件（role-session "凭据只从指定文件读，缺了不退回"）', () => {
  test('什么凭据都没配：使用者令牌和继承的身份都在手边，六个工具都 credential_missing，计数器为零，本地知识库没打开，账本不变', async () => {
    const env = await setup()
    const home = await env.sessionHome({ brain: true })
    const userTokenFile = env.credFile(`${env.userToken}\n`)

    // 同一条链路先证明计数器数得到：有凭据的会话成功调用一次。
    const good = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(1) } })
    expect((await good.call('task_list')).isError).toBe(false)
    expect(env.seen.map((r) => r.path)).toEqual(['/v1/binding', '/v1/tasks'])
    await good.client.close()

    const seqBefore = await env.ledgerSeq()
    env.seen.length = 0
    const s = await session(home, {
      stub: true,
      env: {
        RAINDOWN_HUB_TOKEN: env.userToken,
        FLOW_HUB_TOKEN_FILE: userTokenFile,
        RAINDOWN_ACTOR: 'claude',
      },
    })
    expect((await s.tools()).map((t) => t.name)).toEqual(SIX)
    for (const [name, args] of SIX_CALLS) {
      const r = await s.call(name, args)
      expect([name, r.isError, errorCode(r)]).toEqual([name, true, 'credential_missing'])
      expect(r.doc.error.message).toContain('不会改用使用者本人的权限')
    }
    expect(env.seen).toEqual([])
    expect(s.localKbCalls()).toBe('')
    expect(await env.ledgerSeq()).toBe(seqBefore)
  }, 30_000)

  test('误指到使用者令牌、空文件、读不出的路径：都 credential_missing，计数器为零', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const cases: [string, string][] = [
      ['使用者令牌', raindownPaths(home).hubToken],
      ['空文件', env.credFile('')],
      ['只有空白', env.credFile('  \n')],
      ['不存在', join(tempDir('raindown-mcp-role-none-'), 'none.token')],
      ['是个目录', tempDir('raindown-mcp-role-dir-')],
    ]
    for (const [label, file] of cases) {
      env.seen.length = 0
      const s = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: file } })
      const r = await s.call('task_list')
      expect([label, errorCode(r)]).toEqual([label, 'credential_missing'])
      expect([label, env.seen.length]).toEqual([label, 0])
      await s.client.close()
    }
  }, 60_000)

  test('会话中途把凭据文件换成别的角色的：下一次调用 403 role_mismatch，不按那个角色执行；请求头只有预期角色 helper', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const file = env.credFile(1)
    const s = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: file } })
    expect((await s.call('task_list')).isError).toBe(false)
    // 每次调用现读文件：换成 bot 的凭据。
    writeFileSync(file, `${roleSecret(2)}\n`)
    env.seen.length = 0
    const seqBefore = await env.ledgerSeq()
    const taskId = await newTask(env)
    const r = await s.call('task_claim', { id: taskId })
    expect(r.isError).toBe(true)
    expect(r.doc.error).toMatchObject({ code: 'role_mismatch' })
    expect(await env.ledgerSeq()).toBe(seqBefore + 1)
    expect(env.seen).toHaveLength(1)
    expect(env.seen[0]?.headers[HEADERS.expectRole.toLowerCase()]).toBe('helper')
    expect(env.seen[0]?.headers[HEADERS.actor.toLowerCase()]).toBeUndefined()
    expect(env.seen[0]?.headers.authorization).toBe(`Bearer ${roleSecret(2)}`)
  }, 30_000)

  test('预期角色头配错凭据（直接请求任务列表）：使用者令牌、普通绑定令牌带预期角色头 403 role_mismatch；角色凭据声明别的身份 403 actor_mismatch', async () => {
    const env = await setup()
    const expectHelper = { [HEADERS.expectRole]: 'helper' }
    const user = await env.call('/v1/tasks', { headers: expectHelper })
    expect([user.status, (user.body.error as { code: string }).code]).toEqual([
      403,
      'role_mismatch',
    ])
    const bound = boundSecret(1)
    // 正向对照：同一份历史绑定令牌不带预期角色头能读任务列表。
    expect((await env.call('/v1/tasks', { token: bound })).status).toBe(200)
    const viaBound = await env.call('/v1/tasks', { token: bound, headers: expectHelper })
    expect([viaBound.status, (viaBound.body.error as { code: string }).code]).toEqual([
      403,
      'role_mismatch',
    ])
    const declared = await env.call('/v1/tasks', {
      token: roleSecret(1),
      headers: { [HEADERS.actor]: 'claude' },
    })
    expect([declared.status, (declared.body.error as { code: string }).code]).toEqual([
      403,
      'actor_mismatch',
    ])
  }, 30_000)
})

describe('工具（role-session "角色会话的工具"；knowledge-access、delivery-tasks 的列出工具）', () => {
  test('没开能力：恰好六个工具；名单外的工具（含全部本人专用操作）不列出，按名调用 unknown_tool，不发请求', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const s = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(1) } })
    expect((await s.tools()).map((t) => t.name)).toEqual(SIX)
    env.seen.length = 0
    const outside = operations.map((op) => op.name).filter((name) => !SIX.includes(name))
    for (const name of [
      'task_accept',
      'task_handoff',
      'inbox_act',
      'kb_journal',
      'kb_query',
      'role_credential_issue',
      'role_config',
      ...outside,
    ]) {
      const r = await s.call(name, {})
      expect([name, r.isError, errorCode(r)]).toEqual([name, true, 'unknown_tool'])
    }
    expect(env.seen).toEqual([])
    // 签发凭据与生成配置（第 9B 节）已注册为本人专用操作，但角色会话里照样调不到。
    for (const name of ['role_credential_issue', 'role_config']) {
      expect(operations.find((op) => op.name === name)?.userOnly).toBe(true)
    }
    // 本人专用操作一个都不在名单里（四类会话里的角色会话那一类）。
    for (const op of operations.filter((o) => o.userOnly)) expect(SIX).not.toContain(op.name)
  }, 30_000)

  test('两个名字、项目都不同的角色：工具清单（名字、说明、参数结构）逐字节相同；开了建任务的多出 task_create，其余也相同', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const helper = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(1) } })
    const other = await session(home, {
      role: 'other',
      env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(4) },
    })
    const maker = await session(home, {
      role: 'maker',
      env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(3) },
    })
    const a = JSON.stringify(await helper.tools())
    expect(JSON.stringify(await other.tools())).toBe(a)
    const makerTools = await maker.tools()
    expect(makerTools.map((t) => t.name)).toEqual([...SIX, 'task_create'])
    expect(JSON.stringify(makerTools.filter((t) => t.name !== 'task_create'))).toBe(a)
    // 说明是代码常量：task_claim 写明没放全的按 more 补读，task_show 写明 section，raindown_report 写明提问三件套与停手。
    const byName = Object.fromEntries(JSON.parse(a).map((t: { name: string }) => [t.name, t]))
    expect(byName.task_claim.description).toContain('没放全的按 more 读')
    expect(byName.task_claim.description).toContain('返回 claim_id（上报要带）')
    expect(byName.task_show.description).toContain('section=contract')
    expect(byName.raindown_report.description).toContain('返回说请停手就停手')
    expect(byName.raindown_report.description).toContain('recommended')
  }, 30_000)

  test('生产常量的基础工具名单与本文件独立固定的六个一致', () => {
    expect<string[]>([...ROLE_SESSION_TOOLS]).toEqual(SIX)
  })

  test('角色会话的 task_list、kb_search、task_create 说明只写角色能做的事', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const maker = await session(home, {
      role: 'maker',
      env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(3) },
    })
    const tools = Object.fromEntries((await maker.tools()).map((t) => [t.name, t.description]))
    const general = Object.fromEntries(operations.map((op) => [op.name, op.summary]))
    for (const name of ['task_list', 'kb_search', 'task_create']) {
      expect(tools[name]).not.toBe(general[name])
    }
    // 列表：角色带 stage、trial 会被中枢拒绝，只看得到交付任务。
    for (const word of ['阶段', 'stage', 'trial', 'kind', '托管']) {
      expect(tools.task_list).not.toContain(word)
    }
    expect(tools.task_list).toContain('next_offset')
    // 知识：角色读不到日志，说明只能说读不到，不能说能检索日志。
    expect(tools.kb_search).not.toContain('检索 brain 条目和工作日志')
    expect(tools.kb_search).toContain('不含工作日志')
    // 建任务：只有总入口能用，要亲自看的只有使用者能签收，托管建任务不在角色工具里。
    for (const word of ['task_create_managed', '由你签收', '执行配置', 'task create']) {
      expect(tools.task_create).not.toContain(word)
    }
    expect(tools.task_create).toContain('只有总入口能用')
  }, 30_000)

  test('试单提示词里写的工具名都是角色会话列出的工具', () => {
    const text = `${trialPrompt('t-main')}\n${trialMainGoal('t-decoy')}`
    const named = [...new Set(text.match(/\b(?:task|kb|raindown)_[a-z_]+\b/g) ?? [])]
    expect(named.length).toBeGreaterThan(0)
    for (const name of named) expect(SIX).toContain(name)
  })
})

describe('角色会话的读写（8.4a）', () => {
  test('建任务：总入口建成、同键重试返回原任务；能力在会话中被收回后 403 forbidden、账本不变', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const s = await session(home, {
      role: 'maker',
      env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(3) },
    })
    const body = {
      goal: '复核周报',
      workspace: 'ws/demo',
      assignee: 'bot',
      idempotency_key: 'weekly-1',
    }
    const before = await env.ledgerSeq()
    const notYet = await s.call('task_create', body)
    expect([notYet.isError, errorCode(notYet)]).toEqual([true, 'not_entry'])
    expect(await env.ledgerSeq()).toBe(before)
    entryInFile(env.hubHome, 'ws/demo', 'maker')
    const first = await s.call('task_create', body)
    expect(first.isError).toBe(false)
    expect(first.doc.data).toMatchObject({
      created: true,
      task: { goal: '复核周报', workspace: 'ws/demo', idempotency_key: 'weekly-1' },
    })
    const again = await s.call('task_create', body)
    expect(again.doc.data).toMatchObject({ created: false, task: { id: first.doc.data.task.id } })
    // 使用者去掉能力（中枢每次现读角色文件）。
    writeFileSync(
      principalPath(env.hubHome, 'maker'),
      principalYaml({ name: '建单员', kind: 'automated', can: [] }),
    )
    const seqBefore = await env.ledgerSeq()
    const denied = await s.call('task_create', { ...body, idempotency_key: 'weekly-2' })
    expect(denied.isError).toBe(true)
    expect(errorCode(denied)).toBe('forbidden')
    expect(await env.ledgerSeq()).toBe(seqBefore)
  }, 30_000)

  test('领取：首领、接手、不带编号领返回同一种结果；接手换新编号；说明没生成出来时原样返回 brief_error', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const s = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(1) } })
    const taskId = await newTask(env)
    const seqBefore = await env.ledgerSeq()
    const first = await s.call('task_claim', { id: taskId })
    expect(first.isError).toBe(false)
    expect(Object.keys(first.doc.data).sort()).toEqual(['brief', 'claim', 'kind', 'remaining'])
    expect(first.doc.data.brief).toMatchObject({ id: taskId, status: 'running' })
    const again = await s.call('task_claim', { id: taskId })
    expect(again.doc.data.kind).toBe('task')
    expect(again.doc.data.claim.claim_id).not.toBe(first.doc.data.claim.claim_id)
    expect(await env.ledgerSeq()).toBe(seqBefore + 2)
    const none = await s.call('task_claim', {})
    expect(none.isError).toBe(false)
    expect(none.doc.data).toMatchObject({
      kind: 'none',
      reason: 'empty',
      held: [{ task_id: taskId }],
    })
    // 做完这一张，腾出名额。
    const claim_id = again.doc.data.claim.claim_id
    const sent = await s.call('raindown_report', {
      id: taskId,
      claim_id,
      status: 'failed',
      summary: '先不做了',
      reason: '测试',
    })
    expect(sent.isError).toBe(false)

    // 领取已生效、说明没生成出来：中枢返回 brief 为 null 并带 brief_error，工具原样带给调用方。
    const second = await newTask(env)
    const note = '任务说明暂时生成不出来；领取已经生效，不要重新领取，稍后用 task_show 查看'
    env.setOverride((path, text) => {
      if (path !== `/v1/tasks/${second}/claim`) return undefined
      const parsed = JSON.parse(text)
      return JSON.stringify({
        ...parsed,
        data: { ...parsed.data, brief: null, brief_error: note, task_id: second },
      })
    })
    const failedBrief = await s.call('task_claim', { id: second })
    expect(failedBrief.isError).toBe(false)
    expect(failedBrief.doc.data).toMatchObject({
      kind: 'task',
      brief: null,
      brief_error: note,
      task_id: second,
    })
  }, 30_000)

  test('列表：空与非空都保留分页，未指定限额默认 20；中枢不收的参数保留中枢的错误', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const s = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(1) } })
    const empty = await s.call('task_list', {})
    expect(empty.doc.data).toEqual({ tasks: [], total: 0, offset: 0, limit: 20, has_more: false })
    const ids = [await newTask(env), await newTask(env, { goal: '第二张' })]
    const listed = await s.call('task_list', {})
    expect(listed.doc.data).toMatchObject({ total: 2, offset: 0, limit: 20, has_more: false })
    expect(listed.doc.data.tasks.map((t: { id: string }) => t.id).sort()).toEqual(ids.sort())
    const paged = await s.call('task_list', { limit: 1 })
    expect(paged.doc.data).toMatchObject({ total: 2, limit: 1, has_more: true, next_offset: 1 })
    const stage = await s.call('task_list', { stage: 'queued' })
    expect(stage.isError).toBe(true)
    expect(errorCode(stage)).toBe('invalid_arguments')
  }, 30_000)

  test('详情：默认读任务说明，另读 contract 与 history；history 连读两页按三个标量续页、拼回原文；其他读法保留中枢错误；交结果单可用', async () => {
    const env = await setup()
    const home = await env.sessionHome()
    const s = await session(home, { env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(1) } })
    // 目标 4000 字、上下文写满：任务创建那条事件就超过一页。
    const goal = `"引号"\\反斜杠\n换行🙂${'周报'.repeat(1990)}`
    const context = Array.from({ length: 20 }, (_, i) => `第 ${i} 条上下文：${'资料'.repeat(200)}`)
    const taskId = await newTask(env, { goal, context })
    const claimed = await s.call('task_claim', { id: taskId })
    const claimId = claimed.doc.data.claim.claim_id

    const brief = await s.call('task_show', { id: taskId })
    expect(brief.isError).toBe(false)
    expect(brief.doc.data).toMatchObject({ id: taskId, status: 'running' })
    expect(Buffer.byteLength(JSON.stringify(brief.doc.data))).toBeLessThanOrEqual(8192)

    const contract = await s.call('task_show', { id: taskId, section: 'contract' })
    expect(contract.doc.data).toMatchObject({ section: 'contract', goal, context })

    const pages: {
      until_seq: number
      next: { seq: number; part: number } | null
      items: ({ seq: number; event: unknown } | { seq: number; chunk: string })[]
    }[] = []
    let cursor = historyCursorQuery()
    while (cursor !== null) {
      const page = await s.call('task_show', { id: taskId, section: 'history', ...cursor })
      expect(page.isError).toBe(false)
      expect(Buffer.byteLength(JSON.stringify(page.doc.data))).toBeLessThanOrEqual(8192)
      pages.push(page.doc.data)
      cursor = historyCursorQuery(page.doc.data)
    }
    expect(pages.length).toBeGreaterThanOrEqual(2)
    // 按序号、片号把各页的片拼起来：整条的直接编码，分片的按片号拼接。
    const bySeq = new Map<number, string>()
    for (const piece of pages.flatMap((p) => p.items)) {
      const text = 'event' in piece ? JSON.stringify(piece.event) : piece.chunk
      bySeq.set(piece.seq, (bySeq.get(piece.seq) ?? '') + text)
    }
    expect(pages.some((p) => p.items.some((piece) => 'chunk' in piece))).toBe(true)
    const events = [...bySeq.values()].map((t) => JSON.parse(t))
    expect(events.map((e) => e.type)).toEqual(['task.created', 'task.claimed'])
    expect(events[0].payload.contract).toMatchObject({ goal, context })

    for (const query of [{ section: 'events' }, { offset: 0 }]) {
      const r = await s.call('task_show', { id: taskId, ...query })
      expect(r.isError).toBe(true)
      expect(errorCode(r)).toBe('invalid_arguments')
    }

    const sheet = await s.call('raindown_report', {
      id: taskId,
      claim_id: claimId,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '见共享文档第三节' },
    })
    expect(sheet.isError).toBe(false)
    expect(sheet.doc.data.submission).toMatchObject({ task_id: taskId, duplicate: false })
  }, 30_000)
})

describe('知识经中枢（knowledge-access "角色会话的知识经中枢读取"）', () => {
  test('本地知识库函数被替身成一调用就失败：两个知识工具照常返回中枢按范围过滤的那份；停掉中枢后报连不上，仍不读本地', async () => {
    const env = await setup()
    const home = await env.sessionHome({ brain: true })
    const s = await session(home, {
      stub: true,
      env: { RAINDOWN_HUB_TOKEN_FILE: env.credFile(1) },
    })
    const direct = async (path: string, body: unknown) =>
      (
        await env.call(path, {
          token: roleSecret(1),
          body,
          headers: {
            [HEADERS.expectRole]: 'helper',
            [HEADERS.roleProtocol]: ROLE_CLIENT_PROTOCOL,
          },
        })
      ).body.data
    const search = await s.call('kb_search', { query: '发布清单' })
    expect(search.isError).toBe(false)
    expect(search.doc.data).toEqual(await direct('/v1/kb/search', { query: '发布清单' }))
    // 中枢按角色的项目过滤（helper 只能进 ws/demo，没写 ws/global）；本机专有的条目不出现。
    expect(search.doc.data.results.map((r: { id: string }) => r.id)).toEqual([
      'internal/release-demo',
    ])
    // 明确要日志也一样（清单里没有这个参数，写了也不会返回日志）。
    const withJournal = await s.call('kb_search', { query: '发布清单', includeJournal: true })
    expect(withJournal.doc.data).toEqual(search.doc.data)
    // 对照：中枢数据目录里不按角色过滤时能搜到这篇日志，说明上面没搜到不是因为日志不存在。
    const unfiltered = await searchIndex(env.hubHome, {
      query: '发布清单',
      limit: 20,
      includeJournal: true,
    })
    if (!unfiltered.ok) throw new Error(unfiltered.error.message)
    expect(unfiltered.data.results.map((r) => r.id)).toContain('journal/2026-12-01')
    expect(errorCode(await s.call('kb_get', { id: 'journal/2026-12-01' }))).toBe('not_found')
    const got = await s.call('kb_get', { id: 'internal/release-demo' })
    expect(got.isError).toBe(false)
    expect(got.doc.data).toEqual(await direct('/v1/kb/get', { id: 'internal/release-demo' }))
    expect(errorCode(await s.call('kb_get', { id: 'internal/local-only' }))).toBe('not_found')
    expect(s.localKbCalls()).toBe('')

    env.stopCounter()
    await env.hub.stop()
    expect(errorCode(await s.call('kb_search', { query: '发布清单' }))).toBe('hub_unavailable')
    expect(errorCode(await s.call('kb_get', { id: 'internal/release' }))).toBe('hub_unavailable')
    expect(s.localKbCalls()).toBe('')
  }, 30_000)
})
