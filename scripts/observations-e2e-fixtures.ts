/**
 * 监测与分诊不开模型的端到端测试（add-observations-and-triage 第 11 节）的共用部分。不是测试文件。
 *
 * - 隔离：沿用 `bot-access-e2e-fixtures.ts` 的沙盒（`mkdtemp` 根目录、假主目录、显式环境、进程组清单与看门进程）。
 *   数据目录由真实的 `raindown init` 建，中枢由 `observations-e2e-hub.ts` 起（同一个 `runHub`，只多传假时钟）。
 * - 计数器：`PATH` 最前面放假的 `claude`、`codex`（被调用时往标记文件追加一行），只放进子进程的环境；
 *   叫醒接收端按路径计数；派工（`lease.granted`）读账本。
 * - 输出：子进程的输出只收在内存里，不打印；等待超时只报固定说明。断言只比较状态码、错误码、计数和布尔值。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import { type ProbeTarget, startTarget } from '../packages/hub/test/probe-target.ts'
import { tidyHtml } from '../packages/hub/test/tidy-html.ts'
import {
  BUN,
  CLI_MAIN,
  createSandbox,
  type Json,
  type Proc,
  type Sandbox,
  TZ,
  WaitTimeout,
  waitFor,
} from './bot-access-e2e-fixtures.ts'
import { freePort } from './free-port.ts'

export { type Json, waitFor }

export const HUB_LAUNCHER = join(import.meta.dir, 'observations-e2e-hub.ts')
export const WS = 'ws/demo'
export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR
/** 与沙盒相同的固定时区（`bot-access-e2e-fixtures.ts` 的 TZ）：本地日期与 08:30 都按它算。 */
export const TZ_OFFSET_MS = 8 * HOUR

/** 本地（Asia/Shanghai）某日某时的毫秒时刻。 */
export const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  Date.UTC(y, mo - 1, d, h, mi, s) - TZ_OFFSET_MS
/** 毫秒时刻对应的本地日期 `YYYY-MM-DD`。 */
export const localDate = (t: number) => new Date(t + TZ_OFFSET_MS).toISOString().slice(0, 10)

export interface LedgerRow {
  seq: number
  ts: string
  type: string
  actor: string
  task_id: string | null
  workspace: string | null
  payload: Json
}

/** 叫醒接收端：按路径计数，记下鉴权是否等于期望（只记布尔值）。 */
export interface Receiver {
  port: number
  url(key: string): string
  count(key: string): number
  authMatches(key: string): (boolean | null)[]
  expectAuth(key: string, value: string | null): void
  stop(): void
}

export function startReceiver(): Receiver {
  const got = new Map<string, (boolean | null)[]>()
  const expected = new Map<string, string | null>()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const key = new URL(req.url).pathname.slice(1)
      await req.arrayBuffer()
      const want = expected.get(key)
      const auth = req.headers.get('authorization')
      const list = got.get(key) ?? []
      list.push(want === undefined ? null : auth === (want === null ? null : `Bearer ${want}`))
      got.set(key, list)
      return new Response(null, { status: 200 })
    },
  })
  const port = server.port as number
  return {
    port,
    url: (key) => `http://127.0.0.1:${port}/${key}`,
    count: (key) => got.get(key)?.length ?? 0,
    authMatches: (key) => [...(got.get(key) ?? [])],
    expectAuth: (key, value) => {
      expected.set(key, value)
    },
    stop: () => server.stop(true),
  }
}

/** 可切换状态码的靶子；回的内容里带一个运行时拼出的标记串。 */
export interface Target extends ProbeTarget {
  status(code: number): void
  /** 回的内容里的标记串（只用来算布尔值）。 */
  mark: string
}

export async function target(status = 200, mark = ''): Promise<Target> {
  let code = status
  const t = await startTarget((_q, res) => {
    res.statusCode = code
    res.end(mark === '' ? 'ok' : `${mark} body`)
  })
  return Object.assign(t, {
    status(n: number) {
      code = n
    },
    mark,
  })
}

