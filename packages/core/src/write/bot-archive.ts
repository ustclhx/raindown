import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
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
 * - 动手前整个目录要和上一版（或这一轮要写成的样子，上次写到一半中断会留下它）一致；有别的改动、有没跟踪的文件、
 *   目录或上级是链接、大小写对不上，就停下（`archive_modified`）。
 * - 任何一步失败，只把这一轮写过的路径和暂存项恢复到之前。
 */

export interface ArchiveCommit {
  id: string
  /** 上一版所在的提交（固定为父提交）；仓库还没有提交时为 null。 */
  head: string | null
  /** 上一版的全部文件：相对这个 bot 目录的路径 → 对象号与权限。 */
  before: ReadonlyMap<string, { oid: string; mode: string }>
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

/** 工作区里现在有的文件：路径 → 对象号。见到链接、嵌套仓库或其他对象就停下。 */
async function worktreeFiles(root: string, like: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const walk = async (rel: string): Promise<void> => {
    for (const item of await readdir(join(root, rel), { withFileTypes: true })) {
      const path = rel === '' ? item.name : `${rel}/${item.name}`
      // 用访达打开过文件夹就会有，不是使用者写的内容，也不会被存进去。
      if (item.name === '.DS_Store') continue
      if (item.isDirectory()) await walk(path)
      else if (item.isFile()) out.set(path, blobObjectId(await readPlain(join(root, path)), like))
      else throw new Stop('archive_modified')
    }
  }
  await walk('')
  return out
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
  const want = new Map<string, string | null>()
  for (const path of change.deletes) want.set(path, null)
  for (const [path, bytes] of change.puts) want.set(path, blobObjectId(bytes, like))

  const indexNow = async (): Promise<Map<string, { mode: string; oid: string }>> => {
    const r = await git(
      brain,
      ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', repoDir],
      gitOpts,
    )
    if (r.code !== 0) throw new Stop('write_failed')
    const out = new Map<string, { mode: string; oid: string }>()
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
  /** 改暂存区里这些路径；删除先做，免得同名的文件与目录互相挡住。 */
  const setIndex = async (entries: [string, { mode: string; oid: string } | undefined][]) => {
    const line = ([path, e]: (typeof entries)[number]) =>
      e === undefined
        ? `0 ${'0'.repeat(like.length)}\t${repoDir}/${path}\0`
        : `${e.mode} ${e.oid}\t${repoDir}/${path}\0`
    const input = [
      ...entries.filter(([, e]) => e === undefined),
      ...entries.filter(([, e]) => e !== undefined),
    ]
      .map(line)
      .join('')
    const r = await git(brain, ['update-index', '-z', '--index-info'], { ...gitOpts, input })
    if (r.code !== 0) throw new Stop('write_failed')
  }

  /** 每个路径现在的内容只能是上一版的，或者已经是这一轮要写成的。 */
  const checkUntouched = (now: ReadonlyMap<string, string>) => {
    for (const path of new Set([...now.keys(), ...change.before.keys()])) {
      const at = now.get(path) ?? null
      if (at === (change.before.get(path)?.oid ?? null)) continue
      if (!want.has(path) || at !== want.get(path)) throw new Stop('archive_modified')
    }
  }

  /** 动手前每个动过的路径的样子，失败时照它恢复。 */
  const originals = new Map<string, { bytes: Buffer; mode: number } | null>()
  const createdDirs: string[] = []
  let indexBefore: Map<string, { mode: string; oid: string }> | undefined
  let staging: string | undefined

  const restore = async () => {
    // 只碰现在仍是这一轮写成的样子的路径：没轮到的不用动，期间被别人改过的不能动。
    const ours: string[] = []
    for (const path of originals.keys()) {
      const now = await readPlain(join(root, path)).then(
        (bytes) => blobObjectId(bytes, like),
        () => null,
      )
      if (now === want.get(path)) ours.push(path)
    }
    for (const path of ours) if (want.get(path) !== null) await unlink(join(root, path))
    for (const dir of createdDirs.reverse()) await rmdir(dir).catch(() => {})
    for (const path of ours) {
      const before = originals.get(path)
      if (!before) continue
      const abs = join(root, path)
      await mkdir(dirname(abs), { recursive: true })
      const tmp = `${abs}.${randomUUID()}.tmp`
      await writeFile(tmp, before.bytes, { flag: 'wx', mode: before.mode })
      await rename(tmp, abs)
    }
    if (indexBefore) {
      const saved = indexBefore
      await setIndex([...want.keys()].map((path) => [path, saved.get(path)]))
    }
  }

  try {
    const head = await readHeadCommit(brain, gitOpts)
    if (!head.ok || head.data !== change.head) throw new Stop('unstable')
    const staged = await indexNow()
    checkUntouched(new Map([...staged].map(([path, e]) => [path, e.oid])))
    const exists = await archiveFolderExists(brain, change.id)
    checkUntouched(exists ? await worktreeFiles(root, like) : new Map())

    // 先把要写的都落到同一个磁盘上的临时目录，再逐个换进去：中断时留下的只会是整份文件。
    await mkdir(state, { recursive: true })
    staging = await mkdtemp(join(state, 'bot-archive-'))
    const puts = [...change.puts]
    for (const [i, [, bytes]] of puts.entries()) {
      const tmp = join(staging, String(i))
      await writeFile(tmp, bytes, { flag: 'wx' })
      await chmod(tmp, 0o644)
    }

    const remember = async (path: string) => {
      const abs = join(root, path)
      const st = await lstat(abs).catch(() => null)
      originals.set(
        path,
        st === null ? null : { bytes: await readPlain(abs), mode: st.mode & 0o7777 },
      )
      return st !== null
    }
    // 删除在前：只改了大小写的改名、文件变成目录，都要先把旧的挪开。
    for (const path of change.deletes) {
      if (!(await remember(path))) {
        originals.delete(path)
        continue
      }
      await unlink(join(root, path))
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
      await remember(path)
      await rename(join(staging, String(i)), abs)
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

    if (puts.length > 0) {
      const hashed = await git(brain, ['hash-object', '-w', '--no-filters', '--stdin-paths'], {
        ...gitOpts,
        input: puts.map(([path]) => `${repoDir}/${path}\n`).join(''),
      })
      // 存进 Git 的必须就是扫描过的那一份字节。
      if (
        hashed.code !== 0 ||
        hashed.stdout.trim().split('\n').join() !== puts.map(([path]) => want.get(path)).join()
      )
        throw new Stop('write_failed')
    }

    const entries = [...want].map(([path, oid]) => ({ path, mode: MODE, oid }))
    indexBefore = staged
    await setIndex(
      entries.map(({ path, mode, oid }) => [path, oid === null ? undefined : { mode, oid }]),
    )
    const date = gitDate(change.now)
    const committed = await gitCommit(brain, {
      ...gitOpts,
      env: { ...(gitOpts.env ?? process.env), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      message: change.message,
      author: raindownAuthor('system'),
      snapshot: {
        head: change.head,
        entries: [...entries]
          .sort((a, b) => Number(a.oid !== null) - Number(b.oid !== null))
          .map((e) => ({ ...e, path: `${repoDir}/${e.path}` })),
      },
    })
    if (!committed.ok) throw new Stop('write_failed')
    return { ok: true, sha: committed.data.sha }
  } catch (err) {
    await restore().catch(() => {})
    return { ok: false, reason: err instanceof Stop ? err.reason : 'write_failed' }
  } finally {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true })
  }
}
