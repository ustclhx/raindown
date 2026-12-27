import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { isMap, LineCounter, parseDocument } from 'yaml'
import { z } from 'zod'
import { rulesConfigProblems } from './automation/config.ts'
import { loadChannelsConfig } from './channels/config.ts'
import { loadHubConfig, loadNodeConfig } from './daemon/config.ts'
import { checkDaemonPlists, LEGACY_DAEMON_LABELS, launchAgentsDirectory } from './daemon/plist.ts'
import { listDeliverables } from './deliverables/load.ts'
import { NO_REGISTERED_SECRETS, type RegisteredSecrets } from './deliverables/secrets.ts'
import { type DoctorSdk, inspectClaudeSdk } from './doctor-sdk.ts'
import { countLegacyProposals, scanBrain } from './entries.ts'
import type { execCommand } from './git.ts'
import { isRepoRoot } from './git.ts'
import { type Env, GIT_REPOS, type RaindownHomeSource, raindownPaths } from './home.ts'
import { loadInboxConfig } from './inbox/config.ts'
import { roleSandboxInfo } from './isolation/capability.ts'
import { describeIsolationStatus, isolationStatusRows } from './isolation/probe.ts'
import {
  type DarwinUserCacheDirResolution,
  mdsDirOf,
  normalizeExtraWrite,
  resolveDarwinUserCacheDir,
} from './isolation/write-allowlist.ts'
import { findLegacyLedgerFiles, LEDGER_INCOMPATIBLE } from './ledger/compat.ts'
import type { HubStatusData, NodeView, WakeSecretsStatusData } from './ledger/protocol.ts'
import { redactSecrets } from './ledger/redact.ts'
import { loadPoliciesConfig } from './policy/config.ts'
import { policyVersion } from './policy/version.ts'
import { listPrincipals, readPrincipalSync, workspaceRefsSync } from './principals/load.ts'
import {
  WAKE_SECRETS_OK_TEXT,
  wakeSecretMessage,
  wakeSecretRefs,
  wakeSecretRules,
} from './principals/wake.ts'
import { fail, ok, type Result } from './result.ts'
import { DEFAULT_ROLE_FILES } from './role-templates.ts'
import {
  CLAUDE_READ_REQUIRED_DISALLOWED,
  CLAUDE_SDK_KNOWN_PERMISSION_KEYS,
  CODEX_EXEC_KNOWN_PERMISSION_KEYS,
  CODEX_EXEC_READ_SAFE_CONFIG_KEYS,
  effectiveRoleKind,
  inferRoleKind,
  KNOWN_EXECUTORS,
  loadRoles,
  type Role,
  roleIsolationOf,
} from './roles.ts'
import type { GithubConfig } from './schema/github.ts'
import { type MeaningProblem, meaningProblem } from './search/meaning.ts'
import { listSources } from './sources/load.ts'
import { brainAgentsMd } from './templates.ts'
import { issueText, problemsText } from './validation-issue.ts'
import { loadWorkspaces } from './workspaces.ts'

/** gitleaks 需 staged/stdin；Codex 需 exec --json/resume；Codex、Orca 下限取已验证的 fixture 版本。 */
export const MIN_VERSIONS = {
  git: '2.28.0',
  gitleaks: '8.19.0',
  codex: '0.164.0',
  orca: '1.4.218',
} as const

const INIT_HINT = '运行 raindown init 补齐（已有文件不会被覆盖）'

export const INSTALL_HINTS = {
  codex: '安装或更新 Codex CLI，并确保 codex 在节点的 PATH 中',
  orca: '安装或更新 Orca，并确保 orca 在节点的 PATH 中；运行 Orca 应用后重试',
  git: '安装 git：xcode-select --install 或 brew install git',
  gitleaks:
    '安装 gitleaks：brew install gitleaks（其他平台见 https://github.com/gitleaks/gitleaks#installing）',
} as const

export interface DoctorCheck {
  /** 稳定的检查标识，例如 `tool.gitleaks`、`repo.brain`、`hook.raw`。 */
  id: string
  ok: boolean
  /** info / warning 不影响退出码；旧检查省略时，失败按 error、成功按 info。 */
  severity?: 'error' | 'warning' | 'info'
  message: string
  /** 失败时的修复提示。 */
  hint?: string
}

export interface DoctorReport {
  home: string
  /** 新旧环境变量或默认目录。 */
  homeSource: RaindownHomeSource
  ok: boolean
  checks: DoctorCheck[]
}

export interface DoctorOptions {
  /** 测试必须注入临时目录，避免读取真实的 LaunchAgents。 */
  launchAgentsDir?: string
  /** 用于查找外部工具的环境（主要是 PATH）；测试中注入以模拟缺少工具。 */
  env?: Env
  /** 所有外部命令（包括 git）；缺省 argv 执行，10 秒超时、最多 1MB 输出。 */
  runCommand?: typeof execCommand
  findExecutable?: typeof findExecutable
  /** 测试注入模拟 SDK，绝不加载或运行真实 Claude。 */
  inspectClaudeSdk?: () => Promise<DoctorSdk | null>
  /** 按意思找用的小模型能不能用；缺省真的加载一次，测试注入。 */
  meaningProblem?: () => Promise<MeaningProblem | null>
  /** 凭证只检查文件是否存在；测试必须注入临时用户目录。 */
  userHome?: string
  platform?: NodeJS.Platform
  /**
   * 读取中枢的节点列表，用于汇总各节点的隔离自检结果（worker-credential-isolation 3.2）。
   * 缺省不读取；CLI 的 doctor 经中枢读取，测试注入。中枢不可用时只给 info，不影响退出码。
   */
  isolationNodes?: () => Promise<Result<{ nodes: NodeView[] }>>
  /**
   * 账本里的托管任务用过哪些执行配置（名字），用来判断执行配置有没有在用（见 `rolesInUse`）。缺省不读；
   * CLI 的 doctor 经中枢读取，测试注入。中枢不可用时只按执行配置文件判断。
   */
  managedTaskRoles?: () => Promise<Result<readonly string[]>>
  /** `DARWIN_USER_CACHE_DIR` 的解析（外层 seatbelt 放行 mds，4.5）；缺省运行 `getconf`，测试注入。 */
  resolveDarwinUserCacheDir?: () => Promise<DarwinUserCacheDirResolution>
  /** 旧账本文件名检查，缺省为 core 的 `findLegacyLedgerFiles`（只读 `state/` 的文件名，不打开数据库）；测试可注入。 */
  legacyLedgerFiles?: (stateDir: string) => Promise<string[]>
  /** 已登记密钥值的名单，用于检查交付约定里有没有写密钥；缺省没有登记值，只按高置信规则。 */
  registeredSecrets?: RegisteredSecrets
  /**
   * 读中枢状态里只给本人的叫醒密钥诊断（add-bot-access D17）。缺省不读；CLI 的 doctor 经中枢读取，测试注入。
   * 只在有角色登记了网址或鉴权引用时才调用。
   */
  hubStatus?: () => Promise<Result<{ wake_secrets?: WakeSecretsStatusData | undefined }>>
  /**
   * 读本人中枢状态里角色文件与固定值的冲突（add-observations-and-triage D11）。缺省不读；CLI 的 doctor 与
   * `hubStatus` 共用同一次状态读取，测试注入。只在有合法角色文件时调用；中枢不可用或不是本人时不报。
   */
  roleConflicts?: () => Promise<
    Result<{ role_conflicts?: HubStatusData['role_conflicts'] | undefined }>
  >
}

/** 在 PATH 中查找可执行文件，返回绝对路径。 */
export function findExecutable(name: string, env: Env = process.env): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const p = join(dir, name)
    try {
      if (statSync(p).isFile()) {
        accessSync(p, constants.X_OK)
        return p
      }
    } catch {}
  }
  return null
}

/** 比较 `a.b.c` 版本号：a<b 返回负数。 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

const extractVersion = (text: string): string | null =>
  /(\d+\.\d+(?:\.\d+)?)/.exec(text)?.[1] ?? null

const doctorCommand: typeof execCommand = (bin, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(
      bin,
      args,
      { ...opts, timeout: 10_000, maxBuffer: 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr })
      },
    )
  })

async function checkTool(
  name: keyof typeof MIN_VERSIONS,
  args: string[],
  env: Env,
  run: typeof execCommand,
  find: typeof findExecutable,
  roles?: string[],
): Promise<{ check: DoctorCheck; bin: string | null }> {
  const id = `tool.${name}`
  if (roles?.length === 0) {
    return {
      bin: null,
      check: {
        id,
        ok: false,
        severity: 'info',
        message: `${name} 只有托管任务才用到，现在没有在用的执行配置需要它，跳过检查`,
      },
    }
  }
  const bin = find(name, env)
  const suffix = roles ? `（执行配置：${roles.join('、')}）` : ''
  if (!bin) {
    return {
      bin,
      check: {
        id,
        ok: false,
        severity: 'error',
        message: `未找到 ${name}${suffix}`,
        hint: INSTALL_HINTS[name],
      },
    }
  }
  const r = await run(bin, args, { env })
  const version = extractVersion(`${r.stdout}\n${r.stderr}`)
  const min = MIN_VERSIONS[name]
  if (r.code !== 0 || !version || compareVersions(version, min) < 0) {
    return {
      bin,
      check: {
        id,
        ok: false,
        severity: r.code === 0 && version && roles ? 'warning' : 'error',
        message: `${name}${r.code !== 0 ? ' 版本命令失败' : !version ? ' 版本无法解析' : ` 版本 ${version} 低于最低要求 ${min}`}${suffix}`,
        hint: INSTALL_HINTS[name],
      },
    }
  }
  return { bin, check: { id, ok: true, message: `${name} ${version}（${bin}）${suffix}` } }
}

const NODE_DAEMON_LABEL = 'dev.raindown.node'

/**
 * 节点服务 spawn 执行器时用的外部命令，以及依赖它的执行器。
 * gh：codex-orca 结束时确认 PR、claude-sdk 审查前准备。
 */
