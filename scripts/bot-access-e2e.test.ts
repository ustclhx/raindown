import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import { keepAliveClient } from '../packages/hub/test/mcp-entry-fixtures.ts'
import {
  BUN,
  CLI_MAIN,
  CLOCK_START,
  createSandbox,
  DEMO,
  diffPaths,
  HUB_LAUNCHER,
  type Json,
  type Proc,
  type Receiver,
  type Sandbox,
  startReceiver,
  treeDigest,
  waitFor,
} from './bot-access-e2e-fixtures.ts'
import { freePort } from './free-port.ts'

/**
 * bot 接入不开模型的端到端测试（add-bot-access 第 8 节）。
 *
 * 与 9.1 相同的准备：临时根目录里的假主目录（`HOME`）、`bun run demo init` 建演示目录、`secrets init` 建密钥库，
 * `bun run demo start` 起真实中枢进程；角色、凭据、叫醒方式、任务都用命令行（`raindown`）以本人身份做，
 * 脚本 bot（`bun run demo bot`，MCP 开发包的 Streamable HTTP 客户端）经网络入口 `/v1/mcp` 领取、交单。
 * `bun run demo <命令>` 就是 `bun scripts/demo.ts <命令>`，测试直接起后者，停机信号只发给这一个进程。
 * 叫醒地址指向测试里的接收端：它按路径计数、记下格式和鉴权是否符合（只记布尔值），再转给 bot 或直接回状态码。
 *
 * 需要推进时间的两项（8.4、8.10）换用 `bot-access-e2e-hub.ts` 起中枢进程：同一个 `runHub`，只多传固定时钟。
 * 步骤按依赖排：8.1 → 8.2 → 8.3 → 8.5 → 8.6 → 8.9 → 8.8（重启前拷下 8.10 的快照）→ 8.7 → 8.10 → 8.4 → 8.11（最后）。
 *
 * 断言只比较状态码、错误码、计数和布尔值；正文、凭据、密钥一律先算成布尔值；"逐字相同"不相同时只报字段路径。
 * 子进程的输出只收在内存里，失败也不打印。
 */

/** 演示 bot 的固定开头，在这里独立写一遍（脚本改了文字，这里就会失败）。 */
const READY_PREFIX = '演示 bot 已就绪'
const PASS_DONE = /^这一遍做完：处理 (\d+) 张，失败 (\d+) 张$/
const IGNORED_LINE = '收到通知，按 --ignore 什么也不做'
/** 演示角色 aa 经网络入口能用的工具：6 个基础工具加 kb_propose（独立写一遍）。 */
const TOOLS = [
  'task_list',
  'task_claim',
  'task_show',
  'raindown_report',
  'kb_search',
  'kb_get',
  'kb_propose',
]
const WS = 'ws/demo'
const WS_OTHER = 'ws/demo-other'
/** 8.4、8.10 的推进步长：超过 1 分钟的等待时长，且跨过 30 秒一次的清扫。两次完全一样。 */
const ADVANCE_MS = 91_000

let sb: Sandbox
let rx: Receiver
/** 演示中枢的端口（`demo init` 时定下，写在演示目录的配置里）。 */
let port = 0
let hub: Proc | null = null
let bot: Proc | null = null
let userToken = ''
let secretFile = ''
let secretValue = ''
const cred = { aa: '', aaId: '', cc: '' }
/** 各步建的任务编号。 */
const ids: Record<string, string> = {}

const demoEnv = () => sb.env({ RAINDOWN_DEMO_HOME: sb.demo })

/** 本人身份的命令行（`rd`），始终 `--json`。 */
async function rd(args: string[], o: { stdinFile?: string } = {}) {
  const r = await sb.run([BUN, CLI_MAIN, ...args, '--json'], sb.env({ RAINDOWN_HOME: sb.demo }), o)
  let json: Json = null
  try {
    json = JSON.parse(r.stdout)
  } catch {}
  return { code: r.code, json }
}

/** 本人凭据直接请求中枢的 `/v1`。 */
async function api(method: 'GET' | 'POST', path: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${userToken}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  let parsed: Json = null
  try {
    parsed = JSON.parse(text)
  } catch {}
  return { status: res.status, body: parsed }
}

/** 角色凭据经网络入口发一条 MCP 消息，返回状态码与原文（原文只用来算布尔值）。 */
async function net(token: string, msg: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(msg),
  })
  return { status: res.status, text: await res.text() }
}

const callMsg = (name: string, args: Json = {}, id: number | string = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
})
function parseRpc(text: string): Json {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('中枢没有返回合法的 JSON')
  }
}

const toolText = (rpc: Json): string => rpc?.result?.content?.[0]?.text ?? ''
const toolDoc = (rpc: Json): Json => {
  try {
    return JSON.parse(toolText(rpc))
  } catch {
    return null
  }
}

/** 入队事件里记下的叫醒计划（直接读载荷，不经产品的取值函数）。 */
const planOf = (e: { payload: Json } | undefined): Json => e?.payload?.wake_plan ?? null

const tokenOf = (file: string) => readFileSync(file, 'utf8').trim()

