import { lstatSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  COMMAND_GROUP_HELP,
  fail,
  findLegacyLedgerFiles,
  HUB_TOKEN_ENV,
  HUB_TOKEN_FILE_ENV,
  LEASE_TOKEN_FILE_ENV,
  LEDGER_INCOMPATIBLE,
  ok,
  type RaindownHomeSource,
  type Result,
  raindownHomeSource,
  raindownPaths,
  resolveRaindownHome,
  VERSION,
} from '@raindown/core'
import type { Command, OptionSpec } from './command.ts'
import { type Rendered, render } from './output.ts'

export const GLOBAL_OPTIONS: Record<string, OptionSpec> = {
  json: { type: 'boolean', description: '输出机器可读的 JSON' },
  actor: { type: 'string', description: '操作者标识，默认 user' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'V' },
}

/** 解析 argv 并执行匹配的命令。纯函数式入口，便于测试；进程副作用只在 main.ts。 */
export async function runCli(
  argv: string[],
  commands: Command<unknown>[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Rendered> {
  const json = argv.includes('--json')
  const positionals = argv.filter((a) => !a.startsWith('-'))
  const command = matchCommand(positionals, commands)

  if (!command) {
    if (argv.includes('--version') || argv.includes('-V')) {
      return render(ok({ version: VERSION }), { json, human: (d) => d.version })
    }
    if (positionals.length === 0 || argv.includes('--help') || argv.includes('-h')) {
      return render(ok(helpText(commands, positionals)), { json, human: (d) => d })
    }
    return render(fail('usage', 'unknown_command', `未知命令：${positionals.join(' ')}`), {
      json,
    })
  }

  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: argv,
      options: { ...GLOBAL_OPTIONS, ...(command.options ?? {}) } as never,
      allowPositionals: true,
      allowNegative: true,
      strict: true,
    })
  } catch (err) {
    return render(fail('usage', 'invalid_arguments', argsErrorText((err as Error).message)), {
      json,
    })
  }

  const { json: _j, actor, help, version, ...rest } = parsed.values
  // 命令自己定义了 --version（例如 bot diff 看哪一版）时交给命令，否则是全局选项，不传下去。
  const options = command.options?.version ? { ...rest, version } : rest
  if (help) {
    return render(ok(commandHelp(command)), { json, human: (d) => d })
  }
  const args = parsed.positionals.slice(command.name.split(' ').length)
  const role = roleSessionOf(command, actor, options)
  if (role && !role.ok) return render(role, { json })
  const resolvedActor = role ? role : resolveActor(actor, env)
  if (!resolvedActor.ok) return render(resolvedActor, { json })
  let result: Result<unknown>
  try {
    result = await command.run({
      args,
      options: options as Record<string, string | boolean | string[] | undefined>,
      ...resolvedActor.data,
    })
  } catch (err) {
    result = fail('failure', 'internal_error', (err as Error).message)
  }
  result = explainUnauthorized(result, env, command.name)
  return render(result, {
    json,
    ...(command.human ? { human: command.human } : {}),
    ...(command.humanError ? { humanError: command.humanError } : {}),
  })
}

const HOME_SOURCE: Record<RaindownHomeSource, string> = {
  RAINDOWN_HOME: '来自环境变量 RAINDOWN_HOME',
  FLOW_HOME: '来自环境变量 FLOW_HOME',
  default: '默认位置，没有设置环境变量 RAINDOWN_HOME',
  'legacy-default': '旧的默认位置，没有设置环境变量 RAINDOWN_HOME',
}

/** 中枢只回"未授权"三个字；命令行在这一处补上用的是哪个数据目录和怎么检查，所有命令都经过这里。 */
function explainUnauthorized(
  result: Result<unknown>,
  env: NodeJS.ProcessEnv,
  command: string,
): Result<unknown> {
  if (result.ok || result.error.code !== 'unauthorized') return result
  const sources = command.startsWith('node ')
    ? [HUB_TOKEN_ENV]
    : [LEASE_TOKEN_FILE_ENV, HUB_TOKEN_FILE_ENV, HUB_TOKEN_ENV]
  const token = sources
    .flatMap((name) => [name, name.replace(/^RAINDOWN_/, 'FLOW_')])
    .find((name) => env[name]?.trim())
  const message = [
    '未授权：这次用的凭据，正在运行的中枢不认。',
    `当前数据目录：${resolveRaindownHome(env)}（${HOME_SOURCE[raindownHomeSource(env)]}）`,
    ...(token
      ? [`凭据来自环境变量 ${token}，请确认它没有过期或被撤销；不需要它就先取消设置。`]
      : []),
    '最常见的原因是数据目录不对。运行 raindown daemon status，对比“当前数据目录”和“常驻服务的数据目录”；不一样时，把环境变量 RAINDOWN_HOME 设成常驻服务用的那个目录，再运行一次。中枢是手动开的，就设成开它时用的目录。',
  ].join('\n')
  return { ok: false, error: { ...result.error, message } }
}

/**
 * 当前数据目录是旧版本建的时，命令结束后在 stderr 说明一句：只读命令照常能用，但要看得出读的是哪个目录。
 * 已经因为旧目录被拒绝的命令，报错里写过了，不重复。只由 `main.ts` 调用。
 */
/**
 * 从开发用的副本（git worktree，根目录的 `.git` 是文件）里直接运行、又没说用哪个数据目录时停下：
 * 默认位置是真在用的数据，开发和测试的命令不该碰到。正式安装是普通克隆，不受影响。
 * 真实主目录取自系统账号，不看 HOME：HOME 已指到临时目录的照常运行。
 */
