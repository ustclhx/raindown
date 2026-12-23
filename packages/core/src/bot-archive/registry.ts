import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { stringify } from 'yaml'
import {
  type DeliverablesDirState,
  inspectConfigSubdir,
  issuesToProblems,
  parseYaml,
  readRegularFile,
} from '../deliverables/load.ts'
import type { SpecProblem } from '../deliverables/types.ts'
import { type GitOptions, git, gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { redactSecrets } from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import { problemsText } from '../validation-issue.ts'
import { withWriteLock } from '../write/lock.ts'
import { scanEachForSecrets } from '../write/secrets.ts'
import { isPlainDirectory, isWithin, overlaps } from './locate.ts'
import { BOT_FILE_MAX_BYTES, botFile, botId } from './schema.ts'
import type { BotEdit, BotRegistration, InvalidBot } from './types.ts'

/**
 * bot 的登记文件 `config/bots/<标识>.yaml`（add-bot-archive D2）：读取、新建、修改、移除。
 *
 * 写法照 `workspaces-write.ts` 与 `principals/write.ts`：排他新建，改写先写临时文件再改名，在 `config/` 仓库只提交
 * 这一个路径，提交失败时撤回；有已暂存的改动、操作期间被别人改过就停下，不碰原有内容。
 * 名称、路径与不收名单先过密钥扫描，命中就不写。报错不回显填的内容，也不带 git 与扫描器的输出。
 */

export interface RegistryOptions {
  home: string
  gitleaksBin?: string
  git?: GitOptions
}

const SUBDIR = 'bots'
const HEADER =
  '# bot 的文件夹：Raindown 只读它，把里面的文字按版本存进知识库。改这个文件立即生效。\n'

const repoPath = (id: string) => `${SUBDIR}/${id}.yaml`
export const botFilePath = (id: string) => `config/${repoPath(id)}`

export const botNotFound = (id: string): Result<never> =>
  fail('failure', 'bot_not_found', `没有登记过 bot ${redactSecrets(id)}`)

const invalid = (message: string, problems: SpecProblem[]): Result<never> =>
  fail('failure', 'invalid_bot', `${message}：${problemsText(problems)}`, { problems })

/** 登记文件坏了时的说明。 */
export const invalidBotFile = (id: string, message: string): Result<never> =>
  fail('failure', 'invalid_bot', message, { problems: [{ path: '', message }], id })

export type BotRead =
  | { state: 'absent' }
  | { state: 'invalid'; message: string; text: string | null; root: string | null }
  | { state: 'ok'; bot: BotRegistration; text: string }

const inspect = (home: string): DeliverablesDirState => inspectConfigSubdir(home, SUBDIR)

/** 读一份登记。标识不合法、目录是链接的都按不存在。每次现读，不缓存。 */
export function readBot(home: string, id: string): BotRead {
  if (!botId.safeParse(id).success) return { state: 'absent' }
  const dir = inspect(home)
  if (dir.state !== 'ok') return { state: 'absent' }
  const file = readRegularFile(join(dir.path, `${id}.yaml`), BOT_FILE_MAX_BYTES)
  if (file.kind === 'absent') return { state: 'absent' }
  const bad = (
    problems: SpecProblem[],
    text: string | null = null,
    root: string | null = null,
  ): BotRead => ({
    state: 'invalid',
    message: `登记文件 ${botFilePath(id)} 有问题：${problemsText(problems)}`,
    text,
    root,
  })
  if (file.kind !== 'text') return bad([{ path: '', message: '文件太大，或不是 UTF-8 文本' }])
  const yaml = parseYaml(file.text, '登记文件')
  if (!yaml.ok) return bad(yaml.problems, file.text)
  const given = (yaml.value as { root?: unknown } | null)?.root
  const root = typeof given === 'string' && given.startsWith('/') ? given : null
  const parsed = botFile.safeParse(yaml.value)
  if (!parsed.success)
    return bad(issuesToProblems(parsed.error.issues, yaml.value, botFile), file.text, root)
  if (parsed.data.id !== id)
    return bad([{ path: 'id', message: `要与文件名一致，写成 ${id}` }], file.text, root)
  if (overlaps(parsed.data.root, home))
    return bad([{ path: 'root', message: INSIDE_HOME }], file.text, root)
  return { state: 'ok', bot: parsed.data, text: file.text }
}

export interface BotFiles {
  bots: BotRegistration[]
  invalid: InvalidBot[]
  /** 全部登记写着的文件夹，含登记文件其他地方写坏了的。 */
  roots: string[]
}

/** 列出全部登记（按标识排序）；坏的单独列，不影响别的。 */
export function readBots(home: string): Result<BotFiles> {
  const out: BotFiles = { bots: [], invalid: [], roots: [] }
  const dir = inspect(home)
  if (dir.state === 'unsafe') return dirUnsafe(dir.reason)
  if (dir.state === 'missing') return ok(out)
  for (const name of readdirSync(dir.path).sort()) {
    if (!name.endsWith('.yaml') || name.startsWith('.')) continue
    const id = name.slice(0, -'.yaml'.length)
    const read = readBot(home, id)
    if (read.state === 'ok') {
      out.bots.push(read.bot)
      out.roots.push(read.bot.root)
    } else {
      const message =
        read.state === 'invalid'
          ? read.message
          : `config/${SUBDIR}/ 里有一个文件用不了：文件名要是 bot 的标识（小写字母、数字、连字符），而且是普通文件`
      out.invalid.push({ id: redactSecrets(id), message })
      if (read.state === 'invalid' && read.root !== null) out.roots.push(read.root)
    }
  }
  return ok(out)
}

const dirUnsafe = (reason: string): Result<never> =>
  fail(
    'failure',
    'invalid_bot',
    `登记 bot 的目录不能用：${reason}；请把 config/${SUBDIR} 改回普通文件夹`,
    {
      problems: [{ path: '', message: reason }],
    },
  )

const INSIDE_HOME = '不能是 Raindown 的数据目录，也不能在它里面或包含它'

function rootProblem(home: string, root: string, others: readonly string[]): string | null {
  const st = lstatSync(resolve(root), { throwIfNoEntry: false })
  if (st === undefined) return '找不到这个文件夹，请检查有没有写错'
  if (st.isSymbolicLink()) return '这是一个链接，请填它指向的真实文件夹'
  if (!isPlainDirectory(root)) return '这不是文件夹'
  if (overlaps(root, home)) return INSIDE_HOME
  if (others.some((o) => overlaps(root, o)))
    return '和另一个已登记的 bot 是同一个文件夹，或者互相套着；一个文件夹只能登记一次'
  return null
}

/** 名称、路径与不收名单里有没有像密钥的文字；有就指出是哪一项，不回显内容。 */
/** 供扫描的路径：整条、每一段、每一段去掉扩展名各占一行。密钥后面紧跟着 `/` 或 `.md` 时，规则认不出来。 */
export const pathForScan = (path: string): string => {
  const segs = path.split('/')
  return [path, ...segs, ...segs.map((s) => s.replace(/\.[^.]*$/, ''))].join('\n')
}

async function checkSecrets(o: RegistryOptions, bot: BotRegistration): Promise<Result<void>> {
  const fields: [string, string][] = [
    ['name', bot.name],
    ['root', pathForScan(bot.root)],
    ...bot.exclude.map((p, i): [string, string] => [`exclude.${i}`, pathForScan(p)]),
  ]
  const scanned = await scanEachForSecrets(
    raindownPaths(o.home).state,
    fields.map(([, content]) => ({ content })),
    {
      configPath: join(raindownPaths(o.home).config, '.gitleaks.toml'),
      ...(o.gitleaksBin === undefined ? {} : { gitleaksBin: o.gitleaksBin }),
    },
  )
  if (!scanned.ok) {
    return fail(
      'failure',
      'secret_scan_unavailable',
      '检查密钥的工具（gitleaks）用不了，为防把密钥写进登记，没有保存。请先装好 gitleaks 再试',
    )
  }
  const problems = fields.flatMap(([path], i) =>
    scanned.data.has(i) ? [{ path, message: '里面像是有密钥，请去掉后再试' }] : [],
  )
  return problems.length > 0 ? invalid('没有保存', problems) : ok(undefined)
}

function parse(raw: unknown): Result<BotRegistration> {
  const parsed = botFile.safeParse(raw)
  if (!parsed.success)
    return invalid('没有保存', issuesToProblems(parsed.error.issues, raw, botFile))
  return ok({ ...parsed.data, root: resolve(parsed.data.root) })
}

const render = (b: BotRegistration): string =>
  HEADER +
  stringify({
    id: b.id,
    name: b.name,
    root: b.root,
    ...(b.exclude.length > 0 ? { exclude: b.exclude } : {}),
    ...(b.roles.length > 0 ? { roles: b.roles } : {}),
  })

const checkFailed = (id: string): Result<never> =>
  fail(
    'failure',
    'config_check_failed',
    `没能检查 config 仓库里 bot ${id} 的状态，没有改动任何文件；请运行 raindown doctor 检查后重试`,
  )

const changedMeanwhile = (id: string): Result<never> =>
  fail(
    'failure',
    'bot_write_failed',
    `登记文件在操作期间有变化，没有覆盖它；请检查 ${botFilePath(id)} 后重试`,
  )

/** 现在的文件是不是正好是这段文字（`null` 是不存在）。 */
function contentIs(abs: string, text: string | null): boolean {
  if (text === null) return lstatSync(abs, { throwIfNoEntry: false }) === undefined
  const now = readRegularFile(abs, BOT_FILE_MAX_BYTES)
  return now.kind === 'text' && now.text === text
}

/** 把文件从 `from` 换成 `to`（`null` 是不存在）；现在的内容不是 `from` 时不动，返回 false。 */
async function swap(abs: string, from: string | null, to: string | null): Promise<boolean> {
  if (!contentIs(abs, from)) return false
  if (to === null) {
    unlinkSync(abs)
    return true
  }
  const tmp = `${abs.replace(/[^/]+$/, '')}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, to, { flag: 'wx' })
    if (!contentIs(abs, from)) return false
    // 新建用硬链接排他发布，同名文件刚好出现时不会盖掉它。
    if (from === null) linkSync(tmp, abs)
    else renameSync(tmp, abs)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

/** 持锁：把登记文件从 `from` 换成 `to` 并只提交它；提交不成就换回来。 */
async function save(
  o: RegistryOptions,
  id: string,
  from: string | null,
  to: string | null,
  message: string,
): Promise<Result<void>> {
  const config = raindownPaths(o.home).config
  const path = repoPath(id)
  const run = (...args: string[]) => git(config, args, o.git ?? {})
  // config 自己的仓库不可用时 Git 会向上找到别的仓库：先确认工作目录就是仓库根。
  const root = await run('rev-parse', '--show-prefix')
  if (root.code !== 0 || root.stdout.trim() !== '') return checkFailed(id)
  const staged = await run('diff', '--cached', '--quiet', '--', path)
  if (staged.code === 1) {
    return fail(
      'failure',
      'bot_file_staged',
      `这份登记有已暂存的改动，请先提交或取消暂存后再试（${botFilePath(id)}）`,
    )
  }
  if (staged.code !== 0) return checkFailed(id)
  const listed = await run('ls-tree', '--name-only', 'HEAD', '--', path)
  if (listed.code !== 0) return checkFailed(id)
  const tracked = listed.stdout.trim() !== ''
  // 文件从工作目录删掉但还没提交：那是使用者自己的改动，不替他带走。
  if (from === null && tracked) {
    return fail(
      'failure',
      'bot_exists',
      `标识 ${id} 的登记文件被删掉了但还没提交；请先提交或恢复 ${botFilePath(id)} 再试`,
    )
  }
  const abs = join(config, path)
  const failed = fail(
    'failure',
    'bot_write_failed',
    `没能写入登记文件 ${botFilePath(id)}，没有保存`,
  )
  try {
    await mkdir(join(config, SUBDIR), { recursive: true })
    if (!(await swap(abs, from, to))) return changedMeanwhile(id)
  } catch {
    return failed
  }
  if (to === null && !tracked) return ok(undefined)
  const unchanged =
    to !== null && tracked && (await run('diff', '--quiet', 'HEAD', '--', path)).code === 0
  if (unchanged) return ok(undefined)
  const committed = await gitCommit(config, {
    ...(o.git ?? {}),
    paths: [path],
    author: raindownAuthor('user'),
    message,
  })
  if (committed.ok) return ok(undefined)
  const reset = await run('reset', '-q', '--', path)
  const restored = await swap(abs, to, from).catch(() => false)
  return fail(
    'failure',
    'config_commit_failed',
    restored && reset.code === 0
      ? `没能提交到 config 仓库，已撤回，没有保存；请运行 raindown doctor 检查后重试`
      : `没能提交到 config 仓库，也没能完整撤回；请检查 ${botFilePath(id)} 和 config 暂存区`,
  )
}

/** 新建登记。不合法返回 `invalid_bot`（逐项问题），标识已占用返回 `bot_exists`。移除过的标识可以再用。 */
export async function addBot(
  o: RegistryOptions,
  input: BotRegistration,
): Promise<Result<BotRegistration>> {
  const parsed = parse(input)
  if (!parsed.ok) return parsed
  const bot = parsed.data
  const clean = await checkSecrets(o, bot)
  if (!clean.ok) return clean
  return withWriteLock(o.home, async () => {
    const all = readBots(o.home)
    if (!all.ok) return all
    if (readBot(o.home, bot.id).state !== 'absent') {
      return fail(
        'failure',
        'bot_exists',
        `标识 ${bot.id} 已经登记过了（${botFilePath(bot.id)}），没有改动它；请换一个标识`,
      )
    }
    const problem = rootProblem(o.home, bot.root, all.data.roots)
    if (problem !== null) return invalid('没有保存', [{ path: 'root', message: problem }])
    const saved = await save(o, bot.id, null, render(bot), `bot: 登记 ${bot.id}`)
    return saved.ok ? ok(bot) : saved
  })
}

/** 改名称、不收名单或对应角色；标识和文件夹不能改。 */
export async function editBot(
  o: RegistryOptions,
  id: string,
  edit: BotEdit,
): Promise<Result<BotRegistration>> {
  const next = (): Result<{ bot: BotRegistration; text: string }> => {
    const read = readBot(o.home, id)
    if (read.state === 'absent') return botNotFound(id)
    if (read.state === 'invalid') return invalidBotFile(id, read.message)
    const parsed = parse({
      ...read.bot,
      ...(edit.name === undefined ? {} : { name: edit.name }),
      ...(edit.exclude === undefined ? {} : { exclude: edit.exclude }),
      ...(edit.roles === undefined ? {} : { roles: edit.roles }),
    })
    return parsed.ok ? ok({ bot: parsed.data, text: read.text }) : parsed
  }
  const planned = next()
  if (!planned.ok) return planned
  const clean = await checkSecrets(o, planned.data.bot)
  if (!clean.ok) return clean
  return withWriteLock(o.home, async () => {
    const now = next()
    if (!now.ok) return now
    // 扫描过的必须就是要写的那一份。
    if (render(now.data.bot) !== render(planned.data.bot)) return changedMeanwhile(id)
    const saved = await save(o, id, now.data.text, render(now.data.bot), `bot: 修改 ${id}`)
    return saved.ok ? ok(now.data.bot) : saved
  })
}

/** 移除登记；写坏了的登记也能移除。存档不动。 */
export async function removeBot(o: RegistryOptions, id: string): Promise<Result<{ id: string }>> {
  return withWriteLock(o.home, async () => {
    const read = readBot(o.home, id)
    if (read.state === 'absent') return botNotFound(id)
    if (read.state === 'invalid' && read.text === null) return invalidBotFile(id, read.message)
    const saved = await save(o, id, read.text, null, `bot: 移除 ${id}`)
    return saved.ok ? ok({ id }) : saved
  })
}

/** 取出的目标是不是在数据目录或任何登记的文件夹里。 */
export function insideKnownFolder(home: string, target: string): Result<boolean> {
  const all = readBots(home)
  if (!all.ok) return all
  return ok([home, ...all.data.roots].some((dir) => isWithin(target, dir)))
}
