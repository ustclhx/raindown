import { constants } from 'node:fs'
import { type FileHandle, lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { RESTORE_PREFIX } from './replace.ts'
import { UNSAFE_NAME_RE } from './schema.ts'
import type { BotSkip, BotSkipReason, BotSyncFailure } from './types.ts'

/**
 * 从 bot 的文件夹里收文字（add-bot-archive D3、D4 第 1、2 步）。只读：不写、不删、不跟随任何链接。
 * 哪一部分读不了都让整轮失败，不能把读不到的当成删掉的。
 */

export const BOT_FILE_LIMIT = 256 * 1024
export const BOT_FILES_MAX = 3000
export const BOT_TOTAL_MAX = 32 * 1024 * 1024

export const MANIFEST_NAME = 'archive.json'
const SKILLS_PREFIX = 'skills/'

export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** 名字能不能收。`git~1` 是 `.git` 在另一种磁盘上的别名，Git 不收。 */
export const isBadName = (name: string, path: string): boolean =>
  UNSAFE_NAME_RE.test(name) || /^git~\d+$/i.test(name) || path.toLowerCase() === MANIFEST_NAME

/** 按位置和扩展名看收不收：任何地方的 `.md`，和 `skills/` 里的。 */
export const isWanted = (path: string): boolean =>
  /\.md$/i.test(path) || path.startsWith(SKILLS_PREFIX)

/** 一个文件此刻的样子；读之前、读之后、再列一次都要一模一样。 */
export interface Stamp {
  dev: bigint
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}

const sameStamp = (a: Stamp | undefined, b: Stamp | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs

/** 整轮不成的原因，从收集的深处直接抛到 `collect`。 */
class CollectFailure extends Error {
  constructor(readonly reason: BotSyncFailure) {
    super(reason)
  }
}

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code
const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP'])

/** 没收的合计：`hidden`、`not_text` 按目录累加，其余一项一条。 */
export class SkipTally {
  private readonly items = new Map<string, BotSkip>()
  add(path: string, reason: BotSkipReason, count = 1, rules: readonly string[] = []): void {
    const key = `${reason}\0${path}`
    const old = this.items.get(key)
    const all = [...new Set([...(old?.rules ?? []), ...rules])].sort()
    this.items.set(key, {
      path,
      reason,
      count: (old?.count ?? 0) + count,
      ...(all.length === 0 ? {} : { rules: all }),
    })
  }
  list(): BotSkip[] {
    return [...this.items.values()].sort((a, b) => cmp(a.path, b.path) || cmp(a.reason, b.reason))
  }
}

/** 在不区分大小写、也不区分字符组合方式的磁盘上会落到同一个名字的路径（含目录段只有大小写不同）。 */
export function clashingPaths(paths: Iterable<string>): Set<string> {
  const all = [...paths]
  const spellings = new Map<string, Set<string>>()
  const prefixes = (path: string) => {
    const segs = path.split('/')
    return segs.map((_, i) => segs.slice(0, i + 1).join('/'))
  }
  const fold = (s: string) => s.normalize('NFC').toLowerCase()
  for (const path of all) {
    for (const p of prefixes(path)) {
      const seen = spellings.get(fold(p)) ?? new Set<string>()
      spellings.set(fold(p), seen.add(p))
    }
  }
  return new Set(
    all.filter((path) => prefixes(path).some((p) => spellings.get(fold(p))?.size !== 1)),
  )
}

interface Listing {
  root: Stamp
  files: Map<string, Stamp>
  skips: SkipTally
  /** 列的过程中有东西消失或被换掉：这一份不能当真。 */
  raced: boolean
}

async function stampOf(path: string) {
  return lstat(path, { bigint: true })
}

/** 列一遍文件夹。 */
async function listFolder(root: string, exclude: readonly string[]): Promise<Listing> {
  const excluded = new Set(exclude.map((p) => p.replace(/\/$/, '')))
  const onlyDirs = new Set(exclude.filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1)))
  const skips = new SkipTally()
  const files = new Map<string, Stamp>()
  let raced = false

  const names = async (abs: string, top: boolean): Promise<string[] | null> => {
    try {
      const before = await stampOf(abs)
      if (!before.isDirectory()) {
        if (top) throw new CollectFailure('root_unavailable')
        return null
      }
      const items = await readdir(abs)
      const after = await stampOf(abs)
      return after.dev === before.dev && after.ino === before.ino ? items.sort(cmp) : null
    } catch (err) {
      if (err instanceof CollectFailure) throw err
      if (top) throw new CollectFailure('root_unavailable')
      if (GONE.has(codeOf(err) ?? '')) return null
      throw new CollectFailure('unreadable')
    }
  }

  const walk = async (rel: string, items: string[]): Promise<void> => {
    for (const name of items) {
      const path = rel === '' ? name : `${rel}/${name}`
      const abs = join(root, path)
      let st: Awaited<ReturnType<typeof stampOf>>
      try {
        st = await stampOf(abs)
      } catch (err) {
        // 名字里有还原不出来的字节时，按这个名字找不到它：不是消失了，是名字不能用。
        if (name.includes('\ufffd')) skips.add(path, 'bad_name')
        else if (GONE.has(codeOf(err) ?? '')) raced = true
        else throw new CollectFailure('unreadable')
        continue
      }
      const isDir = st.isDirectory()
      if (excluded.has(path) && (isDir || !onlyDirs.has(path))) {
        skips.add(isDir ? `${path}/` : path, 'excluded')
        continue
      }
      // 退回时放原件的文件夹：来了又走，不算 bot 的东西。
      if (rel === '' && name.startsWith(RESTORE_PREFIX)) continue
      if (name.startsWith('.')) {
        skips.add(rel, 'hidden')
        continue
      }
      if (st.isSymbolicLink()) {
        skips.add(path, 'link')
        continue
      }
      if (isBadName(name, path)) {
        skips.add(isDir ? `${path}/` : path, 'bad_name')
        continue
      }
      if (isDir) {
        const inside = await names(abs, false)
        if (inside === null) raced = true
        else if (inside.includes('.git')) skips.add(`${path}/`, 'link')
        else await walk(path, inside)
        continue
      }
      if (!st.isFile() || !isWanted(path)) {
        skips.add(rel, 'not_text')
        continue
      }
      if (st.size > BigInt(BOT_FILE_LIMIT)) {
        skips.add(path, 'too_large')
        continue
      }
      files.set(path, st)
    }
  }
  const top = await names(root, true)
  const rootStamp = await stampOf(root).catch(() => null)
  if (rootStamp === null) throw new CollectFailure('root_unavailable')
  if (top === null) raced = true
  else await walk('', top)
  for (const path of clashingPaths(files.keys())) {
    files.delete(path)
    skips.add(path, 'bad_name')
  }
  return { root: rootStamp, files, skips, raced }
}

