#!/usr/bin/env bun
/**
 * 演示环境脚本（add-local-demo 第 1 节）：`bun run demo <init|start|status|ui|reset|env|target|bot>`。
 * `bot` 是脚本扮演的常驻 bot（add-bot-access D20），实现在 `demo-bot.ts`；`target` 是演示用的本机靶子
 * （add-observations-and-triage D19），实现在 `demo-target.ts`；监测与分诊用的数据源、角色和凭据在 `demo-observations.ts`。
 *
 * 演示环境是开发和验收用的工具，不是产品功能：独立的数据目录、独立的端口、一个样例项目和一个空的模拟仓库，
 * 不启用主管、不配置通知渠道、只签发演示凭据。所有会碰文件或起进程的步骤都先过"拒绝默认数据目录"检查。
 */
import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkNoLegacyLedger,
  ENDPOINTS,
  gitCommit,
  gitInit,
  initRaindownHome,
  isRepoRoot,
  loadHubConfig,
  raindownAuthor,
  raindownPaths,
} from '../packages/core/src/index.ts'
import { acquireHubLock } from '../packages/hub/src/index.ts'
import {
  FEED_KEY_ENV,
  FEED_SOURCE,
  observationsReady,
  provisionObservations,
  roleEnvPath,
  targetHealthUrl,
  targetPort,
} from './demo-observations.ts'
import {
  readTargetMode,
  startDemoTarget,
  TARGET_MODES,
  type TargetMode,
  targetStatePath,
  writeTargetMode,
} from './demo-target.ts'

const SCRIPT_VERSION = 1
const DEFAULT_DEMO_PORT = 7487
const DEMO_WORKSPACE = 'demo'
/** 第二个项目：不挂仓库，只用来演示角色看不到没开放给它的项目（跨项目被拒）。 */
const OTHER_WORKSPACE = 'demo-other'
const MARKER_FILE = 'demo-instance.json'
const CLI_MAIN = fileURLToPath(new URL('../packages/cli/src/main.ts', import.meta.url))

/** 退出码约定：0 成功，1 失败，2 用法错误或被拒绝。 */
export const EXIT = { ok: 0, failure: 1, usage: 2 } as const

type Env = Record<string, string | undefined>

// ---------------------------------------------------------------------------
// 目录解析与默认数据目录检查（D2）
// ---------------------------------------------------------------------------

export interface DemoLocation {
  /** 演示数据目录（绝对路径，未解析符号链接）。 */
  home: string
  /** `init` 写入 `config/hub.yaml` 的端口。 */
  port: number
}

export type Checked<T> = { ok: true; value: T } | { ok: false; exit: number; message: string }

const refuse = (message: string, exit: number = EXIT.usage): Checked<never> => ({
  ok: false,
  exit,
  message,
})

/** 读取 `RAINDOWN_DEMO_HOME` 与 `RAINDOWN_DEMO_PORT`；`realHome` 是"主目录"，测试里传假目录。 */
export function resolveDemoLocation(env: Env, realHome: string): Checked<DemoLocation> {
  const raw = env.RAINDOWN_DEMO_HOME?.trim()
  const home = !raw
    ? join(realHome, 'raindown-demo')
    : raw === '~'
      ? realHome
      : raw.startsWith('~/')
        ? join(realHome, raw.slice(2))
        : resolve(raw)
  const rawPort = env.RAINDOWN_DEMO_PORT?.trim()
  if (!rawPort) return { ok: true, value: { home, port: DEFAULT_DEMO_PORT } }
  const port = Number(rawPort)
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65534) {
    return refuse(`RAINDOWN_DEMO_PORT 不是合法端口（请给靶子留出下一个端口）：${rawPort}`)
  }
  return { ok: true, value: { home, port } }
}

/**
 * 解析符号链接后的完整路径；路径（或其一部分）还不存在时，解析已存在的最深祖先再接上剩余部分。
 * 悬空的符号链接也要跟到它指向的位置，否则可以绕过检查。
 */