const NODE_SERVICE_TOOLS: readonly { name: string; executors: readonly string[] | 'all' }[] = [
  { name: 'git', executors: 'all' },
  { name: 'gh', executors: ['codex-orca', 'claude-sdk'] },
  { name: 'codex', executors: ['codex-orca', 'codex-exec'] },
  { name: 'orca', executors: ['codex-orca'] },
]

/**
 * 按节点 plist 中的 PATH 检查执行器依赖的外部命令（而不是运行 doctor 的 shell 的 PATH）：
 * plist 的 PATH 取自安装时的环境，缺少 gh 时 codex-orca 无法确认已开出的 PR，任务被误判为 crashed。
 */
function nodeServicePathChecks(
  envPath: string,
  roles: Role[],
  find: typeof findExecutable,
): DoctorCheck[] {
  const checks: DoctorCheck[] = []
  for (const tool of NODE_SERVICE_TOOLS) {
    const usedBy = roles
      .filter((r) => tool.executors === 'all' || tool.executors.includes(r.executor))
      .map((r) => r.name)
    if (usedBy.length === 0) continue
    const bin = find(tool.name, { PATH: envPath })
    const id = `daemon.${NODE_DAEMON_LABEL}.path.${tool.name}`
    const roleList = `执行配置：${usedBy.join('、')}`
    checks.push(
      bin
        ? { id, ok: true, message: `节点服务的 PATH 中有 ${tool.name}（${bin}）` }
        : {
            id,
            ok: false,
            severity: 'error',
            message: `节点服务的 PATH 中找不到 ${tool.name}（${roleList}）`,
            hint: `plist 的 PATH 取自安装时的环境：在能找到 ${tool.name} 的 shell 中重新运行 raindown daemon install`,
          },
    )
  }
  return checks
}

const orcaTerminals = z.object({
  ok: z.literal(true),
  result: z.object({ terminals: z.array(z.object({})) }),
})

/**
 * 在用的执行配置：`raindown init` 会写好一套默认的，有这些文件不等于用到了托管任务。满足任一条才算在用：
 * 使用者自己加的或改过的（文件或提示词与默认模板不同），或者账本里有托管任务用过它。
 * 没有在用的执行配置时，缺 Orca、Codex 这类外部工具和隔离自检不通过只作提示，不影响退出码。
 */
async function rolesInUse(home: string, roles: Role[], opts: DoctorOptions): Promise<Role[]> {
  const dir = raindownPaths(home).roles
  const untouched = (file: string) => {
    const template = DEFAULT_ROLE_FILES[file]
    try {
      return template !== undefined && readFileSync(join(dir, file), 'utf8') === template
    } catch {
      return false
    }
  }
  const ran = opts.managedTaskRoles ? await safeStatus(opts.managedTaskRoles) : undefined
  const names = new Set(ran?.ok ? ran.data : [])
  return roles.filter(
    (r) => names.has(r.name) || !untouched(`${r.name}.yaml`) || !untouched(`${r.name}.md`),
  )
}

async function checkExecutors(
  roles: Role[],
  env: Env,
  opts: DoctorOptions,
  run: typeof execCommand,
  find: typeof findExecutable,
): Promise<DoctorCheck[]> {
  const users = (...executors: string[]) =>
    roles.filter((r) => executors.includes(r.executor)).map((r) => r.name)
  const codex = await checkTool(
    'codex',
    ['--version'],
    env,
    run,
    find,
    users('codex-orca', 'codex-exec'),
  )
  const orcaRoles = users('codex-orca')
  const orca = await checkTool('orca', ['--version'], env, run, find, orcaRoles)
  const checks = [codex.check, orca.check]
  const dependency = (
    id: string,
    available: boolean,
    message: string,
    usedBy: string[],
    hint?: string,
  ): DoctorCheck => ({
    id,
    ok: available,
    severity: !available && usedBy.length > 0 ? 'error' : 'info',
    message: `${message}（${usedBy.length ? `执行配置：${usedBy.join('、')}` : '没有在用的执行配置需要它'}）`,
    ...(!available && hint ? { hint } : {}),
  })
  if (orca.bin) {
    const r = await run(orca.bin, ['terminal', 'list', '--json'], { env })
    let available = false
    try {
      available = r.code === 0 && orcaTerminals.safeParse(JSON.parse(r.stdout)).success
    } catch {
      // 非 JSON / 不合法信封按不可用报告，不把终端内容或命令输出带进报告。
    }
    checks.push(
      dependency(
        'orca.app',
        available,
        available ? 'Orca 应用可连接' : '无法连接 Orca 应用或 terminal list 返回无效 JSON',
        orcaRoles,
        '启动 Orca 应用后重试 orca terminal list --json；若仍失败，检查 CLI 与应用版本是否匹配',
      ),
    )
  }

  const claudeRoles = users('claude-sdk')
  if (claudeRoles.length === 0) {
    checks.push(dependency('tool.claude-sdk', false, 'Claude Agent SDK 跳过检查', claudeRoles))
    return checks
  }
  let sdk: DoctorSdk | undefined
  try {
    sdk = (await (opts.inspectClaudeSdk ?? inspectClaudeSdk)()) ?? undefined
    checks.push(
      dependency(
        'tool.claude-sdk',
        Boolean(sdk),
        sdk
          ? `Claude Agent SDK ${sdk.version} 可 import（node 声明：${sdk.expectedVersion}）`
          : 'Claude Agent SDK 未安装（无法从 @raindown/node 解析）',
        claudeRoles,
        '在 Raindown 仓库运行 bun install --frozen-lockfile，安装 @raindown/node 声明的 SDK',
      ),
    )
  } catch {
    checks.push(
      dependency(
        'tool.claude-sdk',
        false,
        'Claude Agent SDK 无法 import 或包版本无法解析',
        claudeRoles,
        '在 Raindown 仓库运行 bun install --frozen-lockfile，确保 @anthropic-ai/claude-agent-sdk 安装完整',
      ),
    )
  }
  const claude = find('claude', env)
  checks.push(
    dependency(
      'tool.claude',
      Boolean(sdk?.cliPath),
      sdk?.cliPath
        ? `SDK 原生 claude CLI 存在：${sdk.cliPath}`
        : `SDK 原生 claude CLI 缺失${claude ? `（PATH 有 ${claude}，SDK 不自动使用它）` : '；PATH 也未找到 claude'}`,
      claudeRoles,
      '重新安装 SDK 的当前平台可选依赖（不要使用 --omit=optional）；doctor 不执行 claude',
    ),
  )

  const userHome = opts.userHome ?? env.HOME ?? homedir()
  const configDir = env.CLAUDE_CONFIG_DIR ?? join(userHome, '.claude')
  const credentialEnv = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
  ].some((key) => Boolean(env[key]))
  const credentialFile = existsSync(join(configDir, '.credentials.json'))
  const auth = dependency(
    'claude.credentials',
    credentialEnv || credentialFile,
    credentialEnv || credentialFile
      ? 'Claude 凭证来源存在（未验证有效性）'
      : '未发现 Claude 凭证环境变量或 .credentials.json',
    claudeRoles,
    '在节点运行环境配置 Claude 登录或凭证；仅检测存在性，不读取内容、不发起 API 调用',
  )
  // macOS 登录也可能只保存在 Keychain，无法仅通过文件存在性断定未登录。
  if (!auth.ok && (opts.platform ?? process.platform) === 'darwin' && find('security', env)) {
    auth.severity = 'warning'
    auth.message += '；macOS Keychain 登录状态未检查，请人工确认'
  }
  checks.push(auth)
  return checks
}

/**
 * 一处写坏只报一处：写坏的文件各有自己的失败项，引用它们、自己没写错的（角色、数据源、自动化规则）不另外报错，
 * 只在写坏的那个文件下面列出名字。
 */