/** 运行时拼出一个不会被扫描器当成密钥的标记串。 */
export const marker = (label: string) =>
  [label, 'mark', crypto.randomUUID().replaceAll('-', '').slice(0, 16)].join('-')

export interface World {
  sb: Sandbox
  home: string
  port: number
  rx: Receiver
  userToken: string
  /** 中枢当前的假时间（毫秒）。 */
  now: number
  /** 假的 claude、codex 所在目录与它们的标记文件。 */
  fakeBin: string
  markFile(name: 'claude' | 'codex'): string
  /** 起过的中枢进程号（测试结束后查一遍都不在了）。 */
  pids: number[]
  hub: HubProc | null
  /** 这个世界里起过的全部中枢进程的输出（标准输出与标准错误，即中枢日志），只用来算布尔值。 */
  hubLog(): string
  /** 起中枢：接着当前假时钟。`backup: false` 时不等当天的备份事件（放回的账本里没有它，当天备份文件已在）。 */
  start(o?: {
    holdEvidence?: boolean
    checkExpiry?: boolean
    notify?: boolean
    backup?: boolean
  }): Promise<HubProc>
  /** 停中枢（SIGTERM），断言正常退出。 */
  stop(): Promise<void>
  /** 推进假时钟 `ms`，等清空。 */
  advance(ms: number): Promise<void>
  /** 逐步推进 `n` 步，每步等 `perStep` 条采样写完。 */
  steps(stepMs: number, n: number, perStep: number): Promise<void>
  /** 推进到 `t`（每步 `stepMs`，对齐到步长的整数倍），每步等 `perStep` 条采样。 */
  runTo(t: number, stepMs: number, perStep: number): Promise<void>
  settle(): Promise<void>
  /** 本人凭据（或给定凭据）直接请求 `/v1`。 */
  api(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    token?: string,
  ): Promise<{ status: number; body: Json; text: string }>
  /** 本人身份的命令行（始终 `--json`）。 */
  rd(
    args: string[],
    o?: { env?: Record<string, string>; json?: boolean },
  ): Promise<{ code: number | null; json: Json; out: string }>
  /** 读账本全部事件（另开连接，读已提交的）。 */
  events(after?: number): Promise<LedgerRow[]>
  seq(): Promise<number>
  /** 直接查账本数据库（投影表等）。 */
  ledgerRows(sql: string, ...params: (string | number)[]): Promise<Json[]>
  /** 直接查采样库的底表（不带到期过滤）。 */
  sampleRows(sql: string, ...params: (string | number)[]): Promise<Json[]>
  /** 采样表里某个数据源的行（另开连接）。 */
  samples(source: string): Promise<{ id: number; status: string | null; received_at: number }[]>
  close(): Promise<void>
}

export interface HubProc {
  proc: Proc
  /** 发一条指令，等回话；`stuck` 视为失败。 */
  command(line: string, reply: string): Promise<void>
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** 按行等回话：事件驱动，不轮询。 */
function lineWaiter(proc: Proc) {
  const waiters: { match: (l: string) => boolean; resolve: (l: string) => void }[] = []
  let buffer = ''
  proc.child.stdout?.on('data', (chunk: string | Buffer) => {
    buffer += String(chunk)
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const l = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      for (const w of waiters.splice(0)) {
        if (w.match(l)) w.resolve(l)
        else waiters.push(w)
      }
    }
  })
  return (what: string, match: (l: string) => boolean, withinMs: number) =>
    new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new WaitTimeout(what)), withinMs)
      void proc.exited.then(() => {
        clearTimeout(timer)
        reject(new WaitTimeout(`${what}（中枢已退出）`))
      })
      waiters.push({
        match,
        resolve: (l) => {
          clearTimeout(timer)
          resolve(l)
        },
      })
    })
}

