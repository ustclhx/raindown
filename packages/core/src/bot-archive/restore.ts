import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { type GitOptions, git } from '../git.ts'
import { fail, ok, type Result } from '../result.ts'
import {
  BOT_FILE_LIMIT,
  BOT_FILES_MAX,
  BOT_TOTAL_MAX,
  type Collected,
  cmp,
  isBadName,
  isText,
  isWanted,
} from './collect.ts'
import { addLines, planLines } from './lines.ts'
import { excluder, samePath } from './names.ts'
import { RESTORE_PREFIX, type Replaced, replaceFiles } from './replace.ts'
import type {
  BotDiffLine,
  BotRegistration,
  BotRestoreBlock,
  BotRestoreChoice,
  BotRestoreFile,
  BotSkip,
} from './types.ts'
import {
  cutPatch,
  DIFF_FILE_CHARS,
  DIFF_FILE_LINES,
  DIFF_TOTAL_CHARS,
  DIFF_TOTAL_LINES,
  sha256,
} from './versions.ts'

/**
 * 退回（add-bot-restore D2–D4）：比出某一版和现在的文件夹差在哪，核对本人选的，算出要写的内容并放回去。
 * 存版、排队和提醒由 `archive.ts` 与中枢负责。
 */

type Bot = BotRegistration & { root: string }

/** 逐份扫描密钥，`names` 是另要扫的文件名：返回"第几份 → 命中的规则名"，文件名接在内容后面数。 */
export type ScanContents = (
  items: readonly (readonly [path: string, content: Buffer])[],
  names?: readonly string[],
) => Promise<Result<ReadonlyMap<number, string[]>>>

/** 那一版里的一个文件和它现在的样子。 */
export interface Compared {
  path: string
  old: Buffer
  /** 现在的内容；没有，或没存进来时为 null。 */
  current: Buffer | null
  /** 这个位置现在有东西（不一定是能存的文件）。 */
  exists: boolean
  blocked: BotRestoreBlock | null
  /** 名字像是有密钥：不给人看，也不能选。 */
  secretName: boolean
}

export interface Look {
  base: string
  /** 只有现在没有的和不同的，按路径排序。 */
  files: Compared[]
}

/** 这个名字按现在的规则会不会存；历史里可能有别人手工提交的文件。 */
const canHold = (path: string): boolean => {
  const names = path.split('/')
  return (
    isWanted(path) &&
    !names.some((n, i) => n.startsWith('.') || isBadName(n, names.slice(0, i + 1).join('/')))
  )
}

/** 看这些位置现在是什么。目录只列一次。 */
function placeReader(root: string) {
  const listed = new Map<string, Promise<string[]>>()
  const names = (dir: string) => {
    const found = listed.get(dir) ?? readdir(dir)
    listed.set(dir, found)
    return found
  }
  return async (path: string): Promise<'absent' | 'file' | 'link' | 'conflict'> => {
    let dir = root
    const parts = path.split('/')
    for (const [i, name] of parts.entries()) {
      const inside = await names(dir)
      if (i > 0 && inside.includes('.git')) return 'conflict'
      if (inside.some((n) => n !== name && samePath(n, name))) return 'conflict'
      if (!inside.includes(name)) return 'absent'
      dir = join(dir, name)
      const st = await lstat(dir)
      if (i < parts.length - 1) {
        if (!st.isDirectory()) return 'conflict'
      } else if (st.isSymbolicLink()) return 'link'
      else return st.isFile() ? 'file' : 'conflict'
    }
    return 'conflict'
  }
}

