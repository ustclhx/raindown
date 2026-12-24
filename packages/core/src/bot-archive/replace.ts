import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import fs from 'node:fs/promises'
import { join, win32 } from 'node:path'

/** 放原件和新内容的临时文件夹：在 bot 的文件夹最外层，名字以它开头。 */
export const RESTORE_PREFIX = '.raindown-restore-'

interface Change {
  path: string
  bytes: Buffer
  original: { bytes: Buffer; mode: number } | null
}
type Failure = {
  ok: false
  reason: 'changed' | 'unsafe_path' | 'write_failed'
  left: string[]
  originals: string | null
}
type Saved = { ok: true; originals: string; clean(): Promise<void> }
type Entries = Map<string, Stats>
const changed = new Error('changed')
const unsafe = new Error('unsafe_path')
const code = (err: unknown) => (err as NodeJS.ErrnoException).code
const fold = (name: string) => name.normalize('NFC').toLowerCase()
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
async function inspect(root: string, path: string, create?: Entries, owned?: Entries) {
  if (!(await fs.lstat(root)).isDirectory()) throw unsafe
  const parts = path.split('/')
  let parent = root
  for (const [i, name] of parts.entries()) {
    if (!owned) {
      const key = fold(name)
      if ((await fs.readdir(parent)).some((s) => s !== name && fold(s) === key)) throw unsafe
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

async function verify(root: string, path: string, expected: Stats, bytes: Buffer) {
  const st = await inspect(root, path)
  if (!st?.isFile() || !same(st, expected) || mode(st) !== mode(expected)) throw changed
  const file = await fs.open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!same(await file.stat(), expected) || !(await file.readFile()).equals(bytes)) throw changed
  } finally {
    await file.close()
  }
}

// 只移除自己建的、编号没变的文件和空目录。陌生内容及其上级留下。
async function removeOwned(root: string, entries: Entries) {
  for (const [path, expected] of [...entries].reverse()) {
    try {
      const st = await inspect(root, path, undefined, entries)
      if (!st || !same(st, expected)) continue
      if (st.isDirectory()) await fs.rmdir(join(root, path))
      else if (st.isFile()) await fs.unlink(join(root, path))
    } catch {
      // 清理失败只留下现场，不影响已放回的文件。
    }
  }
}

/** 先备齐新旧两份，再换、读回。调用方存版后才清理原件。 */
export async function replaceFiles(
  root: string,
  changes: readonly Change[],
): Promise<Saved | Failure> {
  const folder = `${RESTORE_PREFIX}${randomUUID()}`
  const originals = join(root, folder)
  const temporary: Entries = new Map()
  const created: Entries = new Map()
  const clean = () => removeOwned(root, temporary)
  const staged: {
    change: Change
    fresh: string
    backup: string
    before: Stats | null
    written: Stats
  }[] = []
  const applied: typeof staged = []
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
    const directory = await fs.lstat(originals)
    temporary.set(folder, directory)
    async function checkFolder() {
      if (!(await fs.lstat(root)).isDirectory()) throw unsafe
      const current = await fs.lstat(originals)
      if (!current.isDirectory() || !same(current, directory)) throw unsafe
    }
    for (const [i, change] of changes.entries()) {
      const { path, original, bytes } = change
      const fresh = `${folder}/new-${i}`
      const backup = `${folder}/originals/${path}`
      await checkFolder()
      const file = await fs.open(join(root, fresh), 'wx')
      let written: Stats
      try {
        temporary.set(fresh, await file.stat())
        await fs.writeFile(file, bytes)
        if (original) await file.chmod(original.mode & 0o7777)
        written = await file.stat()
      } finally {
        await file.close()
      }
      let before: Stats | null = null
      if (original) {
        before = await inspect(root, path)
        if (!before) throw changed
        if (!before.isFile()) throw unsafe
        if (mode(before) !== (original.mode & 0o7777)) throw changed
        await inspect(root, backup, temporary, temporary)
        await fs.link(join(root, path), join(root, backup))
        temporary.set(backup, before)
      }
      staged.push({ change, fresh, backup, before, written })
    }
    for (const item of staged) {
      const {
        change: { path, original },
        before,
        fresh,
      } = item
      await checkFolder()
      const source = await fs.lstat(join(root, fresh))
      if (!source.isFile() || !same(source, item.written)) throw changed
      const dest = join(root, path)
      if (original && before) {
        await verify(root, path, before, original.bytes)
        await fs.rename(join(root, fresh), dest)
      } else {
        const st = await inspect(root, path, created)
        if (st) throw st.isFile() ? changed : unsafe
        await fs.link(join(root, fresh), dest)
      }
      applied.push(item)
    }
    for (const { change, written } of staged) await verify(root, change.path, written, change.bytes)
    for (const { change, backup, before } of staged) {
      if (before && change.original) await verify(root, backup, before, change.original.bytes)
    }
    return { ok: true, originals, clean }
  } catch (err) {
    const left: string[] = []
    for (const {
      change: { path, bytes },
      written,
      backup,
      before,
    } of applied.reverse()) {
      try {
        await verify(root, path, written, bytes)
        if (before) {
          const saved = await inspect(root, backup, undefined, temporary)
          if (!saved?.isFile() || !same(saved, before)) throw changed
          await fs.rename(join(root, backup), join(root, path))
        } else await fs.unlink(join(root, path))
      } catch {
        left.push(path)
      }
    }
    await removeOwned(root, created)
    if (!left.length) await clean()
    const reason =
      err === unsafe
        ? 'unsafe_path'
        : err === changed || code(err) === 'EEXIST' || code(err) === 'ENOENT'
          ? 'changed'
          : 'write_failed'
    return { ok: false, reason, left, originals: left.length ? originals : null }
  }
}