export function realResolve(path: string, depth = 0): string {
  const p = resolve(path)
  if (depth > 40) throw new Error(`符号链接层数过多：${path}`)
  const tail: string[] = []
  let cur = p
  for (;;) {
    let isLink = false
    try {
      isLink = lstatSync(cur).isSymbolicLink()
    } catch {
      // 不存在，继续向上。
    }
    if (isLink) {
      const target = resolve(dirname(cur), readlinkSync(cur))
      return join(realResolve(target, depth + 1), ...tail.reverse())
    }
    try {
      return join(realpathSync.native(cur), ...tail.reverse())
    } catch (err) {
      const parent = dirname(cur)
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === cur) throw err
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/**
 * a 与 b 是同一个目录，或一个在另一个里面（按路径段比较，不用字符串前缀）。
 * 大小写和 Unicode 写法也折叠后再比一遍：苹果电脑和 Windows 的磁盘不分大小写，`~/RAINDOWN-HOME`
 * 就是 `~/raindown-home`；在区分大小写的磁盘上这样比只会多拒绝几个相似的名字，不会漏。
 */
function related(a: string, b: string): boolean {
  const inside = (outer: string, inner: string) => {
    const rel = relative(outer, inner)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }
  const fold = (p: string) => p.normalize('NFKC').toLowerCase()
  return inside(a, b) || inside(b, a) || inside(fold(a), fold(b)) || inside(fold(b), fold(a))
}

/** 演示目录不能等于、包含或位于默认数据目录（`~/raindown-home`、`~/flow-home`）。 */
export function checkDemoHome(demoHome: string, realHome: string): Checked<string> {
  let resolved: string
  let protectedDirs: string[]
  try {
    resolved = realResolve(demoHome)
    protectedDirs = ['raindown-home', 'flow-home'].flatMap((n) => [
      join(realHome, n),
      realResolve(join(realHome, n)),
    ])
  } catch (err) {
    return refuse(`无法解析演示目录 ${demoHome}：${(err as Error).message}`)
  }
  const hit = protectedDirs.find((d) => related(resolved, d) || related(resolve(demoHome), d))
  if (hit) {
    return refuse(
      `拒绝使用 ${demoHome} 作为演示目录：它解析到 ${resolved}，与默认数据目录 ${hit} 重叠。请换一个目录（RAINDOWN_DEMO_HOME）。`,
    )
  }
  // 根目录的别名已经展开。演示环境自己创建的子目录不需要链接，包含悬空链接也拒绝。
  try {
    const visit = (path: string) => {
      const st = lstatSync(path)
      if (st.isSymbolicLink()) throw new Error('演示目录内有符号链接，请换用独立目录')
      if (st.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name))
    }
    if (existsSync(resolved)) visit(resolved)
  } catch (err) {
    return refuse(`无法确认演示目录与默认数据目录隔离：${(err as Error).message}`)
  }
  return { ok: true, value: resolved }
}

// ---------------------------------------------------------------------------
// 子进程环境与端口（D3、D4）
// ---------------------------------------------------------------------------

/**
 * 子进程的环境：去掉 `RAINDOWN_*` 与 `FLOW_*`（数据目录、中枢地址、令牌、令牌文件等一律不继承），
 * 再只注入指向演示目录的 `RAINDOWN_HOME`。
 */
export function buildChildEnv(env: Env, demoHome: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || /^(RAINDOWN|FLOW)_/.test(k)) continue
    out[k] = v
  }
  out.RAINDOWN_HOME = demoHome
  return out
}

/** 端口是否空闲：在回环地址上试着监听一下，随即关闭。 */
export function probePort(port: number): Promise<'free' | 'busy'> {
  return new Promise((resolvePort) => {
    const srv = createServer()
    srv.once('error', () => resolvePort('busy'))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolvePort('free')))
  })
}