/**
 * 读一个列出来的文件。不跟随链接打开，打开后核对它还是列的时候那一个、大小和修改时间没变，读完再核对一次；
 * 对不上返回 null（列完之后被改过或换掉了）。读不了时抛出整轮失败。
 */
export async function readListed(abs: string, want: Stamp): Promise<Buffer | null> {
  let fh: FileHandle | undefined
  try {
    // O_NONBLOCK：列完之后被换成管道时不会卡在打开上。
    fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = await fh.stat({ bigint: true })
    if (!st.isFile() || !sameStamp(st, want)) return null
    const size = Number(want.size)
    const buf = Buffer.alloc(size + 1)
    let n = 0
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n)
      if (bytesRead === 0) break
      n += bytesRead
    }
    if (n !== size || !sameStamp(await fh.stat({ bigint: true }), want)) return null
    return buf.subarray(0, size)
  } catch (err) {
    if (GONE.has(codeOf(err) ?? '')) return null
    throw new CollectFailure('unreadable')
  } finally {
    await fh?.close()
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false
  try {
    utf8.decode(bytes)
    return true
  } catch {
    return false
  }
}

export interface Collected {
  /** 可收的文件（还没过密钥扫描）：相对路径 → 读进来的那一份字节。 */
  files: Map<string, Buffer>
  skips: SkipTally
}

/** 收一遍：列、读、隔 `settleMs` 再列；有变就只重读变了的，再变就算 `unstable`。 */
export async function collectFolder(
  root: string,
  exclude: readonly string[],
  settleMs: number,
): Promise<{ ok: true; data: Collected } | { ok: false; reason: BotSyncFailure }> {
  /** 读过的：当时的样子与内容；`null` 是读出来不是文字。 */
  const got = new Map<string, { stamp: Stamp; bytes: Buffer | null }>()
  const readChanged = async (listing: Listing) => {
    for (const path of got.keys()) if (!listing.files.has(path)) got.delete(path)
    let bytes = 0
    let count = 0
    for (const [path, stamp] of listing.files) {
      if (!sameStamp(got.get(path)?.stamp, stamp)) {
        got.delete(path)
        const read = await readListed(join(root, path), stamp)
        if (read === null) continue
        got.set(path, { stamp, bytes: isText(read) ? read : null })
      }
      const kept = got.get(path)?.bytes
      if (kept == null) continue
      bytes += kept.length
      if (++count > BOT_FILES_MAX || bytes > BOT_TOTAL_MAX)
        throw new CollectFailure('archive_too_large')
    }
  }
  /** 再列一次，和手里读到的完全对得上。 */
  const settled = (before: Listing, now: Listing) =>
    !now.raced &&
    now.root.dev === before.root.dev &&
    now.root.ino === before.root.ino &&
    now.files.size === got.size &&
    [...now.files].every(([path, stamp]) => sameStamp(got.get(path)?.stamp, stamp))
  const wait = () => new Promise((r) => setTimeout(r, settleMs))

  try {
    let last = await listFolder(root, exclude)
    await readChanged(last)
    await wait()
    let now = await listFolder(root, exclude)
    if (!settled(last, now)) {
      last = now
      await readChanged(last)
      await wait()
      now = await listFolder(root, exclude)
      if (!settled(last, now)) return { ok: false, reason: 'unstable' }
    }
    const files = new Map<string, Buffer>()
    for (const [path, { bytes }] of got) {
      if (bytes !== null) files.set(path, bytes)
      else now.skips.add(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '', 'not_text')
    }
    return { ok: true, data: { files, skips: now.skips } }
  } catch (err) {
    return { ok: false, reason: err instanceof CollectFailure ? err.reason : 'unreadable' }
  }
}