class BrokenRefs {
  /** 写坏的文件（相对数据目录的路径）→ 它的最后一条失败项。 */
  readonly #roots = new Map<string, DoctorCheck>()
  readonly #blocked: { by: readonly string[]; who: string; check: DoctorCheck }[] = []

  root(file: string, check: DoctorCheck): DoctorCheck {
    this.#roots.set(file, check)
    return check
  }

  /** `who` 因为 `by` 这些文件写坏了才用不了；`check` 是那些文件没有失败项时的退路。 */
  blocked(by: readonly string[], who: string, check: DoctorCheck): void {
    this.#blocked.push({ by, who, check })
  }

  /** 同时有独立错误的角色或规则，仍要按单独的提示修改。 */
  readonly independent = new Set<string>()

  /** 把受影响的名字写进各自根源的提示里；返回找不到根源、只能单独报的。 */
  settle(): DoctorCheck[] {
    const affected = new Map<DoctorCheck, string[]>()
    const rest: DoctorCheck[] = []
    for (const { by, who, check } of this.#blocked) {
      const roots = by.flatMap((file) => this.#roots.get(file) ?? [])
      if (roots.length < by.length) rest.push(check)
      else for (const root of roots) affected.set(root, [...(affected.get(root) ?? []), who])
    }
    for (const [root, names] of affected) {
      root.hint = `${root.hint ? `${root.hint}\n` : ''}${names.some((n) => this.independent.has(n)) ? '改好之前，下面这些也用不了' : '改好之前，下面这些也用不了，它们自己不用改'}：${[...new Set(names)].join('、')}`
    }
    return rest
  }
}

/** 交付约定：逐个加载，坏文件报文件名与原因，好文件列为合法。 */
function deliverableChecks(
  home: string,
  registeredSecrets: RegisteredSecrets,
  broken: BrokenRefs,
): DoctorCheck[] {
  const { dir, entries } = listDeliverables(home, { registeredSecrets })
  if (dir.state === 'unsafe') {
    return [
      {
        id: 'deliverables.dir',
        ok: false,
        severity: 'error',
        message: `交付约定目录不能用：${dir.reason}`,
        hint: '约定目录必须是数据目录 config/ 下的普通文件夹；把它改回普通文件夹后再运行 raindown init',
      },
    ]
  }
  if (dir.state === 'missing') {
    return [
      {
        id: 'deliverables.dir',
        ok: false,
        severity: 'warning',
        message: '还没有交付约定（config/deliverables/ 不存在）',
        hint: INIT_HINT,
      },
    ]
  }
  return entries.map((e, i) =>
    e.ok
      ? {
          id: `deliverable.${e.name}`,
          ok: true,
          message: `交付约定 ${e.file}：合法（${e.title}）`,
        }
      : broken.root(`config/deliverables/${e.file}`, {
          id: `deliverable.${e.name ?? `file-${i}`}`,
          ok: false,
          severity: 'error',
          message: `交付约定 ${e.file} 有问题：${problemsText(e.problems)}`,
          hint: e.problems.some((p) => p.message.includes('不是普通文件'))
            ? '不要通过链接去编辑它指向的文件；请在约定目录里放一个普通文件'
            : `修改 config/deliverables/${e.file} 后再检查；写错的约定不能用来新建任务`,
        }),
  )
}

/**
 * 角色（能领任务的身份，add-role-claims D2）：逐个加载 `config/principals/` 下的文件，坏文件报文件名与字段。
 * 角色与执行配置（`config/roles/`）同名不算冲突，不检查。
 */
async function principalChecks(
  home: string,
  opts: DoctorOptions,
  broken: BrokenRefs,
): Promise<DoctorCheck[]> {
  const { dir, entries } = await listPrincipals(home)
  if (dir.state === 'unsafe') {
    return [
      {
        id: 'principals.dir',
        ok: false,
        severity: 'error',
        message: `角色目录不能用：${dir.reason}`,
        hint: '角色目录必须是数据目录 config/ 下的普通文件夹；把它改回普通文件夹后再检查',
      },
    ]
  }
  const checks: DoctorCheck[] = []
  entries.forEach((e, i) => {
    if (e.ok) {
      // 显示名是手写的自由文本：按脱敏规则遮蔽后再进报告。
      const message = `角色 ${e.file}：合法（${redactSecrets(e.principal.name)}）`
      checks.push({ id: `principal.${e.id}`, ok: true, message })
      return
    }
    const check: DoctorCheck = {
      id: `principal.${e.id ?? `file-${i}`}`,
      ok: false,
      severity: 'error',
      message: `角色 config/principals/${e.file} 有问题：${problemsText(e.problems)}`,
      hint: '这个角色的凭据在改好之前都会被拒绝（role_unavailable）；改好文件后下一次调用就生效',
    }
    if (e.blocked_by) broken.blocked(e.blocked_by, `角色 ${e.id}`, check)
    else checks.push(check)
  })
  // 手改的叫醒地址或命令里像是有密钥（add-bot-access D7）：与写入时同一套规则，说明不回显命中的值。
  for (const e of entries) {
    if (!e.ok || e.principal.wake === undefined) continue
    const rules = wakeSecretRules(e.principal.wake)
    if (rules.length === 0) continue
    checks.push({
      id: `principal.${e.id}.wake_secret`,
      ok: false,
      severity: 'error',
      message: `角色 config/principals/${e.file} 的叫醒方式：${wakeSecretMessage(rules)}`,
      hint: '把密钥从文件里拿掉，整条网址存进密钥库、改写成 secret://<路径>，或改用 authorization 引用；已经写进文件或 config 仓库历史的密钥请到发放方作废重发',
    })
  }
  // 自动化规则（add-observations-and-triage 第 4 节）：数据源、交付约定、项目现在还对不对。
  // 规则写入时查过一次，之后数据源或约定可能被改；这里与执行时同一套检查。
  const workspaces = workspaceRefsSync(home)
  for (const e of entries) {
    // 只在体检里补回写坏的项目引用，继续检查角色自身的规则，不能把它当成可用角色。
    let principal = e.ok ? e.principal : undefined
    if (!e.ok && e.id && e.blocked_by) {
      const refs = e.blocked_by.map((file) =>
        file.replace(/^config\/workspaces\//, 'ws/').replace(/\.ya?ml$/, ''),
      )
      const read = readPrincipalSync(home, e.id, [...workspaces, ...refs])
      if (read.state === 'ok') principal = read.principal
    }
    if (!principal?.automation?.length) continue
    const all = rulesConfigProblems(home, principal, principal.automation, workspaces)
    const file = `config/principals/${e.file}`
    const hint =
      '有问题的规则到点或数据变坏时不会开任务，只在收件箱提醒一次；按说明改好角色文件或相关的数据源、交付约定'
    const failure = (list: typeof all): DoctorCheck => ({
      id: `principal.${e.id}.automation`,
      ok: false,
      severity: 'error',
      message: `角色 ${file} 的自动化规则有问题：${problemsText(list)}`,
      hint,
    })
    for (const p of all) {
      if (!p.blocked_by) continue
      if (!e.ok && p.blocked_by.every((file) => e.blocked_by?.includes(file))) continue
      const rule = principal.automation[Number(p.path.split('.')[1])]
      const label = `角色 ${e.id} 的自动化规则 ${rule?.id ?? ''}`
      const prefix = p.path.split('.').slice(0, 2).join('.')
      if (
        all.some(
          (other) =>
            !other.blocked_by && (other.path === prefix || other.path.startsWith(`${prefix}.`)),
        )
      )
        broken.independent.add(label)
      broken.blocked(p.blocked_by, label, failure([p]))
    }
    const problems = all.filter((p) => !p.blocked_by)
    if (!e.ok && problems.length > 0) broken.independent.add(`角色 ${e.id}`)
    if (problems.length === 0 && (!e.ok || all.length > 0)) continue
    checks.push(
      problems.length === 0
        ? {
            id: `principal.${e.id}.automation`,
            ok: true,
            message: `角色 ${e.file} 的 ${principal.automation.length} 条自动化规则可以执行`,
          }
        : failure(problems),
    )
  }
  const refs = entries.some((e) => e.ok && wakeSecretRefs(e.principal.wake).length > 0)
  if (refs && opts.hubStatus) checks.push(wakeSecretsCheck(await safeStatus(opts.hubStatus)))
  if (opts.roleConflicts && entries.some((e) => e.ok)) {
    checks.push(...fixedValueChecks(await safeStatus(opts.roleConflicts)))
  }
  return checks
}

const FIXED_FIELD_TEXT = {
  kind: '类别（kind）',
  reads_external: '能不能读外部内容（reads_external）',
} as const

/**
 * 角色文件里与第一次签发凭据时固定下来的值不一致的字段（add-role-claims D2、add-observations-and-triage D11）：
 * 依据在中枢的签发登记与账本里，经本人的中枢状态读取。中枢没运行或不是本人时不报（其他检查照常）。
 */
function fixedValueChecks(
  status: Result<{ role_conflicts?: HubStatusData['role_conflicts'] | undefined }>,
): DoctorCheck[] {
  if (!status.ok) return []
  return (status.data.role_conflicts ?? []).map((c) => ({
    id: `principal.${c.role}.${c.field}`,
    ok: false,
    severity: 'error' as const,
    message: `角色 ${c.file} 的 ${c.field} 字段与第一次签发凭据时的值不一样：${FIXED_FIELD_TEXT[c.field]}在建角色时定下，之后不能改`,
    hint: '这个角色的凭据在改回去之前都会被拒绝（role_unavailable）；把这个字段改回原来的值，要换就新建一个角色',
  }))
}

/** 中枢不认这个数据目录的凭据：多半是两边用的数据目录不同（报告第一行写着当前用的是哪个）。 */
const WRONG_HOME_HINT =
  '正在运行的中枢不认当前数据目录里的凭据，多半是数据目录不对：运行 raindown daemon status 对比“当前数据目录”和“常驻服务的数据目录”'

type HubStatusResult = Awaited<ReturnType<NonNullable<DoctorOptions['hubStatus']>>>

async function safeStatus<T>(load: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await load()
  } catch (err) {
    return fail('retryable', 'hub_unavailable', (err as Error).message)
  }
}

/**
 * 叫醒方式引用的密钥（add-bot-access D17）：经中枢状态区分"未知（中枢没有运行）""密钥库未初始化"
 * "找不到密钥库文件（内存里的值重启后取不到）""缺少路径""上次解密失败（之前成功加载过的值仍可用）"。只报路径，不涉及密钥值。
 */
function wakeSecretsCheck(status: HubStatusResult): DoctorCheck {
  const id = 'wake.secrets'
  if (!status.ok) {
    return {
      id,
      ok: false,
      severity: 'info',
      message:
        status.error.code === 'hub_unavailable'
          ? '叫醒用的密钥：未知：中枢没有运行'
          : `叫醒用的密钥：未知：读不到中枢状态（${status.error.code}）`,
      hint:
        status.error.code === 'unauthorized'
          ? WRONG_HOME_HINT
          : '启动中枢后重新运行 raindown doctor',
    }
  }
  const wake = status.data.wake_secrets
  if (!wake) {
    return {
      id,
      ok: false,
      severity: 'info',
      message: '叫醒用的密钥：未知：只有你本人能查看这一项',
      hint: '不要设置 RAINDOWN_ACTOR，以本人身份重新运行 raindown doctor',
    }
  }
  const missing = wake.missing.map((m) => `secret://${m.path}（角色 ${m.role}）`).join('、')
  const reload = '写好之后，中枢成功重新加载密钥就会生效，不用重启'
  if (wake.library === 'not_initialized' && wake.last_load === 'never') {
    if (wake.missing.length > 0) {
      return {
        id,
        ok: false,
        severity: 'warning',
        message: `叫醒用的密钥：密钥库未初始化，角色引用的 ${missing} 取不到，这些角色的通知不会发出`,
        hint: `先运行 raindown secrets init，再用 raindown secrets set <路径> 写入；${reload}`,
      }
    }
  } else if (wake.library === 'not_initialized') {
    // 加载过（成功或失败都算）之后密钥库文件不在：不断言内存里一定有值，失败过就照实说。
    const failure = wake.last_load === 'failed' ? '上次解密失败。' : ''
    return {
      id,
      ok: false,
      severity: 'warning',
      message: `叫醒用的密钥：${failure}找不到密钥库文件。如有已加载的值，重启后将取不到。请检查并恢复密钥库${missing ? `；当前取不到的有 ${missing}` : ''}`,
      hint: `把 config/secrets.sops.yaml 恢复回来；${reload}`,
    }
  }
  if (wake.last_load === 'failed') {
    // 不断言曾经成功过：首次就失败时内存里没有任何值，取不到的都列在后面。
    return {
      id,
      ok: false,
      severity: 'warning',
      message: `叫醒用的密钥：上次解密失败。之前成功加载过的值仍可用${missing ? `；当前取不到的有 ${missing}` : ''}`,
      hint: `检查 sops 与 age 私钥是否可用、密钥库文件是否完整；${reload}`,
    }
  }
  if (wake.missing.length > 0) {
    return {
      id,
      ok: false,
      severity: 'warning',
      message: `叫醒用的密钥：缺少 ${missing}，这些角色的通知不会发出`,
      hint: `用 raindown secrets set <路径> 写入；${reload}`,
    }
  }
  return { id, ok: true, message: `叫醒用的密钥：${WAKE_SECRETS_OK_TEXT}` }
}

const fsReason = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'ENOTDIR') return '它不是文件夹'
  if (code === 'EACCES' || code === 'EPERM') return '没有权限读取'
  return (error as Error)?.message ?? String(error)
}