/** 另开一个连接读账本里某张任务的事件（读到的是已提交的数据）。 */
async function ledgerEvents(taskId: string, home = sb.demo) {
  const db = await openDatabase(raindownPaths(home).ledgerDb)
  try {
    const rows = db
      .prepare('SELECT seq, type, actor, payload_json FROM events WHERE task_id = ? ORDER BY seq')
      .all(taskId) as { seq: number; type: string; actor: string; payload_json: string }[]
    return rows.map((r) => ({
      seq: r.seq,
      type: r.type,
      actor: r.actor,
      payload: JSON.parse(r.payload_json) as Json,
    }))
  } finally {
    db.close()
  }
}

async function taskOf(id: string): Promise<Json> {
  const r = await api('GET', `/v1/tasks/${id}`)
  return r.status === 200 ? r.body.data : null
}

const statusIs = (id: string, status: string) =>
  waitFor(`任务 ${id} 变成 ${status}`, async () =>
    (await taskOf(id))?.task?.status === status ? true : undefined,
  )

/** 等到角色最近记录里派单触发（auto）这张任务的那一轮有了结果，返回结果码。 */
function finished(taskId: string, role = 'aa'): Promise<string> {
  return waitFor(
    `任务 ${taskId} 在角色 ${role} 上的叫醒结果`,
    async () => {
      const r = await api('GET', `/v1/roles/${role}`)
      const hit = ((r.body?.data?.recent_wakes ?? []) as Json[]).find(
        (w) => w.trigger === 'auto' && w.triggers.some((t: Json) => t.task_id === taskId),
      )
      return typeof hit?.result === 'string' ? (hit.result as string) : undefined
    },
    30_000,
  )
}

/** 建一张要使用者亲自看的任务：这条链路要看到等验收与本人签收。 */
async function newTask(goal: string, o: { assignee?: string; workspace?: string } = {}) {
  const r = await rd([
    'task',
    'new',
    goal,
    '--workspace',
    o.workspace ?? WS,
    '--sign-off',
    ...(o.assignee ? ['--assignee', o.assignee] : []),
  ])
  expect(r.code).toBe(0)
  return r.json.data.task.id as string
}