/** 世界的可选设置：都不给时与原来相同。 */
export interface WorldOptions {
  /** 换中枢启动器（知识库、成效端到端用自己的，指令与回话格式相同）。 */
  launcher?: string
  /** 中枢与命令行的时区（缺省与沙盒相同，Asia/Shanghai）。 */
  tz?: string
  /** 中枢设置里的每日备份时刻 `HH:MM`（缺省不写，按中枢默认的 03:30）。 */
  backupAt?: string
}

/** 某个时刻在 `tz` 的本地日期 `YYYY-MM-DD` 与当天已过的分钟数。 */
function zoned(t: number, tz: string): { date: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(t)
      .map((p) => [p.type, p.value]),
  )
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  }
}

/**
 * 建一个世界：沙盒、`raindown init` 建的数据目录、项目 `ws/demo`、中枢端口、叫醒接收端、假的 claude / codex。
 * 中枢还没起。
 */
export async function createWorld(clockStart: number, o: WorldOptions = {}): Promise<World> {
  const sb = createSandbox()
  try {
    return await setupWorld(sb, clockStart, o)
  } catch (error) {
    await sb.close()
    throw error
  }
}

async function setupWorld(sb: Sandbox, clockStart: number, o: WorldOptions): Promise<World> {
  const launcher = o.launcher ?? HUB_LAUNCHER
  const tz = o.tz ?? TZ
  const [backupH, backupM] = (o.backupAt ?? '03:30').split(':').map(Number) as [number, number]
  const home = join(sb.root, 'rd-home')
  const fakeBin = join(sb.root, 'fake-bin')
  const marks = join(sb.root, 'marks')
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(marks, { recursive: true })
  for (const name of ['claude', 'codex']) {
    writeFileSync(
      join(fakeBin, name),
      `#!/bin/sh\necho called >> '${join(marks, name)}'\nexit 0\n`,
      { mode: 0o755 },
    )
  }
  const childEnv = (extra: Record<string, string> = {}) => {
    const base = sb.env({
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      RAINDOWN_HOME: home,
      ...(o.tz ? { TZ: o.tz } : {}),
      ...extra,
    })
    return { ...base, PATH: `${fakeBin}:${base.PATH}` }
  }
  const port = await freePort()
  const runCli = async (args: string[], env: Record<string, string> = {}, asJson = true) => {
    const r = await sb.run([BUN, CLI_MAIN, ...args, ...(asJson ? ['--json'] : [])], childEnv(env))
    let json: Json = null
    try {
      json = JSON.parse(r.stdout)
    } catch {}
    return { code: r.code, json, out: `${r.stdout}\n${r.stderr}` }
  }
  const init = await runCli(['init'])
  if (init.code !== 0) throw new Error('raindown init 没有成功')
  const paths = raindownPaths(home)
  writeFileSync(
    paths.hubConfig,
    `port: ${port}\n${o.backupAt ? `backup_at: "${o.backupAt}"\n` : ''}`,
  )
  mkdirSync(join(paths.config, 'workspaces'), { recursive: true })
  writeFileSync(
    join(paths.config, 'workspaces', 'demo.yaml'),
    [
      'id: demo',
      'kind: product',
      'name: "演示项目"',
      'description: "第 11 节端到端测试用的项目"',
      'repos: []',
      '',
    ].join('\n'),
  )
  const rx = startReceiver()
  const hubProcs: Proc[] = []

  const readDb = async <T>(
    file: string,
    fn: (db: Awaited<ReturnType<typeof openDatabase>>) => T,
  ) => {
    const db = await openDatabase(file)
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }

  const world: World = {
    sb,
    home,
    port,
    rx,
    userToken: '',
    now: clockStart,
    fakeBin,
    markFile: (name) => join(marks, name),
    pids: [],
    hub: null,
    hubLog: () => hubProcs.map((p) => [...p.out, ...p.err].join('\n')).join('\n'),
    async start(o2 = {}) {
      const proc = sb.spawn(
        'clock-hub',
        [BUN, launcher],
        childEnv({
          RAINDOWN_E2E_CLOCK_START: String(world.now),
          ...(o2.notify ? { RAINDOWN_E2E_NOTIFY: '1' } : {}),
          ...(o2.checkExpiry ? { RAINDOWN_E2E_CHECK_EXPIRY: '1' } : {}),
          ...(o2.holdEvidence ? { RAINDOWN_E2E_HOLD_EVIDENCE: '1' } : {}),
        }),
      )
      if (proc.child.pid) world.pids.push(proc.child.pid)
      hubProcs.push(proc)
      const wait = lineWaiter(proc)
      await wait('中枢就绪', (l) => l.startsWith('ready '), 60_000)
      world.userToken = readFileSync(paths.hubToken, 'utf8').trim()
      const h: HubProc = {
        proc,
        async command(line, reply) {
          const tag = line.trim().split(/\s+/).at(-1) ?? ''
          const got = wait(
            `中枢回话 ${reply} ${tag}`,
            (l) => l === `${reply} ${tag}` || l === `stuck ${tag}` || l === 'stuck error',
            90_000,
          )
          proc.write(`${line}\n`)
          const l = await got
          if (!l.startsWith(reply)) throw new Error(`中枢没做完：${reply} ${tag}`)
        },
      }
      world.hub = h
      // 本地备份时刻（缺省 03:30）以后启动会异步补备份。同日重启只认已有的那份。
      const here = zoned(world.now, tz)
      if (o2.backup !== false && here.minutes >= backupH * 60 + backupM) {
        await waitFor(
          '当天备份已记录',
          async () =>
            (await world.events()).some(
              (e) => e.type === 'hub.backup_done' && zoned(Date.parse(e.ts), tz).date === here.date,
            ) || undefined,
        )
      }
      await world.settle()
      return h
    },
    async stop() {
      const h = world.hub
      world.hub = null
      const code = await h?.proc.stop(30_000)
      if (code !== 0) throw new Error('中枢没有正常退出')
    },
    async advance(ms) {
      const tag = `a${Math.random().toString(36).slice(2, 8)}`
      if (!world.hub) throw new Error('中枢未启动')
      await world.hub.command(`advance ${ms} ${tag}`, 'advanced')
      world.now += ms
    },
    async steps(stepMs, n, perStep) {
      if (n <= 0) return
      const tag = `s${Math.random().toString(36).slice(2, 8)}`
      if (!world.hub) throw new Error('中枢未启动')
      await world.hub.command(`steps ${stepMs} ${n} ${perStep} ${tag}`, 'stepped')
      world.now += stepMs * n
    },
    async runTo(t, stepMs, perStep) {
      // 先对齐到步长的整数倍（不跨计划时刻），再整步推进，最后补齐零头（也不跨计划时刻）。
      const head = (stepMs - (world.now % stepMs)) % stepMs
      if (head > 0 && world.now + head <= t) {
        await world.steps(head, 1, perStep)
      }
      const n = Math.floor((t - world.now) / stepMs)
      await world.steps(stepMs, n, perStep)
      const tail = t - world.now
      if (tail > 0) await world.advance(tail)
    },
    async settle() {
      const tag = `t${Math.random().toString(36).slice(2, 8)}`
      if (!world.hub) throw new Error('中枢未启动')
      await world.hub.command(`settle ${tag}`, 'settled')
    },
    async api(method, path, body, token) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token ?? world.userToken}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await res.text()
      let parsed: Json = null
      try {
        parsed = JSON.parse(text)
      } catch {}
      return { status: res.status, body: parsed, text }
    },
    rd: (args, o = {}) => runCli(args, o.env, o.json ?? true),
    events: (after = 0) =>
      readDb(paths.ledgerDb, (db) =>
        (
          db
            .prepare(
              'SELECT seq, ts, type, actor, task_id, workspace, payload_json FROM events WHERE seq > ? ORDER BY seq',
            )
            .all(after) as {
            seq: number
            ts: string
            type: string
            actor: string
            task_id: string | null
            workspace: string | null
            payload_json: string
          }[]
        ).map((r) => ({
          seq: r.seq,
          ts: r.ts,
          type: r.type,
          actor: r.actor,
          task_id: r.task_id,
          workspace: r.workspace,
          payload: JSON.parse(r.payload_json) as Json,
        })),
      ),
    seq: () =>
      readDb(
        paths.ledgerDb,
        (db) =>
          (db.prepare('SELECT max(seq) AS s FROM events').get() as { s: number | null }).s ?? 0,
      ),
    ledgerRows: (sql, ...params) =>
      readDb(paths.ledgerDb, (db) => db.prepare(sql).all(...params) as Json[]),
    sampleRows: (sql, ...params) =>
      readDb(
        join(paths.state, 'observations.db'),
        (db) => db.prepare(sql).all(...params) as Json[],
      ),
    samples: (source) =>
      readDb(
        join(paths.state, 'observations.db'),
        (db) =>
          db
            .prepare('SELECT id, status, received_at FROM samples WHERE source = ? ORDER BY id')
            .all(source) as { id: number; status: string | null; received_at: number }[],
      ),
    async close() {
      rx.stop()
      await sb.close()
      // 进程只按记下的进程号停；收尾后逐个确认都不在了。
      for (const pid of world.pids) {
        let alive = true
        for (let i = 0; i < 100 && alive; i++) {
          try {
            process.kill(pid, 0)
            await sleep(20)
          } catch {
            alive = false
          }
        }
        if (alive) throw new Error('测试结束后还有中枢进程没停')
      }
    },
  }
  return world
}