/** 有旧账本时，所有"在当前目录里补写、搬走、删除"的建议统一换成这一句。 */
const OTHER_DIR_HINT =
  '这个目录里有旧版本的账本，不要在里面修复：保留原目录不动，在版本库之外另选一个空文件夹，设好 RAINDOWN_HOME 后再运行 raindown init'

/**
 * 任务账本：先看有没有旧版本的账本文件（只看文件名）。有就一律提示换新的数据目录，
 * 不再给"搬目录"的相反建议，即使已经有新账本也一样；新旧都没有才报"尚未建立"，不建库。
 * 列不了 `state/`（例如它是普通文件）是失败项，不能当成"没有旧账本"；也不打开任何数据库。
 */
async function inspectLedger(
  stateDir: string,
  ledgerDb: string,
  opts: DoctorOptions,
): Promise<{ legacy: string[]; check: DoctorCheck }> {
  let legacy: string[]
  try {
    legacy = await (opts.legacyLedgerFiles ?? findLegacyLedgerFiles)(stateDir)
  } catch (error) {
    return {
      legacy: [],
      check: {
        id: 'ledger',
        ok: false,
        severity: 'error',
        message: `任务账本：无法检查 ${stateDir}：${fsReason(error)}`,
        hint: 'state/ 必须是数据目录里的普通文件夹；请检查这个路径，确认不是文件后再运行 raindown init',
      },
    }
  }
  if (legacy.length > 0) {
    return {
      legacy,
      check: {
        id: 'ledger',
        ok: false,
        severity: 'error',
        message: `任务账本：数据目录里有旧版本的账本文件，新版不能接着用：${legacy.join('、')}（在 ${stateDir}，原样保留，没有被改动）`,
        hint: '请换一个新的数据目录：把环境变量 RAINDOWN_HOME 设成一个新的空文件夹（例如 export RAINDOWN_HOME="$HOME/raindown-home-new"），再运行 raindown init 和重新启动；旧目录留作查阅',
      },
    }
  }
  let stat: ReturnType<typeof lstatSync> | null = null
  try {
    stat = lstatSync(ledgerDb)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        legacy,
        check: {
          id: 'ledger',
          ok: false,
          severity: 'error',
          message: `任务账本：无法检查 ${ledgerDb}：${fsReason(error)}`,
          hint: '请检查这个路径的权限',
        },
      }
    }
  }
  if (stat === null) {
    return {
      legacy,
      check: {
        id: 'ledger',
        ok: false,
        severity: 'info',
        message: '任务账本尚未建立（第一次启动中枢时自动建立）',
      },
    }
  }
  if (stat.isFile()) {
    return { legacy, check: { id: 'ledger', ok: true, message: '任务账本：state/ledger-v2.db' } }
  }
  return {
    legacy,
    check: {
      id: 'ledger',
      ok: false,
      severity: 'error',
      message: `任务账本：${ledgerDb} 的类型不对，这里应该是一个文件`,
      hint: '把它挪到别处或改名（里面的东西不会被中枢使用），让中枢第一次启动时自己建立账本',
    },
  }
}

/**
 * 检查 raindown-home 与外部依赖（raindown-home spec：状态检查）。
 * 有 error 未通过时返回 `doctor_failed` 失败，details 中带完整报告。
 */
