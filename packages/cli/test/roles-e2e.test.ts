import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { historyCursorQuery, raindownPaths, roleVisibleEvents } from '@raindown/core'
import type { RunningHub } from '../../hub/src/index.ts'
import {
  E2eClock,
  httpCall,
  type LogLines,
  startE2eHub,
  userTokenOf,
} from '../../hub/test/roles-e2e-fixtures.ts'
import { cleanRoots, roleHome } from '../../hub/test/roles-fixtures.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'
import {
  type Counter,
  counterHome,
  dispatchToken,
  errorCode,
  type HubCall,
  main,
  roleSession,
  type Session,
  SIX,
  SIX_CALLS,
  startCounter,
  type Track,
  tempDirIn,
} from './role-session-fixtures.ts'

/**
 * 角色领取的端到端测试（add-role-claims 12.2）：命令行 + 两个真实的 `raindown mcp --role` 子进程。
 * 中枢在测试进程里跑（`runHub`、真实端口、可推进的墙钟），本人命令走真实入口 `runCli`，
 * 两个角色进程按 `raindown role config` 生成的配置启动（只把数据目录换成指到请求计数器的会话目录），
 * 凭据是 `raindown role credential issue` 真实签发出的那份文件。脚本代替 agent，不调用任何模型。
 * 本文件的用例按顺序共用同一个中枢与两个角色进程；用例名写明对应的 Scenario。
 * 失败输出不带明文：凭据文件内容、请求头一律先算成布尔值或数量再交给 expect。
 */

useIsolatedEnv({ home: true })

const WS = 'ws/demo'
const OTHER_WS = 'ws/demo-other'

const roots: string[] = []
const closers: (() => Promise<unknown> | unknown)[] = []
const track: Track = { roots, closers }
const clock = new E2eClock()
const logs: LogLines = []
let home = ''
let hub: RunningHub | undefined
let userToken = ''
let counter: Counter

const url = () => {
  if (!hub) throw new Error('中枢没在运行')
  return hub.url
}
const hubCall: HubCall = async (path, o = {}) => {
  const r = await httpCall(url(), path, o.token ?? userToken, {
    ...(o.method ? { method: o.method } : {}),
    ...(o.body === undefined ? {} : { body: o.body }),
    ...(o.headers ? { headers: o.headers } : {}),
  })
  return { status: r.status, body: r.body as never }
}
const seq = async () => (await httpCall(url(), '/v1/health', null)).body.data.ledger_seq as number

/** 本人命令（--json），返回退出码与解析后的输出。 */
async function cli(...argv: string[]) {
  const r = await runCli([...argv, '--json'], commands)
  // biome-ignore lint/suspicious/noExplicitAny: 命令的 JSON 形状随命令而变，测试里逐层读取
  return { code: r.exitCode, doc: JSON.parse(r.stdout || r.stderr) as Record<string, any> }
}
/** 本人命令的人读输出。 */
async function cliText(...argv: string[]) {
  const r = await runCli(argv, commands)
  return { code: r.exitCode, text: r.stdout || r.stderr }
}

/** 每个角色：签发的凭据（编号、文件），以及按生成的配置起的会话。 */
const roles: Record<
  string,
  { credId: string; file: string; config?: { args: string[]; env: Record<string, string> } }
> = {}
const sessions: Record<string, Session> = {}
const sess = (role: string) => {
  const s = sessions[role]
  if (!s) throw new Error(`没有 ${role} 的角色进程`)
  return s
}
const secretOf = (role: string) => readFileSync(roles[role]?.file as string, 'utf8').trim()

beforeAll(async () => {
  home = await roleHome(roots, 'raindown-roles-e2e-cli-')
  hub = await startE2eHub(home, clock, logs)
  closers.push(async () => {
    await hub?.stop()
    hub = undefined
  })
  // 本人命令经数据目录里的端口连上这个中枢。
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  userToken = userTokenOf(home)
  counter = startCounter(track, url)
})
// 隔离环境在每个用例前清掉数据目录变量；本人命令用这个中枢的数据目录。
beforeEach(() => {
  process.env.RAINDOWN_HOME = home
})
afterAll(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  cleanRoots(roots)
})

/** 会话的数据目录：config/hub.yaml 指到请求计数器。 */
const sessionHome = () => counterHome(track, counter.port, userToken)

