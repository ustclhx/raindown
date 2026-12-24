import {
  fail,
  ok,
  PR_URL_RE,
  parseRemoteUrl,
  type RepoRef,
  type Result,
  redactThenClip,
  sameRepo,
} from '@raindown/core'

import { z } from 'zod'
import { type CommandOutput, type CommandRunner, execRunner } from './codex-orca/orca.ts'

/** 仓库标识与 remote 解析移到 core（中枢也要用），这里转出以保持原有导入路径。 */
export { parseRemoteUrl, type RepoRef, sameRepo }

/**
 * PR 审查准备与独立 clone 用到的 GitHub 与 git 辅助（add-m1-supervisor D10）。
 *
 * - 所有 gh 调用都用 PR 的完整链接显式指定仓库，不依赖 gh 按 remote 推断；
 * - 输出一律按 schema 校验，任何解析失败都返回错误（调用方据此判失败，绝不当作通过）；
 * - `run` 可注入：测试用假 gh，绝不调用真实 gh。git 也经同一个 runner 执行，测试中对本地临时仓库运行真实 git。
 */

/** PR 链接拆出的仓库与编号。host、owner、repo 按 GitHub 规则不区分大小写比较。 */
export interface PrRef {
  url: string
  host: string
  owner: string
  repo: string
  number: number
}

export function parsePrUrl(url: string): PrRef | undefined {
  if (!PR_URL_RE.test(url)) return undefined
  const m = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url)
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) return undefined
  const number = Number(m[4])
  if (!Number.isSafeInteger(number)) return undefined
  return { url, host: m[1], owner: m[2], repo: m[3], number }
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

export interface GitOptions {
  run?: CommandRunner
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/** 一条 `-c key=value` 形式的 git 配置覆盖。 */
export type GitConfigPair = readonly [key: string, value: string]

/**
 * 运行 git（不经 shell）。始终带 `-c core.hooksPath=/dev/null`：检出 PR 内容时不运行仓库里的 hook
 * （post-checkout 等会在沙箱外执行）；`config` 中的覆盖依次追加为 `-c key=value`。
 */
export async function git(
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
  config: readonly GitConfigPair[] = [],
  extraEnv: Record<string, string> = {},
): Promise<Result<string>> {
  const run = options.run ?? execRunner
  const env = { ...(options.env ?? process.env), ...extraEnv }
  let out: CommandOutput
  try {
    out = await run(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        ...config.flatMap(([k, v]) => ['-c', `${k}=${v}`]),
        ...args,
      ],
      { cwd, timeoutMs: options.timeoutMs ?? 120_000, env },
    )
  } catch (err) {
    return fail('failure', 'git_failed', `git ${args[0] ?? ''} 无法执行：${(err as Error).message}`)
  }
  if (out.code !== 0) {
    const detail = redactThenClip((out.stderr || out.stdout).trim(), 500)
    return fail(
      'failure',
      'git_failed',
      `git ${args.join(' ')} 失败（退出码 ${out.code}）：${detail}`,
      { exitCode: out.code, stdout: out.stdout },
    )
  }
  return ok(out.stdout)
}

/** 检出不可信内容时额外注入的环境：git-lfs 不在检出时下载、不运行 smudge。 */
export const UNTRUSTED_CHECKOUT_ENV = { GIT_LFS_SKIP_SMUDGE: '1' } as const

/**
 * 检出与浏览 PR 内容时，中和由配置驱动、会在沙箱外运行的程序（add-m1-supervisor D10）：
 * - `core.hooksPath=/dev/null`：不运行 hook；`core.fsmonitor=false`：不运行 fsmonitor 钩子；
 * - 仓库与用户配置中已登记的每个 filter driver（`filter.<名>.*`）把 smudge、clean、process 置空并设 `required=false`：
 *   PR 的 `.gitattributes` 引用它们时按原样检出，不执行任何命令；
 * - 每个配置了 `textconv` 或 `command` 的 diff driver（`diff.<名>.*`）把两者置空，并设 `diff.external=`。
 *   实测 git 对空的 textconv / command / external 会尝试运行空命令并报错（`cannot run :`），不会执行任何程序：
 *   这类 diff 失败而不是执行配置里的程序（fail-closed）。
 * 读取配置失败时返回失败（调用方不检出）。
 */
export async function untrustedCheckoutConfig(
  repo: string,
  options: GitOptions = {},
): Promise<Result<GitConfigPair[]>> {
  const pairs: GitConfigPair[] = [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
    ['diff.external', ''],
  ]
  const listed = await git(repo, ['config', '--null', '--get-regexp', '^(filter|diff)\\.'], options)
  let text = ''
  if (listed.ok) text = listed.data
  else {
    // 没有任何匹配时 git config 以 1 退出且没有输出。
    const d = listed.error.details as { exitCode?: unknown; stdout?: unknown } | undefined
    if (d?.exitCode !== 1 || d.stdout !== '') return listed
  }
  const filters = new Set<string>()
  const diffs = new Set<string>()
  // --null：每项为 "key\nvalue\0"；子节名（driver）可能含点，取首段与末段之间的部分。
  for (const item of text.split('\0')) {
    const key = item.split('\n', 1)[0] ?? ''
    const first = key.indexOf('.')
    const last = key.lastIndexOf('.')
    if (first < 0 || last <= first + 1) continue
    const section = key.slice(0, first).toLowerCase()
    const driver = key.slice(first + 1, last)
    const name = key.slice(last + 1).toLowerCase()
    if (section === 'filter') filters.add(driver)
    else if (section === 'diff' && (name === 'textconv' || name === 'command')) diffs.add(driver)
  }
  for (const d of [...filters].sort()) {
    pairs.push(
      [`filter.${d}.smudge`, ''],
      [`filter.${d}.clean`, ''],
      [`filter.${d}.process`, ''],
      [`filter.${d}.required`, 'false'],
    )
  }
  for (const d of [...diffs].sort())
    pairs.push([`diff.${d}.textconv`, ''], [`diff.${d}.command`, ''])
  return ok(pairs)
}