export async function runDoctor(
  home: string,
  homeSource: DoctorReport['homeSource'],
  opts: DoctorOptions = {},
): Promise<Result<DoctorReport>> {
  const env = opts.env ?? process.env
  const run = opts.runCommand ?? doctorCommand
  const find = opts.findExecutable ?? findExecutable
  const paths = raindownPaths(home)
  const checks: DoctorCheck[] = []
  const broken = new BrokenRefs()
  const ledger = await inspectLedger(paths.state, paths.ledgerDb, opts)
  const legacyLedger = ledger.legacy
  // 有旧账本时，这一项排在所有修复建议之前。
  if (legacyLedger.length > 0) checks.push(ledger.check)
  if (homeSource === 'FLOW_HOME' || homeSource === 'legacy-default') {
    checks.push({
      id: 'home.legacy',
      ok: false,
      severity: 'warning',
      message: `正在使用旧数据目录（${homeSource === 'FLOW_HOME' ? 'FLOW_HOME' : '~/flow-home'}）：${home}`,
      // 有旧账本时整体搬目录没有意义（新版不能接着用旧账本），只给换新目录的建议，见 `ledger` 项。
      hint:
        legacyLedger.length > 0
          ? '这个目录里有旧版本的账本，请换一个新的数据目录（见下方“任务账本”一项），不要整体搬到 ~/raindown-home'
          : '确认数据备份后手动迁移到 ~/raindown-home，并使用 RAINDOWN_HOME；不会自动移动或复制数据',
    })
  }

  const gitTool = await checkTool('git', ['--version'], env, run, find)
  const gitleaksTool = await checkTool('gitleaks', ['version'], env, run, find)
  checks.push(gitTool.check, gitleaksTool.check)
  const gitRun = (cwd: string, args: string[]) => run(gitTool.bin ?? 'git', args, { env, cwd })

  checks.push(
    existsSync(home)
      ? { id: 'home', ok: true, message: `raindown-home：${home}` }
      : { id: 'home', ok: false, message: `raindown-home 不存在：${home}`, hint: INIT_HINT },
  )

  const stateIsDir = (() => {
    try {
      return statSync(paths.state).isDirectory()
    } catch {
      return false
    }
  })()
  for (const sub of ['config', 'brain', 'raw', 'state'] as const) {
    const exists = existsSync(paths[sub])
    checks.push(
      exists && sub === 'state' && !stateIsDir
        ? { id: 'dir.state', ok: false, message: `${paths.state} 不是文件夹`, hint: INIT_HINT }
        : exists
          ? { id: `dir.${sub}`, ok: true, message: `${sub}/ 存在` }
          : { id: `dir.${sub}`, ok: false, message: `缺少 ${sub}/`, hint: INIT_HINT },
    )
  }

  checks.push(...deliverableChecks(home, opts.registeredSecrets ?? NO_REGISTERED_SECRETS, broken))
  checks.push(...(await principalChecks(home, opts, broken)))
  if (legacyLedger.length === 0) checks.push(ledger.check)

  const meaning = await (opts.meaningProblem ?? meaningProblem)()
  checks.push(
    meaning === null
      ? { id: 'search.meaning', ok: true, message: '检索能按词找，也能按意思找' }
      : {
          id: 'search.meaning',
          ok: false,
          severity: 'warning',
          message: `检索现在只按词找：${meaning.reason}`,
          hint: meaning.hint,
        },
  )

  for (const repo of GIT_REPOS) {
    const dir = paths[repo]
    if (!existsSync(dir)) continue
    if (!isRepoRoot(dir) || !gitTool.bin) {
      checks.push({
        id: `repo.${repo}`,
        ok: false,
        message: `${repo}/ 不是 git 仓库${gitTool.bin ? '' : '（无法检查：缺少 git）'}`,
        hint: gitTool.bin ? INIT_HINT : INSTALL_HINTS.git,
      })
      continue
    }
    const committed = (await gitRun(dir, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0
    checks.push(
      committed
        ? { id: `repo.${repo}`, ok: true, message: `${repo}/ 是 git 仓库` }
        : { id: `repo.${repo}`, ok: false, message: `${repo}/ 还没有任何提交`, hint: INIT_HINT },
    )
    const toml = existsSync(join(dir, '.gitleaks.toml'))
    checks.push(
      toml
        ? await checkGitleaksConfig(repo, dir, gitleaksTool, run, env)
        : {
            id: `gitleaks-config.${repo}`,
            ok: false,
            message: `缺少 ${repo}/.gitleaks.toml`,
            hint: INIT_HINT,
          },
    )
    checks.push(await checkHook(repo, dir, gitRun))
  }

  if (stateIsDir && gitTool.bin) {
    const r = await gitRun(paths.state, ['rev-parse', '--is-inside-work-tree'])
    const inGit = r.code === 0 && r.stdout.trim() === 'true'
    checks.push(
      inGit
        ? {
            id: 'state.untracked',
            ok: false,
            message: 'state/ 位于某个 git 仓库内，但它不应被纳入版本管理',
            hint: '把 raindown-home 移出任何 git 仓库，或删除包含 state/ 的仓库',
          }
        : { id: 'state.untracked', ok: true, message: 'state/ 不在 git 中' },
    )
  }

  for (const [name, p] of [
    ['AGENTS.md', paths.brainAgents],
    ['index.md', paths.brainIndex],
    ['log.md', paths.brainLog],
  ] as const) {
    if (!existsSync(paths.brain)) break
    checks.push(
      existsSync(p)
        ? { id: `brain.${name}`, ok: true, message: `brain/${name} 存在` }
        : { id: `brain.${name}`, ok: false, message: `缺少 brain/${name}`, hint: INIT_HINT },
    )
  }
  // 旧格式文件与旧提案（add-reviewed-knowledge D9）：只计数不读，也不改动；有就报一条警告。
  if (existsSync(paths.brain)) {
    const scan = await scanBrain(paths.brain)
    const legacyFiles = scan.ok ? scan.data.legacy.length : 0
    const legacyProposals = await countLegacyProposals(home)
    if (legacyFiles > 0 || legacyProposals > 0) {
      const agentsStale =
        existsSync(paths.brainAgents) && readFileSync(paths.brainAgents, 'utf8') !== brainAgentsMd()
      checks.push({
        id: 'brain.legacy',
        ok: false,
        severity: 'warning',
        message: `brain 里有 ${legacyFiles} 个旧格式文件、${legacyProposals} 份旧提案，Raindown 不读它们，也不会改动`,
        hint: `新格式见 brain/AGENTS.md，旧文件可按新目录手动挪，或删掉${
          agentsStale
            ? '；brain/AGENTS.md 与新格式的说明不一致，可以删掉后运行 raindown init 重新生成'
            : ''
        }`,
      })
    }
  }

  const roles = await loadRoles(home)
  if (!roles.ok) {
    checks.push({ id: 'roles.config', ok: false, message: roles.error.message })
  } else {
    for (const error of roles.data.errors) {
      checks.push({
        id: `roles.config.${error.file}.${error.field ?? ''}`,
        ok: false,
        message: `${error.file}：${issueText(error)}`,
        hint: '修正执行配置后重新运行 raindown doctor',
      })
    }
    for (const role of roles.data.roles) {
      const known = (KNOWN_EXECUTORS as readonly string[]).includes(role.executor)
      checks.push({
        id: `role.${role.name}.executor`,
        ok: known,
        message: `config/roles/${role.name}.yaml：executor ${role.executor}${known ? '' : ' 不存在'}`,
        ...(known ? {} : { hint: `将 executor 改为 ${KNOWN_EXECUTORS.join('、')} 之一` }),
      })
    }
    for (const role of roles.data.roles) {
      // 只对已知执行器提示；无法确定的沙箱设置在凭证隔离上按 none 处理（worker-credential-isolation 1.3）。
      if (!(KNOWN_EXECUTORS as readonly string[]).includes(role.executor)) continue
      const sandbox = roleSandboxInfo(role)
      if (sandbox.setting || !sandbox.reason || role.executor === 'fake') continue
      checks.push({
        id: `role.${role.name}.sandbox`,
        ok: false,
        severity: 'info',
        message: `config/roles/${role.name}.yaml：无法确定沙箱设置（${sandbox.reason}），凭证隔离按 none 处理`,
        hint: '需要凭证隔离时在 permissions.sandbox 中显式写出 danger-full-access、workspace-write 或 read-only；见 docs/executors.md「凭证隔离声明」',
      })
    }
    checks.push(...checkRoleKinds(roles.data.roles))
  }

  const policies = await loadPoliciesConfig(home)
  if (!policies.ok) {
    checks.push({ id: 'policies.config', ok: false, message: policies.error.message })
  } else {
    checks.push({
      id: 'policies.version',
      ok: true,
      message: `当前策略版本：${policyVersion(policies.data.rules)}`,
    })
    for (const issue of [...policies.data.errors, ...policies.data.warnings]) {
      const warning = policies.data.warnings.includes(issue)
      checks.push({
        id: `policies.config.${issue.rule_index}.${issue.field ?? ''}`,
        ok: false,
        severity: warning ? 'warning' : 'error',
        message: `${issue.file}：${issue.message}`,
        hint: warning
          ? '按提示将旧策略动作改为 Raindown 名称；兼容期间旧规则仍生效'
          : '打开这个文件改正这条规则，保存后重新运行 raindown doctor 确认',
      })
    }
  }

  checks.push(...(await checkWorkspaces(home, broken)))
  checks.push(...(await configFileChecks(home, broken)))
  checks.push(...broken.settle())

  const used = roles.ok ? await rolesInUse(home, roles.data.roles, opts) : []
  checks.push(...(await checkExecutors(used, env, opts, run, find)))

  for (const plist of checkDaemonPlists(opts.launchAgentsDir ?? launchAgentsDirectory())) {
    if (!plist.installed) continue
    checks.push({
      id: `daemon.${plist.label}`,
      ok: !plist.error && plist.bunExists && plist.cliExists,
      message:
        plist.error ??
        `${plist.label}：bun ${plist.bunExists ? '有效' : '失效'}（${plist.bunPath}），入口 ${plist.cliExists ? '有效' : '失效'}（${plist.cliPath}）`,
      hint: plist.error
        ? '先运行 raindown daemon uninstall，再运行 raindown daemon install 重新生成'
        : '重新运行 raindown daemon install 更新 plist 中的路径',
    })
    if (plist.label === NODE_DAEMON_LABEL && !plist.error && plist.envPath !== null) {
      checks.push(...nodeServicePathChecks(plist.envPath, used, find))
    }
  }

  for (const plist of checkDaemonPlists(
    opts.launchAgentsDir ?? launchAgentsDirectory(),
    LEGACY_DAEMON_LABELS,
  )) {
    if (!plist.installed) continue
    checks.push({
      id: `daemon.legacy.${plist.label}`,
      ok: false,
      severity: 'warning',
      message: `检测到旧 launchd 服务 ${plist.label}（${plist.plistPath}）`,
      hint: '确认旧服务已停止后运行 raindown daemon install，避免新旧服务同时运行',
    })
  }

  checks.push(
    ...(await isolationSwitchChecks(
      home,
      opts.platform ?? process.platform,
      opts.userHome,
      opts.resolveDarwinUserCacheDir,
    )),
  )
  // hub.yaml 或 node.yaml 写错时中枢、节点起不来，上面已经报了；先改好再看自检结果，不建议去启动它们。
  const nodeConfig = await loadNodeConfig(home)
  if (opts.isolationNodes && nodeConfig.ok && (await loadHubConfig(home)).ok) {
    const needed = new Set(
      used.filter((role) => roleIsolationOf(role) !== 'off').map((role) => role.executor),
    )
    // 主动打开了隔离开关的，每一项都照常报。
    const need = nodeConfig.data.isolation.enforce ? 'all' : needed
    checks.push(...(await isolationProbeChecks(opts.isolationNodes, Date.now(), need)))
  }

  // 有旧账本时，整份报告不再给"在这个目录里补写、搬走、删除"的建议，统一指向另选空文件夹。
  const inPlaceRepair = (c: DoctorCheck): boolean =>
    !c.ok &&
    c.id !== 'ledger' &&
    c.id !== 'home.legacy' &&
    c.hint !== undefined &&
    (c.hint === INIT_HINT ||
      c.id.startsWith('gitleaks-config.') ||
      c.id === 'state.untracked' ||
      c.id === 'deliverables.dir' ||
      c.id === 'brain.reserved-names')
  const adjusted =
    legacyLedger.length > 0
      ? checks.map((c) => (inPlaceRepair(c) ? { ...c, hint: OTHER_DIR_HINT } : c))
      : checks
  const normalized: DoctorCheck[] = adjusted.map((c) => ({
    ...c,
    severity: c.severity ?? (c.ok ? 'info' : 'error'),
  }))
  const report: DoctorReport = {
    home,
    homeSource,
    ok: normalized.every((c) => c.ok || c.severity !== 'error'),
    checks: normalized,
  }
  // 有旧账本时整次体检以 ledger_incompatible 结束（与中枢启动同一个错误码，add-role-claims D20）。
  if (legacyLedger.length > 0) {
    return fail('failure', LEDGER_INCOMPATIBLE, formatDoctorReport(report), report)
  }
  if (!report.ok) return fail('failure', 'doctor_failed', formatDoctorReport(report), report)
  return ok(report)
}

/**
 * 本机节点的外层 seatbelt 开关（`config/node.yaml` 的 `isolation.enforce`，审查第一轮 L3）：
 * 打开但不在 macOS 上时明确提示“未施加”。node.yaml 写错时节点起不来，这里报出文件、字段和怎么改。
 * 写白名单的追加目录 `isolation.extra_write`（tasks 4.6）不为空时逐条显示，并按受保护的 raindown-home 与持久化位置预先检查
 * （完整检查在每次启动 harness 前计算隔离清单时进行，不合法时任务以 `isolation_extra_write_invalid` 失败）。
 */
export async function isolationSwitchChecks(
  home: string,
  platform: NodeJS.Platform,
  userHome: string = homedir(),
  /** `DARWIN_USER_CACHE_DIR` 的解析（4.5：放行 mds）；缺省运行 `getconf`，测试注入。 */
  resolveCacheDir: () => Promise<DarwinUserCacheDirResolution> = () => resolveDarwinUserCacheDir(),
): Promise<DoctorCheck[]> {
  const config = await loadNodeConfig(home)
  if (!config.ok) {
    return [
      {
        id: 'config.node.yaml',
        ok: false,
        severity: 'error',
        message: config.error.message,
        hint: '按上面的说明改好 config/node.yaml；改好之前节点起不来，托管任务不会执行',
      },
    ]
  }
  const checks: DoctorCheck[] = []
  const extra = config.data.isolation.extra_write
  if (extra.length > 0) {
    const workspaces = await loadWorkspaces(home)
    const checked = await normalizeExtraWrite(extra, {
      userHome,
      protectedPaths: [home],
      registeredRepos: workspaces.ok ? workspaces.data.workspaces.flatMap((w) => w.repos) : [],
      pathEnv: process.env.PATH,
    })
    checks.push(
      checked.ok
        ? {
            id: 'isolation.extra_write',
            ok: true,
            message: `外层 seatbelt 写白名单追加目录（config/node.yaml 的 isolation.extra_write）：${extra.join('、')}`,
          }
        : {
            id: 'isolation.extra_write',
            ok: false,
            severity: 'warning',
            message: `config/node.yaml 的 isolation.extra_write 中的 ${checked.path} 不能放行：${checked.reason}；施加外层 seatbelt 时任务会以 isolation_extra_write_invalid 失败`,
            hint: '只追加工具的缓存或数据子目录，不要追加用户主目录、shell 启动文件、~/.ssh、~/.gitconfig、raindown-home 等位置或它们的祖先',
          },
    )
  }
  if (!config.data.isolation.enforce) return checks
  if (platform !== 'darwin')
    return [
      {
        id: 'isolation.enforce',
        ok: false,
        severity: 'warning',
        message: `config/node.yaml 的 isolation.enforce 已打开，但本机平台（${platform}）不支持外层 seatbelt，未施加任何隔离`,
        hint: '外层 seatbelt 只支持 macOS；Linux 的施加层尚未实现。不需要时把 isolation.enforce 改回 false',
      },
      ...checks,
    ]
  const cacheDir = await resolveCacheDir()
  return [
    {
      id: 'isolation.enforce',
      ok: true,
      message:
        'config/node.yaml 的 isolation.enforce 已打开：施加层为 seatbelt 的执行配置以 sandbox-exec 启动，写入为白名单（是否生效以隔离自检为准）',
    },
    cacheDir.ok
      ? {
          id: 'isolation.mds',
          ok: true,
          message: `外层 seatbelt 放行 macOS Security 缓存 ${mdsDirOf(cacheDir.dir)}（harness 结束后节点校验并重置）`,
        }
      : {
          id: 'isolation.mds',
          ok: false,
          severity: 'warning',
          message: `无法解析 DARWIN_USER_CACHE_DIR，外层 seatbelt 不放行 mds：${cacheDir.reason}`,
          hint: '不放行时 Codex 在沙箱内校验登录会失败（account/read failed during TUI bootstrap）；确认 getconf DARWIN_USER_CACHE_DIR 输出 /var/folders/ 下的路径后重启节点',
        },
    ...checks,
  ]
}

const ISOLATION_UNUSED = '隔离自检：只有托管任务才用到，现在没有在用的执行配置需要它，不用管'

/**
 * 各节点每个执行器 × 沙箱设置的隔离状态（worker-credential-isolation 3.2）：声明的施加层、是否已施加、最近探针时间、
 * 失败项（只列项名与路径，不含内容）、跳过项与未验证项及原因。
 * - 探针不通过：warning（开关 isolation.enforce 关闭时适配器尚未施加隔离，探针预期不通过；不影响退出码）；
 * - 没有在用的执行配置需要的那些，不管结果如何，合成一条说明；
 * - 未探测、施加层为 none、通过：info；
 * - 中枢不可用或读取失败：info，说明无法汇总；本来就没有执行配置需要隔离的，只留上面那条说明。
 */
export async function isolationProbeChecks(
  loadNodes: () => Promise<Result<{ nodes: NodeView[] }>>,
  now: number = Date.now(),
  needed: ReadonlySet<string> | 'all' = 'all',
): Promise<DoctorCheck[]> {
  let loaded: Result<{ nodes: NodeView[] }>
  try {
    loaded = await loadNodes()
  } catch (err) {
    loaded = fail('retryable', 'hub_unavailable', (err as Error).message)
  }
  const unused = (message: string): DoctorCheck => ({
    id: 'isolation.unused',
    ok: false,
    severity: 'info',
    message,
  })
  const none = needed !== 'all' && needed.size === 0
  // 中枢不认凭据多半是数据目录不对，和用没用到隔离无关，照常说。
  if (none && (loaded.ok || loaded.error.code !== 'unauthorized')) return [unused(ISOLATION_UNUSED)]
  if (!loaded.ok)
    return [
      {
        id: 'isolation.probe',
        ok: false,
        severity: 'info',
        message: `无法从中枢读取节点的隔离自检结果（${loaded.error.code}）`,
        hint:
          loaded.error.code === 'unauthorized'
            ? WRONG_HOME_HINT
            : '启动中枢与节点后重新运行 raindown doctor；也可用 raindown node list 查看',
      },
    ]
  if (loaded.data.nodes.length === 0)
    return [{ id: 'isolation.probe', ok: true, message: '隔离自检：没有已注册的节点' }]
  const checks: DoctorCheck[] = []
  let skipped = 0
  for (const node of loaded.data.nodes) {
    for (const row of isolationStatusRows(node, now)) {
      if (needed !== 'all' && !needed.has(row.executor)) {
        skipped++
        continue
      }
      const [head, ...rest] = describeIsolationStatus(row, '       ')
      const message = [`隔离 ${node.node_id} ${head ?? ''}`, ...rest].join('\n')
      const id = `isolation.${node.node_id}.${row.executor}${row.setting === '—' ? '' : `.${row.setting}`}${row.network ? '.network' : ''}`
      if (row.probe === 'failed')
        checks.push({
          id,
          ok: false,
          severity: 'warning',
          message,
          // 失败的探针不会让 enforced 为 true；按探针实际运行的施加层区分“已施加但失效”与“尚未施加”。
          hint:
            row.run && row.run.applied_layer !== 'none'
              ? row.run.error?.code === 'native_codex_unsupported'
                ? 'Codex 版本过低或无法确认版本，不支持 permissions profile 与 codex sandbox -P（native 施加层需要 codex-cli 0.167.0 及以上）：升级 Codex 后等待下次自检'
                : row.run.items.some((i) => i.item === 'connect.orca_port' && i.actual === 'error')
                  ? '已施加隔离，但 Orca 本机端口未解析（无法证明 Orca 控制端口被拒绝），不能算已施加：确认 Orca 正在运行后等待下次自检'
                  : row.run.applied_layer === 'native' &&
                      row.run.items.some(
                        (i) => i.item.startsWith('connect.orca_port') && i.actual === 'allow',
                      )
                    ? '执行配置打开了 sandbox_workspace_write.network_access：native（Codex permissions profile）挡不住本机 TCP，Orca 端口可达，按未施加处理；关闭该执行配置的网络或改用 danger-full-access（外层 seatbelt）'
                    : row.run.applied_layer === 'native'
                      ? '已施加 native（Codex permissions profile）但探针不通过，隔离可能失效：检查失败项、Codex 版本与 docs/executors.md「native」'
                      : '已施加隔离但探针不通过，隔离可能失效：检查失败项、macOS 更新与 seatbelt 配置'
              : '适配器尚未施加隔离（config/node.yaml 的 isolation.enforce 为 false、不在 macOS 上或该施加层尚未实现），探针如实报告受保护项可访问',
        })
      else if (row.probe === 'untested')
        checks.push({
          id,
          ok: false,
          severity: 'info',
          message,
          hint: '节点尚未上报探针结果（旧节点或刚启动）；升级并重启节点后会在启动时运行',
        })
      else checks.push({ id, ok: true, message })
    }
  }
  if (skipped > 0)
    checks.push(
      unused(
        checks.length === 0
          ? ISOLATION_UNUSED
          : `隔离自检：另有 ${skipped} 项，现在没有在用的执行配置需要，不用管`,
      ),
    )
  return checks
}

/**
 * 其余配置文件（`hub.yaml`、`inbox.yaml`、`channels.yaml`、`sources/`）写错时报出文件、字段和怎么改；写对了不占行。
 * `node.yaml` 在 `isolationSwitchChecks` 里报；策略、执行配置、角色、项目、交付约定各有自己的检查。
 */
async function configFileChecks(home: string, broken: BrokenRefs): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []
  const failure = (id: string, message: string, hint: string): DoctorCheck => ({
    id: `config.${id}`,
    ok: false,
    severity: 'error',
    message,
    hint,
  })
  const report = (id: string, message: string, hint: string) =>
    checks.push(failure(id, message, hint))
  const hub = await loadHubConfig(home)
  if (!hub.ok) {
    report(
      'hub.yaml',
      hub.error.message,
      '按上面的说明改好 config/hub.yaml；改好之前中枢起不来，其他命令也连不上中枢',
    )
  }
  const inbox = await loadInboxConfig(home)
  if (!inbox.ok) {
    report(
      'inbox.yaml',
      inbox.error.message,
      '按上面的说明改好 config/inbox.yaml；改好之前里面的收件箱设置都不生效',
    )
  } else {
    inbox.data.errors.forEach((issue, i) => {
      report(
        `inbox.yaml.${issue.field ?? i}`,
        `${issue.file}：${issueText(issue)}`,
        '按上面的说明改好 config/inbox.yaml；改好之前这一条不生效，其他设置照常',
      )
    })
  }
  const channels = await loadChannelsConfig(home)
  if (!channels.ok) {
    report(
      'channels.yaml',
      channels.error.message,
      '按上面的说明改好 config/channels.yaml，再重启中枢；改好之前收不到 Telegram 消息',
    )
  }
  const sources = await listSources(home)
  if (sources.dir.state === 'unsafe') {
    report(
      'sources',
      `数据源目录不能用：${sources.dir.reason}`,
      '数据源目录必须是数据目录 config/ 下的普通文件夹；把它改回普通文件夹后再检查',
    )
  }
  for (const entry of sources.entries) {
    if (entry.ok) continue
    const file = `config/sources/${entry.file}`
    const check = failure(
      `sources.${entry.file}`,
      `数据源 ${file} 有问题：${problemsText(entry.problems)}`,
      `按上面的说明改好 ${file}；改好之前这个数据源不收数据，也不探测`,
    )
    if (entry.blocked_by) broken.blocked(entry.blocked_by, `数据源 ${entry.id}`, check)
    else checks.push(broken.root(file, check))
  }
  for (const [name, what] of [
    [
      'secrets.sops.yaml',
      '密钥库 config/secrets.sops.yaml 写坏了%，存着的密钥读不出来，也存不进新的',
    ],
    ['.sops.yaml', '密钥的加密规则 config/.sops.yaml 写坏了%，存着的密钥读不出来，也存不进新的'],
  ] as const) {
    const at = brokenYamlAt(join(raindownPaths(home).config, name))
    if (at === null) continue
    report(
      name.replace(/^\./, ''),
      what.replace('%', at),
      `改好之前密钥用不了，叫醒 bot 时带的鉴权、Telegram 推送都会受影响。在数据目录的 config/ 里运行 git checkout -- ${name}，恢复成上次保存的样子`,
    )
  }
  return checks
}

/**
 * 密钥相关的 YAML 能不能解析：好的、没有这个文件的为 null，坏的给出位置。只解析、不解密，说明里不带文件内容。
 */
function brokenYamlAt(path: string): string | null {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : '（文件读不了）'
  }
  const lines = new LineCounter()
  const doc = parseDocument(text, { prettyErrors: false, lineCounter: lines })
  const error = doc.errors[0]
  if (error) return `（第 ${lines.linePos(error.pos[0]).line} 行附近）`
  return isMap(doc.contents) ? null : '（里面不是一组设置）'
}