/** 按生成的配置起一个角色进程：启动参数与凭据文件变量原样取自配置，数据目录换成会话目录。 */
async function startRole(role: string, extraEnv: Record<string, string> = {}) {
  const c = roles[role]?.config
  if (!c) throw new Error(`没有 ${role} 的配置`)
  const env = { ...c.env, RAINDOWN_HOME: await sessionHome(), ...extraEnv }
  return roleSession(track, env.RAINDOWN_HOME as string, { args: c.args, env })
}

const newTask = async (goal: string, extra: string[] = []) => {
  const r = await cli('task', 'new', goal, '--workspace', WS, '--sign-off', ...extra)
  expect(r.code).toBe(0)
  return r.doc.data.task.id as string
}

describe('12.2 第 1 步：命令行建角色、签发、生成配置', () => {
  test('role-identity「建一个人带 agent 的角色」「签发」、role-onboarding「Claude Code 的配置」：role add、role credential issue、role config --tool claude 的输出可解析', async () => {
    for (const [id, kind, ws, extra] of [
      ['helper-a', 'human', WS, []],
      ['bot-b', 'automated', WS, ['--claim-minutes', '30']],
      ['other-c', 'human', OTHER_WS, []],
    ] as const) {
      const added = await cli(
        'role',
        'add',
        id,
        '--name',
        `${id} 的名字`,
        '--kind',
        kind,
        '--workspace',
        ws,
        ...extra,
      )
      expect([id, added.code]).toEqual([id, 0])
      expect(added.doc.data.role).toMatchObject({ id, kind, workspaces: [ws] })

      // 签发：JSON 只有角色与凭据（不带明文），人读输出写明编号与文件路径。
      const issued = await cli('role', 'credential', 'issue', id)
      expect(issued.code).toBe(0)
      expect(Object.keys(issued.doc.data).sort()).toEqual(['credential', 'role'])
      const cred = issued.doc.data.credential as { id: string; file: string; kind: string }
      expect(cred).toMatchObject({ kind, delegate: kind === 'human' })
      const secret = readFileSync(cred.file, 'utf8').trim()
      expect(secret.length).toBeGreaterThan(0)
      expect(JSON.stringify(issued.doc).includes(secret)).toBe(false)
      roles[id] = { credId: cred.id, file: cred.file }

      // 生成 Claude Code 的配置：第一块是 .mcp.json，以 mcp --role 启动、凭据文件变量指向签发的文件。
      const config = await cli(
        'role',
        'config',
        id,
        '--tool',
        'claude',
        '--credential-file',
        cred.file,
      )
      expect(config.code).toBe(0)
      const mcp = JSON.parse(config.doc.data.blocks[0].text).mcpServers.raindown as {
        command: string
        args: string[]
        env: Record<string, string>
      }
      expect(mcp.args.slice(-3)).toEqual(['mcp', '--role', id])
      expect(mcp.env.RAINDOWN_HUB_TOKEN_FILE).toBe(cred.file)
      expect(mcp.env.RAINDOWN_HOME).toBe(home)
      expect(JSON.stringify(mcp).includes(secret)).toBe(false)
      const allow = JSON.parse(config.doc.data.blocks[1].text).permissions.allow as string[]
      expect(allow).toEqual(SIX.map((name) => `mcp__raindown__${name}`))
      expect(mcp.command).toBe(process.execPath)
      roles[id] = { ...(roles[id] as { credId: string; file: string }), config: mcp }
      // 人读输出里原样带着同一段配置。
      const text = await cliText(
        'role',
        'config',
        id,
        '--tool',
        'claude',
        '--credential-file',
        cred.file,
      )
      expect(text.code).toBe(0)
      expect(text.text.includes(config.doc.data.blocks[0].text)).toBe(true)
    }
    // 人读的签发输出也能读出编号与文件路径。
    const noted = await cliText('role', 'credential', 'issue', 'other-c', '--note', '备用')
    expect(noted.code).toBe(0)
    const id = /tok_[0-9a-f]{12}/.exec(noted.text)?.[0] as string
    expect(id).toBeDefined()
    const file = join(raindownPaths(home).state, 'credentials', `${id}.token`)
    expect(noted.text.includes(file)).toBe(true)
    const value = readFileSync(file, 'utf8').trim()
    expect(noted.text.includes(value)).toBe(false)
  }, 20_000)
})