// 对照接收端实际收到的消息数，避免重复发送却只记了一次账。
export async function deliveries(w: World) {
  const proc = w.hub?.proc
  if (!proc) throw new Error('中枢未启动')
  const tag = crypto.randomUUID()
  proc.write(`deliveries ${tag}\n`)
  const line = await proc.line('读取渠道收到的消息条数', (s) => s.startsWith(`deliveries ${tag} `))
  return Number(line.split(' ').at(-1))
}

/** 模型调用与派工的计数器（读标记文件与账本）。 */
export async function modelCounters(w: World, after = 0) {
  const events = await w.events(after)
  const lines = (f: string) =>
    existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0
  return {
    claude: lines(w.markFile('claude')),
    codex: lines(w.markFile('codex')),
    dispatch: events.filter((e) => e.type === 'lease.granted').length,
  }
}

/** 0 次模型调用：三个计数器都为 0，且两个标记文件都不存在。 */
export async function noModelCalls(w: World, after = 0) {
  const c = await modelCounters(w, after)
  return (
    c.claude === 0 &&
    c.codex === 0 &&
    c.dispatch === 0 &&
    !existsSync(w.markFile('claude')) &&
    !existsSync(w.markFile('codex'))
  )
}

/** 写一个数据源文件（经命令行之外的测试夹具时用；正常一律走 `source add`）。 */
export function writeYaml(file: string, text: string) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}