/** 比一遍。`old` 是那一版的全部内容（不含清单）。 */
export async function look(
  bot: Bot,
  commit: string,
  old: ReadonlyMap<string, Buffer>,
  { files: current, skips }: Collected,
  scan: ScanContents,
): Promise<Result<Look>> {
  const placeOf = placeReader(bot.root)
  const excluded = excluder(bot.exclude)
  const reasons = new Map(skips.list().map((s): [string, BotSkip['reason']] => [s.path, s.reason]))
  const seen: [string, string][] = []
  const files: Compared[] = []
  for (const path of [...old.keys()].filter(canHold).sort(cmp)) {
    const bytes = old.get(path) as Buffer
    const place = await placeOf(path)
    const now = current.get(path) ?? null
    const exists = place !== 'absent'
    let blocked: BotRestoreBlock | null = null
    if (excluded(path, false)) blocked = 'excluded'
    else if (place === 'conflict') blocked = 'path_conflict'
    else if (place === 'link') blocked = 'link'
    // 在，却没有存进来：太大和名字不能用的逐个记着，其余是读出来不是文字。
    else if (exists && now === null) blocked = reasons.get(path) ?? 'not_text'
    else if (bytes.length > BOT_FILE_LIMIT) blocked = 'too_large'
    else if (!isText(bytes)) blocked = 'not_text'
    seen.push([path, now === null ? `${place}:${blocked}` : sha256(now)])
    if (now?.equals(bytes) && place === 'file') continue
    files.push({ path, old: bytes, current: now, exists, blocked, secretName: false })
  }
  const toScan = files
    .filter((f) => f.blocked === null)
    .flatMap((f) => [
      { f, content: f.old },
      ...(f.current === null ? [] : [{ f, content: f.current }]),
    ])
  const scanned = await scan(
    toScan.map(({ f, content }) => [f.path, content] as const),
    files.map((f) => f.path),
  )
  if (!scanned.ok) return scanned
  for (const i of scanned.data.keys()) {
    const named = files[i - toScan.length]
    const f = named ?? (toScan[i] as (typeof toScan)[number]).f
    f.blocked = 'secret'
    if (named) f.secretName = true
  }

  const { dev, ino } = await lstat(bot.root, { bigint: true })
  const base = sha256(
    JSON.stringify([
      bot.id,
      commit,
      await realpath(bot.root),
      `${dev}:${ino}`,
      bot.exclude,
      bot.append_only,
      seen,
    ]),
  )
  return ok({ base, files })
}

const wholeAllowed = (bot: Bot, f: Compared) =>
  f.blocked === null && !(f.exists && bot.append_only.some((p) => samePath(p, f.path)))
const linesOf = (f: Compared): BotRestoreFile['lines'] =>
  f.blocked === null && f.current !== null && /\.md$/i.test(f.path)
    ? planLines(f.current, f.old)
    : []

/** 给本人看的样子；`full` 时差异不截短。 */
export async function describe(
  bot: Bot,
  files: readonly Compared[],
  full: boolean,
  o: { state: string; git?: GitOptions },
): Promise<Result<BotRestoreFile[]>> {
  const shown = files.filter((f) => f.blocked === null)
  const patches = await diffs(shown, o)
  if (!patches.ok) return patches
  // 名字像是有密钥的合成一条，路径留空，和存档清单里的写法一样。
  const unnamed = files.find((f) => f.secretName)
  let budget = { lines: DIFF_TOTAL_LINES, chars: DIFF_TOTAL_CHARS }
  return ok(
    [...(unnamed ? [{ ...unnamed, path: '' }] : []), ...files.filter((f) => !f.secretName)].map(
      (f) => {
        let cut: { hunks: BotDiffLine[][]; truncated: boolean } = { hunks: [], truncated: false }
        const patch = patches.data.get(f)
        if (patch !== undefined) {
          const max = full
            ? { lines: Number.POSITIVE_INFINITY, chars: Number.POSITIVE_INFINITY }
            : {
                lines: Math.min(budget.lines, DIFF_FILE_LINES),
                chars: Math.min(budget.chars, DIFF_FILE_CHARS),
              }
          const { lines, chars, ...rest } = cutPatch(patch, max)
          budget = { lines: budget.lines - lines, chars: budget.chars - chars }
          cut = rest
        }
        return {
          path: f.path,
          state: f.exists ? 'differs' : 'missing',
          blocked: f.blocked,
          whole: wholeAllowed(bot, f),
          lines: linesOf(f),
          ...cut,
        }
      },
    ),
  )
}

