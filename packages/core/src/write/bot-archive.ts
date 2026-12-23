import { constants } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BotSyncFailure } from '../bot-archive/types.ts'
import { type GitOptions, git, gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { blobObjectId, readHeadCommit } from '../kb/git-read.ts'
import { BOT_ARCHIVE_DIR } from '../kb/paths.ts'

/**
 * 存档的提交（add-bot-archive D4 第 4–7 步）。调用方必须持统一写锁，并已核对上一版没变。
 *
 * - 只写 `bots/<标识>/` 下这一轮算好的路径，只提交这些路径。父提交和内容都是固定的：文件内容按原字节存成 Git 对象、
 *   核对对象号后用临时索引提交，不经过忽略规则和换行转换，也不会带走使用者暂存的别的改动。
 * - 动手前整个目录（工作区与暂存区的路径、内容、执行位）要和上一版一致，否则停下（`archive_modified`）。
 *   替换或删除每个文件时，先把它整个挪到临时目录、核对挪走的就是上一版的那份，再放新的；对不上就放回去停下。
 * - 任何一步失败，逐个路径撤回：只撤回仍是这一轮写成的样子的，一个撤不回不影响别的。没撤干净返回 `restore_failed`。
 */

/** 一个文件：对象号与权限（`100644`、`100755`）。 */
export interface ArchiveFile {
  oid: string
  mode: string
}
type Files = ReadonlyMap<string, ArchiveFile>

export interface ArchiveCommit {
  id: string
  /** 上一版所在的提交（固定为父提交）；仓库还没有提交时为 null。 */
  head: string | null
  /** 上一版的全部文件：相对这个 bot 目录的路径 → 对象号与权限。 */
  before: Files
  /** 要写入的文件（新增或改动）。 */
  puts: ReadonlyMap<string, Buffer>
  deletes: readonly string[]
  message: string
  now: Date
  git?: GitOptions
}

export type ArchiveCommitResult = { ok: true; sha: string } | { ok: false; reason: BotSyncFailure }

const MODE = '100644'
const EMPTY = '0'.repeat(40)

class Stop extends Error {
  constructor(readonly reason: BotSyncFailure) {
    super(reason)
  }
}

/** 打开时不跟随链接，读出原字节。 */
async function readPlain(abs: string): Promise<Buffer> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return await fh.readFile()
  } finally {
    await fh.close()
  }
}

/** 逐级核对 `brain/bots/<标识>`：每一级名字逐字相同、是真的目录。还不存在返回 false，不对就停下。 */
async function archiveFolderExists(brain: string, id: string): Promise<boolean> {
  let abs = brain
  if (!(await lstat(brain)).isDirectory()) throw new Stop('archive_modified')
  for (const name of [BOT_ARCHIVE_DIR, id]) {
    const names = await readdir(abs)
    abs = join(abs, name)
    const st = await lstat(abs).catch(() => null)
    if (st === null) return false
    if (!names.includes(name) || !st.isDirectory()) throw new Stop('archive_modified')
  }
  return true
}

const same = (a: ArchiveFile | null | undefined, b: ArchiveFile | null | undefined): boolean =>
  (a ?? null) === null || (b ?? null) === null
    ? (a ?? null) === (b ?? null)
    : a?.oid === b?.oid && a?.mode === b?.mode

const sameFiles = (a: Files, b: Files): boolean =>
  a.size === b.size && [...a].every(([path, file]) => same(file, b.get(path)))

/** 磁盘上这个位置现在是什么：普通文件、没有，或别的东西（目录、链接）。 */
async function fileAt(abs: string, like: string): Promise<ArchiveFile | null | 'other'> {
  const st = await lstat(abs).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null
    throw err
  })
  if (st === null) return null
  if (!st.isFile()) return 'other'
  return {
    oid: blobObjectId(await readPlain(abs), like),
    mode: st.mode & 0o100 ? '100755' : MODE,
  }
}

