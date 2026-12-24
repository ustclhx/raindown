import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import fs from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { samePath } from './names.ts'

/** 放原件和新内容的临时文件夹：在 bot 的文件夹最外层，名字以它开头。 */
export const RESTORE_PREFIX = '.raindown-restore-'

interface Change {
  path: string
  bytes: Buffer
  original: { bytes: Buffer; mode: number } | null
}
/** `originals` 平时是完整路径；原处找不到自己建的那个文件夹时，只有它的名字。 */
export type Replaced =
  | {
      ok: true
      originals: string
      /** 原件现在在哪，写法同 `originals`。 */
      locate(): Promise<string>
      /** 删掉原件；有一份和换下时不同就都留着，返回它们在哪。 */
      clean(): Promise<string | null>
    }
  | {
      ok: false
      reason: 'changed' | 'unsafe_path' | 'write_failed'
      left: string[]
      originals: string | null
    }
type Dirs = Map<string, Stats>
/** 自己放进临时文件夹的一份；`path` 是它对应的文件，还没动过那个文件时为 null。 */
interface Kept {
  st: Stats
  bytes: Buffer
  path: string | null
}
const changed = new Error('changed')
const unsafe = new Error('unsafe_path')
const code = (err: unknown) => (err as NodeJS.ErrnoException).code
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino
const mode = (st: Stats) => st.mode & 0o7777

async function stat(path: string) {
  try {
    return await fs.lstat(path)
  } catch (err) {
    if (code(err) === 'ENOENT') return null
    throw err
  }
}

// 每次操作都从根重新逐级检查，恢复和清理也不沿用先前的检查结果。
async function inspect(root: string, path: string, create?: Dirs, owned?: Dirs) {
  if (!(await fs.lstat(root)).isDirectory()) throw unsafe
  const parts = path.split('/')
  let parent = root
  for (const [i, name] of parts.entries()) {
    if (!owned) {
      if ((await fs.readdir(parent)).some((s) => s !== name && samePath(s, name))) throw unsafe
    }
    const abs = join(parent, name)
    let st = await stat(abs)
    if (i === parts.length - 1) return st
    if (!st) {
      if (!create) throw changed
      await fs.mkdir(abs)
      st = await fs.lstat(abs)
      create.set(parts.slice(0, i + 1).join('/'), st)
    }
    if (!st.isDirectory()) throw unsafe
    const expected = owned?.get(parts.slice(0, i + 1).join('/'))
    if (expected && !same(st, expected)) throw changed
    parent = abs
  }
  throw unsafe
}

async function verify(root: string, path: string, expected: Stats, bytes: Buffer, owned?: Dirs) {
  const st = await inspect(root, path, undefined, owned)
  if (!st?.isFile() || !same(st, expected) || mode(st) !== mode(expected)) throw changed
  const file = await fs.open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!same(await file.stat(), expected) || !(await file.readFile()).equals(bytes)) throw changed
  } finally {
    await file.close()
  }
}

// 只移除自己建的、编号没变的空目录。
async function removeDirs(root: string, dirs: Dirs) {
  for (const [path, expected] of [...dirs].reverse()) {
    try {
      const st = await inspect(root, path, undefined, dirs)
      if (st?.isDirectory() && same(st, expected)) await fs.rmdir(join(root, path))
    } catch {
      // 清理失败只留下现场，不影响已放回的文件。
    }
  }
}

/**
 * 换文件（add-bot-restore D4 第 4–7 步）：先备齐新内容，再逐个把现在的文件挪进临时文件夹、核对挪走的确是看过的那份，
 * 用硬链接放上新的；最后读回。改名只用来挪进临时文件夹，放上去一律用遇到同名就失败的办法，所以不会盖掉别人刚写的。
 * 原件由调用方存版后才清理。
 */