/** 写一个临时文件（规则、请求体），返回路径。 */
export function tempFile(w: World, name: string, text: string) {
  const file = join(w.sb.root, 'files', name)
  writeYaml(file, text)
  return file
}

/** 新建角色（本人身份的命令行），返回凭据文件与凭据明文（明文只在内存里）。 */
export async function addRole(
  w: World,
  id: string,
  args: string[],
  o: { credential?: boolean } = {},
): Promise<{ file: string; token: string }> {
  const add = await w.rd(['role', 'add', id, '--name', `角色 ${id}`, ...args])
  if (add.code !== 0) throw new Error(`新建角色 ${id} 没有成功：${add.json?.error?.code ?? ''}`)
  if (o.credential === false) return { file: '', token: '' }
  const issued = await w.rd(['role', 'credential', 'issue', id, '--note', '端到端'])
  const file = String(issued.json?.data?.credential?.file ?? '')
  if (issued.code !== 0 || file === '') throw new Error(`给 ${id} 签发凭据没有成功`)
  return { file, token: readFileSync(file, 'utf8').trim() }
}

/**
 * 两个假程序的正向对照：各建一个叫醒方式为"运行假 claude / 假 codex"的角色，本人各建一张指给它的任务，
 * 等标记文件各多一行。返回两张任务的编号。
 */