/** 工作区里现在有的文件。见到链接、嵌套仓库或其他对象就停下。 */
async function worktreeFiles(root: string, like: string): Promise<Files> {
  const out = new Map<string, ArchiveFile>()
  const walk = async (rel: string): Promise<void> => {
    for (const item of await readdir(join(root, rel), { withFileTypes: true })) {
      const path = rel === '' ? item.name : `${rel}/${item.name}`
      // 用访达打开过文件夹就会有，不是使用者写的内容，也不会被存进去。
      if (item.name === '.DS_Store') continue
      if (item.isDirectory()) {
        await walk(path)
        continue
      }
      const file = await fileAt(join(root, path), like)
      if (file === null || file === 'other') throw new Stop('archive_modified')
      out.set(path, file)
    }
  }
  await walk('')
  return out
}

/** 暂存区里这个 bot 目录下的全部项。 */
async function stagedFiles(brain: string, id: string, gitOpts: GitOptions): Promise<Files> {
  const repoDir = `${BOT_ARCHIVE_DIR}/${id}`
  const r = await git(
    brain,
    ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', repoDir],
    gitOpts,
  )
  if (r.code !== 0) throw new Stop('write_failed')
  const out = new Map<string, ArchiveFile>()
  for (const line of r.stdout.split('\0')) {
    if (line === '') continue
    const m = /^(\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(line)
    const path = m?.[4] as string
    // 有没解决的合并冲突，或目录本身被暂存成了别的东西。
    if (m?.[3] !== '0' || !path.startsWith(`${repoDir}/`)) throw new Stop('archive_modified')
    out.set(path.slice(repoDir.length + 1), { mode: m[1] as string, oid: m[2] as string })
  }
  return out
}

/** 目录、工作区、暂存区都和上一版一致，否则停下。 */
async function requireUntouched(
  brain: string,
  id: string,
  before: Files,
  like: string,
  gitOpts: GitOptions,
): Promise<void> {
  const exists = await archiveFolderExists(brain, id)
  const work = exists ? await worktreeFiles(join(brain, BOT_ARCHIVE_DIR, id), like) : new Map()
  if (!sameFiles(work, before) || !sameFiles(await stagedFiles(brain, id, gitOpts), before))
    throw new Stop('archive_modified')
}

/** 存档目录里有没有不是 Raindown 写的改动；没有返回 null。只读，没有变化的那一轮也要核对。 */
export async function archiveProblem(
  home: string,
  o: Pick<ArchiveCommit, 'id' | 'head' | 'before' | 'git'>,
): Promise<BotSyncFailure | null> {
  try {
    const { brain } = raindownPaths(home)
    await requireUntouched(brain, o.id, o.before, o.head ?? EMPTY, o.git ?? {})
    return null
  } catch (err) {
    return err instanceof Stop ? err.reason : 'write_failed'
  }
}

/** 使用者本地时间写进提交，和其他提交一致。 */
function gitDate(d: Date): string {
  const offset = -d.getTimezoneOffset()
  const pad = (n: number) => String(Math.floor(n)).padStart(2, '0')
  const abs = Math.abs(offset)
  return `${Math.floor(d.getTime() / 1000)} ${offset < 0 ? '-' : '+'}${pad(abs / 60)}${pad(abs % 60)}`
}

export async function commitBotArchive(
  home: string,
  change: ArchiveCommit,
): Promise<ArchiveCommitResult> {
  const { brain, state } = raindownPaths(home)
  const gitOpts = change.git ?? {}
  const repoDir = `${BOT_ARCHIVE_DIR}/${change.id}`
  const root = join(brain, repoDir)
  const like = change.head ?? EMPTY
  /** 这一轮之后每个动过的路径该是什么；null 是没有。 */
  const want = new Map<string, ArchiveFile | null>()
  for (const path of change.deletes) want.set(path, null)
  for (const [path, bytes] of change.puts)
    want.set(path, { oid: blobObjectId(bytes, like), mode: MODE })

  /** 改暂存区里这些路径；删除先做，免得同名的文件与目录互相挡住。 */
  const setIndex = async (entries: [string, ArchiveFile | null][]) => {
    if (entries.length === 0) return
    const input = [
      ...entries.filter(([, e]) => e === null),
      ...entries.filter(([, e]) => e !== null),
    ]
      .map(
        ([path, e]) => `${e?.mode ?? 0} ${e?.oid ?? '0'.repeat(like.length)}\t${repoDir}/${path}\0`,
      )
      .join('')
    const r = await git(brain, ['update-index', '-z', '--index-info'], { ...gitOpts, input })
    if (r.code !== 0) throw new Stop('write_failed')
  }

  let staging = ''
  let taken = 0
  /** 挪走了别人的文件却放不回去：它还在临时目录里，不能跟着删掉。 */
  let stranded = false
  /**
   * 把一个位置上的文件挪进临时目录并核对挪走的就是 `expected`，返回它现在的位置；对不上就原样放回去，返回 null。
   * 先挪再核对：核对过的和拿走的是同一份，中间插不进别的改动。临时目录里用编号当名字，不受原名长短影响。
   */
  const take = async (abs: string, expected: ArchiveFile): Promise<string | null> => {
    const moved = join(staging, `old-${taken++}`)
    try {
      await rename(abs, moved)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
    const found = await fileAt(moved, like)
    if (found !== null && found !== 'other' && same(found, expected)) return moved
    try {
      // 普通文件用硬链接放回：原位置刚好又有了新文件时不盖掉它。
      if (found === 'other') await rename(moved, abs)
      else await link(moved, abs)
    } catch (err) {
      stranded = true
      throw err
    }
    return null
  }

  /** 这一轮动过的路径，和挪走的原件在哪（原来没有时为 null）。 */
  const touched: { path: string; original: string | null; put: boolean }[] = []
  const createdDirs: string[] = []
  let indexTouched = false

  /** 撤回这一轮做过的；全部撤干净返回 true。 */
  const restore = async (): Promise<boolean> => {
    let clean = true
    const attempt = async (step: () => Promise<unknown>) => {
      await step().catch(() => {
        clean = false
      })
    }
    const ours = new Set<string>()
    for (const { path, put } of touched) {
      await attempt(async () => {
        // 期间被别人改过的不能动：那是他的内容，原来的那份在历史里。
        const gone = put ? await take(join(root, path), want.get(path) as ArchiveFile) : ''
        if (gone !== null) ours.add(path)
      })
    }
    for (const dir of createdDirs.reverse()) await rmdir(dir).catch(() => {})
    for (const { path, original } of touched) {
      if (original === null || !ours.has(path)) continue
      await attempt(async () => {
        await mkdir(dirname(join(root, path)), { recursive: true })
        await link(original, join(root, path)).catch((err: NodeJS.ErrnoException) => {
          // 期间这里有了别人的新文件：留着它，原来的那份在历史里。
          if (err.code !== 'EEXIST') throw err
        })
      })
    }
    if (indexTouched) {
      await attempt(async () => {
        const now = await stagedFiles(brain, change.id, gitOpts)
        await setIndex(
          [...want]
            .filter(([path, e]) => same(now.get(path), e))
            .map(([path]) => [path, change.before.get(path) ?? null]),
        )
      })
    }
    return clean
  }

  try {
    const head = await readHeadCommit(brain, gitOpts)
    if (!head.ok || head.data !== change.head) throw new Stop('unstable')

    // 先把要写的都落到同一个磁盘上的临时目录，再逐个换进去：中断时留下的只会是整份文件。
    await mkdir(state, { recursive: true })
    staging = await mkdtemp(join(state, 'bot-archive-'))
    const puts = [...change.puts]
    for (const [i, [, bytes]] of puts.entries()) {
      const tmp = join(staging, `new-${i}`)
      await writeFile(tmp, bytes, { flag: 'wx' })
      await chmod(tmp, 0o644)
    }
    if (puts.length > 0) {
      const hashed = await git(brain, ['hash-object', '-w', '--no-filters', '--stdin-paths'], {
        ...gitOpts,
        input: puts.map((_, i) => `${join(staging, `new-${i}`)}\n`).join(''),
      })
      // 存进 Git 的必须就是扫描过的那一份字节。
      if (
        hashed.code !== 0 ||
        hashed.stdout.trim().split('\n').join() !== puts.map(([path]) => want.get(path)?.oid).join()
      )
        throw new Stop('write_failed')
    }
    await requireUntouched(brain, change.id, change.before, like, gitOpts)

    /** 挪走上一版的这个文件；磁盘上的已经不是它时停下。 */
    const takeOld = async (path: string): Promise<string | null> => {
      const old = change.before.get(path)
      if (old === undefined) return null
      const original = await take(join(root, path), old)
      if (original === null) throw new Stop('archive_modified')
      return original
    }
    // 删除在前：只改了大小写的改名、文件变成目录，都要先把旧的挪开。
    for (const path of change.deletes) {
      touched.push({ path, original: await takeOld(path), put: false })
      for (let dir = dirname(join(root, path)); dir !== root; dir = dirname(dir)) {
        // 还有别的文件的目录删不掉，正好停在这里。
        if (
          !(await rmdir(dir).then(
            () => true,
            () => false,
          ))
        )
          break
      }
    }
    for (const [i, [path]] of puts.entries()) {
      const abs = join(root, path)
      const missing: string[] = []
      for (
        let dir = dirname(abs);
        (await lstat(dir).catch(() => null)) === null;
        dir = dirname(dir)
      )
        missing.push(dir)
      for (const dir of missing.reverse()) {
        await mkdir(dir)
        createdDirs.push(dir)
      }
      const entry = { path, original: await takeOld(path), put: false }
      touched.push(entry)
      try {
        // 硬链接是排他的：这个位置刚好有了别的文件时不会盖掉它。
        await link(join(staging, `new-${i}`), abs)
      } catch (err) {
        throw (err as NodeJS.ErrnoException).code === 'EEXIST' ? new Stop('archive_modified') : err
      }
      entry.put = true
    }

    // 磁盘上的名字要和来源逐字节相同（有的磁盘会改写名字，或落到大小写不同的旧名字上）。
    const names = new Map<string, Set<string>>()
    for (const [path] of puts) {
      let dir = root
      for (const name of path.split('/')) {
        const listed = names.get(dir) ?? new Set(await readdir(dir))
        names.set(dir, listed)
        if (!listed.has(name)) throw new Stop('write_failed')
        dir = join(dir, name)
      }
    }

    // 暂存区照 write/knowledge.ts：写之前再核对一次，写之后核对就是要提交的样子。
    if (!sameFiles(await stagedFiles(brain, change.id, gitOpts), change.before))
      throw new Stop('archive_modified')
    indexTouched = true
    await setIndex([...want])
    const after = await stagedFiles(brain, change.id, gitOpts)
    if (![...want].every(([path, e]) => same(after.get(path), e)))
      throw new Stop('archive_modified')

    const date = gitDate(change.now)
    const committed = await gitCommit(brain, {
      ...gitOpts,
      env: { ...(gitOpts.env ?? process.env), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      message: change.message,
      author: raindownAuthor('system'),
      snapshot: {
        head: change.head,
        entries: [...want]
          .sort(([, a], [, b]) => Number(a !== null) - Number(b !== null))
          .map(([path, e]) => ({
            path: `${repoDir}/${path}`,
            mode: MODE,
            oid: e?.oid ?? null,
          })),
      },
    })
    if (!committed.ok) throw new Stop('write_failed')
    return { ok: true, sha: committed.data.sha }
  } catch (err) {
    if (!(await restore()) || stranded) return { ok: false, reason: 'restore_failed' }
    return { ok: false, reason: err instanceof Stop ? err.reason : 'write_failed' }
  } finally {
    if (staging !== '' && !stranded) await rm(staging, { recursive: true, force: true })
  }
}