async function healthy(): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/v1/health`)).ok
  } catch {
    return false
  }
}

/** `bun run demo start`：真实中枢进程（演示脚本再起 `raindown hub start`）。 */
async function startDemoHub() {
  hub = sb.spawn('demo-hub', [BUN, DEMO, 'start'], demoEnv())
  await waitFor('演示中枢就绪', async () => ((await healthy()) ? true : undefined), 30_000)
}

/** 固定时钟的中枢进程（同一个 runHub，只多传时钟）。 */
async function startClockHub(home: string): Promise<Proc> {
  const h = sb.spawn(
    'clock-hub',
    [BUN, HUB_LAUNCHER],
    sb.env({ RAINDOWN_HOME: home, RAINDOWN_E2E_CLOCK_START: String(CLOCK_START) }),
  )
  await h.line('固定时钟的中枢就绪', (l) => l.startsWith('ready '), 30_000)
  return h
}

async function advance(h: Proc, tag: string) {
  h.write(`advance ${ADVANCE_MS} ${tag}\n`)
  await h.line(`时钟推进 ${tag}`, (l) => l === `advanced ${tag}`)
}

async function stopHub() {
  const code = await hub?.stop()
  hub = null
  expect(code).toBe(0)
  expect(await healthy()).toBe(false)
}

/** 起常驻 bot（换掉之前那个），等就绪那一行，再让接收端把 aa 的通知转给它。 */
async function startBot(extra: string[]) {
  if (bot) expect(await bot.stop()).toBe(0)

  bot = sb.spawn(
    'bot',
    [BUN, DEMO, 'bot', 'aa', '--credential-file', cred.aa, '--listen', '0', ...extra],
    demoEnv(),
  )
  const ready = await bot.line('bot 就绪', (l) => l.startsWith(READY_PREFIX))
  const botPort = Number(ready.match(/127\.0\.0\.1:(\d+)/)?.[1])
  expect(botPort > 0).toBe(true)
  rx.forward('aa', botPort)
}

/** bot 每做完一遍的那一行：[处理数, 失败数]。 */
const passes = (p: Proc) =>
  p.out.flatMap((l) => {
    const m = PASS_DONE.exec(l)
    return m ? [[Number(m[1]), Number(m[2])] as const] : []
  })

beforeAll(async () => {
  sb = createSandbox()
  rx = startReceiver(() => 'aa')
  port = await freePort()
  const init = await sb.run(
    [BUN, DEMO, 'init'],
    sb.env({ RAINDOWN_DEMO_HOME: sb.demo, RAINDOWN_DEMO_PORT: String(port) }),
  )
  expect(init.code).toBe(0)
  expect((await rd(['secrets', 'init'])).code).toBe(0)
  // 密钥值运行时生成，只写进临时目录里的文件。
  secretValue = randomBytes(24).toString('base64')
  secretFile = join(sb.root, 'wake-secret')
  writeFileSync(secretFile, `${secretValue}\n`, { mode: 0o600 })
  expect((await rd(['secrets', 'set', 'bots/demo'], { stdinFile: secretFile })).code).toBe(0)
  await startDemoHub()
  userToken = readFileSync(raindownPaths(sb.demo).hubToken, 'utf8').trim()
}, 60_000)

afterAll(async () => {
  rx?.stop()
  await sb?.close()
}, 60_000)

describe('bot 接入：不开模型的端到端', () => {
  test('8.1 接入：给演示里现成的角色 aa 登记叫醒方式、签发凭据、按通用说明连上网络入口', async () => {
    // 演示环境的 init 已经建好角色 aa（D19）：这里只给它登记叫醒方式，再签发一份验收用的凭据。
    const add = await rd(['role', 'edit', 'aa', `--wake-url=${rx.url('aa')}`, '--wake-no-auth'])
    expect([add.code, add.json?.data?.wake?.url === rx.url('aa')]).toEqual([0, true])
    const issued = await rd(['role', 'credential', 'issue', 'aa', '--note', '验收'])
    cred.aa = issued.json?.data?.credential?.file ?? ''
    cred.aaId = issued.json?.data?.credential?.id ?? ''
    expect([
      issued.code,
      existsSync(cred.aa),
      existsSync(cred.aa) && (statSync(cred.aa).mode & 0o777) === 0o600,
    ]).toEqual([0, true, true])
    // 接收端（转给 bot）就绪之后才派活。
    await startBot([])

    const cfg = await rd([
      'role',
      'config',
      'aa',
      '--tool',
      'generic',
      '--network',
      '--credential-file',
      cred.aa,
    ])
    const entry = `http://127.0.0.1:${port}/v1/mcp`
    const data = cfg.json?.data
    expect([
      cfg.code,
      JSON.stringify(data?.tools) === JSON.stringify(TOOLS),
      (data?.notes as string[] | undefined)?.some((n) => n.includes(entry)) === true,
      data?.blocks?.length,
    ]).toEqual([0, true, true, 1])
    // 照说明里的自检命令原样跑一次（只看退出码、有没有 result、最后一行）。
    const check = await sb.run(['/bin/sh', '-c', String(data.blocks[0].text)], sb.env())
    expect([
      check.code,
      check.stdout.includes('"result"'),
      check.stdout.trimEnd().split('\n').at(-1) === 'HTTP 200',
    ]).toEqual([0, true, true])
    // 按说明：地址、每次请求带 `Authorization: Bearer <凭据>`，开发包客户端连上并拉工具清单。
    const client = new Client({ name: 'e2e-check', version: '1' })
    client.onerror = () => {}
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(entry), {
          requestInit: { headers: { Authorization: `Bearer ${tokenOf(cred.aa)}` } },
        }),
      )
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(JSON.stringify(names) === JSON.stringify(TOOLS)).toBe(true)
    } catch {
      throw new Error('开发包连接或工具清单不符合预期')
    } finally {
      await client.close()
    }
  }, 60_000)

  test('8.2 试单：bot 被叫醒后做完四步，试单通过，观察点亮', async () => {
    const n0 = rx.count('aa')
    const started = await rd(['role', 'trial', 'start', 'aa'])
    expect(started.code).toBe(0)
    const run = started.json.data.run_id as string
    // bot 可能在地址回应前交单，等发送完成后再读观察。
    expect(await finished(started.json.data.main_task_id)).toBe('ok')
    const shown: Json = await waitFor('试单结束', async () => {
      const r = await api('GET', `/v1/roles/aa/trials/${run}`)
      return r.body?.data?.finished ? r.body.data : undefined
    })
    const arrival = rx.arrivals('aa')[n0]
    expect([
      shown.passed,
      shown.finished.passed,
      Object.keys(shown.steps).length === 4 &&
        Object.values(shown.steps).every((s: Json) => s.passed === true),
      shown.wake.state,
      shown.wake.lit,
      rx.count('aa') - n0,
      arrival?.formatOk,
      arrival?.status,
    ]).toEqual([true, true, true, 'succeeded', true, 1, true, 200])
  }, 60_000)

  test('8.3 指派：通知一次、bot 领取交单、本人签收；另一个窗口里没指派的任务没有通知、bot 没领', async () => {
    const n0 = rx.count('aa')
    const t1 = await newTask('整理一份周报（8.3 指派）', { assignee: 'aa' })
    ids.t1 = t1
    const created = (await ledgerEvents(t1)).find((e) => e.type === 'task.created')
    expect(planOf(created)?.role === 'aa').toBe(true)
    expect(await finished(t1)).toBe('ok')
    const arrival = rx.arrivals('aa')[n0]
    expect([rx.count('aa') - n0, arrival?.formatOk, arrival?.status]).toEqual([1, true, 200])
    await statusIs(t1, 'verifying')
    const events = await ledgerEvents(t1)
    const claims = events.filter((e) => e.type === 'task.claimed')
    const submitted = events.filter((e) => e.type === 'task.submitted')
    expect([
      claims.length,
      claims[0]?.actor === 'role:aa',
      submitted.length,
      submitted[0]?.actor === 'role:aa',
    ]).toEqual([1, true, 1, true])
    // 使用者签收。
    const accepted = await rd([
      'task',
      'accept',
      t1,
      '--submission-id',
      submitted[0]?.payload.submission_id,
    ])
    expect(accepted.code).toBe(0)
    expect((await taskOf(t1)).task.status).toBe('done')

    // 另一个独立窗口：先确认上一轮发送已经结束（最近记录全都有了结果）。
    const recent = (await api('GET', '/v1/roles/aa')).body.data.recent_wakes as Json[]
    expect([recent.length > 0, recent.every((w) => typeof w.result === 'string')]).toEqual([
      true,
      true,
    ])
    const n1 = rx.count('aa')
    const unassigned = await newTask('没指派的任务（8.3 第二个窗口）')
    ids.unassigned = unassigned
    // 明确标记的对照：指给 aa。同一角色的发送严格串行，它的通知到了，前面该发的必然已经发完。
    const control = await newTask('对照：指给 aa（8.3 第二个窗口）', { assignee: 'aa' })
    expect(await finished(control)).toBe('ok')
    await statusIs(control, 'verifying')
    const after = (await api('GET', '/v1/roles/aa')).body.data.recent_wakes as Json[]
    const uEvents = await ledgerEvents(unassigned)
    const uCreated = uEvents.find((e) => e.type === 'task.created')
    expect([
      rx.count('aa') - n1,
      uCreated !== undefined,
      planOf(uCreated) === null,
      after.some((w) => w.triggers.some((t: Json) => t.task_id === unassigned)),
      uEvents.filter((e) => e.type === 'task.claimed').length,
      (await taskOf(unassigned)).task.status,
    ]).toEqual([1, true, true, false, 0, 'queued'])
    // bot 做过的每一遍都没有失败（失败数不是 0 时开头照样是"这一遍做完"，所以读失败数）。
    // 试单、指派单、对照单各一遍。状态先于 bot 的完成行可见。
    const p = bot as Proc
    await waitFor('三遍都结束', () =>
      p.count((l) => PASS_DONE.test(l) || l.startsWith('这一遍没做成：')) >= 3 ? true : undefined,
    )
    expect([
      passes(p).length,
      passes(p).every(([, failed]) => failed === 0),
      p.count((l) => l.startsWith('这一遍没做成：')),
    ]).toEqual([3, true, 0])
  }, 90_000)

  test('8.5 命令方式：临时脚本以 --once 跑 bot，指派的任务被领取交单、脚本恰好跑一次', async () => {
    const add = await rd([
      'role',
      'add',
      'cc',
      '--name',
      '命令叫醒验收',
      '--kind',
      'automated',
      '--workspace',
      WS,
    ])
    expect(add.code).toBe(0)
    const issued = await rd(['role', 'credential', 'issue', 'cc', '--note', '验收'])
    expect(issued.code).toBe(0)
    cred.cc = issued.json.data.credential.file as string
    // 叫醒命令只拿到白名单环境：演示目录和凭据文件的绝对路径写进脚本。
    for (const p of [BUN, DEMO, cred.cc, sb.demo, sb.root]) {
      expect(/^[^'\n]+$/.test(p)).toBe(true)
    }
    const script = join(sb.demo, 'wake-cc.sh')
    const runs = join(sb.root, 'cc-runs')
    const log = join(sb.root, 'cc-bot.log')
    writeFileSync(
      script,
      [
        '#!/bin/sh',
        `echo run >> '${runs}'`,
        `exec '${BUN}' '${DEMO}' bot cc --credential-file '${cred.cc}' --once --demo-home '${sb.demo}' >> '${log}' 2>&1`,
        '',
      ].join('\n'),
      { mode: 0o700 },
    )
    expect(statSync(script).mode & 0o777).toBe(0o700)
    const edit = await rd(['role', 'edit', 'cc', `--wake-command=${script}`])
    expect([
      edit.code,
      JSON.stringify(edit.json?.data?.wake?.command) === JSON.stringify([script]),
    ]).toEqual([0, true])
    const k = await newTask('整理一份周报（8.5 命令方式）', { assignee: 'cc' })
    expect(await finished(k, 'cc')).toBe('ok')
    await statusIs(k, 'verifying')
    const events = await ledgerEvents(k)
    const claims = events.filter((e) => e.type === 'task.claimed')
    const submitted = events.filter((e) => e.type === 'task.submitted')
    const logLines = readFileSync(log, 'utf8').split('\n')
    expect([
      claims.map((e) => e.actor === 'role:cc'),
      submitted.map((e) => e.actor === 'role:cc'),
      readFileSync(runs, 'utf8')
        .split('\n')
        .filter((l) => l === 'run').length,
      logLines.some((l) => l === '这一遍做完：处理 1 张，失败 0 张'),
    ]).toEqual([[true], [true], 1, true])
    const accepted = await rd([
      'task',
      'accept',
      k,
      '--submission-id',
      submitted[0]?.payload.submission_id,
    ])
    expect([accepted.code, (await taskOf(k)).task.status]).toEqual([0, 'done'])
  }, 90_000)

  test('8.6 鉴权地址：带密钥引用的通知被 bot 校验通过；换成错值后回 401、任务没被领；恢复后照常', async () => {
    const edit = await rd([
      'role',
      'edit',
      'aa',
      `--wake-url=${rx.url('aa')}`,
      '--wake-auth=secret://bots/demo',
    ])
    expect([edit.code, edit.json?.data?.wake?.authorization === 'secret://bots/demo']).toEqual([
      0,
      true,
    ])
    await startBot(['--expect-auth-file', secretFile])
    rx.expectAuth('aa', secretValue)

    // 正确值。
    const n0 = rx.count('aa')
    const good = await newTask('带鉴权的通知（8.6 正确值）', { assignee: 'aa' })
    expect(await finished(good)).toBe('ok')
    await statusIs(good, 'verifying')
    const a0 = rx.arrivals('aa')[n0]
    expect([rx.count('aa') - n0, a0?.authMatches, a0?.status]).toEqual([1, true, 200])

    // 错值：密钥库换值后，不看状态，反复试一次叫醒，直到对方按预期拒绝了新值。
    const wrongFile = join(sb.root, 'wrong-secret')
    writeFileSync(wrongFile, `${randomBytes(24).toString('base64')}\n`, { mode: 0o600 })
    expect((await rd(['secrets', 'set', 'bots/demo'], { stdinFile: wrongFile })).code).toBe(0)
    await waitFor(
      '试一次叫醒得到 http_401',
      async () =>
        (await rd(['role', 'wake', 'aa'])).json?.data?.result === 'http_401' ? true : undefined,
      40_000,
    )
    // 等旧进程收完换值前成功的试发。错值和恢复正例共用一个新进程。
    await startBot(['--expect-auth-file', secretFile])
    const n1 = rx.count('aa')
    const bad = await newTask('带鉴权的通知（8.6 错值）', { assignee: 'aa' })
    ids.wrongAuth = bad
    expect(await finished(bad)).toBe('http_401')
    const a1 = rx.arrivals('aa')[n1]
    const p = bot as Proc
    await p.line('拒绝错值', (l) => l.startsWith('拒绝了一个通知：鉴权不对'))
    expect(p.count((l) => l === '收到通知，开始处理')).toBe(0)
    expect([
      rx.count('aa') - n1,
      a1?.formatOk,
      a1?.authMatches,
      a1?.status,
      (await taskOf(bad)).task.status,
      (await ledgerEvents(bad)).filter((e) => e.type === 'task.claimed').length,
    ]).toEqual([1, true, false, 401, 'queued', 0])

    // 恢复正确值（8.8 之前）：试一次叫醒回到 ok；同一个 bot 随即领走刚才那张（正向对照：它本来能领）。
    expect((await rd(['secrets', 'set', 'bots/demo'], { stdinFile: secretFile })).code).toBe(0)
    await waitFor(
      '试一次叫醒回到 ok',
      async () =>
        (await rd(['role', 'wake', 'aa'])).json?.data?.result === 'ok' ? true : undefined,
      40_000,
    )
    await statusIs(bad, 'verifying')
  }, 120_000)

  test('8.9 相同性：同一角色的本机会话与网络入口，工具清单、稳定读取和固定错误逐字相同', async () => {
    const session = sb.spawn(
      'local-session',
      [BUN, CLI_MAIN, 'mcp', '--role', 'aa'],
      sb.env({ RAINDOWN_HOME: sb.demo, RAINDOWN_HUB_TOKEN_FILE: cred.aa }),
    )
    let next = 100
    const local = async (method: string, params?: Json): Promise<Json> => {
      const id = next++
      session.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
      )
      const line = await session.line(`本机会话回应 ${method}`, (l) => {
        try {
          return JSON.parse(l).id === id
        } catch {
          return false
        }
      })
      return JSON.parse(line)
    }
    try {
      await local('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'e2e-parity', version: '0' },
      })
      session.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
      const token = tokenOf(cred.aa)
      const remote = async (method: string, params?: Json): Promise<Json> => {
        const r = await net(token, { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) })
        expect(r.status).toBe(200)
        return parseRpc(r.text)
      }
      // 清单。
      const lt = (await local('tools/list')).result?.tools
      const nt = (await remote('tools/list')).result?.tools
      expect([
        JSON.stringify((lt ?? []).map((t: Json) => t.name)) === JSON.stringify(TOOLS),
        JSON.stringify(nt) === JSON.stringify(lt),
      ]).toEqual([true, true])

      const t1 = ids.t1 as string
      const t1Claim = (await ledgerEvents(t1)).find((e) => e.type === 'task.claimed')?.payload
        .claim_id
      const cases: [string, string, Json, (d: Json) => unknown, unknown][] = [
        ['列表', 'task_list', {}, (d) => d.data.tasks.some((t: Json) => t.id === t1), true],
        ['看得到的任务', 'task_show', { id: t1 }, (d) => d.data.id === t1, true],
        ['合同', 'task_show', { id: t1, section: 'contract' }, (d) => typeof d.data.goal, 'string'],
        ['历史', 'task_show', { id: t1, section: 'history' }, (d) => d.data.items.length > 0, true],
        ['检索', 'kb_search', { query: '周报' }, (d) => Array.isArray(d.data.results), true],
        [
          '不存在的编号',
          'task_show',
          { id: 't-20000101-000000-abcdef' },
          (d) => d.error.code,
          'not_found',
        ],
        ['不存在的条目', 'kb_get', { id: 'concepts/none-here' }, (d) => d.error.code, 'not_found'],
        ['参数错误的领取', 'task_claim', { id: 7 }, (d) => d.error.code, 'invalid_arguments'],
        [
          '已结束的领取上报',
          'raindown_report',
          {
            id: t1,
            claim_id: t1Claim,
            status: 'ready',
            summary: '再交一次',
            fields: { output: '周报' },
          },
          (d) => d.error.code,
          'claim_inactive',
        ],
      ]
      for (const [what, name, args, pick, want] of cases) {
        const l = await local('tools/call', { name, arguments: args })
        const n = await remote('tools/call', { name, arguments: args })
        expect([what, toolText(l).length > 0, toolText(n).length > 0]).toEqual([what, true, true])
        expect([
          what,
          JSON.stringify(n.result?.content) === JSON.stringify(l.result?.content),
          n.result?.isError === l.result?.isError,
        ]).toEqual([what, true, true])
        expect([what, pick(toolDoc(n)) === want]).toEqual([what, true])
      }
    } finally {
      await session.stop()
    }
  }, 60_000)

  /** 8.8 重启前拷下的两份数据（8.10 用；同时是 8.7 里"那个编号不存在"的那一份）。 */
  const snaps = { a: '', b: '' }
  const trial: { run: string; main: string; before: Json; events: string } = {
    run: '',
    main: '',
    before: null,
    events: '',
  }
  /** 四步结论：通过与否、四步、结束记录、领取与凭据、能力。 */
  const verdict = (d: Json) =>
    JSON.stringify({
      status: d.status,
      passed: d.passed,
      finished: d.finished,
      claim_id: d.claim_id,
      credential_id: d.credential_id,
      steps: d.steps,
      capabilities: d.capabilities,
      service_ms: d.service_ms,
    })

  test('8.10、8.4 的准备：一张指给 aa、被 bot 交了结果单的任务；aa 的等待时长改成 1 分钟', async () => {
    const r = await newTask('快照里的任务（8.10 放回）', { assignee: 'aa' })
    ids.snapshot = r
    expect(await finished(r)).toBe('ok')
    await statusIs(r, 'verifying')
    const edit = await rd(['role', 'edit', 'aa', '--pickup-minutes', '1'])
    expect([
      edit.code,
      edit.json?.data?.wake?.pickup_minutes,
      edit.json?.data?.wake?.url === rx.url('aa'),
      edit.json?.data?.wake?.authorization === 'secret://bots/demo',
    ]).toEqual([0, 1, true, true])
    // 演示目录里没有指给 aa、还在待领的任务（固定时钟的中枢启动时不会有别的任务被判没人来领）。
    const list = await api('GET', `/v1/tasks?workspace=${encodeURIComponent(WS)}&kind=delivery`)
    expect(list.status).toBe(200)
    const waiting = (list.body.data.tasks as Json[]).filter(
      (t) => t.status === 'queued' && t.contract?.assignee === 'aa',
    )
    expect(waiting.length).toBe(0)
  }, 60_000)

  test('8.8 重启：重启前新跑一轮试单并点亮；重启后 bot 重连，历史一致、最近记录为空、观察是没有记录、四步结论不变', async () => {
    const started = await rd(['role', 'trial', 'start', 'aa'])
    expect(started.code).toBe(0)
    trial.run = started.json.data.run_id
    trial.main = started.json.data.main_task_id
    expect(await finished(trial.main)).toBe('ok')
    const before: Json = await waitFor('重启前的试单结束', async () => {
      const r = await api('GET', `/v1/roles/aa/trials/${trial.run}`)
      return r.body?.data?.finished ? r.body.data : undefined
    })
    trial.before = before
    const recentBefore = (await api('GET', '/v1/roles/aa')).body.data.recent_wakes as Json[]
    const historyBefore = (await taskOf(trial.main)).events as Json[]
    trial.events = JSON.stringify(historyBefore)
    expect([
      before.passed,
      before.wake.state,
      before.wake.lit,
      recentBefore.length > 0,
      recentBefore.some((w) => w.triggers.some((t: Json) => t.task_id === trial.main)),
      historyBefore.length > 0,
      historyBefore.some((e) => e.type === 'task.trial_finished'),
    ]).toEqual([true, 'succeeded', true, true, true, true, true])

    await stopHub()
    // 停机后拷两份完全相同的数据（8.10 用）。
    snaps.a = join(sb.root, 'snapshot-a')
    snaps.b = join(sb.root, 'snapshot-b')
    cpSync(sb.demo, snaps.a, { recursive: true, verbatimSymlinks: true })
    cpSync(sb.demo, snaps.b, { recursive: true, verbatimSymlinks: true })
    const digests = [treeDigest(sb.demo), treeDigest(snaps.a), treeDigest(snaps.b)]
    expect([digests[0] === digests[1], digests[1] === digests[2]]).toEqual([true, true])

    await startDemoHub()
    const after: Json = (await api('GET', `/v1/roles/aa/trials/${trial.run}`)).body.data
    const recentAfter = (await api('GET', '/v1/roles/aa')).body.data.recent_wakes as Json[]
    const historyAfter = (await taskOf(trial.main)).events as Json[]
    expect(historyAfter.length > 0).toBe(true)
    expect(JSON.stringify(historyAfter) === trial.events).toBe(true)
    expect(recentAfter.length).toBe(0)
    expect(after.wake.state).toBe('no_record')
    expect(verdict(after) === verdict(before)).toBe(true)

    // bot 重连：同一个 bot 进程（没重启）照常被叫醒、经新中枢领取交单。
    const n0 = rx.count('aa')
    const t = await newTask('重启后的任务（8.8）', { assignee: 'aa' })
    expect(await finished(t)).toBe('ok')
    await statusIs(t, 'verifying')
    expect([
      rx.count('aa') - n0,
      (await ledgerEvents(t))
        .filter((e) => e.type === 'task.claimed')
        .map((e) => e.actor === 'role:aa'),
    ]).toEqual([1, [true]])
  }, 120_000)

  /** 8.7：两份数据里同一个编号的工具正文。 */
  const cross: { id: string; visible: string; missing: string[] } = {
    id: '',
    visible: '',
    missing: [],
  }
  const showCross = () => callMsg('task_show', { id: cross.id }, 7)

  test('8.7 跨项目（第一份数据）：本人看得到的另一个项目的任务，角色经网络入口读是 not_found；同项目的能读到', async () => {
    cross.id = await newTask('另一个项目的任务（8.7）', { workspace: WS_OTHER })
    expect((await api('GET', `/v1/tasks/${cross.id}`)).status).toBe(200)
    const r = await net(tokenOf(cred.aa), showCross())
    cross.visible = r.text
    expect([r.status, toolDoc(parseRpc(r.text))?.error?.code === 'not_found']).toEqual([200, true])
    // 正例：同项目的任务读得到。
    const same = await net(tokenOf(cred.aa), callMsg('task_show', { id: ids.t1 }))
    expect([same.status, toolDoc(parseRpc(same.text))?.data?.id === ids.t1]).toEqual([200, true])
  }, 60_000)

  /** 8.10 一次：从快照起固定时钟的中枢，本人放回快照里那张任务，接收端回 `status`，推进时钟后取三样结果。 */
  async function snapshotRun(copy: string, status: number, tag: string) {
    rx.respond('aa', status)
    const n0 = rx.count('aa')
    // 从启动前的位置数起：启动备份可能写在 `hub.started` 之前，也可能在之后。
    const ledger = await openDatabase(raindownPaths(copy).ledgerDb)
    const before = (ledger.prepare('SELECT MAX(seq) AS n FROM events').get() as { n: number }).n
    ledger.close()
    const h = await startClockHub(copy)
    try {
      const id = ids.snapshot as string
      // 启动后自己写的两批（备份、补算日报）与放回抢先后，会让两次的事件编号错开：都写完再放回。
      await waitFor('启动后的备份与日报写完', async () => {
        const db = await openDatabase(raindownPaths(copy).ledgerDb)
        try {
          const types = (
            db.prepare('SELECT type FROM events WHERE seq > ?').all(before) as Json[]
          ).map((e) => e.type)
          return (types.includes('hub.backup_done') && types.includes('report.daily')) || undefined
        } finally {
          db.close()
        }
      })
      const shown = await taskOf(id)
      const submitted = (shown.events as Json[]).filter((e) => e.type === 'task.submitted').at(-1)
      expect([
        shown.task.status,
        typeof shown.task.claim?.claim_id,
        submitted !== undefined,
      ]).toEqual(['verifying', 'string', true])
      const released = await api('POST', `/v1/tasks/${id}/handoff`, {
        mode: 'release',
        seen_claim_id: shown.task.claim.claim_id,
        seen_submission_id: submitted.payload.submission_id,
        stop_confirmed: true,
      })
      expect(released.status).toBe(200)
      const evs = await ledgerEvents(id, copy)
      const release = evs.at(-1)
      // 先确认目标真的发生：放回的入队事件带叫醒计划、接收端恰好一次、结果码对。
      const result = await finished(id)
      expect([
        release?.type,
        release?.payload.mode,
        planOf(release)?.role === 'aa' && planOf(release)?.pickup_minutes === 1,
        rx.count('aa') - n0,
        result,
      ]).toEqual(['task.handed_off', 'release', true, 1, status === 200 ? 'ok' : `http_${status}`])

      await advance(h, tag)
      const overdue = await waitFor('没人来领的事件', async () =>
        ((await taskOf(id))?.events as Json[] | undefined)?.find(
          (e) => e.type === 'task.pickup_overdue',
        ),
      )
      const item = await waitFor('没人来领的收件箱条目', async () =>
        ((await api('GET', '/v1/inbox')).body?.data?.items as Json[] | undefined)?.find(
          (i) => i.task_id === id && i.source === 'pick',
        ),
      )
      const task = (await taskOf(id)).task
      const laterClaims = (await ledgerEvents(id, copy)).filter(
        (e) => e.seq > (release?.seq ?? 0) && e.type === 'task.claimed',
      )
      // bot 不来：放回之后没有新的领取；接收端也没多收。
      expect([laterClaims.length, rx.count('aa') - n0, task.status, task.stage]).toEqual([
        0,
        1,
        'queued',
        'waiting-human-reassign',
      ])
      // 8.7 的第二份数据：这里没有那张另一个项目的任务。
      const userRead = await api('GET', `/v1/tasks/${cross.id}`)
      const r = await net(tokenOf(cred.aa), showCross())
      expect([
        userRead.status,
        r.status,
        toolDoc(parseRpc(r.text))?.error?.code === 'not_found',
      ]).toEqual([404, 200, true])
      cross.missing.push(r.text)
      // 本人接口的任务详情没有 pickup_overdue_seq。另读各自副本的完整投影。
      const db = await openDatabase(raindownPaths(copy).ledgerDb)
      try {
        const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Json
        expect(typeof overdue.seq === 'number' && row?.pickup_overdue_seq === overdue.seq).toBe(
          true,
        )
        const inbox = db
          .prepare("SELECT * FROM inbox_items WHERE task_id = ? AND source = 'pick'")
          .all(id) as Json[]
        expect([
          inbox.length,
          inbox[0]?.id === item.id,
          inbox[0]?.source_seq === overdue.seq,
        ]).toEqual([1, true, true])
        return { overdue, task, item, row, inbox: inbox[0] }
      } finally {
        db.close()
      }
    } finally {
      expect(await h.stop()).toBe(0)
    }
  }

  test('8.10 叫醒成功与失败结果相同：同一份快照、同一个固定时钟，接收端回 200 与 500，bot 都不来，写下的结果逐字段相同', async () => {
    await stopHub()
    const a = await snapshotRun(snaps.a, 200, 'run-200')
    const b = await snapshotRun(snaps.b, 500, 'run-500')
    for (const [what, x, y] of [
      ['没人来领的事件', a.overdue, b.overdue],
      ['任务详情', a.task, b.task],
      ['任务投影', a.row, b.row],
      ['收件箱条目', a.item, b.item],
      ['收件箱投影', a.inbox, b.inbox],
    ] as const) {
      const same = JSON.stringify(x) === JSON.stringify(y)
      // 不相同时只报字段路径，不打印值。
      const where = same ? [] : diffPaths(x, y)
      expect([what, same, where]).toEqual([what, true, []])
    }
  }, 120_000)

  test('8.7 跨项目：同一个编号，一份里是另一个项目的真实任务、一份里不存在，两次完整正文逐字相同', () => {
    expect(cross.missing.length).toBe(2)
    expect([cross.visible.length > 0, cross.missing.every((m) => m.length > 0)]).toEqual([
      true,
      true,
    ])
    expect(cross.missing.map((m) => m === cross.visible)).toEqual([true, true])
  })

  let clockHub: Proc | null = null

  test('8.4 通知了不来：等待 1 分钟，bot --ignore；推进时钟后"等你安排"、收件箱一条；bot 随后来领，条目关闭', async () => {
    clockHub = await startClockHub(sb.demo)
    hub = clockHub
    await startBot(['--expect-auth-file', secretFile, '--ignore'])
    const n0 = rx.count('aa')
    const ignored0 = bot?.count((l) => l === IGNORED_LINE) ?? -1
    const id = await newTask('通知了不来（8.4）', { assignee: 'aa' })
    const created = (await ledgerEvents(id)).find((e) => e.type === 'task.created')
    const plan = planOf(created)
    expect([plan?.role === 'aa', plan?.pickup_minutes]).toEqual([true, 1])
    expect(await finished(id)).toBe('ok')
    await waitFor('bot 按 --ignore 不处理', () =>
      (bot?.count((l) => l === IGNORED_LINE) ?? 0) === ignored0 + 1 ? true : undefined,
    )
    const picks = async (state: 'open' | 'closed') =>
      ((await api('GET', `/v1/inbox?state=${state}`)).body.data.items as Json[]).filter(
        (i) => i.task_id === id && i.source === 'pick',
      )
    // 推进之前：待领，没有没人来领的事件，也没有条目。
    const before = await taskOf(id)
    expect([
      rx.count('aa') - n0,
      rx.arrivals('aa')[n0]?.status,
      before.task.stage,
      (before.events as Json[]).filter((e) => e.type === 'task.pickup_overdue').length,
      (await picks('open')).length,
    ]).toEqual([1, 200, 'unclaimed', 0, 0])

    await advance(clockHub, 'pickup')
    await waitFor('没人来领的事件', async () =>
      ((await taskOf(id))?.events as Json[] | undefined)?.some(
        (e) => e.type === 'task.pickup_overdue',
      )
        ? true
        : undefined,
    )
    const open = await waitFor('收件箱里的没人来领条目', async () => {
      const items = await picks('open')
      return items.length > 0 ? items : undefined
    })
    const overdueTask = await taskOf(id)
    expect([
      overdueTask.task.status,
      overdueTask.task.stage,
      (overdueTask.events as Json[]).filter((e) => e.type === 'task.pickup_overdue').length,
      open.length,
    ]).toEqual(['queued', 'waiting-human-reassign', 1, 1])

    // bot 随后来领（跑一遍 --once），条目关闭。
    const once = await sb.run(
      [BUN, DEMO, 'bot', 'aa', '--credential-file', cred.aa, '--once'],
      demoEnv(),
    )
    const lines = once.stdout.split('\n')
    expect([
      once.code,
      lines.includes(`已处理 ${id}：领取并交了结果单`),
      lines.some((l) => PASS_DONE.exec(l)?.[2] === '0'),
    ]).toEqual([0, true, true])
    await statusIs(id, 'verifying')
    const closed = await waitFor('条目关闭', async () => {
      const items = await picks('closed')
      return items.length > 0 ? items : undefined
    })
    expect([
      closed.length,
      closed[0]?.id === open[0]?.id,
      closed[0]?.state,
      (await picks('open')).length,
      (await ledgerEvents(id))
        .filter((e) => e.type === 'task.claimed')
        .map((e) => e.actor === 'role:aa'),
    ]).toEqual([1, true, 'closed', 0, [true]])
  }, 90_000)

  test('8.11 撤销（最后一步）：同一个套接字上，撤销前成功，撤销后 401', async () => {
    const client = keepAliveClient(port)
    let closes = 0
    client.socket.on('close', () => {
      closes++
    })
    try {
      const token = tokenOf(cred.aa)
      const first = await client.send(token, callMsg('task_list'))
      const localPort = client.socket.localPort
      expect([first.status, toolDoc(parseRpc(first.text))?.ok]).toEqual([200, true])
      const revoked = await api('POST', `/v1/role-credentials/${cred.aaId}/revoke`, {})
      expect(revoked.status).toBe(200)
      const second = await client.send(token, callMsg('task_list'))
      let code: unknown = null
      try {
        code = JSON.parse(second.text).error?.code
      } catch {}
      expect([
        second.status,
        code === 'unauthorized',
        closes,
        client.socket.localPort === localPort,
        client.pending(),
      ]).toEqual([401, true, 0, true, 0])
    } finally {
      client.socket.destroy()
    }
  }, 60_000)
})