export async function controlFakePrograms(w: World) {
  for (const name of ['claude', 'codex'] as const) {
    const role = `poke-${name}`
    await addRole(w, role, [
      '--kind',
      'automated',
      '--workspace',
      WS,
      `--wake-command=${join(w.fakeBin, name)}`,
    ])
    const r = await w.api('POST', '/v1/delivery-tasks', {
      goal: `叫一下假的 ${name}`,
      workspace: WS,
      assignee: role,
    })
    if (r.status !== 201 && r.status !== 200) throw new Error('建任务没有成功')
    await waitFor(`假的 ${name} 被调用`, () => (existsSync(w.markFile(name)) ? true : undefined))
  }
}

/** 建一张托管任务（假执行器），排着等节点来领。 */
export async function queueManaged(w: World, workspace: string) {
  const managed = await w.api('POST', '/v1/tasks', {
    goal: '托管任务',
    workspace,
    role: 'dev',
    executor: 'fake',
    idempotency_key: `e2e-managed-${workspace}`,
  })
  if (managed.status !== 200 && managed.status !== 201) throw new Error('建托管任务没有成功')
}

/**
 * 以本机节点（假执行器）领一张排着的托管任务，返回租约随附的派工令牌。派工令牌只在中枢内存里，
 * 中枢重启后要重新领。
 */
export async function leaseDispatch(w: World): Promise<string> {
  const reg = await w.api('POST', '/v1/nodes', {
    node_id: 'n-fake',
    hostname: 'h',
    version: '0',
    capabilities: ['executor:fake'],
  })
  if (reg.status !== 200) throw new Error('登记节点没有成功')
  const fake = await w.api('POST', '/v1/leases', {
    node_id: 'n-fake',
    capabilities: ['executor:fake'],
    wait_s: 0,
  })
  const token = fake.body?.data?.lease?.dispatch_token
  if (fake.status !== 200 || typeof token !== 'string') throw new Error('领派工没有拿到派工令牌')
  return token
}

/** 派工的正向对照：建一张普通托管任务，再以本机节点领一次。不起节点进程，不会真的调用模型。 */
export async function controlDispatch(w: World) {
  await queueManaged(w, WS)
  await leaseDispatch(w)
}

/** 等收件箱反应器处理到账本最新的一条（它把处理到哪写在 `state/inbox-reactor.json`）。 */
export async function inboxIdle(w: World) {
  const cursor = join(raindownPaths(w.home).state, 'inbox-reactor.json')
  await waitFor('收件箱处理完', async () => {
    const latest = await w.seq()
    let done = 0
    try {
      done = Number(JSON.parse(readFileSync(cursor, 'utf8')).seq)
    } catch {}
    return done >= latest ? true : undefined
  })
}

/** 本人建交付任务（接口），返回任务编号；失败时返回状态码与错误码。缺省要本人亲自看：这几组总验收看的是签收。 */
export async function newTask(
  w: World,
  body: {
    goal: string
    deliverable?: string
    assignee?: string
    readonly?: boolean
    workspace?: string
    owner_sign_off?: true
  },
  token?: string,
): Promise<{ id: string; status: number; code: string | undefined }> {
  const r = await w.api(
    'POST',
    '/v1/delivery-tasks',
    { workspace: WS, owner_sign_off: true, ...body },
    token,
  )
  return {
    id: String(r.body?.data?.task?.id ?? ''),
    status: r.status,
    code: r.body?.error?.code,
  }
}