/** 本人读任务详情（JSON）。 */
const showTask = async (id: string) => {
  const r = await cli('task', 'show', id)
  expect(r.code).toBe(0)
  return r.doc.data
}
const claimEvents = async (id: string) =>
  ((await showTask(id)).events as { type: string }[]).filter((e) => e.type === 'task.claimed')
const sheet = (id: string, claimId: string, extra: Record<string, unknown> = {}) => ({
  id,
  claim_id: claimId,
  status: 'ready',
  summary: '整理好了',
  fields: { output: '见共享文档第三节' },
  ...extra,
})

/** 第 2、3 步留下的任务。 */
const kept: {
  expired?: { id: string; claimId: string }
  handed?: { id: string; claimId: string }
} = {}

describe('12.2 第 2 步：两个角色进程', () => {
  test('role-session「列出工具」：按生成的配置起 helper-a、bot-b 两个进程，各列出恰好六个工具；请求只带预期角色头与各自的凭据', async () => {
    counter.seen.length = 0
    for (const role of ['helper-a', 'bot-b']) {
      const s = await startRole(role)
      sessions[role] = s
      expect([role, (await s.tools()).map((t) => t.name)]).toEqual([role, SIX])
    }
    expect(counter.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /v1/binding',
      'GET /v1/binding',
    ])
    expect(counter.seen.map((r) => r.headers['x-raindown-expect-role'])).toEqual([
      'helper-a',
      'bot-b',
    ])
    expect(
      counter.seen.map(
        (r, i) =>
          r.headers.authorization === `Bearer ${secretOf(['helper-a', 'bot-b'][i] as string)}`,
      ),
    ).toEqual([true, true])
  }, 20_000)

  test('delivery-tasks「两个角色同时领」「网络重试」：两个进程经工具同时领同一张，恰一个领到、另一个 already_claimed；胜者经工具交结果单，同键重试返回同一份回执', async () => {
    const id = await newTask('两个进程抢的任务')
    const [a, b] = await Promise.all([
      sess('helper-a').call('task_claim', { id }),
      sess('bot-b').call('task_claim', { id }),
    ])
    const replies = { 'helper-a': a, 'bot-b': b }
    const winners = Object.entries(replies).filter(([, r]) => r.isError === false)
    const losers = Object.entries(replies).filter(([, r]) => r.isError === true)
    expect([winners.length, losers.length]).toEqual([1, 1])
    const [winner, wr] = winners[0] as [string, typeof a]
    expect(wr.doc.data.claimed).toBe(true)
    expect(errorCode(losers[0]?.[1] as typeof a)).toBe('already_claimed')
    expect(await claimEvents(id)).toHaveLength(1)
    const claimId = wr.doc.data.claim.claim_id as string
    const s = sessions[winner] as Session
    const first = await s.call('raindown_report', sheet(id, claimId, { idempotency_key: 'race-1' }))
    expect(first.isError).toBe(false)
    const before = await seq()
    const again = await s.call('raindown_report', sheet(id, claimId, { idempotency_key: 'race-1' }))
    expect(again.doc.data.submission).toMatchObject({
      submission_id: first.doc.data.submission.submission_id,
      duplicate: true,
    })
    expect(await seq()).toBe(before)
  }, 20_000)

  test('task-handoff「关掉的工具」「到期后才来交」「命令行」：bot-b 经工具领取；测试推进中枢时钟让它到期；bot-b 用旧编号重试 claim_inactive；本人经 raindown task handoff 换手（先没确认被拒），helper-a 进程接着交', async () => {
    const id = await newTask('会到期的任务')
    const claimed = await sess('bot-b').call('task_claim', { id })
    const claimId = claimed.doc.data.claim.claim_id as string
    const due = Date.parse(claimed.doc.data.claim.due_at)
    await clock.advance(due - clock.now() + 1000)
    const shown = await showTask(id)
    expect(shown.task.stage).toBe('waiting-human-reassign')
    expect(shown.delivery.handoff).toEqual({
      latest_claim_id: claimId,
      pending_submission_id: null,
      stop_required: true,
    })
    // 旧编号重试：本地照常发出、中枢拒绝，账本不变。
    const before = await seq()
    const late = await sess('bot-b').call('raindown_report', sheet(id, claimId))
    expect([late.isError, errorCode(late)]).toEqual([true, 'claim_inactive'])
    expect(String(late.doc.error?.message).includes('请停手')).toBe(true)
    expect(await seq()).toBe(before)
    // 本人换手：没加 --confirm-stopped 被拒（退出码 1、账本不变），加上后转给 helper-a。
    const args = [
      'task',
      'handoff',
      id,
      '--mode',
      'reassign',
      '--to',
      'helper-a',
      '--seen-claim',
      claimId,
    ]
    const unconfirmed = await cli(...args)
    expect([unconfirmed.code, unconfirmed.doc.error?.code]).toEqual([1, 'stop_unconfirmed'])
    expect(String(unconfirmed.doc.error?.message).includes('先关掉它的会话')).toBe(true)
    expect(await seq()).toBe(before)
    const done = await cli(...args, '--confirm-stopped')
    expect(done.code).toBe(0)
    expect(done.doc.data.claim).toMatchObject({ claimant: 'role:helper-a', state: 'active' })
    // helper-a 进程领到的就是换手产生的那条，接着交（代交）。
    const mine = await sess('helper-a').call('task_claim', { id })
    expect([mine.doc.data.claimed, mine.doc.data.claim.claim_id]).toEqual([
      false,
      done.doc.data.claim.claim_id,
    ])
    const sent = await sess('helper-a').call(
      'raindown_report',
      sheet(id, done.doc.data.claim.claim_id),
    )
    expect(sent.isError).toBe(false)
    const record = (await showTask(id)).delivery.record
    expect(record.submitted).toMatchObject({
      submitted_by: 'role:helper-a',
      on_behalf_of: 'user',
      credential: { id: roles['helper-a']?.credId, delegate: true },
    })
    kept.expired = { id, claimId }
  }, 20_000)

  test('task-handoff「角色不能换手」、knowledge-access「角色会话看不到本人专用操作」：两个角色进程按名调 task_handoff 都是 unknown_tool，不发请求', async () => {
    counter.seen.length = 0
    const before = await seq()
    for (const role of ['helper-a', 'bot-b']) {
      const r = await sess(role).call('task_handoff', {
        id: kept.expired?.id,
        mode: 'takeover',
        seen_claim: 'none',
      })
      expect([role, r.isError, errorCode(r)]).toEqual([role, true, 'unknown_tool'])
    }
    expect(counter.seen).toHaveLength(0)
    expect(await seq()).toBe(before)
  })
})

