import { lstatSync, readdirSync } from 'node:fs'
import { chmod, link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { stringify } from 'yaml'
import { answersDigest, answersRoleClash, answersState } from '../bot-progress/answers.ts'
import { readProgress } from '../bot-progress/read.ts'
import { progressFailurePath, progressFailureText } from '../bot-progress/text.ts'
import type {
  AnswersState,
  BotAnswersConfig,
  BotProgressConfig,
  ReadProgressOptions,
} from '../bot-progress/types.ts'
import {
  type DeliverablesDirState,
  type FileRead,
  inspectConfigSubdir,
  issuesToProblems,
  parseYaml,
  readRegularFile,
} from '../deliverables/load.ts'
import type { SpecProblem } from '../deliverables/types.ts'
import { type GitOptions, git, gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { blobObjectId, readHeadCommit } from '../kb/git-read.ts'
import { redactSecrets } from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import { problemsText } from '../validation-issue.ts'
import { withWriteLock } from '../write/lock.ts'
import { scanEachForSecrets } from '../write/secrets.ts'
import { UNRECORDED_CHECK, unrecorded } from '../write/unrecorded.ts'
import { type FileVersion, fileAt, StrandedFile, sameFile, takeFile } from './files.ts'
import { isPlainDirectory, isWithin, overlaps } from './locate.ts'
import { foldPath } from './names.ts'
import { BOT_FILE_MAX_BYTES, botFile, botId } from './schema.ts'
import type {
  BotAdded,
  BotEdit,
  BotList,
  BotProgressTrial,
  BotRegistration,
  InvalidBot,
} from './types.ts'

/**
 * bot 的登记文件 `config/bots/<标识>.yaml`（add-bot-archive D2）：读取、新建、修改、移除。
 *
 * 排他新建，在 `config/` 仓库只提交这一个路径，用和存档提交相同的办法固定父提交与字节；提交失败时撤回；
 * 有没提交的改动、操作期间被别人改过就停下，不碰原有内容。
 * 名称、路径、不存名单、只能补行的文件、平台上的清单与进度的命令和对照先过密钥扫描，命中就不写；新写的 `progress` 再试读一次，读不通也不写。
 *报错不回显填的内容，也不带 git 与扫描器的输出。
 */

export interface RegistryOptions {
  home: string
  gitleaksBin?: string
  git?: GitOptions
  /** 试读进度时用的选项（中止、上限）。 */
  progress?: ReadProgressOptions
}

const SUBDIR = 'bots'
const HEADER =
  '# bot 的登记：root 是它的文件夹，progress 是平台上的进度从哪读；平时都只读，你在 Raindown 里点了恢复才会写它的文件夹。改这个文件立即生效。\n'

const repoPath = (id: string) => `${SUBDIR}/${id}.yaml`
export const botFilePath = (id: string) => `config/${repoPath(id)}`

export const botNotFound = (id: string): Result<never> =>
  fail('failure', 'bot_not_found', `没有登记过 bot ${redactSecrets(id)}`)

export const invalid = (message: string, problems: SpecProblem[]): Result<never> =>
  fail('failure', 'invalid_bot', `${message}：${problemsText(problems)}`, { problems })

/** 登记文件坏了时的说明。 */
export const invalidBotFile = (id: string, message: string): Result<never> =>
  fail('failure', 'invalid_bot', message, { problems: [{ path: '', message }], id })

interface InvalidRead {
  state: 'invalid'
  message: string
  /**
   * 写着的文件夹；`none` 是看得出它本来就没登记文件夹（只看进度）；读不了、解析不了、该写没写或写错时为
   * `unknown`，无从知道它登记着哪里。
   */
  folder: { root: string } | 'none' | 'unknown'
  /** 看得出写了 `progress` 一节；YAML 写坏了也认得出来。 */
  progress: boolean
  /** 文件在，但没有权限等原因读不了。 */
  denied?: boolean
}

export type BotRead =
  | { state: 'absent' }
  | InvalidRead
  | { state: 'ok'; bot: BotRegistration; text: string }

const UNREADABLE = '读不了这个文件，请检查它的读取权限'

/** 登记目录能不能用；没有权限等读取失败是 `unreadable`。 */
function inspect(home: string): DeliverablesDirState | { state: 'unreadable' } {
  try {
    return inspectConfigSubdir(home, SUBDIR)
  } catch {
    return { state: 'unreadable' }
  }
}

/** 读一份登记文件的原文；没有权限等读取失败为 null。 */
function readFile(path: string): FileRead | null {
  try {
    return readRegularFile(path, BOT_FILE_MAX_BYTES)
  } catch {
    return null
  }
}

/** 读一份登记。标识不合法、目录是链接的都按不存在。每次现读，不缓存。 */
export function readBot(home: string, id: string): BotRead {
  if (!botId.safeParse(id).success) return { state: 'absent' }
  const dir = inspect(home)
  if (dir.state !== 'ok' && dir.state !== 'unreadable') return { state: 'absent' }
  const file = dir.state === 'unreadable' ? null : readFile(join(dir.path, `${id}.yaml`))
  if (file?.kind === 'absent') return { state: 'absent' }
  const bad = (
    problems: SpecProblem[],
    folder: InvalidRead['folder'] = 'unknown',
  ): InvalidRead => ({
    state: 'invalid',
    message: `登记文件 ${botFilePath(id)} 有问题：${problemsText(problems)}`,
    folder,
    progress:
      folder === 'none' || (file?.kind === 'text' && /^(['"]?)progress\1\s*:/m.test(file.text)),
  })
  if (file === null) return { ...bad([{ path: '', message: UNREADABLE }]), denied: true }
  if (file.kind !== 'text') return bad([{ path: '', message: '文件太大，或不是 UTF-8 文本' }])
  const yaml = parseYaml(file.text, '登记文件')
  if (!yaml.ok) return bad(yaml.problems)
  const folder = folderOf(yaml.value)
  const parsed = botFile.safeParse(yaml.value)
  if (!parsed.success)
    return bad(issuesToProblems(parsed.error.issues, yaml.value, botFile), folder)
  if (parsed.data.id !== id)
    return bad([{ path: 'id', message: `要与文件名一致，写成 ${id}` }], folder)
  const { root } = parsed.data
  if (root !== undefined && overlaps(root, home))
    return bad([{ path: 'root', message: INSIDE_HOME }], folder)
  return { state: 'ok', bot: parsed.data, text: file.text }
}

/** 一份内容不合格的登记写着哪个文件夹。没写 `root` 时，只有写了 `progress`、又没有可能是笔误的设置项，才算没登记。 */
function folderOf(value: unknown): InvalidRead['folder'] {
  if (value === null || typeof value !== 'object') return 'unknown'
  const { root, progress } = value as { root?: unknown; progress?: unknown }
  if (typeof root === 'string' && root.startsWith('/')) return { root }
  const keys = Object.keys(value)
  return !keys.includes('root') &&
    progress !== undefined &&
    progress !== null &&
    keys.every((k) => Object.hasOwn(botFile.shape, k))
    ? 'none'
    : 'unknown'
}

export interface BotFiles {
  bots: BotRegistration[]
  invalid: InvalidBot[]
  /** 全部登记写着的文件夹，含登记文件其他地方写坏了的。 */
  roots: string[]
  /** 看不出登记着哪个文件夹的那几份：读不了、解析不了、太大，或 `root` 没写对；只看进度的不算。 */
  unreadable: InvalidBot[]
}

/** 列出全部登记（按标识排序）；坏的单独列，不影响别的。 */
export function readBots(home: string): Result<BotFiles> {
  const out: BotFiles = { bots: [], invalid: [], roots: [], unreadable: [] }
  const dir = inspect(home)
  if (dir.state === 'unreadable') return dirUnsafe('读不了这个文件夹')
  if (dir.state === 'unsafe') return dirUnsafe(dir.reason)
  if (dir.state === 'missing') return ok(out)
  let names: string[]
  try {
    names = readdirSync(dir.path).sort()
  } catch {
    return dirUnsafe('读不了这个文件夹')
  }
  for (const name of names) {
    if (!name.endsWith('.yaml') || name.startsWith('.')) continue
    const id = name.slice(0, -'.yaml'.length)
    const read = readBot(home, id)
    if (read.state === 'ok') {
      out.bots.push(read.bot)
      if (read.bot.root !== undefined) out.roots.push(read.bot.root)
    } else {
      const message =
        read.state === 'invalid'
          ? read.message
          : `config/${SUBDIR}/ 里有一个文件用不了：文件名要是 bot 的标识（小写字母、数字、短横线（-）），而且是普通文件`
      const item: InvalidBot = {
        id: redactSecrets(id),
        message,
        ...(read.state === 'invalid' && read.progress
          ? { progress: read.folder === 'none' ? 'only' : 'also' }
          : {}),
      }
      out.invalid.push(item)
      if (read.state !== 'invalid' || read.folder === 'none') continue
      if (read.folder === 'unknown') out.unreadable.push(item)
      else out.roots.push(read.folder.root)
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

/** 有看不出文件夹的登记时，不知道它登记着哪个文件夹，没法判断会不会撞上：先停下。 */
function unknownRoots(all: BotFiles): Result<void> {
  const first = all.unreadable[0]
  return first ? invalidBotFile(first.id, first.message) : ok(undefined)
}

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

/** 供扫描的路径：整条、每一段、每一段去掉扩展名各占一行。密钥后面紧跟着 `/` 或 `.md` 时，规则认不出来。 */
export const pathForScan = (path: string): string => {
  const segs = path.split('/')
  return [path, ...segs, ...segs.map((s) => s.replace(/\.[^.]*$/, ''))].join('\n')
}

/** 命令既按每个参数看，也按连成一行看（选项和值分成两个参数写时才认得出来）。 */
const commandForScan = (args: readonly string[]): string =>
  [args.join(' '), ...args.map(pathForScan)].join('\n')

function progressForScan(p: BotProgressConfig): [string, string][] {
  const commands = (['open', 'open_next', 'recent'] as const).flatMap((key) =>
    (p[key] ?? []).length === 0 ? [] : [[`progress.${key}`, commandForScan(p[key] ?? [])]],
  ) as [string, string][]
  const a = p.answers
  return [
    ...commands,
    ...(a === undefined
      ? []
      : ([
          ...(['read', 'read_after'] as const).map((key) => [
            `progress.answers.${key}`,
            commandForScan(a[key]),
          ]),
          ['progress.answers.fields', [a.records, ...Object.values(a.fields)].join('\n')],
          ...Object.entries(a.owner.only).map(([key, values], i) => [
            'progress.answers.owner',
            [
              ...(i === 0 ? [a.owner.at] : []),
              key,
              ...values.map((v) => `${key}: ${v}`),
              ...values,
            ].join('\n'),
          ]),
        ] as [string, string][])),
    ['progress.platform', p.platform],
    ['progress.fields', [p.items, p.next ?? '', ...Object.values(p.fields)].join('\n')],
    ['progress.status', Object.keys(p.status).join('\n')],
  ]
}

/** 清单按一份的每一处分开看；命令的看法和进度一样。 */
const listForScan = (l: BotList): [string, string][] => [
  ['title', l.title],
  ['command', [l.command.join(' '), ...l.command.map(pathForScan)].join('\n')],
  ['items', l.items],
  [
    'where',
    Object.entries(l.where ?? {})
      .flatMap(([k, v]) => [`${k}: ${v}`, `${v}`])
      .join('\n'),
  ],
  ['fields', Object.entries(l.fields).flat().join('\n')],
  [
    'optional',
    Object.entries(l.optional ?? {})
      .flat()
      .join('\n'),
  ],
]

/** 照登记的写法真读一次：读不通就不保存，并写明是哪一项对不上。 */
async function tryProgress(
  o: RegistryOptions,
  progress: BotProgressConfig,
): Promise<Result<BotProgressTrial>> {
  const read = await readProgress(progress, o.progress)
  // 中枢正在停止：不是登记写得不对。
  if (!read.ok && read.failure.reason === 'stopped')
    return fail('retryable', 'hub_busy', '中枢正在停止，没有保存，请稍后再试')
  if (read.ok) return ok({ open: read.snapshot.open.length, closed: read.snapshot.closed.length })
  return invalid('没有保存', [
    { path: progressFailurePath(read.failure), message: progressFailureText(read.failure) },
  ])
}

/** 名称、路径、不存名单、只能补行的文件、平台上的清单与进度这一节里有没有像密钥的文字；有就指出是哪一项，不回显内容。 */
async function checkSecrets(o: RegistryOptions, bot: BotRegistration): Promise<Result<void>> {
  const fields: [string, string][] = [
    ['name', bot.name],
    ...(bot.root === undefined ? [] : [['root', pathForScan(bot.root)] as [string, string]]),
    ...bot.exclude.map((p, i): [string, string] => [`exclude.${i}`, pathForScan(p)]),
    ...bot.append_only.map((p, i): [string, string] => [`append_only.${i}`, pathForScan(p)]),
    ...bot.lists.flatMap((l, i) =>
      listForScan(l).map(([key, text]): [string, string] => [`lists.${i}.${key}`, text]),
    ),
    ...(bot.progress === undefined ? [] : progressForScan(bot.progress)),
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

const sizeOf = (bot: BotRegistration, key: string): number =>
  JSON.stringify(bot[key as 'exclude' | 'append_only' | 'lists']).length

function parse(raw: unknown): Result<BotRegistration> {
  const parsed = botFile.safeParse(raw)
  if (!parsed.success)
    return invalid('没有保存', issuesToProblems(parsed.error.issues, raw, botFile))
  // 只在保存时查：早先存下的登记仍读得出来。
  for (const [path, what] of [
    ['exclude', '不存的路径'],
    ['append_only', '只能补行的文件'],
  ] as const) {
    const items = parsed.data[path]
    if (new Set(items.map(foldPath)).size !== items.length)
      return invalid('没有保存', [
        { path, message: `${what}不能重复；只有大小写或字符写法不同的也算同一个` },
      ])
  }
  const { root } = parsed.data
  const bot = root === undefined ? parsed.data : { ...parsed.data, root: resolve(root) }
  // 写得进去就要读得回来：按最后写进文件的字节数，用读取时的同一个上限。
  if (Buffer.byteLength(render(bot)) > BOT_FILE_MAX_BYTES) {
    const [longest] = [
      { path: 'exclude', message: '不存的名单加起来太长，请删掉几条，或改成写它们所在的目录' },
      { path: 'append_only', message: '只能补行的文件加起来太长，请删掉几个' },
      { path: 'lists', message: '平台上的清单写得太长，请删掉几份，或缩短命令的参数' },
    ].sort((a, b) => sizeOf(bot, b.path) - sizeOf(bot, a.path))
    return invalid('没有保存', longest ? [longest] : [])
  }
  return ok(bot)
}

const render = (b: BotRegistration): string =>
  HEADER +
  stringify({
    id: b.id,
    name: b.name,
    ...(b.root === undefined ? {} : { root: b.root }),
    ...(b.exclude.length > 0 ? { exclude: b.exclude } : {}),
    ...(b.append_only.length > 0 ? { append_only: b.append_only } : {}),
    ...(b.lists.length > 0 ? { lists: b.lists } : {}),
    ...(b.roles.length > 0 ? { roles: b.roles } : {}),
    ...(b.progress === undefined ? {} : { progress: b.progress }),
  })

const checkFailed = (id: string): Result<never> =>
  fail(
    'failure',
    'config_check_failed',
    `没能检查 config 仓库里 bot ${id} 的状态，没有改动任何文件。${UNRECORDED_CHECK}`,
  )

const writeFailed = (id: string): Result<never> =>
  fail('failure', 'bot_write_failed', `没能写入登记文件 ${botFilePath(id)}，没有保存`)

const stagedByUser = (id: string): Result<never> =>
  fail(
    'failure',
    'bot_file_staged',
    `这份登记有已暂存的改动，请先提交或取消暂存后再试（${botFilePath(id)}）`,
  )

const modifiedByUser = (id: string): Result<never> =>
  fail(
    'failure',
    'bot_file_modified',
    `这份登记有还没提交的改动，没有动它；请先提交或撤销后再试（${botFilePath(id)}）`,
  )

const changedMeanwhile = (id: string): Result<never> =>
  fail(
    'failure',
    'bot_write_failed',
    `登记文件在操作期间有变化，没有覆盖它；请检查 ${botFilePath(id)} 后重试`,
  )

/** 提交树或暂存区里这一个路径的样子；没有为 null。 */
type Entry = FileVersion | null

/**
 * 持锁：把登记文件换成 `to`（null 是删掉）并只提交它。`from` 是调用方读到的原文，`null` 是新建，`'any'` 是不管写着什么
 * （移除写坏的登记）。做法同存档的提交（`write/bot-archive.ts`）：父提交和内容都固定，不把磁盘上当时的内容带进去；
 * 失败时文件和暂存项各自只在仍是这次写成的样子时才撤回。
 */
async function save(
  o: RegistryOptions,
  id: string,
  from: { text: string } | 'any' | null,
  to: string | null,
  message: string,
): Promise<Result<void>> {
  const { config, state } = raindownPaths(o.home)
  const path = repoPath(id)
  const abs = join(config, path)
  const run = (args: string[], input?: string) =>
    git(config, ['--literal-pathspecs', ...args], {
      ...(o.git ?? {}),
      ...(input === undefined ? {} : { input }),
    })
  const head = await readHeadCommit(config, o.git ?? {})
  if (!head.ok) return checkFailed(id)
  const like = head.data ?? '0'.repeat(40)

  const committedEntry = async (): Promise<Result<Entry>> => {
    if (head.data === null) return ok(null)
    const r = await run(['ls-tree', '-z', head.data, '--', path])
    if (r.code !== 0) return checkFailed(id)
    const m = /^(\d{6}) \w+ ([0-9a-f]+)\t/.exec(r.stdout)
    return ok(m ? { mode: m[1] as string, oid: m[2] as string } : null)
  }
  const stagedEntry = async (): Promise<Result<Entry>> => {
    const r = await run(['ls-files', '-s', '-z', '--', path])
    if (r.code !== 0) return checkFailed(id)
    if (r.stdout === '') return ok(null)
    const m = /^(\d{6}) ([0-9a-f]+) 0\t/.exec(r.stdout)
    return m ? ok({ mode: m[1] as string, oid: m[2] as string }) : stagedByUser(id)
  }
  const stage = async (e: Entry): Promise<boolean> => {
    const line = `${e?.mode ?? 0} ${e?.oid ?? '0'.repeat(like.length)}\t${path}\0`
    return (await run(['update-index', '-z', '--index-info'], line)).code === 0
  }

  const before = await committedEntry()
  if (!before.ok) return before
  const staged = await stagedEntry()
  if (!staged.ok) return staged
  if (!sameFile(staged.data, before.data)) return stagedByUser(id)
  // 文件从工作目录删掉但还没提交：那是使用者自己的改动，不替他带走。
  if (from === null && before.data !== null) {
    return fail(
      'failure',
      'bot_exists',
      `标识 ${id} 的登记文件被删掉了但还没提交；请先提交或恢复 ${botFilePath(id)} 再试`,
    )
  }
  // 文件里有还没提交的改动（内容或执行位，或整个文件从没提交过）：不替他带走，也不盖掉。
  if (from !== null) {
    const now = await fileAt(abs, like).catch(() => null)
    if (now === null || now === 'other' || !sameFile(now, before.data)) return modifiedByUser(id)
    if (from !== 'any') {
      // 调用方照着改的那份原文也要是它（读的时候去掉了文件开头的 BOM）。
      const read = [from.text, `\ufeff${from.text}`].map((t) => blobObjectId(Buffer.from(t), like))
      if (!read.includes(now.oid)) return changedMeanwhile(id)
      if (to === from.text) return ok(undefined)
    }
  }

  const want: Entry =
    to === null ? null : { oid: blobObjectId(Buffer.from(to), like), mode: '100644' }
  let staging = ''
  let keep = false
  /** 挪走的原件；换上了新文件；改过暂存区。 */
  let original: string | null = null
  let put = false
  let indexed = false
  const undo = async (): Promise<boolean> => {
    let clean = true
    const attempt = async (step: () => Promise<boolean>) => {
      const done = await step().catch((err) => {
        if (err instanceof StrandedFile) keep = true
        return false
      })
      if (!done) clean = false
    }
    await attempt(async () => {
      if (put && want !== null && !(await takeFile(abs, join(staging, 'undo'), want))) return false
      if (original !== null) {
        await link(original, abs).catch((err: NodeJS.ErrnoException) => {
          // 期间这里有了别人的新文件：留着它，原来的那份在提交里。
          if (err.code !== 'EEXIST') throw err
        })
      }
      return true
    })
    if (indexed) {
      await attempt(async () => {
        const now = await stagedEntry()
        return now.ok && sameFile(now.data, want) && (await stage(before.data))
      })
    }
    return clean
  }
  /** 没存成：撤回后给出原因；没撤干净就明说。 */
  const stop = async (reason: Result<never>): Promise<Result<never>> =>
    (await undo())
      ? reason
      : unrecorded(
          'partial',
          `没有保存，也没能完整撤回；请先看一眼 ${botFilePath(id)} 对不对${
            keep ? '，原来的文件还在 state 里名字以 bot-config- 开头的文件夹中' : ''
          }`,
          reason.ok ? 'bot_write_failed' : reason.error.code,
        )
  try {
    await mkdir(join(config, SUBDIR), { recursive: true })
    await mkdir(state, { recursive: true })
    staging = await mkdtemp(join(state, 'bot-config-'))
    const fresh = join(staging, 'new')
    if (to !== null) {
      await writeFile(fresh, to, { flag: 'wx' })
      await chmod(fresh, 0o644)
      const hashed = await run(['hash-object', '-w', '--no-filters', '--', fresh])
      if (hashed.code !== 0 || hashed.stdout.trim() !== want?.oid) return writeFailed(id)
    }
    if (before.data !== null) {
      const old = join(staging, 'old')
      if (!(await takeFile(abs, old, before.data))) return changedMeanwhile(id)
      original = old
    }
    if (to !== null) {
      // 硬链接是排他的：同名文件刚好出现时不会盖掉它。
      await link(fresh, abs)
      put = true
    }
    const index = await stagedEntry()
    if (!index.ok || !sameFile(index.data, before.data)) return await stop(stagedByUser(id))
    indexed = true
    if (!(await stage(want))) return await stop(writeFailed(id))
    // 提交前再核对一次：文件和暂存项都还是这次写成的样子。
    const [work, now] = [await fileAt(abs, like), await stagedEntry()]
    if (work === 'other' || !sameFile(work, want) || !now.ok || !sameFile(now.data, want))
      return await stop(changedMeanwhile(id))
    const committed = await gitCommit(config, {
      ...(o.git ?? {}),
      author: raindownAuthor('user'),
      message,
      snapshot: {
        head: head.data,
        entries: [{ path, mode: '100644', oid: want?.oid ?? null }],
      },
    })
    if (committed.ok) return ok(undefined)
    return await stop(unrecorded('undone', '登记没能记进 config 的历史，改动已撤回，和原来一样'))
  } catch (err) {
    if (err instanceof StrandedFile) keep = true
    const raced = (err as NodeJS.ErrnoException).code === 'EEXIST'
    return stop(raced ? changedMeanwhile(id) : writeFailed(id))
  } finally {
    if (staging !== '' && !keep) await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

/** 一个角色只能对应一个读本人答复的 bot（add-platform-signoff D2）：不然说不清该问谁、听谁的。 */
function rolesProblem(bot: BotRegistration, all: readonly BotRegistration[]): Result<void> {
  const clash = answersRoleClash(bot, all)
  return clash === null
    ? ok(undefined)
    : invalid('没有保存', [
        {
          path: 'roles',
          message: `角色 ${clash.role} 已经对应 bot ${clash.bot}，两个都写了 progress.answers；同一个角色只能属于其中一个`,
        },
      ])
}

/** 确认标记只由确认命令写（add-platform-signoff D7），新增和编辑都不接受。 */
const confirmedProblem = (progress: BotProgressConfig | null | undefined): Result<void> =>
  progress?.answers?.confirmed === undefined
    ? ok(undefined)
    : invalid('没有保存', [
        { path: 'progress.answers.confirmed', message: '不能自己写，确认启用时由 Raindown 写' },
      ])

/** 标识没被占用，角色不撞，文件夹能登记。没有文件夹的不用管别的登记写着哪里。 */
function canAdd(home: string, bot: BotRegistration): Result<void> {
  const all = readBots(home)
  if (!all.ok) return all
  if (readBot(home, bot.id).state !== 'absent') {
    return fail(
      'failure',
      'bot_exists',
      `标识 ${bot.id} 已经登记过了（${botFilePath(bot.id)}），没有改动它；请换一个标识`,
    )
  }
  const roles = rolesProblem(bot, all.data.bots)
  if (!roles.ok) return roles
  if (bot.root === undefined) return ok(undefined)
  const blocked = unknownRoots(all.data)
  if (!blocked.ok) return blocked
  const problem = rootProblem(home, bot.root, all.data.roots)
  return problem === null
    ? ok(undefined)
    : invalid('没有保存', [{ path: 'root', message: problem }])
}

/**
 * 新建登记。不合法返回 `invalid_bot`（逐项问题），标识已占用返回 `bot_exists`。移除过的标识可以再用，换了文件夹也行：
 * bot 会搬家，历史接着往下存；`versionsOf` 查这个标识以前存过没有，结果里写明。
 */
export async function addBot(
  o: RegistryOptions,
  input: BotRegistration,
  versionsOf: (id: string) => Promise<Result<{ at: string }[]>>,
): Promise<Result<BotAdded>> {
  const unconfirmed = confirmedProblem(input.progress)
  if (!unconfirmed.ok) return unconfirmed
  const parsed = parse(input)
  if (!parsed.ok) return parsed
  const bot = parsed.data
  const clean = await checkSecrets(o, bot)
  if (!clean.ok) return clean
  // 先看标识占没占用、文件夹行不行，不白等一次试读；拿到锁以后再核对一遍。
  const free = canAdd(o.home, bot)
  if (!free.ok) return free
  const trial = bot.progress === undefined ? ok(null) : await tryProgress(o, bot.progress)
  if (!trial.ok) return trial
  return withWriteLock(o.home, async () => {
    const still = canAdd(o.home, bot)
    if (!still.ok) return still
    const versions = await versionsOf(bot.id)
    if (!versions.ok) return versions
    const saved = await save(o, bot.id, null, render(bot), `bot: 登记 ${bot.id}`)
    if (!saved.ok) return saved
    const last = versions.data[0]
    return ok({
      bot,
      earlier: last ? { versions: versions.data.length, last_at: last.at } : null,
      progress: trial.data,
    })
  })
}

/** 改完之后摘要还和确认时一样，就留着确认标记；变了就去掉，要重新确认。 */
function keepConfirmed(
  bot: BotRegistration,
  confirmed: BotAnswersConfig['confirmed'],
): BotRegistration {
  if (bot.progress?.answers === undefined) return bot
  const { confirmed: _, ...answers } = bot.progress.answers
  const keep = confirmed !== undefined && confirmed.digest === answersDigest(bot)
  return {
    ...bot,
    progress: { ...bot.progress, answers: { ...answers, ...(keep ? { confirmed } : {}) } },
  }
}

/** 改名称、不存名单、只能补行的文件、平台上的清单、对应角色或进度；标识和文件夹不能改。写了新的进度就先试读一次。 */
export async function editBot(
  o: RegistryOptions,
  id: string,
  edit: BotEdit,
): Promise<Result<BotRegistration>> {
  const unconfirmed = confirmedProblem(edit.progress)
  if (!unconfirmed.ok) return unconfirmed
  const next = (): Result<{ bot: BotRegistration; old: BotRegistration; text: string }> => {
    const read = readBot(o.home, id)
    if (read.state === 'absent') return botNotFound(id)
    if (read.state === 'invalid') return invalidBotFile(id, read.message)
    const { progress: old, ...bot } = read.bot
    const progress = edit.progress === undefined ? old : edit.progress
    const parsed = parse({
      ...bot,
      ...(edit.name === undefined ? {} : { name: edit.name }),
      ...(edit.exclude === undefined ? {} : { exclude: edit.exclude }),
      ...(edit.append_only === undefined ? {} : { append_only: edit.append_only }),
      ...(edit.lists === undefined ? {} : { lists: edit.lists }),
      ...(edit.roles === undefined ? {} : { roles: edit.roles }),
      ...(progress === undefined || progress === null ? {} : { progress }),
    })
    if (!parsed.ok) return parsed
    const all = readBots(o.home)
    if (!all.ok) return all
    const roles = rolesProblem(parsed.data, all.data.bots)
    if (!roles.ok) return roles
    return ok({
      bot: keepConfirmed(parsed.data, old?.answers?.confirmed),
      old: read.bot,
      text: read.text,
    })
  }
  const planned = next()
  if (!planned.ok) return planned
  const clean = await checkSecrets(o, planned.data.bot)
  if (!clean.ok) return clean
  if (edit.progress && planned.data.bot.progress) {
    const trial = await tryProgress(o, planned.data.bot.progress)
    if (!trial.ok) return trial
  }
  return withWriteLock(o.home, async () => {
    const now = next()
    if (!now.ok) return now
    // 扫描过的必须就是要写的那一份。
    if (render(now.data.bot) !== render(planned.data.bot)) return changedMeanwhile(id)
    // 值都没变就不写：重写一遍会丢掉手写的注释。
    if (isDeepStrictEqual(now.data.bot, now.data.old)) return ok(now.data.bot)
    const saved = await save(
      o,
      id,
      { text: now.data.text },
      render(now.data.bot),
      `bot: 修改 ${id}`,
    )
    return saved.ok ? ok(now.data.bot) : saved
  })
}

/** 一个 bot 此刻的登记，和它的平台签收开没开（add-platform-signoff D7）。 */
export interface AnswersRegistration {
  bot: BotRegistration
  state: AnswersState
  /** 没登记 `answers` 为 null。 */
  digest: string | null
  /** 和它对应了同一个角色、也登记了 `answers` 的另一个 bot。 */
  clash: { bot: string; role: string } | null
}
export function readAnswersRegistration(home: string, id: string): Result<AnswersRegistration> {
  const read = readBot(home, id)
  if (read.state === 'absent') return botNotFound(id)
  if (read.state === 'invalid') return invalidBotFile(id, read.message)
  const all = readBots(home)
  if (!all.ok) return all
  const { bot } = read
  return ok({
    bot,
    state: answersState(bot, all.data.bots),
    digest: bot.progress?.answers === undefined ? null : answersDigest(bot),
    clash: answersRoleClash(bot, all.data.bots),
  })
}

/**
 * 写确认标记，只有这一处能写（D7）。`digest` 是本人试读时看到的那份登记的摘要，和此刻的不一致就不写。
 * 逐项核对过没过由调用方先看；已经启用的不重写，启用的时间不变。
 */
export async function confirmAnswers(
  o: RegistryOptions,
  id: string,
  digest: string,
  at: Date,
): Promise<Result<AnswersRegistration>> {
  return withWriteLock(o.home, async () => {
    const read = readBot(o.home, id)
    const now = readAnswersRegistration(o.home, id)
    if (!now.ok) return now
    if (read.state !== 'ok') return changedMeanwhile(id)
    const { bot, state } = now.data
    const { progress } = bot
    if (progress?.answers === undefined || now.data.digest !== digest) {
      return fail(
        'failure',
        'answers_not_enabled',
        '这份登记和你试读时的不一样了，没有启用。请重新试读一遍，再用新的摘要确认',
      )
    }
    if (state === 'on') return now
    const roles = now.data.clash
    if (roles !== null) {
      return invalid('没有启用', [
        {
          path: 'roles',
          message: `角色 ${roles.role} 同时对应 bot ${roles.bot}，两个都写了 progress.answers；请先让它只属于其中一个`,
        },
      ])
    }
    const confirmed = { digest, at: at.toISOString() }
    const next = { ...bot, progress: { ...progress, answers: { ...progress.answers, confirmed } } }
    const text = render(next)
    const saved = await save(o, id, { text: read.text }, text, `bot: 启用 ${id} 的平台签收`)
    return saved.ok ? ok({ ...now.data, bot: next, state: 'on' as const }) : saved
  })
}

/** 移除登记；写坏了的登记也能移除。存档不动。 */
export async function removeBot(o: RegistryOptions, id: string): Promise<Result<{ id: string }>> {
  return withWriteLock(o.home, async () => {
    const read = readBot(o.home, id)
    if (read.state === 'absent') return botNotFound(id)
    if (read.state === 'invalid' && read.denied) return invalidBotFile(id, read.message)
    const saved = await save(o, id, 'any', null, `bot: 移除 ${id}`)
    return saved.ok ? ok({ id }) : saved
  })
}

/** 取出的目标是不是在数据目录或任何登记的文件夹里。 */
export function insideKnownFolder(home: string, target: string): Result<boolean> {
  const all = readBots(home)
  if (!all.ok) return all
  const blocked = unknownRoots(all.data)
  if (!blocked.ok) return blocked
  return ok([home, ...all.data.roots].some((dir) => isWithin(target, dir)))
}