/** 角色（或本人）领取，返回领取编号。 */
export async function claim(w: World, id: string, token?: string) {
  const r = await w.api('POST', `/v1/tasks/${id}/claim`, {}, token)
  return {
    status: r.status,
    code: r.body?.error?.code as string | undefined,
    text: r.text,
    claimId: String(r.body?.data?.claim?.claim_id ?? ''),
  }
}

/** 交结果单或报提问、卡住、失败（接口）。 */
export async function report(w: World, id: string, body: Record<string, unknown>, token?: string) {
  const r = await w.api('POST', `/v1/tasks/${id}/report`, body, token)
  return { status: r.status, code: r.body?.error?.code as string | undefined, body: r.body }
}

/** 任务详情（本人）。 */
export async function taskOf(w: World, id: string, token?: string): Promise<Json> {
  const r = await w.api('GET', `/v1/tasks/${id}`, undefined, token)
  return r.status === 200 ? r.body.data : null
}

/** 角色凭据经网络入口发一条 MCP 消息（无会话），返回状态码、解析后的 JSON-RPC 与原文（原文只用来算布尔值）。 */
export async function mcp(w: World, token: string, method: string, params: unknown = {}) {
  const res = await fetch(`http://127.0.0.1:${w.port}/v1/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const text = await res.text()
  let rpc: Json = null
  try {
    rpc = JSON.parse(text)
  } catch {}
  return { status: res.status, rpc, text }
}

/** MCP 工具调用的结果文档（工具返回的 JSON 文本）；出错时 `error` 有值。 */
export async function tool(w: World, token: string, name: string, args: Json = {}) {
  const r = await mcp(w, token, 'tools/call', { name, arguments: args })
  let parsed: Json = null
  try {
    parsed = JSON.parse(r.rpc?.result?.content?.[0]?.text ?? '')
  } catch {}
  return {
    ok: r.rpc?.result?.isError !== true && r.status === 200 && parsed?.ok === true,
    doc: parsed?.data ?? null,
    code: parsed?.error?.code as string | undefined,
    text: r.text,
  }
}

/** 整个目录的内容摘要（文件、目录、链接），用来断言"文件不变"。 */
export { treeDigest } from './bot-access-e2e-fixtures.ts'

/** 网页会话：经 `/v1/ui/login-code` 换一次性登录码，带会话 cookie 与同源 Origin 发请求。不跟随跳转。 */
export async function webSession(w: World) {
  const issued = await w.api('POST', '/v1/ui/login-code', {})
  const loginPath = String(issued.body?.data?.login_path ?? '')
  const base = `http://127.0.0.1:${w.port}`
  const login = await fetch(`${base}${loginPath}`, { redirect: 'manual' })
  const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
  if (!value) throw new Error('没有拿到网页会话')
  const cookie = `raindown_ui_session=${value}`
  return {
    async get(path: string) {
      const res = await fetch(`${base}${path}`, { headers: { Cookie: cookie }, redirect: 'manual' })
      return { status: res.status, html: tidyHtml(await res.text()) }
    },
    /** 字段可以是对象，也可以是 `pageForm` 取出的有序列表（同名多项照原样提交）。 */
    async post(path: string, fields: Record<string, string> | [string, string][]) {
      const form = new FormData()
      for (const [k, v] of Array.isArray(fields) ? fields : Object.entries(fields)) {
        form.append(k, v)
      }
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: base },
        body: form,
        redirect: 'manual',
      })
      return {
        status: res.status,
        html: tidyHtml(await res.text()),
        location: res.headers.get('location'),
      }
    },
  }
}

const decodeHtml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, '&')

const attrsOf = (tag: string) => {
  const out = new Map<string, string>()
  for (const m of tag.matchAll(/\s([a-zA-Z_:-]+)(?:="([^"]*)")?/g)) {
    out.set(m[1] as string, decodeHtml(m[2] ?? ''))
  }
  return out
}

/** 页面上一张表单里的一个控件（照浏览器的提交规则判断它会不会被带上）。 */
export interface FormControl {
  name: string
  value: string
  type: string
  checked: boolean
  disabled: boolean
}