export async function replaceFiles(root: string, changes: readonly Change[]): Promise<Replaced> {
  const folder = `${RESTORE_PREFIX}${randomUUID()}`
  const originals = join(root, folder)
  /** 临时文件夹里的目录和文件，以及补建的上级目录。 */
  const dirs: Dirs = new Map()
  const kept = new Map<string, Kept>()
  const created: Dirs = new Map()
  const left = new Set<string>()
  const staged: {
    change: Change
    fresh: string
    backup: string
    undo: string
    before: Stats | null
    written: Stats
  }[] = []
  const applied: typeof staged = []

  async function checkFolder() {
    if (!(await fs.lstat(root)).isDirectory()) throw unsafe
    const current = await fs.lstat(originals)
    if (!current.isDirectory() || !same(current, dirs.get(folder) as Stats)) throw unsafe
  }
  const locate = () =>
    checkFolder().then(
      () => originals,
      () => folder,
    )

  async function checkKept(at: string, { st, bytes, path }: Kept) {
    if (path !== null) return verify(root, at, st, bytes, dirs)
    // 没放上去的新内容可能只写了一半，是自己建的就行。
    const now = await inspect(root, at, undefined, dirs)
    if (!now?.isFile() || !same(now, st)) throw changed
  }
  /** 挪进来的里面，内容和挪进来时不同的是哪几个文件。 */
  async function altered(): Promise<string[]> {
    const paths: string[] = []
    for (const [at, item] of kept) {
      if (item.path === null) continue
      await checkKept(at, item).catch(() => paths.push(item.path as string))
    }
    return paths
  }
  /** 整批都没变才删，删每份之前再比一次；返回变了或删不掉的文件。 */
  async function clear(): Promise<string[]> {
    const stay = await altered()
    if (stay.length > 0) return stay
    for (const [at, item] of kept) {
      try {
        await checkKept(at, item)
        await fs.unlink(join(root, at))
        kept.delete(at)
      } catch {
        if (item.path !== null) stay.push(item.path)
      }
    }
    await removeDirs(root, dirs)
    return stay
  }

  /** 把临时文件夹里的一份放回原位，那里已经有东西就不放。放好后才拿掉临时文件夹里的名字。 */
  async function giveBack(at: string, path: string, expected?: Stats): Promise<boolean> {
    try {
      const [from, dest] = [join(root, at), join(root, path)]
      const st = await inspect(root, at, undefined, dirs)
      if (!st || (expected && !same(st, expected)) || (await inspect(root, path))) return false
      // 目录建不了硬链接，直接挪回：那里有文件或非空目录时改名会失败。
      if (st.isDirectory()) await fs.rename(from, dest)
      else {
        // 给链接建硬链接会落到它指的文件上，照原样重建一个。
        if (st.isSymbolicLink()) await fs.symlink(await fs.readlink(from), dest)
        else {
          await fs.link(from, dest)
          const now = await inspect(root, path)
          if (!now || !same(now, st)) return false
        }
        await fs.unlink(from)
      }
      kept.delete(at)
      return true
    } catch {
      return false
    }
  }

  /** 挪进临时文件夹，再核对挪走的是不是那一份；不是就放回原位并算失败。 */
  async function takeAway(path: string, at: string, st: Stats, bytes: Buffer) {
    await fs.rename(join(root, path), join(root, at))
    try {
      await verify(root, at, st, bytes, dirs)
    } catch {
      if (!(await giveBack(at, path))) left.add(path)
      throw changed
    }
    kept.set(at, { st, bytes, path })
  }

  try {
    for (const { path } of changes) {
      if (
        win32.isAbsolute(path) ||
        path.includes('\\') ||
        path.includes('\0') ||
        path.split('/').some((s) => !s || s === '.' || s === '..')
      )
        throw unsafe
    }
    if (!(await fs.lstat(root)).isDirectory()) throw unsafe
    await fs.mkdir(originals, { mode: 0o700 })
    dirs.set(folder, await fs.lstat(originals))
    for (const [i, change] of changes.entries()) {
      const { path, original, bytes } = change
      const fresh = `${folder}/new-${i}`
      const backup = `${folder}/originals/${path}`
      const undo = `${folder}/undo/${path}`
      await checkFolder()
      const file = await fs.open(join(root, fresh), 'wx')
      let written: Stats
      try {
        kept.set(fresh, { st: await file.stat(), bytes: Buffer.alloc(0), path: null })
        await fs.writeFile(file, bytes)
        if (original) await file.chmod(original.mode & 0o7777)
        written = await file.stat()
        kept.set(fresh, { st: written, bytes, path: null })
      } finally {
        await file.close()
      }
      await inspect(root, undo, dirs, dirs)
      let before: Stats | null = null
      if (original) {
        before = await inspect(root, path)
        if (!before) throw changed
        if (!before.isFile()) throw unsafe
        if (mode(before) !== (original.mode & 0o7777)) throw changed
        await inspect(root, backup, dirs, dirs)
        // 挪走之后要靠硬链接放回，先试一次；建不了就停在这里，什么都没动。
        const probe = join(originals, `probe-${i}`)
        await fs.link(join(root, path), probe)
        await fs.unlink(probe)
      }
      staged.push({ change, fresh, backup, undo, before, written })
    }
    for (const item of staged) {
      const { change, before, fresh, backup, written } = item
      const { path, original, bytes } = change
      await checkFolder()
      await verify(root, fresh, written, bytes, dirs)
      if (original && before) {
        await verify(root, path, before, original.bytes)
        await takeAway(path, backup, before, original.bytes)
      } else {
        const st = await inspect(root, path, created)
        if (st) throw st.isFile() ? changed : unsafe
      }
      try {
        await fs.link(join(root, fresh), join(root, path))
      } catch (err) {
        if (before && !(await giveBack(backup, path, before))) left.add(path)
        throw err
      }
      applied.push(item)
      // 放好的和这一份是同一个文件，只留放好的那个名字。
      await fs.unlink(join(root, fresh))
      kept.delete(fresh)
    }
    for (const { change, written } of staged) await verify(root, change.path, written, change.bytes)
    for (const { change, backup, before } of staged) {
      if (before && change.original) await verify(root, backup, before, change.original.bytes, dirs)
    }
    return {
      ok: true,
      originals,
      locate,
      clean: async () => ((await clear()).length > 0 ? locate() : null),
    }
  } catch (err) {
    for (const { change, written, fresh, backup, undo, before } of applied.reverse()) {
      const { path, bytes } = change
      try {
        // 放好后没来得及拿掉的那个名字，和放好的是同一个文件。
        if (kept.has(fresh)) {
          await fs.unlink(join(root, fresh))
          kept.delete(fresh)
        }
        await verify(root, path, written, bytes)
        await takeAway(path, undo, written, bytes)
        if (before && !(await giveBack(backup, path, before))) left.add(path)
      } catch {
        left.add(path)
      }
    }
    await removeDirs(root, created)
    // 撤下来的新文件被人接着写过，也要留着；别的文件没恢复成时同样要列出来。
    for (const path of await altered()) left.add(path)
    if (left.size === 0) for (const path of await clear()) left.add(path)
    const reason =
      err === unsafe
        ? 'unsafe_path'
        : err === changed || code(err) === 'EEXIST' || code(err) === 'ENOENT'
          ? 'changed'
          : 'write_failed'
    return {
      ok: false,
      reason,
      left: [...left],
      originals: left.size > 0 ? await locate() : null,
    }
  }
}
