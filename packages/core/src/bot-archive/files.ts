import { constants } from 'node:fs'
import { link, lstat, open, rename } from 'node:fs/promises'
import { blobObjectId } from '../kb/git-read.ts'

/**
 * 核对和换掉磁盘上的一个文件（add-bot-archive D2、D4）：存档与登记文件共用。换之前先把原来那份整个挪走，
 * 核对挪走的就是预期的；对不上、读不了都放回去，放回时不盖掉刚好新出现的文件。
 */

/** 一个文件：对象号与权限（`100644`、`100755`）。 */
export interface FileVersion {
  oid: string
  mode: string
}

export const sameFile = (
  a: FileVersion | null | undefined,
  b: FileVersion | null | undefined,
): boolean => a?.oid === b?.oid && a?.mode === b?.mode

/** 挪走了却放不回去：文件还在 `moved`，不能删。 */
export class StrandedFile extends Error {
  constructor(readonly moved: string) {
    super('stranded')
  }
}

const absent = (err: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')

/** 打开时不跟随链接，读出原字节。 */
async function readPlain(abs: string): Promise<Buffer> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return await fh.readFile()
  } finally {
    await fh.close()
  }
}

/** 磁盘上这个位置现在是什么：普通文件、没有，或别的东西（目录、链接）。读不了时抛出。 */
export async function fileAt(abs: string, like: string): Promise<FileVersion | null | 'other'> {
  const st = await lstat(abs).catch((err) => {
    if (absent(err)) return null
    throw err
  })
  if (st === null) return null
  if (!st.isFile()) return 'other'
  return {
    oid: blobObjectId(await readPlain(abs), like),
    mode: st.mode & 0o100 ? '100755' : '100644',
  }
}

/**
 * 把 `abs` 挪到 `moved`，核对它就是 `expected`。先挪再核对：核对过的和拿走的是同一份，中间插不进别的改动。
 * 原来没有或对不上返回 false；读不了时抛出。这两种都已把它放回原处；放不回去抛出 `StrandedFile`。
 */
export async function takeFile(
  abs: string,
  moved: string,
  expected: FileVersion,
): Promise<boolean> {
  try {
    await rename(abs, moved)
  } catch (err) {
    if (absent(err)) return false
    throw err
  }
  try {
    const found = await fileAt(moved, expected.oid)
    if (found !== null && found !== 'other' && sameFile(found, expected)) return true
  } catch (err) {
    await giveBack(moved, abs)
    throw err
  }
  await giveBack(moved, abs)
  return false
}

async function giveBack(moved: string, abs: string): Promise<void> {
  try {
    // 硬链接是排他的：原位置刚好又有了新文件时不盖掉它。目录和链接不能硬链接，先看有没有被占。
    if ((await lstat(moved)).isFile()) await link(moved, abs)
    else if ((await lstat(abs).catch(() => null)) === null) await rename(moved, abs)
    else throw new Error('occupied')
  } catch {
    throw new StrandedFile(moved)
  }
}