// ---------------------------------------------------------------------------
// 标记与初始化（D2、D5）
// ---------------------------------------------------------------------------

const markerPath = (home: string) => join(raindownPaths(home).state, MARKER_FILE)
export const sandboxRepoPath = (home: string) => join(home, 'sandbox-repo')

function requireMarker(home: string): Checked<void> {
  return existsSync(markerPath(home))
    ? { ok: true, value: undefined }
    : refuse(`${home} 不是演示环境（没有演示标记）。请先执行：bun run demo init`, EXIT.failure)
}

async function writeIfMissing(path: string, content: string): Promise<boolean> {
  if (existsSync(path)) return false
  mkdirSync(dirname(path), { recursive: true })
  try {
    await writeFile(path, content, { flag: 'wx' })
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
}

/** 创建（或补齐）演示环境。已有文件的内容绝不改动。返回本次新建的项目列表。 */
export async function initDemo(home: string, port: number): Promise<Checked<string[]>> {
  const paths = raindownPaths(home)
  const base = await initRaindownHome(home)
  if (!base.ok) return refuse(base.error.message, EXIT.failure)
  const created = [...base.data.created]

  const sandbox = sandboxRepoPath(home)
  mkdirSync(sandbox, { recursive: true })
  if (!isRepoRoot(sandbox)) {
    const r = await gitInit(sandbox)
    if (!r.ok) return refuse(r.error.message, EXIT.failure)
    created.push('sandbox-repo/')
  }

  // 配置只有模板内容，不含密钥，提交时跳过钩子（gitleaks 可能没装）。
  const newConfig: string[] = []
  if (await writeIfMissing(paths.hubConfig, `port: ${port}\n`)) newConfig.push('hub.yaml')
  // JSON 字符串是合法的 YAML 标量，路径里有特殊字符也不会出错。
  const workspaceFiles: Array<{ id: string; text: string }> = [
    {
      id: DEMO_WORKSPACE,
      text: [
        `id: ${DEMO_WORKSPACE}`,
        'kind: product',
        `name: ${JSON.stringify('演示项目')}`,
        `description: ${JSON.stringify('演示环境里的样例项目，仓库是一个没有提交的空仓库')}`,
        `repos: [${JSON.stringify(sandbox)}]`,
        'supervisor:',
        '  enabled: false',
        '',
      ].join('\n'),
    },
    {
      id: OTHER_WORKSPACE,
      text: [
        `id: ${OTHER_WORKSPACE}`,
        'kind: product',
        `name: ${JSON.stringify('另一个演示项目')}`,
        `description: ${JSON.stringify('用来演示角色看不到没开放给它的项目，没有仓库')}`,
        'repos: []',
        'supervisor:',
        '  enabled: false',
        '',
      ].join('\n'),
    },
  ]
  for (const w of workspaceFiles) {
    const wsFile = `workspaces/${w.id}.yaml`
    if (await writeIfMissing(join(paths.config, wsFile), w.text)) newConfig.push(wsFile)
  }
  if (newConfig.length > 0) {
    const c = await gitCommit(paths.config, {
      message: `init: 演示环境配置 ${newConfig.join(', ')}`,
      author: raindownAuthor('demo'),
      paths: newConfig,
      noVerify: true,
    })
    if (!c.ok) return refuse(c.error.message, EXIT.failure)
    created.push(...newConfig.map((f) => `config/${f}`))
  }

  const marker = JSON.stringify(
    { created_at: new Date().toISOString(), script_version: SCRIPT_VERSION },
    null,
    2,
  )
  if (await writeIfMissing(markerPath(home), `${marker}\n`)) created.push(`state/${MARKER_FILE}`)
  return { ok: true, value: created }
}

// ---------------------------------------------------------------------------
// 子命令
// ---------------------------------------------------------------------------

export interface DemoDeps {
  env: Env
  /** "主目录"：默认数据目录和 `~` 都相对它解析；测试里传临时的假主目录。 */
  homeDir: string
  out: (line: string) => void
  err: (line: string) => void
  /** 启动子进程；测试里替换成记录调用的假实现。 */
  spawn: typeof nodeSpawn
  probePort: (port: number) => Promise<'free' | 'busy'>
  fetch: typeof fetch
  /** 建演示用的数据源、角色和凭据（要临时起一个中枢）；不给就不建（只测别的子命令的测试用）。 */
  provision?: typeof provisionObservations
  /** 前台运行的靶子何时停下；缺省是收到 SIGINT 或 SIGTERM。 */
  stopSignal?: Promise<void>
}

export function defaultDeps(): DemoDeps {
  return {
    env: process.env,
    homeDir: homedir(),
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    spawn: nodeSpawn,
    probePort,
    fetch,
    provision: provisionObservations,
  }
}

interface Ctx {
  home: string
  port: number
  deps: DemoDeps
}

const COMMANDS = ['init', 'start', 'status', 'ui', 'reset', 'env', 'target'] as const
type Command = (typeof COMMANDS)[number]

/** 演示中枢的端口以 `config/hub.yaml` 为准（`init` 写入），而不是调用时的环境变量。 */
async function hubPort(home: string): Promise<Checked<number>> {
  const cfg = await loadHubConfig(home)
  if (cfg.ok && cfg.data.port === 65535)
    return refuse('请给演示靶子留出下一个端口，演示端口最大为 65534。')
  return cfg.ok
    ? { ok: true, value: cfg.data.port }
    : refuse(`无法读取 ${raindownPaths(home).hubConfig}：${cfg.error.message}`, EXIT.failure)
}

const raindownCli = (...args: string[]) => [process.execPath, CLI_MAIN, ...args]

function runChild(ctx: Ctx, argv: string[], opts: { forwardSignals: boolean }): Promise<number> {
  const [cmd, ...args] = argv as [string, ...string[]]
  const child: ChildProcess = ctx.deps.spawn(cmd, args, {
    env: buildChildEnv(ctx.deps.env, ctx.home),
    stdio: 'inherit',
  })
  const forward = (sig: NodeJS.Signals) => () => child.kill(sig)
  const handlers = (['SIGINT', 'SIGTERM'] as const).map((s) => [s, forward(s)] as const)
  if (opts.forwardSignals) for (const [s, h] of handlers) process.on(s, h)
  return new Promise((resolveExit) => {
    const done = (code: number) => {
      for (const [s, h] of handlers) process.off(s, h)
      resolveExit(code)
    }
    child.once('error', (e) => {
      ctx.deps.err(`无法启动子进程：${e.message}`)
      done(EXIT.failure)
    })
    child.once('exit', (code, signal) => done(code ?? (signal ? 128 : EXIT.failure)))
  })
}

function sameDemoHome(ctx: Ctx) {
  const checked = checkDemoHome(ctx.home, ctx.deps.homeDir)
  if (!checked.ok || checked.value !== ctx.home) {
    ctx.deps.err('演示目录已改变，请重新检查目录。')
    return false
  }
  return true
}

async function cmdInit(ctx: Ctx): Promise<number> {
  const notice = await legacyLedgerNotice(ctx.home)
  if (notice) {
    ctx.deps.err(notice)
    return EXIT.failure
  }
  if (!sameDemoHome(ctx)) return EXIT.usage
  const r = await initDemo(ctx.home, ctx.port)
  if (!r.ok) {
    ctx.deps.err(r.message)
    return r.exit
  }
  // 监测与分诊的演示数据：端口以演示目录里的配置为准（已有目录不会因为换了环境变量而变）。
  const port = await hubPort(ctx.home)
  if (!port.ok) {
    ctx.deps.err(port.message)
    return port.exit
  }
  if (!sameDemoHome(ctx)) return EXIT.usage
  const provisioned = (await ctx.deps.provision?.(ctx.home, port.value)) ?? {
    ok: true as const,
    created: [],
  }
  if (!provisioned.ok) {
    ctx.deps.err(provisioned.message)
    return EXIT.failure
  }
  const total = r.value.length + provisioned.created.length
  ctx.deps.out(`演示目录：${ctx.home}`)
  ctx.deps.out(
    total === 0
      ? '已经初始化过，没有改动。'
      : `已创建 ${total} 项（含项目 ws/demo、ws/demo-other、空仓库 sandbox-repo，以及演示用的数据源、角色、凭据和知识样例）。`,
  )
  ctx.deps.out(
    `各角色的凭据文件位置记在 ${roleEnvPath(ctx.home)}（只有位置，没有凭据本身）；要用时先执行 . <这个文件>。`,
  )
  ctx.deps.out('下一步：bun run demo start（演示中枢），另开终端 bun run demo target（演示靶子）')
  return EXIT.ok
}

/** 上一版建的演示目录：返回给使用者看的说明；不是则返回 null。只按文件名判断，不打开旧账本。 */
async function legacyLedgerNotice(home: string): Promise<string | null> {
  const legacy = await checkNoLegacyLedger(raindownPaths(home).state)
  if (legacy.ok) return null
  const files = (legacy.error.details as { files?: string[] } | undefined)?.files ?? []
  return [
    `这个演示目录是上一版建的，里面的账本新版不能接着用：${files.join('、')}（原样保留，没有被改动）。`,
    '请另建一个演示目录：把 RAINDOWN_DEMO_HOME 设成一个新的文件夹，再运行 bun run demo init 和 bun run demo start。',
  ].join('\n')
}

async function cmdStart(ctx: Ctx): Promise<number> {
  const marker = requireMarker(ctx.home)
  if (!marker.ok) {
    ctx.deps.err(marker.message)
    return marker.exit
  }
  // 上一版建的演示目录（add-role-claims D20）：只按文件名判断，不打开、不改动旧账本，也不启动中枢。
  const notice = await legacyLedgerNotice(ctx.home)
  if (notice) {
    ctx.deps.err(notice)
    return EXIT.failure
  }
  const port = await hubPort(ctx.home)
  if (!port.ok) {
    ctx.deps.err(port.message)
    return port.exit
  }
  if ((await ctx.deps.probePort(port.value)) === 'busy') {
    ctx.deps.err(
      `端口 ${port.value} 已被占用，演示中枢没有启动（脚本不会结束占用它的进程）。换端口请先设 RAINDOWN_DEMO_PORT 和新的 RAINDOWN_DEMO_HOME，再运行 bun run demo init。`,
    )
    return EXIT.failure
  }
  ctx.deps.err(`演示中枢将监听 http://127.0.0.1:${port.value}，按 Ctrl+C 停止。`)
  return runChild(ctx, raindownCli('hub', 'start'), { forwardSignals: true })
}

async function cmdStatus(ctx: Ctx): Promise<number> {
  const marker = requireMarker(ctx.home)
  if (!marker.ok) {
    ctx.deps.err(marker.message)
    return marker.exit
  }
  const port = await hubPort(ctx.home)
  if (!port.ok) {
    ctx.deps.err(port.message)
    return port.exit
  }
  let reachable = false
  try {
    const res = await ctx.deps.fetch(`http://127.0.0.1:${port.value}${ENDPOINTS.health.path}`, {
      signal: AbortSignal.timeout(2000),
    })
    reachable = res.ok
  } catch {
    // 连不上就是不可达。
  }
  ctx.deps.out(`演示目录：${ctx.home}`)
  ctx.deps.out(`端口：${port.value}`)
  ctx.deps.out(`中枢：${reachable ? '可达' : '不可达（先运行 bun run demo start）'}`)
  const notice = await legacyLedgerNotice(ctx.home)
  if (notice) {
    ctx.deps.out(notice)
    return EXIT.failure
  }
  return reachable ? EXIT.ok : EXIT.failure
}

async function cmdUi(ctx: Ctx): Promise<number> {
  const marker = requireMarker(ctx.home)
  if (!marker.ok) {
    ctx.deps.err(marker.message)
    return marker.exit
  }
  // 只输出登录链接，不自动打开浏览器；链接 60 秒内有效、只能用一次。
  return runChild(ctx, raindownCli('ui', '--print'), { forwardSignals: false })
}

async function cmdEnv(ctx: Ctx): Promise<number> {
  const marker = requireMarker(ctx.home)
  if (!marker.ok) {
    ctx.deps.err(marker.message)
    return marker.exit
  }
  const port = await hubPort(ctx.home)
  if (!port.ok) {
    ctx.deps.err(port.message)
    return port.exit
  }
  if (!sameDemoHome(ctx)) return EXIT.usage
  if (ctx.deps.provision && !(await observationsReady(ctx.home))) {
    ctx.deps.err('演示凭据尚未就绪，请重新执行 bun run demo init。')
    return EXIT.failure
  }
  const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`)
  const command = [
    `RAINDOWN_HOME=${quote(ctx.home)}`,
    'RAINDOWN_HUB_TOKEN_FILE=<凭据文件路径>',
    quote(process.execPath),
    quote(CLI_MAIN),
    'mcp',
    '--role',
    '<角色标识>',
  ].join(' ')
  ctx.deps.out(`数据目录：${ctx.home}`)
  ctx.deps.out(`端口：${port.value}`)
  ctx.deps.out(`角色页（先用 bun run demo ui 登录网页）：http://127.0.0.1:${port.value}/ui/roles`)
  ctx.deps.out(
    '演示里已经建好六个角色（aa、triage-bot、reviewer、feed-reader、researcher、librarian）和它们的凭据，可以直接用；想再接别的工具，先在角色页建一个角色并签发凭据（命令行的做法见 docs/demo.md 的“当场演示”，要用其中的 rd，确保连的是上面这个演示目录）。',
  )
  ctx.deps.out('凭据文件的路径签发时会告诉你；角色会话的启动命令是（尖括号处换成实际的值）：')
  ctx.deps.out(command)
  ctx.deps.out(
    '建角色、签发凭据和生成各工具的配置，请按 docs/demo.md 的“当场演示”使用 rd，确保连的是上面这个演示目录。',
  )
  ctx.deps.out(
    `网络入口（不在本机起进程的 bot 用，只在这台电脑上能连）：http://127.0.0.1:${port.value}/v1/mcp`,
  )
  ctx.deps.out(
    '用脚本扮演一个 bot 经网络入口接入：bun run demo bot <角色标识> --credential-file=<凭据文件路径> --listen=<端口>（见 docs/demo.md 的“网络入口与叫醒”）。',
  )
  ctx.deps.out(
    `演示靶子（bun run demo target 启动，bun run demo target ok 或 fail 切换）：${targetHealthUrl(port.value)}`,
  )
  ctx.deps.out(
    `各演示角色的凭据文件位置、${FEED_SOURCE} 的接入密钥文件位置都记在 ${roleEnvPath(ctx.home)}，先执行 . ${quote(roleEnvPath(ctx.home))}，之后用 $CRED_AA、$CRED_TRIAGE_BOT、$CRED_REVIEWER、$CRED_FEED_READER、$CRED_RESEARCHER、$CRED_LIBRARIAN、$${FEED_KEY_ENV}（这里只有文件位置，没有凭据本身）。`,
  )
  ctx.deps.out(
    `往 ${FEED_SOURCE} 推一条数据的命令示例（把引号里的文件内容当作密钥交给中枢，屏幕上不显示）：`,
  )
  ctx.deps.out(
    `  sed 's/^/Authorization: Bearer /' "$${FEED_KEY_ENV}" | curl -X POST http://127.0.0.1:${port.value}/v1/data/${FEED_SOURCE} -H @- -H 'Content-Type: application/json' -d '{"samples":[{"subject":"orders","value":42}]}'`,
  )
  return EXIT.ok
}

/** `target`：不带参数前台运行靶子；带 `ok` 或 `fail` 切换它回 200 还是 503（靶子在不在运行都行）。 */
async function cmdTarget(ctx: Ctx, mode: TargetMode | null): Promise<number> {
  const marker = requireMarker(ctx.home)
  if (!marker.ok) {
    ctx.deps.err(marker.message)
    return marker.exit
  }
  // 上一版建的目录原样保留：不往里写，也不删。
  const notice = await legacyLedgerNotice(ctx.home)
  if (notice) {
    ctx.deps.err(notice)
    return EXIT.failure
  }
  const port = await hubPort(ctx.home)
  if (!port.ok) {
    ctx.deps.err(port.message)
    return port.exit
  }
  if (!sameDemoHome(ctx)) return EXIT.usage
  const address = targetHealthUrl(port.value)
  if (mode !== null) {
    writeTargetMode(ctx.home, mode)
    ctx.deps.out(
      mode === 'ok'
        ? `演示靶子改成正常：${address} 回 200。`
        : `演示靶子改成故障：${address} 回 503。`,
    )
    return EXIT.ok
  }
  if (!existsSync(targetStatePath(ctx.home))) writeTargetMode(ctx.home, 'ok')
  let running: Awaited<ReturnType<typeof startDemoTarget>>
  try {
    running = await startDemoTarget({ home: ctx.home, port: targetPort(port.value) })
  } catch (e) {
    ctx.deps.err(
      `没能在 127.0.0.1:${targetPort(port.value)} 启动演示靶子（${(e as Error).message}）：端口可能被占用，靶子是不是已经在运行？`,
    )
    return EXIT.failure
  }
  ctx.deps.out(
    `演示靶子已就绪：${address}（现在回 ${readTargetMode(ctx.home) === 'ok' ? '200' : '503'}），按 Ctrl+C 停止。`,
  )
  ctx.deps.out('切换：bun run demo target fail（故障）、bun run demo target ok（恢复）。')
  await (ctx.deps.stopSignal ?? defaultStop())
  await running.close()
  return EXIT.ok
}

function defaultStop(): Promise<void> {
  return new Promise((r) => {
    process.once('SIGINT', () => r())
    process.once('SIGTERM', () => r())
  })
}

async function cmdReset(ctx: Ctx, confirmed: boolean): Promise<number> {
  const marker = requireMarker(ctx.home)
  if (!marker.ok) {
    ctx.deps.err(marker.message)
    return marker.exit
  }
  // 上一版建的目录原样保留：不往里写，也不删。
  const notice = await legacyLedgerNotice(ctx.home)
  if (notice) {
    ctx.deps.err(notice)
    return EXIT.failure
  }
  if (!confirmed) {
    ctx.deps.out(`将删除并重建：${ctx.home}`)
    ctx.deps.out('确认请加 --yes：bun run demo reset --yes')
    return EXIT.ok
  }
  // 用中枢单实例锁判断它是否在运行：拿得到锁就说明没有；不看进程号（进程号会被复用）。
  const lock = await acquireHubLock(ctx.home)
  if (!lock.ok) {
    ctx.deps.err(`演示中枢还在运行，没有删除任何东西。请先停掉它（${lock.error.message}）。`)
    return EXIT.failure
  }
  await lock.data.release()
  if (ctx.deps.provision && (await ctx.deps.probePort(ctx.port)) === 'busy') {
    ctx.deps.err(`端口 ${ctx.port} 已被占用，没有重置演示目录。`)
    return EXIT.failure
  }
  if (!sameDemoHome(ctx)) return EXIT.usage
  rmSync(ctx.home, { recursive: true, force: true })
  const code = await cmdInit(ctx)
  if (code !== EXIT.ok) return code
  ctx.deps.out(`已重置：${ctx.home}`)
  return EXIT.ok
}

const USAGE = `用法：bun run demo <子命令>
  init            创建演示环境（可重复执行）
  start           前台运行演示中枢（Ctrl+C 停止）
  status          查看目录、端口和中枢是否可达
  ui              输出登录演示网页的一次性链接
  env             输出数据目录、端口、角色页地址、角色会话的启动形式、网络入口地址、靶子地址和推送命令示例
  target [ok|fail] 演示靶子：不带参数前台运行（Ctrl+C 停止）；ok 或 fail 切换它回 200 还是 503
  bot <角色标识> …  脚本扮演的 bot，经网络入口接入；也能提规范修改、写外部调研、读一条知识（参数见 bun run demo bot --help）
  reset [--yes]   删除并重建演示环境（不带 --yes 只打印将删除的路径）
环境变量：RAINDOWN_DEMO_HOME（默认 ~/raindown-demo）、RAINDOWN_DEMO_PORT（默认 ${DEFAULT_DEMO_PORT}，仅 init 使用）`

/** 脚本入口；返回退出码。 */
export async function main(argv: string[], deps: DemoDeps = defaultDeps()): Promise<number> {
  const [sub, ...rest] = argv
  // 演示 bot 有自己的参数和检查（只认显式给的演示目录），单独处理。
  if (sub === 'bot') {
    const { botMain } = await import('./demo-bot.ts')
    return botMain(rest, { env: deps.env, homeDir: deps.homeDir, out: deps.out, err: deps.err })
  }
  if (!sub || !(COMMANDS as readonly string[]).includes(sub)) {
    deps.err(sub ? `未知子命令：${sub}\n${USAGE}` : USAGE)
    return EXIT.usage
  }
  let targetMode: TargetMode | null = null
  if (sub === 'target') {
    if (
      rest.length > 1 ||
      (rest[0] !== undefined && !(TARGET_MODES as readonly string[]).includes(rest[0]))
    ) {
      deps.err(`target 后面只能写 ok 或 fail：${rest.join(' ')}\n${USAGE}`)
      return EXIT.usage
    }
    targetMode = (rest[0] as TargetMode | undefined) ?? null
  }
  const flags = sub === 'target' ? [] : rest.filter((a) => a !== '--yes')
  if (flags.length > 0 || (rest.includes('--yes') && sub !== 'reset')) {
    deps.err(`多余的参数：${rest.join(' ')}\n${USAGE}`)
    return EXIT.usage
  }

  const loc = resolveDemoLocation(deps.env, deps.homeDir)
  if (!loc.ok) {
    deps.err(loc.message)
    return loc.exit
  }
  const checked = checkDemoHome(loc.value.home, deps.homeDir)
  if (!checked.ok) {
    deps.err(checked.message)
    return checked.exit
  }
  if (deps.provision && (sub === 'init' || (sub === 'reset' && rest.includes('--yes')))) {
    const inherited = Object.keys(process.env).find(
      (k) => /^(RAINDOWN|FLOW)_(HUB_TOKEN(_FILE)?|LEASE_TOKEN_FILE)$/.test(k) && process.env[k],
    )
    if (inherited) {
      deps.err(`请在没有设置中枢凭据的终端初始化演示环境（先取消 ${inherited}）。`)
      return EXIT.usage
    }
  }
  // 之后一律用解析符号链接后的真实路径，避免检查之后目标被换掉。
  const ctx: Ctx = { home: checked.value, port: loc.value.port, deps }
  switch (sub as Command) {
    case 'init':
      return cmdInit(ctx)
    case 'start':
      return cmdStart(ctx)
    case 'status':
      return cmdStatus(ctx)
    case 'ui':
      return cmdUi(ctx)
    case 'env':
      return cmdEnv(ctx)
    case 'target':
      return cmdTarget(ctx, targetMode)
    case 'reset':
      return cmdReset(ctx, rest.includes('--yes'))
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)))
}