/** github 设置的一行摘要（harness-neutral 8.2：doctor 显示）。 */
export function describeGithubConfig(c: GithubConfig): string {
  const users =
    c.allowed_users === undefined
      ? '缺省为 PR 所属登记仓库 origin 的 owner（仅个人账号；组织或解析不出时为空名单，没有人的评论算请求）'
      : c.allowed_users.length
        ? c.allowed_users.join('、')
        : '空（没有人的评论算请求）'
  return [
    c.watch
      ? '轮询有订阅的 PR（CI、审查与评论直通给订阅的任务）'
      : '不轮询 PR（github.watch: false）',
    `允许名单：${users}；名单外用户与机器人的内容只作为不可信上下文送达运行中的任务`,
    c.worker_identity
      ? `worker 身份：${c.worker_identity}（它发的内容标为 agent，永不算请求）。当前版本该设置不生效：worker 仍以本机 gh 登录发评论；需等 bot 凭证注入`
      : 'worker 身份：未配置',
  ].join('；')
}

/** 项目文件的问题与每个项目的 GitHub 设置。 */
async function checkWorkspaces(home: string, broken: BrokenRefs): Promise<DoctorCheck[]> {
  const loaded = await loadWorkspaces(home)
  if (!loaded.ok) return [{ id: 'workspaces.config', ok: false, message: loaded.error.message }]
  const checks: DoctorCheck[] = loaded.data.issues.map((issue) =>
    broken.root(issue.file, {
      id: `workspaces.config.${issue.file}.${issue.field ?? ''}`,
      ok: false,
      message: `${issue.file}：${issueText(issue)}`,
      hint: '按上面的说明改好这个项目文件，再运行 raindown doctor；改好之前这个项目不能用',
    }),
  )
  for (const ws of loaded.data.workspaces) {
    if (ws.file === null) continue
    if (ws.github.watch || ws.github.allowed_users !== undefined) {
      checks.push({
        id: `workspace.${ws.id}.github`,
        ok: true,
        severity: 'info',
        message: `${ws.ref} github：${describeGithubConfig(ws.github)}`,
      })
    }
    if (ws.github.watch) {
      checks.push({
        id: `workspace.${ws.id}.github_shared_identity`,
        ok: false,
        severity: 'warning',
        message: `${ws.ref} 共享 GitHub 身份：worker 以本机 gh 登录发评论，与允许名单中的你无法区分；当前版本所有 PR 评论一律只作上下文，不恢复已结束的任务，也不进收件箱`,
        hint: '需等后续版本把独立 bot 账号或 App 的凭证注入 worker 后才能解除；github.worker_identity 在当前版本不生效',
      })
    }
    if (ws.github.watch && ws.github.allowed_users === undefined) {
      checks.push({
        id: `workspace.${ws.id}.github_default_users`,
        ok: true,
        severity: 'info',
        message: `${ws.ref} 允许名单取 PR 所属仓库的 owner；owner 是组织时默认名单为空，请在 github.allowed_users 中显式列出`,
      })
    }
    if (ws.github.watch && ws.repos.length === 0) {
      checks.push({
        id: `workspace.${ws.id}.github_repo`,
        ok: false,
        severity: 'warning',
        message: `${ws.ref} 打开了 github.watch 但没有登记仓库：中枢无法确认 PR 所在仓库，不会轮询`,
        hint: `在 config/workspaces/${ws.id}.yaml 的 repos 中登记仓库，或设置 github.watch: false`,
      })
    }
  }
  return checks
}