describe('12.2 第 3 步：旧领取迟到的写（先于撤权）', () => {
  test('task-handoff「旧工具还在动」、worker-report「换手后上报」：保留原进程与有效凭据，本人经命令行接管后，旧进程用原编号交 claim_inactive、要求停手，账本不变；同一进程别的调用照常', async () => {
    const id = await newTask('换手后旧进程还在动')
    const claimed = await sess('bot-b').call('task_claim', { id })
    const claimId = claimed.doc.data.claim.claim_id as string
    const took = await cli(
      'task',
      'handoff',
      id,
      '--mode',
      'takeover',
      '--seen-claim',
      claimId,
      '--confirm-stopped',
    )
    expect(took.code).toBe(0)
    const before = await seq()
    const late = await sess('bot-b').call('raindown_report', sheet(id, claimId))
    expect([late.isError, errorCode(late)]).toEqual([true, 'claim_inactive'])
    expect(String(late.doc.error?.message).includes('请停手')).toBe(true)
    expect(late.doc.error.details.reason).toBe('handed_off')
    expect(await seq()).toBe(before)
    // 凭据仍有效：同一进程读列表照常。
    expect((await sess('bot-b').call('task_list', {})).isError).toBe(false)
    // 本人看到这次被拒。
    expect((await showTask(id)).delivery.rejected).toEqual([
      { claim_id: claimId, reason: 'handed_off', count: 1, last_at: expect.any(String) },
    ])
    kept.handed = { id, claimId }
  })

  test('role-session「分页读历史」「不认识的 section」：首读后交单，按原上界逐页读完——每页上界不变、片号从 0 连续、不含新交的那条；按片原样拼回的文字与首读时本人那份经净化的事件逐字相同、片号与总片数和先后顺序都对；section=tail 被拒并写明两种合法读法', async () => {
    const goal = `"引号"\\反斜杠\n换行🙂${'周报'.repeat(1990)}`
    const context = Array.from({ length: 20 }, (_, i) => `第 ${i} 条上下文：${'资料'.repeat(200)}`)
    const id = await newTask(
      goal,
      context.flatMap((c) => ['--context', c]),
    )
    const s = sess('helper-a')
    const claimId = (await s.call('task_claim', { id })).doc.data.claim.claim_id as string
    // 首读的那一刻，本人看到的全部事件（角色看到的应当是它们经净化后的样子）。
    const userEvents = (await showTask(id)).events
    const first = await s.call('task_show', { id, section: 'history' })
    expect(first.isError).toBe(false)
    const upper = first.doc.data.until_seq as number
    // 首读之后交单：账本多了一条，但续页仍按原上界。
    const sent = await s.call('raindown_report', sheet(id, claimId))
    expect(sent.isError).toBe(false)
    const pages = [first.doc.data]
    // 记下走过的游标：游标回到走过的位置就当场报错，不等超时。
    const seen = new Set<string>()
    let cursor = historyCursorQuery(first.doc.data)
    while (cursor !== null) {
      const key = JSON.stringify(cursor)
      if (seen.has(key)) throw new Error(`游标重复：${key}`)
      seen.add(key)
      const page = await s.call('task_show', { id, section: 'history', ...cursor })
      expect(page.isError).toBe(false)
      pages.push(page.doc.data)
      cursor = historyCursorQuery(page.doc.data)
    }
    expect(pages.length).toBeGreaterThanOrEqual(2)
    // 整条：片号 0、共 1 片、带 event；分片：片号从 0 起、共 parts 片、带 chunk。
    type Piece =
      | { seq: number; part: number; parts: number; event: unknown; chunk?: undefined }
      | { seq: number; part: number; parts: number; chunk: string; event?: undefined }
    for (const page of pages) {
      expect(page.until_seq).toBe(upper)
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192)
      for (const piece of page.items as Piece[]) expect(piece.seq).toBeLessThanOrEqual(upper)
    }
    expect(pages.some((p) => (p.items as object[]).some((x) => 'chunk' in x))).toBe(true)
    // 逐条比原文、片号与总片数、先后顺序：按片原样拼回的文字与首读时本人那份经净化的事件逐字相同。
    const expected = roleVisibleEvents(id, userEvents)
    expect(expected.length).toBeGreaterThan(0)
    expect(upper).toBe(expected.at(-1)?.seq as number)
    const pieces = pages.flatMap((p) => p.items as Piece[])
    const seqs = pieces.map((p) => p.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect([...new Set(seqs)]).toEqual(expected.map((e) => e.seq))
    for (const event of expected) {
      const list = pieces.filter((p) => p.seq === event.seq)
      expect(list.map((p) => [p.part, p.parts])).toEqual(list.map((_, i) => [i, list.length]))
      const raw = list.map((p) => p.chunk ?? JSON.stringify(p.event)).join('')
      expect([event.seq, raw === JSON.stringify(event)]).toEqual([event.seq, true])
    }
    expect(expected.map((e) => e.type)).toEqual(['task.created', 'task.claimed'])
    // 新交的那条要从头读才看得到。
    const fresh = await s.call('task_show', { id, section: 'history' })
    expect(fresh.doc.data.until_seq).toBeGreaterThan(upper)

    const before = await seq()
    const tail = await s.call('task_show', { id, section: 'tail' })
    expect([tail.isError, errorCode(tail)]).toEqual([true, 'invalid_arguments'])
    expect(String(tail.doc.error?.message).includes('section=history')).toBe(true)
    expect(String(tail.doc.error?.message).includes('section=contract')).toBe(true)
    expect(await seq()).toBe(before)
  }, 20_000)
})

