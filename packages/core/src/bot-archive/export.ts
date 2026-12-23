import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { blobObjectId } from '../kb/git-read.ts'
import { fail, ok, type Result } from '../result.ts'
import { withWriteLock } from '../write/lock.ts'
import { MANIFEST_NAME } from './collect.ts'
import { insideKnownFolder } from './registry.ts'
import type { ArchiveTree, BotVersions } from './versions.ts'

/** 把一版取到空文件夹（add-bot-archive D9）：先写在旁边的临时文件夹，逐个核对，再一次换过去。 */

const badTarget = (message: string): Result<never> =>
  fail('usage', 'export_target_invalid', message)

async function checkTarget(home: string, to: string): Promise<Result<void>> {
  if (!isAbsolute(to)) return badTarget('要写目标文件夹的完整路径，从 / 开始')
  if (!(await stat(dirname(to)).catch(() => null))?.isDirectory())
    return badTarget('目标文件夹的上一级不存在，请先建好上一级文件夹')
  const st = await lstat(to).catch(() => null)
  if (st !== null) {
    if (!st.isDirectory()) return badTarget('目标不是文件夹，请换一个不存在的或空的文件夹')
    if ((await readdir(to).catch(() => null))?.length !== 0)
      return badTarget('目标文件夹里已经有东西，没有取出；请换一个不存在的或空的文件夹')
  }
  const inside = insideKnownFolder(home, to)
  if (!inside.ok) return inside
  return inside.data
    ? badTarget('目标不能在 Raindown 的数据目录或已登记的 bot 文件夹里，请换一个地方')
    : ok(undefined)
}

export async function exportTree(
  home: string,
  versions: BotVersions,
  tree: ArchiveTree,
  given: string,
): Promise<Result<{ files: number; bytes: number }>> {
  const to = isAbsolute(given) ? resolve(given) : given
  const paths = [...tree.files.keys()].filter((p) => p !== MANIFEST_NAME)
  const read = await versions.contents(tree.files, paths)
  if (!read.ok) return read
  // 新登记也要这把锁：从核对目标到换过去，中间不会有人把目标所在的地方登记给另一个 bot。
  return withWriteLock(home, () => writeOut(home, tree, read.data, to))
}

async function writeOut(
  home: string,
  tree: ArchiveTree,
  contents: ReadonlyMap<string, Buffer>,
  to: string,
): Promise<Result<{ files: number; bytes: number }>> {
  const target = await checkTarget(home, to)
  if (!target.ok) return target
  const paths = [...contents.keys()]
  const failed = fail(
    'failure',
    'export_failed',
    '没能取出，目标文件夹没有变化；请看看磁盘是不是满了、能不能写，然后重试',
  )
  // 名字固定长短，不接目标的名字：目标的名字可能已经到了上限。
  const tmp = join(dirname(to), `.raindown-${randomUUID()}`)
  try {
    // 里面是 bot 的记忆，文件夹只给本人开。
    await mkdir(tmp, { mode: 0o700 })
  } catch {
    return failed
  }
  try {
    for (const [path, bytes] of contents) {
      const abs = join(tmp, path)
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, bytes, { flag: 'wx', mode: 0o644 })
    }
    let bytes = 0
    for (const path of paths) {
      const back = await readFile(join(tmp, path))
      const oid = tree.files.get(path)?.oid as string
      if (blobObjectId(back, oid) !== oid) return failed
      bytes += back.length
    }
    const written = (await readdir(tmp, { recursive: true, withFileTypes: true })).filter((e) =>
      e.isFile(),
    ).length
    if (written !== paths.length) return failed
    // 目标在这期间有了东西时，换过去会失败，不会盖掉它。
    await rename(tmp, to)
    return ok({ files: paths.length, bytes })
  } catch {
    return failed
  } finally {
    // 清不掉也不改变结果：换过去了就没有它，没成时已经说了没取出。
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}