/** claude-sdk 角色推断为 read 所需的权限片段（design D9），放在 permissions 下。 */
export const CLAUDE_READ_ONLY_SNIPPET = [
  'permissions:',
  '  setting_sources: []',
  '  disallowedTools:',
  ...CLAUDE_READ_REQUIRED_DISALLOWED.map((t) => `    - ${t}`),
].join('\n')

const codexExecReadHint = `permissions 中写 sandbox: read-only（或不写，缺省即只读）；config 只允许 ${CODEX_EXEC_READ_SAFE_CONFIG_KEYS.join('、')}，其他键（如 notify、mcp_servers.*）一律删除；permissions 不要有 ${CODEX_EXEC_KNOWN_PERMISSION_KEYS.join('、')} 以外的键`

const claudeReadHint = `不设 writable_paths、permissions 只含 ${CLAUDE_SDK_KNOWN_PERMISSION_KEYS.join('、')}、不允许写工具与 Bash 规则，并确保 permissions 包含（已有列表时合并）：\n${CLAUDE_READ_ONLY_SNIPPET}`

/** 执行配置的有效类别（design D9）。 */
function checkRoleKinds(roles: Role[]): DoctorCheck[] {
  const checks: DoctorCheck[] = []
  for (const role of roles) {
    const inferred = inferRoleKind(role)
    const effective = effectiveRoleKind(role)
    const file = `config/roles/${role.name}.yaml`
    const loosened = role.kind !== undefined && role.kind !== effective
    checks.push({
      id: `role.${role.name}.kind`,
      ok: !loosened,
      severity: loosened ? 'warning' : 'info',
      message: loosened
        ? `${file}：声明 kind: ${role.kind} 比按配置推断的 ${inferred} 宽松，声明只能收紧，有效类别为 ${effective}`
        : `${file}：有效类别 ${effective}（推断 ${inferred}${role.kind ? `，声明 ${role.kind}` : ''}）`,
      ...(loosened
        ? {
            hint:
              role.executor === 'claude-sdk' && role.kind === 'read'
                ? claudeReadHint
                : role.executor === 'codex-exec' && role.kind === 'read'
                  ? codexExecReadHint
                  : `删除 kind 或改为 ${effective}；要降低类别，请收紧执行器权限配置`,
          }
        : {}),
    })
  }
  return checks
}