/** 从现在的内容到那一版的逐行差异。两边写进只有本人能进的临时文件夹再比，不碰 bot 的文件夹和知识库。 */
async function diffs(
  files: readonly Compared[],
  o: { state: string; git?: GitOptions },
): Promise<Result<Map<Compared, string>>> {
  if (files.length === 0) return ok(new Map())
  await mkdir(o.state, { recursive: true })
  const dir = await mkdtemp(join(o.state, 'bot-diff-'))
  try {
    for (const side of ['a', 'b']) await mkdir(join(dir, side))
    for (const [i, f] of files.entries()) {
      if (f.current !== null) await writeFile(join(dir, 'a', `${i}`), f.current)
      await writeFile(join(dir, 'b', `${i}`), f.old)
    }
    const chunks: Buffer[] = []
    const settings = ['core.autocrlf=false', 'diff.suppressBlankEmpty=false']
    const r = await git(
      dir,
      [
        ...[...settings, 'diff.interHunkContext=0'].flatMap((s) => ['-c', s]),
        'diff',
        '--no-index',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--text',
        '--unified=3',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        'a',
        'b',
      ],
      { ...o.git, stdoutChunks: chunks },
    )
    const out = new Map<Compared, string>()
    // 正文的行都以空格、加减号或反斜杠开头，行首的 "diff --git " 只会是文件之间的分界。
    for (const patch of `\n${Buffer.concat(chunks).toString('utf8')}`
      .split('\ndiff --git ')
      .slice(1)) {
      const file = files[Number(/^.+\/(\d+)\n/.exec(patch)?.[1])]
      if (file) out.set(file, patch)
    }
    // 有不同时退出码是 1。空文件找回来也有一段，只是没有正文。
    if (r.code !== 1 || out.size !== files.length)
      return fail('failure', 'git_failed', '比不出这一版和现在的文件差在哪，请稍后再试')
    return ok(out)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 上次没做完留下的文件夹；没有为 null。 */
export async function leftoverIn(root: string): Promise<string | null> {
  const items = await readdir(root, { withFileTypes: true })
  const found = items.filter((i) => i.isDirectory() && i.name.startsWith(RESTORE_PREFIX))
  return found[0] ? join(root, found[0].name) : null
}

export const botChanged = (): Result<never> =>
  fail(
    'failure',
    'bot_changed',
    'bot 的文件夹或登记在你看过之后有变化，一个文件都没有动，请重新打开再选',
  )
const blockedChoice = (message: string): Result<never> =>
  fail('failure', 'bot_restore_blocked', `${message}。一个文件都没有动`)

export interface Write {
  path: string
  bytes: Buffer
  current: Buffer | null
}

/** 核对本人选的，算出要写的内容；结果重新过大小和密钥检查。说明里不带文件名和内容。 */
export async function chosen(
  bot: Bot,
  { files }: Look,
  choices: readonly BotRestoreChoice[],
  now: ReadonlyMap<string, Buffer>,
  scan: ScanContents,
): Promise<Result<Write[]>> {
  if (choices.length === 0) return blockedChoice('没有选文件')
  if (new Set(choices.map((c) => c.path)).size !== choices.length)
    return blockedChoice('同一个文件选了两次')
  const writes: Write[] = []
  for (const { path, lines } of choices) {
    const f = files.find((x) => x.path === path)
    if (f === undefined) return blockedChoice('选的文件不在能退回的里面')
    if (f.blocked !== null) return blockedChoice('选的文件里有不能退回的')
    if (lines === undefined) {
      if (!wholeAllowed(bot, f))
        return blockedChoice('只能补行的文件不能整份换；多出来的内容请在平台上去掉')
      writes.push({ path, bytes: f.old, current: f.current })
      continue
    }
    const can = new Set(linesOf(f).map((l) => l.line))
    if (
      f.current === null ||
      lines.length === 0 ||
      new Set(lines).size !== lines.length ||
      !lines.every((l) => can.has(l))
    )
      return blockedChoice('选的行里有不能补的')
    writes.push({ path, bytes: addLines(f.current, f.old, lines), current: f.current })
  }
  const after = new Map([...now, ...writes.map((w): [string, Buffer] => [w.path, w.bytes])])
  if (
    writes.some((w) => w.bytes.length > BOT_FILE_LIMIT) ||
    after.size > BOT_FILES_MAX ||
    [...after.values()].reduce((n, b) => n + b.length, 0) > BOT_TOTAL_MAX
  )
    return blockedChoice('放回后会超过存档的大小上限')
  const scanned = await scan(writes.map((w) => [w.path, w.bytes] as const))
  if (!scanned.ok) return scanned
  return scanned.data.size > 0 ? blockedChoice('放回后的内容像是有密钥') : ok(writes)
}

/** 放回去。成功时原件还留着，存好版以后由调用方清掉。 */
export async function putBack(
  root: string,
  writes: readonly Write[],
): Promise<Result<Pick<Extract<Replaced, { ok: true }>, 'locate' | 'clean'>>> {
  const failed = fail(
    'failure',
    'bot_restore_failed',
    '没能把文件放回去，已经恢复成退回之前的样子。请等 bot 停下、看看磁盘是不是满了，再重新打开试一次',
  )
  const changes: Parameters<typeof replaceFiles>[1][number][] = []
  try {
    for (const { path, bytes, current } of writes) {
      const original =
        current === null
          ? null
          : { bytes: current, mode: (await lstat(join(root, path))).mode & 0o7777 }
      changes.push({ path, bytes, original })
    }
  } catch {
    return failed
  }
  const done = await replaceFiles(root, changes)
  if (done.ok) return ok(done)
  if (done.left.length === 0) return failed
  return fail(
    'failure',
    'bot_restore_partial',
    `没能把文件都放回去，有的也没能恢复原样。请核对列出的文件，现场都留在这个文件夹里${
      done.originals !== null && isAbsolute(done.originals)
        ? ''
        : '。bot 的文件夹刚才被挪动过，请按这个文件夹的名字找'
    }`,
    { left: done.left, originals: done.originals },
  )
}