export function devCopyRefusal(
  env: NodeJS.ProcessEnv = process.env,
  root: string = join(import.meta.dir, '../../..'),
  realHome: string = userInfo().homedir,
): string | null {
  if (raindownHomeSource(env) !== 'default' && raindownHomeSource(env) !== 'legacy-default')
    return null
  if (dirname(resolveRaindownHome(env)) !== realHome) return null
  if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })?.isFile()) return null
  return '这是开发用的副本，没有说用哪个数据目录，已停下，没有碰你的数据。先设一个临时目录再运行，例如：\nexport RAINDOWN_HOME="$(mktemp -d)/raindown-home"\n'
}

export async function legacyHomeNotice(
  rendered: Rendered,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const refused = `${rendered.stdout}${rendered.stderr}`.includes(LEDGER_INCOMPATIBLE)
  if (rendered.exitCode !== 0 && refused) return ''
  const home = resolveRaindownHome(env)
  const files = await findLegacyLedgerFiles(raindownPaths(home).state).catch(() => [])
  return files.length === 0
    ? ''
    : `提醒：当前数据目录是 ${home}（${HOME_SOURCE[raindownHomeSource(env)]}），它是旧版本建的，只能查看，不能写入。\n`
}

/** 与 `--role` 冲突的命令行选项：只看命令行上显式写的，环境里继承来的不算。 */
const ROLE_CONFLICTS = ['workspace', 'task'] as const

/**
 * 角色会话（add-role-claims D7）：带 `--role` 时在解析身份之前分出，继承来的身份、派工变量
 * 一律不看。没带 `--role` 返回 undefined，照常解析身份。
 */
function roleSessionOf(
  command: Command<unknown>,
  actorFlag: unknown,
  options: Record<string, unknown>,
): Result<{ actor: string; actorGiven: boolean; role: string }> | undefined {
  if (!command.roleSession || options.role === undefined) return undefined
  const conflicts = [
    ...(actorFlag === undefined ? [] : ['--actor']),
    ...ROLE_CONFLICTS.filter((key) => options[key] !== undefined).map((key) => `--${key}`),
  ]
  if (conflicts.length > 0) {
    return fail(
      'usage',
      'role_conflict',
      `--role 不能和 ${conflicts.join('、')} 一起用：角色会话只代表这个角色，身份和范围由角色凭据决定`,
    )
  }
  const role = String(options.role)
  return ok({ actor: `role:${role}`, actorGiven: true, role })
}

/** 新旧环境身份同时保留限制，显式 --actor 不能覆盖非 user 身份。 */
export function resolveActor(
  flag: unknown,
  env: NodeJS.ProcessEnv,
): Result<{ actor: string; actorGiven: boolean }> {
  const restricted = [env.RAINDOWN_ACTOR?.trim(), env.FLOW_ACTOR?.trim()].filter(
    (actor): actor is string => Boolean(actor && actor !== 'user'),
  )
  if (new Set(restricted).size > 1)
    return fail('usage', 'actor_conflict', 'RAINDOWN_ACTOR 与 FLOW_ACTOR 声明了不同的非 user 身份')
  if (restricted[0]) return ok({ actor: restricted[0], actorGiven: true })
  const given = typeof flag === 'string' && flag !== ''
  return ok({ actor: given ? flag : 'user', actorGiven: given })
}

/** 取能匹配的最长命令路径，例如 `hub token issue` 优先于 `hub token`。 */
export function matchCommand(positionals: string[], commands: Command<unknown>[]) {
  let best: Command<unknown> | undefined
  for (const c of commands) {
    const parts = c.name.split(' ')
    const matches = parts.every((p, i) => positionals[i] === p)
    if (matches && (!best || parts.length > best.name.split(' ').length)) best = c
  }
  return best
}

/** 总帮助；`raindown task --help` 这类命令组的帮助只列这一组的命令，并附上这一组的说明。 */
function helpText(all: Command<unknown>[], positionals: string[] = []): string {
  const prefix = positionals.join(' ')
  const group = prefix ? all.filter((c) => c.name.startsWith(`${prefix} `)) : []
  const commands = group.length ? group : all
  const intro = group.length ? COMMAND_GROUP_HELP[prefix] : undefined
  const width = Math.max(0, ...commands.map((c) => c.name.length))
  const lines = commands
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`)
  return [
    `raindown ${VERSION}`,
    '',
    group.length ? `用法：raindown ${prefix} <命令> [选项]` : '用法：raindown <命令> [选项]',
    '',
    ...(intro ? [intro, ''] : []),
    '命令：',
    ...lines,
    '',
    '全局选项：--json  --actor <name>  --help  --version',
  ].join('\n')
}

function commandHelp(c: Command<unknown>): string {
  const opts = Object.entries(c.options ?? {}).map(
    ([k, v]) => `  --${k}${v.type === 'string' ? ' <value>' : ''}  ${v.description ?? ''}`,
  )
  return [
    `raindown ${c.usage ?? c.name}`,
    '',
    c.summary,
    ...(opts.length ? ['', ...opts] : []),
  ].join('\n')
}

/**
 * 参数解析的报错换成使用者看得懂的说法。选项的值以连字符开头时（例如分开写的 `--wake-arg --mode=a`），
 * 解析器只会说 ambiguous：改成说明要用等号连写（所有长选项都适用）。其他报错原样返回。
 */
export function argsErrorText(message: string): string {
  const ambiguous = /^Option '(--[\w-]+)' argument is ambiguous/.exec(message)
  if (ambiguous) {
    const opt = ambiguous[1]
    const how = opt === '--wake-arg' ? `每个参数请写成 ${opt}=参数` : `请写成 ${opt}=值`
    return `选项 ${opt} 后面的值以连字符开头，会被当成另一个选项。${how}，等号不能省`
  }
  return message
}