/**
 * 从页面里取出提交到 `action` 的那张表单，按浏览器的规则算出提交的字段：
 * 禁用的不带，复选框和单选框只带勾上的，下拉框带选中的（没有选中的带第一项），文本框带原值。
 * 表单外面用 `form` 指到它的控件也算。
 * 提交地址也可以是表单里某个按钮的 `formaction`：这时取它所在的表单，并带上这个按钮自己的名字和值。
 * 找不到时返回 null。
 */
export function pageForm(
  html: string,
  action: string,
): { fields: [string, string][]; controls: FormControl[] } | null {
  const quoted = action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let start = html.search(new RegExp(`<form[^>]*\\saction="${quoted}"`))
  let button: Map<string, string> | null = null
  if (start < 0) {
    const b = new RegExp(`<button\\b[^>]*\\sformaction="${quoted}"[^>]*>`).exec(html)
    if (!b) return null
    button = attrsOf(b[0].slice(0, -1))
    start = html.lastIndexOf('<form', b.index)
    if (start < 0) return null
  }
  const end = html.indexOf('</form>', start)
  let body = html.slice(start, end < 0 ? undefined : end)
  // 写在表单外面、用 `form` 指到它的控件，浏览器也一起提交。
  const id = attrsOf(body.slice(0, body.indexOf('>'))).get('id')
  if (id) {
    const outside = html.slice(0, start) + (end < 0 ? '' : html.slice(end))
    for (const [el] of outside.matchAll(/<input\b[^>]*>|<(select|textarea)\b[\s\S]*?<\/\1>/g))
      if (attrsOf(el.slice(0, el.indexOf('>'))).get('form') === id) body += el
  }
  const controls: FormControl[] = []
  for (const m of body.matchAll(
    /<input\b[^>]*>|<select\b([^>]*)>([\s\S]*?)<\/select>|<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g,
  )) {
    const raw = m[0]
    if (raw.startsWith('<input')) {
      const a = attrsOf(raw.slice(0, -1))
      const type = a.get('type') ?? 'text'
      if (!a.has('name') || type === 'submit' || type === 'button') continue
      controls.push({
        name: a.get('name') as string,
        value: a.get('value') ?? (type === 'checkbox' || type === 'radio' ? 'on' : ''),
        type,
        checked: a.has('checked'),
        disabled: a.has('disabled'),
      })
    } else if (raw.startsWith('<select')) {
      const a = attrsOf(m[1] ?? '')
      if (!a.has('name')) continue
      const options = [...(m[2] ?? '').matchAll(/<option\b([^>]*)>/g)].map((o) =>
        attrsOf(o[1] ?? ''),
      )
      const chosen = options.find((o) => o.has('selected')) ?? options[0]
      controls.push({
        name: a.get('name') as string,
        value: chosen?.get('value') ?? '',
        type: 'select',
        checked: true,
        disabled: a.has('disabled'),
      })
    } else {
      const a = attrsOf(m[3] ?? '')
      if (!a.has('name')) continue
      controls.push({
        name: a.get('name') as string,
        value: decodeHtml((m[4] ?? '').replace(/^\r?\n/, '')),
        type: 'textarea',
        checked: true,
        disabled: a.has('disabled'),
      })
    }
  }
  const fields = controls
    .filter((c) => !c.disabled && (c.type !== 'checkbox' && c.type !== 'radio' ? true : c.checked))
    .map((c): [string, string] => [c.name, c.value])
  const pressed = button?.get('name')
  if (button && pressed) fields.push([pressed, button.get('value') ?? ''])
  return { fields, controls }
}

/** 改表单字段：把名为 `name` 的各项换成 `values`（空数组即去掉，相当于取消勾选或清空）。 */
export function withField(
  fields: [string, string][],
  name: string,
  values: string[],
): [string, string][] {
  return [...fields.filter(([k]) => k !== name), ...values.map((v): [string, string] => [name, v])]
}
