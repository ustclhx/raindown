import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execCommand } from '../git.ts'
import { fail, ok, type Result } from '../result.ts'
import { GITLEAKS_TOML } from '../templates.ts'

/**
 * 写入前的密钥扫描（design D7、secret-hygiene）：把待写内容经 stdin 交给
 * `gitleaks stdin --redact`，以 JSON 报告读取结果。返回值与错误信息都只含规则 ID 与位置，
 * 绝不包含密钥原文（gitleaks 的 Match/Secret 字段即使已脱敏也一律丢弃）。
 * gitleaks 缺失或运行失败时返回错误，绝不静默放行。
 */

export interface SecretFinding {
  /** gitleaks 规则 ID，例如 `stripe-access-token`。 */
  ruleId: string
  /** 规则说明（来自 gitleaks，不含密钥内容）。 */
  description: string
  /** 所在行（从 1 开始，相对被扫描的文本）。 */
  line: number
  /** 所在列（从 1 开始）。 */
  column: number
}

export interface ScanOptions {
  /** gitleaks 配置文件；不存在或省略时使用 Raindown 的默认配置（放行 `secret://` 引用）。 */
  configPath?: string
  /** gitleaks 可执行文件，默认 `gitleaks`；测试中可指向不存在的路径。 */
  gitleaksBin?: string
}

interface GitleaksReportItem {
  RuleID?: unknown
  Description?: unknown
  StartLine?: unknown
  StartColumn?: unknown
  File?: unknown
}

const ESC = String.fromCharCode(27)
const stripAnsi = (s: string) =>
  s
    .split(ESC)
    .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*m/, '')))
    .join('')

/** 起一次 gitleaks，取回 JSON 报告；缺失、退出码不对或报告读不出时返回错误。 */
async function runGitleaks(
  command: string[],
  opts: ScanOptions,
  exec: { input?: string; cwd?: string },
): Promise<Result<GitleaksReportItem[]>> {
  const bin = opts.gitleaksBin ?? 'gitleaks'
  const args = [...command, '--redact', '--no-banner', '--no-color', '-l', 'error']
  args.push('--report-format', 'json', '--report-path', '-')
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.GITLEAKS_CONFIG
  if (opts.configPath && existsSync(opts.configPath)) {
    args.push('-c', opts.configPath)
    delete env.GITLEAKS_CONFIG_TOML
  } else {
    env.GITLEAKS_CONFIG_TOML = GITLEAKS_TOML
  }
  const r = await execCommand(bin, args, { ...exec, env })
  if (r.code === 127) {
    return fail(
      'failure',
      'gitleaks_missing',
      `未找到 gitleaks（${bin}），无法做写入前的密钥扫描，写入已拒绝。安装：brew install gitleaks`,
    )
  }
  let report: unknown
  try {
    report = JSON.parse(r.stdout)
  } catch {
    report = undefined
  }
  if (!Array.isArray(report) || (r.code !== 0 && r.code !== 1)) {
    // stderr 只含 gitleaks 自身的日志（例如配置错误），--redact 下不会回显扫描内容。
    const detail = stripAnsi(r.stderr).trim().split('\n').slice(-3).join(' ')
    return fail(
      'failure',
      'secret_scan_failed',
      `密钥扫描失败（gitleaks 退出码 ${r.code}），写入已拒绝${detail ? `：${detail}` : ''}`,
    )
  }
  return ok(report as GitleaksReportItem[])
}

/** 扫描一段文本，返回疑似密钥的位置与规则（可能为空数组）。 */
export async function scanForSecrets(
  text: string,
  opts: ScanOptions = {},
): Promise<Result<{ findings: SecretFinding[] }>> {
  const report = await runGitleaks(['stdin'], opts, { input: text })
  if (!report.ok) return report
  const findings = report.data.map((item) => ({
    ruleId: typeof item.RuleID === 'string' ? item.RuleID : 'unknown',
    description: typeof item.Description === 'string' ? item.Description : '',
    line: typeof item.StartLine === 'number' ? item.StartLine : 0,
    column: typeof item.StartColumn === 'number' ? item.StartColumn : 0,
  }))
  findings.sort((a, b) => a.line - b.line || a.column - b.column)
  return ok({ findings })
}

/** 要单独扫描的一份内容；`name` 是文件名，有些规则只看特定名字的文件。 */
export interface ScanItem {
  content: Uint8Array | string
  name?: string
}

/** 同时写多少个临时文件。 */
const WRITE_BATCH = 64

/**
 * 一次 gitleaks 扫完许多份内容，每份各是一个文件，互不拼接：返回"第几份 → 命中的规则名"（add-bot-archive D4）。
 * 内容先写进 `parent` 下只有本人能进的临时目录，扫完删掉。
 *
 * gitleaks 会按路径跳过一些文件（图片、锁文件、`node_modules`），也会按开头几个字节把文本当成二进制跳过，
 * 所以每份都以编号为名、前面加一个空行扫一遍；给了 `name` 的再按原名扫一遍，让只看特定文件名的规则也生效。
 * 有一条命中归不到某一份上，整次算失败。报错不带 gitleaks 的输出。
 */
export async function scanEachForSecrets(
  parent: string,
  items: readonly ScanItem[],
  opts: ScanOptions = {},
): Promise<Result<Map<number, string[]>>> {
  if (items.length === 0) return ok(new Map())
  const failed = fail('failure', 'secret_scan_failed', '密钥扫描没有成功')
  let dir: string | undefined
  try {
    await mkdir(parent, { recursive: true })
    dir = await mkdtemp(join(parent, 'scan-'))
    const base = dir
    await mkdir(join(base, 'c'))
    for (let i = 0; i < items.length; i += WRITE_BATCH) {
      await Promise.all(
        items.slice(i, i + WRITE_BATCH).map(async ({ content, name }, j) => {
          const n = String(i + j)
          const bytes = typeof content === 'string' ? Buffer.from(content) : content
          await writeFile(join(base, 'c', n), Buffer.concat([Buffer.from('\n'), bytes]))
          if (name === undefined) return
          await mkdir(join(base, 'p', n), { recursive: true })
          await writeFile(join(base, 'p', n, name), bytes)
        }),
      )
    }
    const report = await runGitleaks(['dir', '.'], opts, { cwd: base })
    if (!report.ok)
      return report.error.code === 'gitleaks_missing'
        ? fail('failure', 'gitleaks_missing', '没有装 gitleaks，无法扫描密钥')
        : failed
    const hits = new Map<number, Set<string>>()
    for (const item of report.data) {
      const at = /^(?:\.\/)?(?:c\/(\d+)|p\/(\d+)\/.+)$/s.exec(String(item.File))
      const n = at === null ? Number.NaN : Number(at[1] ?? at[2])
      if (!(n < items.length)) return failed
      const rule = String(item.RuleID)
      const rules = hits.get(n) ?? new Set<string>()
      hits.set(n, rules.add(/^[\w.-]{1,80}$/.test(rule) ? rule : 'unknown'))
    }
    return ok(new Map([...hits].map(([n, rules]) => [n, [...rules].sort()])))
  } catch {
    return failed
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
}