/**
 * 把配置覆盖写成 `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` 环境变量（接在已有的条目之后），
 * 供审查会话中 Claude Code 自己运行的 git 使用。
 */
export function gitConfigEnv(
  pairs: readonly GitConfigPair[],
  base: NodeJS.ProcessEnv = {},
): Record<string, string> {
  const existing = Number.parseInt(base.GIT_CONFIG_COUNT ?? '0', 10)
  const start = Number.isSafeInteger(existing) && existing > 0 ? existing : 0
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(start + pairs.length) }
  pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${start + i}`] = k
    env[`GIT_CONFIG_VALUE_${start + i}`] = v
  })
  return env
}

/**
 * 登记仓库 origin 的仓库标识：读取配置里的 `remote.origin.url` 原值（不经 insteadOf 改写），
 * 必须恰好一个值且能解析为 host/owner/repo。
 */
export async function originRepo(cwd: string, options: GitOptions = {}): Promise<Result<RepoRef>> {
  const r = await git(cwd, ['config', '--get-all', 'remote.origin.url'], options)
  if (!r.ok)
    return fail(
      'failure',
      'repo_not_in_workspace',
      `读取 ${cwd} 的 origin 失败：${r.error.message}`,
    )
  const values = r.data.split('\n').filter((l) => l !== '')
  if (values.length !== 1 || values[0] === undefined)
    return fail('failure', 'repo_not_in_workspace', `${cwd} 的 origin 应恰好有一个地址`)
  const parsed = parseRemoteUrl(values[0])
  if (!parsed)
    return fail('failure', 'repo_not_in_workspace', `无法从 origin 地址识别仓库：${values[0]}`)
  return ok(parsed)
}

// ---------------------------------------------------------------------------
// gh
// ---------------------------------------------------------------------------

export const ghPrView = z.looseObject({
  number: z.number().int(),
  url: z.string(),
  state: z.string(),
  isDraft: z.boolean(),
  baseRefName: z.string().min(1),
  headRefOid: z.string().min(1),
  mergeable: z.string(),
  /** 来自 fork 的 PR（head 仓库不是 base 仓库）：审查一律拒绝。 */
  isCrossRepository: z.boolean(),
  headRefName: z.string().min(1),
})
export type GhPrView = z.infer<typeof ghPrView>

export interface GitHubCliOptions {
  bin?: string
  run?: CommandRunner
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/** 审查准备用到的 gh 命令。每个方法都显式指定 PR 链接。 */
export interface GitHubCli {
  prView(pr: string): Promise<Result<GhPrView>>
  prDiff(pr: string): Promise<Result<string>>
}

export function createGitHubCli(options: GitHubCliOptions = {}): GitHubCli {
  const bin = options.bin ?? 'gh'
  const run = options.run ?? execRunner
  const timeoutMs = options.timeoutMs ?? 60_000

  async function exec(args: string[], what: string): Promise<Result<CommandOutput>> {
    try {
      return ok(await run(bin, args, { timeoutMs, ...(options.env ? { env: options.env } : {}) }))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT')
        return fail('failure', 'gh_not_found', `找不到 gh 可执行文件：${bin}`)
      return fail('failure', 'gh_failed', `gh ${what} 无法执行：${(err as Error).message}`)
    }
  }
  const failed = (out: CommandOutput, what: string) =>
    fail(
      'failure',
      'gh_failed',
      `gh ${what} 失败（退出码 ${out.code}）：${redactThenClip((out.stderr || out.stdout).trim(), 500)}`,
    )
  function parseJson<T>(text: string, schema: z.ZodType<T>, what: string): Result<T> {
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return fail('failure', 'gh_bad_output', `gh ${what} 的输出不是 JSON`)
    }
    const parsed = schema.safeParse(json)
    if (!parsed.success)
      return fail('failure', 'gh_bad_output', `gh ${what} 的输出格式不符：${parsed.error.message}`)
    return ok(parsed.data)
  }
  async function json<T>(args: string[], schema: z.ZodType<T>, what: string): Promise<Result<T>> {
    const out = await exec(args, what)
    if (!out.ok) return out
    if (out.data.code !== 0) return failed(out.data, what)
    return parseJson(out.data.stdout, schema, what)
  }

  return {
    prView: (pr) =>
      json(
        [
          'pr',
          'view',
          pr,
          '--json',
          'number,url,state,isDraft,baseRefName,headRefOid,mergeable,isCrossRepository,headRefName',
        ],
        ghPrView,
        'pr view',
      ),
    async prDiff(pr) {
      const out = await exec(['pr', 'diff', pr], 'pr diff')
      if (!out.ok) return out
      if (out.data.code !== 0) return failed(out.data, 'pr diff')
      return ok(out.data.stdout)
    },
  }
}