const REPO_CONTENT: Readonly<Record<(typeof GIT_REPOS)[number], string>> = {
  config: '设置',
  brain: '知识',
  raw: '原始资料',
}

/**
 * `.gitleaks.toml` 能不能用：让 gitleaks 自己读一遍（只扫这份配置本身，扫到什么都不算失败，输出不进报告）。
 * 读不了时密钥检查跑不起来，写入和提交一律被拒绝，不是"没检查就放行"。
 */
async function checkGitleaksConfig(
  repo: (typeof GIT_REPOS)[number],
  dir: string,
  tool: { check: DoctorCheck; bin: string | null },
  run: typeof execCommand,
  env: Env,
): Promise<DoctorCheck> {
  const id = `gitleaks-config.${repo}`
  const file = `${repo}/.gitleaks.toml`
  if (!tool.bin || !tool.check.ok) return { id, ok: true, message: `${file} 存在` }
  const args = ['dir', '--redact', '--no-banner', '--exit-code', '0', '-l', 'fatal']
  const r = await run(tool.bin, [...args, '-c', '.gitleaks.toml', '.gitleaks.toml'], {
    env,
    cwd: dir,
  })
  if (r.code === 0) return { id, ok: true, message: `${file} 可以用` }
  return {
    id,
    ok: false,
    message: `${file} 写坏了，提交前的密钥检查跑不起来：改好之前，新的${REPO_CONTENT[repo]}都存不进 ${repo}/`,
    hint: `改好 ${file}；你没有自己加过内容的话，把它删掉再运行 raindown init，会重新写一份`,
  }
}

async function checkHook(
  repo: string,
  dir: string,
  gitRun: (cwd: string, args: string[]) => ReturnType<typeof execCommand>,
): Promise<DoctorCheck> {
  const id = `hook.${repo}`
  const r = await gitRun(dir, ['rev-parse', '--git-path', 'hooks/pre-commit'])
  const path = r.stdout.trim()
  const p =
    r.code === 0
      ? path.startsWith('/')
        ? path
        : join(dir, path)
      : join(dir, '.git', 'hooks', 'pre-commit')
  if (!existsSync(p)) {
    return {
      id,
      ok: false,
      message: `${repo}/ 没有安装提交前密钥扫描钩子（${p}）`,
      hint: INIT_HINT,
    }
  }
  try {
    accessSync(p, constants.X_OK)
  } catch {
    return {
      id,
      ok: false,
      message: `${repo}/ 的提交前钩子不可执行（${p}）`,
      hint: `chmod +x ${p}`,
    }
  }
  const content = readFileSync(p, 'utf8')
  if (!content.includes('gitleaks')) {
    return {
      id,
      ok: false,
      message: `${repo}/ 的提交前钩子没有调用 gitleaks（${p}）`,
      hint: '在钩子中加入：gitleaks git --pre-commit --staged --redact --verbose .',
    }
  }
  return { id, ok: true, message: `${repo}/ 已安装提交前密钥扫描钩子` }
}

export function formatDoctorReport(r: DoctorReport): string {
  const sources: Record<RaindownHomeSource, string> = {
    RAINDOWN_HOME: 'RAINDOWN_HOME',
    FLOW_HOME: 'FLOW_HOME',
    default: '~/raindown-home（默认）',
    'legacy-default': '~/flow-home（旧默认）',
  }
  const lines = [`raindown-home：${r.home}（来源：${sources[r.homeSource]}）`]
  for (const c of r.checks) {
    const tag = c.ok
      ? '[ok]  '
      : c.severity === 'warning'
        ? '[warn]'
        : c.severity === 'info'
          ? '[info]'
          : '[fail]'
    lines.push(`${tag} ${c.message}`)
    // 多行提示（例如可复制的 yaml 片段）的后续行与首行对齐。
    // 提示类的不是出错，不叫"修复"。
    const label = c.severity === 'info' ? '说明' : '修复'
    if (!c.ok && c.hint) lines.push(`       ${label}：${c.hint.split('\n').join('\n         ')}`)
  }
  const errors = r.checks.filter((c) => !c.ok && (c.severity ?? 'error') === 'error').length
  const warnings = r.checks.filter((c) => !c.ok && c.severity === 'warning').length
  lines.push(
    `${r.ok ? '全部检查通过' : `${errors} 项未通过`}${warnings ? `（${warnings} 项警告）` : ''}`,
  )
  return lines.join('\n')
}