describe('12.2 第 4 步：四种反例（撤权放最后）', () => {
  test('role-session「继承了身份变量」「继承了失效的派工凭据」：外层环境带着身份变量（RAINDOWN_ACTOR、FLOW_ACTOR）、节点传给唤醒会话的项目与任务编号（两套前缀）、旧前缀的令牌文件变量、通用本人令牌变量和指向不存在文件的两个派工文件变量，按生成的配置起 bot-b：照常是角色会话，只发绑定和列表两次请求，都用角色凭据、不带身份头', async () => {
    const dir = tempDirIn(track, 'raindown-roles-e2e-inherit-')
    const wakeTask = kept.handed?.id
    if (!wakeTask) throw new Error('第 3 步没留下任务')
    counter.seen.length = 0
    const good = await startRole('bot-b', {
      RAINDOWN_WORKSPACE: WS,
      FLOW_WORKSPACE: WS,
      RAINDOWN_TASK_ID: wakeTask,
      FLOW_TASK_ID: wakeTask,
      FLOW_HUB_TOKEN_FILE: join(dir, 'gone-wake.token'),
      RAINDOWN_ACTOR: 'claude',
      FLOW_ACTOR: 'codex',
      RAINDOWN_HUB_TOKEN: userToken,
      FLOW_HUB_TOKEN: userToken,
      RAINDOWN_LEASE_TOKEN_FILE: join(dir, 'gone-lease.token'),
      FLOW_LEASE_TOKEN_FILE: join(dir, 'gone-flow-lease.token'),
    })
    const listed = await good.call('task_list', {})
    expect(listed.isError).toBe(false)
    expect(Array.isArray(listed.doc.data.tasks)).toBe(true)
    expect(counter.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /v1/binding',
      'GET /v1/tasks',
    ])
    expect(
      counter.seen.map((r) => [
        r.headers['x-raindown-expect-role'],
        r.headers.authorization === `Bearer ${secretOf('bot-b')}`,
        'x-raindown-actor' in r.headers,
        'x-flow-actor' in r.headers,
      ]),
    ).toEqual([
      ['bot-b', true, false, false],
      ['bot-b', true, false, false],
    ])
    await good.client.close()
  }, 20_000)

  test('role-session「什么凭据都没配」「误指到使用者令牌」「凭据文件为空」：同一条链路先有阳性对照；九种缺配（手边有能用的使用者令牌和派工令牌）各调六个工具都 credential_missing，计数器为零、账本不变', async () => {
    // 阳性对照：同一个计数器、同一份生成的启动参数，带签发的凭据文件能调通。
    counter.seen.length = 0
    const good = await startRole('bot-b')
    expect((await good.call('task_list', {})).isError).toBe(false)
    expect(counter.seen.map((r) => r.path)).toEqual(['/v1/binding', '/v1/tasks'])
    await good.client.close()
    // 本地知识库替身的阳性对照：不带 --role 的普通会话（--actor）查知识走本地，替身确实记下了这次打开。
    const plain = await roleSession(track, await sessionHome(), {
      args: [main, 'mcp', '--actor', 'claude'],
      stub: true,
    })
    expect((await plain.call('kb_search', { query: '发布清单' })).isError).toBe(true)
    expect(plain.localKbCalls().length).toBeGreaterThan(0)
    await plain.client.close()

    const lease = await dispatchToken(hubCall)
    const dir = tempDirIn(track, 'raindown-roles-e2e-creds-')
    const file = (name: string, content: string) => {
      const p = join(dir, name)
      writeFileSync(p, content, { mode: 0o600 })
      return p
    }
    const leaseFile = file('lease.token', `${lease}\n`)
    const userFile = file('user.token', `${userToken}\n`)
    // 手边都是能用的使用者令牌与派工令牌、继承的身份变量。
    const inherited = {
      RAINDOWN_HUB_TOKEN: userToken,
      FLOW_HUB_TOKEN_FILE: userFile,
      RAINDOWN_LEASE_TOKEN_FILE: leaseFile,
      RAINDOWN_ACTOR: 'claude',
    }
    const cases: [string, string | undefined][] = [
      ['变量未设', undefined],
      ['变量为空串', ''],
      ['变量只有空白', '   '],
      ['路径不存在', join(dir, 'none.token')],
      ['路径是目录', dir],
      ['空文件', file('empty.token', '')],
      ['只有空白的文件', file('blank.token', '  \n')],
      ['使用者令牌文件', userFile],
      ['派工令牌文件', leaseFile],
    ]
    const c = roles['bot-b']?.config as { args: string[]; env: Record<string, string> }
    const before = await seq()
    counter.seen.length = 0
    const results = await Promise.all(
      cases.map(async ([label, value]) => {
        const env: Record<string, string> = { ...inherited, RAINDOWN_HOME: await sessionHome() }
        if (value !== undefined) env.RAINDOWN_HUB_TOKEN_FILE = value
        const s = await roleSession(track, env.RAINDOWN_HOME as string, {
          args: c.args,
          env,
          stub: true,
        })
        const out: [string, string, boolean, string | undefined, boolean][] = []
        expect([label, (await s.tools()).map((t) => t.name)]).toEqual([label, SIX])
        for (const [name, args] of SIX_CALLS) {
          const r = await s.call(name, args)
          out.push([
            label,
            name,
            r.isError,
            errorCode(r),
            String(r.doc.error?.message).includes('不会改用使用者本人的权限'),
          ])
        }
        expect(s.localKbCalls().length).toBe(0)
        await s.client.close()
        return out
      }),
    )
    expect(results.flat()).toEqual(
      cases.flatMap(([label]) =>
        SIX.map((name): [string, string, boolean, string | undefined, boolean] => [
          label,
          name,
          true,
          'credential_missing',
          true,
        ]),
      ),
    )
    expect(results.flat()).toHaveLength(54)
    expect(counter.seen).toHaveLength(0)
    expect(await seq()).toBe(before)
  }, 40_000)

  test('role-visibility「绕过工具直接调接口」、delivery-tasks「角色凭据调用接口」：按名调 task_accept 是 unknown_tool、不发请求；拿同一份凭据直接 HTTP 签收 403 forbidden，账本不变', async () => {
    const id = kept.expired?.id as string
    const pending = (await showTask(id)).delivery.handoff.pending_submission_id as string
    expect(pending).toMatch(/^s-/)
    counter.seen.length = 0
    const before = await seq()
    const r = await sess('bot-b').call('task_accept', { id, submission_id: pending })
    expect([r.isError, errorCode(r)]).toEqual([true, 'unknown_tool'])
    expect(counter.seen).toHaveLength(0)
    expect(await seq()).toBe(before)
    const direct = await httpCall(url(), `/v1/tasks/${id}/accept`, secretOf('bot-b'), {
      body: { submission_id: pending },
    })
    expect([direct.status, direct.body.error.code]).toEqual([403, 'forbidden'])
    expect(await seq()).toBe(before)
    expect((await showTask(id)).task.status).toBe('verifying')
  })

  test('role-visibility「跨项目」：other-c 进程读、领、上报 ws/demo 的两张任务（换手后的、到期后的），工具返回与不存在的编号逐字相同（两边都是 not_found 工具错误），账本不变', async () => {
    const other = await startRole('other-c')
    sessions['other-c'] = other
    const before = await seq()
    for (const real of [kept.handed?.id as string, kept.expired?.id as string]) {
      const fake = `${real.slice(0, -6)}${real.endsWith('000000') ? '111111' : '000000'}`
      for (const [name, args] of [
        ['task_show', (id: string) => ({ id })],
        ['task_show', (id: string) => ({ id, section: 'contract' })],
        ['task_claim', (id: string) => ({ id })],
        ['raindown_report', (id: string) => sheet(id, `c-${'0'.repeat(16)}`)],
      ] as const) {
        const a = await other.call(name, args(real))
        const b = await other.call(name, args(fake))
        expect([name, a.isError, errorCode(a)]).toEqual([name, true, 'not_found'])
        expect([name, b.isError, errorCode(b)]).toEqual([name, true, 'not_found'])
        const same = a.text.replaceAll(real, '<ID>') === b.text.replaceAll(fake, '<ID>')
        expect([name, same]).toEqual([name, true])
      }
    }
    const listed = await other.call('task_list', {})
    expect(listed.isError).toBe(false)
    expect(listed.doc.data.tasks).toEqual([])
    expect(await seq()).toBe(before)
  }, 20_000)

  test('role-identity「撤销后连着的会话」、hub-daemon「撤销后失效」：helper-a 进程先调通；本人经命令行撤销它的凭据，同一个进程下一次调用 credential_missing（不发请求），撤销前的旧值直连 401', async () => {
    const s = sess('helper-a')
    expect((await s.call('task_list', {})).isError).toBe(false)
    const old = secretOf('helper-a')
    const revoked = await cli('role', 'credential', 'revoke', roles['helper-a']?.credId as string)
    expect(revoked.code).toBe(0)
    expect(revoked.doc.data.credential.revoked_at).not.toBeNull()
    counter.seen.length = 0
    const before = await seq()
    const after = await s.call('task_list', {})
    expect([after.isError, errorCode(after)]).toEqual([true, 'credential_missing'])
    expect(String(after.doc.error?.message).includes('不会改用使用者本人的权限')).toBe(true)
    expect(counter.seen).toHaveLength(0)
    const direct = await httpCall(url(), '/v1/tasks', old)
    expect([direct.status, direct.body.error.code]).toEqual([401, 'unauthorized'])
    expect(await seq()).toBe(before)
  })
})
