import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { isMap, LineCounter, parseDocument } from 'yaml'
import { rulesConfigProblems } from './automation/config.ts'
import { loadChannelsConfig } from './channels/config.ts'
import { loadHubConfig } from './daemon/config.ts'
import { checkDaemonPlists, LEGACY_DAEMON_LABELS, launchAgentsDirectory } from './daemon/plist.ts'
import { listDeliverables } from './deliverables/load.ts'
import { NO_REGISTERED_SECRETS, type RegisteredSecrets } from './deliverables/secrets.ts'
import { countLegacyProposals, scanBrain } from './entries.ts'
import type { execCommand } from './git.ts'
import { isRepoRoot } from './git.ts'
import { type Env, GIT_REPOS, type RaindownHomeSource, raindownPaths } from './home.ts'
import { loadInboxConfig } from './inbox/config.ts'
import { findLegacyLedgerFiles, LEDGER_INCOMPATIBLE } from './ledger/compat.ts'
import type { HubStatusData, WakeSecretsStatusData } from './ledger/protocol.ts'
import { redactSecrets } from './ledger/redact.ts'
import { listPrincipals, readPrincipalSync, workspaceRefsSync } from './principals/load.ts'
import {
  WAKE_SECRETS_OK_TEXT,
  wakeSecretMessage,
  wakeSecretRefs,
  wakeSecretRules,
} from './principals/wake.ts'
import { fail, ok, type Result } from './result.ts'
import { type MeaningProblem, meaningProblem } from './search/meaning.ts'
import { listSources } from './sources/load.ts'
import { brainAgentsMd } from './templates.ts'
import { issueText, problemsText } from './validation-issue.ts'
import { loadWorkspaces } from './workspaces.ts'

/** gitleaks 需 staged/stdin。 */
export const MIN_VERSIONS = {
  git: '2.28.0',
  gitleaks: '8.19.0',
} as const

const INIT_HINT = '运行 raindown init 补齐（已有文件不会被覆盖）'

export const INSTALL_HINTS = {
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
  /** 按意思找用的小模型能不能用；缺省真的加载一次，测试注入。 */
  meaningProblem?: () => Promise<MeaningProblem | null>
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
): Promise<{ check: DoctorCheck; bin: string | null }> {
  const id = `tool.${name}`
  const bin = find(name, env)
  if (!bin) {
    return {
      bin,
      check: {
        id,
        ok: false,
        severity: 'error',
        message: `未找到 ${name}`,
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
        severity: 'error',
        message: `${name}${r.code !== 0 ? ' 版本命令失败' : !version ? ' 版本无法解析' : ` 版本 ${version} 低于最低要求 ${min}`}`,
        hint: INSTALL_HINTS[name],
      },
    }
  }
  return { bin, check: { id, ok: true, message: `${name} ${version}（${bin}）` } }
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
      message: `角色 config/principals/${e.file} 的通知方式：${wakeSecretMessage(rules)}`,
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
          ? '通知用的密钥：未知：中枢没有运行'
          : `通知用的密钥：未知：读不到中枢状态（${status.error.code}）`,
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
      message: '通知用的密钥：未知：只有你本人能查看这一项',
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
        message: `通知用的密钥：密钥库未初始化，角色引用的 ${missing} 取不到，这些角色的通知不会发出`,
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
      message: `通知用的密钥：${failure}找不到密钥库文件。如有已加载的值，重启后将取不到。请检查并恢复密钥库${missing ? `；当前取不到的有 ${missing}` : ''}`,
      hint: `把 config/secrets.sops.yaml 恢复回来；${reload}`,
    }
  }
  if (wake.last_load === 'failed') {
    // 不断言曾经成功过：首次就失败时内存里没有任何值，取不到的都列在后面。
    return {
      id,
      ok: false,
      severity: 'warning',
      message: `通知用的密钥：上次解密失败。之前成功加载过的值仍可用${missing ? `；当前取不到的有 ${missing}` : ''}`,
      hint: `检查 sops 与 age 私钥是否可用、密钥库文件是否完整；${reload}`,
    }
  }
  if (wake.missing.length > 0) {
    return {
      id,
      ok: false,
      severity: 'warning',
      message: `通知用的密钥：缺少 ${missing}，这些角色的通知不会发出`,
      hint: `用 raindown secrets set <路径> 写入；${reload}`,
    }
  }
  return { id, ok: true, message: `通知用的密钥：${WAKE_SECRETS_OK_TEXT}` }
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

  checks.push(...(await checkWorkspaces(home, broken)))
  checks.push(...(await configFileChecks(home, broken)))
  checks.push(...broken.settle())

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
      message: `检测到已经不用的常驻服务 ${plist.label}（${plist.plistPath}）`,
      hint: '运行 raindown daemon install，会停掉并移除它',
    })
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
 * 其余配置文件（`hub.yaml`、`inbox.yaml`、`channels.yaml`、`sources/`）写错时报出文件、字段和怎么改；写对了不占行。
 * 角色、项目、交付约定各有自己的检查。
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
      `改好之前密钥用不了，通知 bot 时带的鉴权、Telegram 推送都会受影响。在数据目录的 config/ 里运行 git checkout -- ${name}，恢复成上次保存的样子`,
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

/** 项目文件的问题。 */
async function checkWorkspaces(home: string, broken: BrokenRefs): Promise<DoctorCheck[]> {
  const loaded = await loadWorkspaces(home)
  if (!loaded.ok) return [{ id: 'workspaces.config', ok: false, message: loaded.error.message }]
  return loaded.data.issues.map((issue) =>
    broken.root(issue.file, {
      id: `workspaces.config.${issue.file}.${issue.field ?? ''}`,
      ok: false,
      message: `${issue.file}：${issueText(issue)}`,
      hint: '按上面的说明改好这个项目文件，再运行 raindown doctor；改好之前这个项目不能用',
    }),
  )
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
