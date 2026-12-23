import { lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/**
 * 两个文件夹谁在谁里面（add-bot-archive D2、D9）。按真实位置往上逐级比文件系统编号，不比字符串：
 * 经链接绕路、大小写写法不同都骗不过去。
 */

const identity = (path: string): string => {
  const s = statSync(path, { bigint: true })
  return `${s.dev}:${s.ino}`
}

/** 离它最近的、确实存在的上级（自己存在就是自己）。 */
function nearestExisting(path: string): string {
  let dir = resolve(path)
  while (!lstatSync(dir, { throwIfNoEntry: false }) && dirname(dir) !== dir) dir = dirname(dir)
  return dir
}

const lexicallyWithin = (child: string, parent: string): boolean => {
  const [c, p] = [resolve(child), resolve(parent)]
  return c === p || c.startsWith(p === '/' ? p : `${p}/`)
}

/** `child` 就是 `parent`，或在它里面。还不存在的部分按路径文字比。 */
export function isWithin(child: string, parent: string): boolean {
  if (lexicallyWithin(child, parent)) return true
  try {
    const target = identity(parent)
    let dir = realpathSync(nearestExisting(child))
    while (identity(dir) !== target) {
      if (dirname(dir) === dir) return false
      dir = dirname(dir)
    }
    return true
  } catch {
    // 其中一个已经不在了：只能按路径文字比，上面比过。
    return false
  }
}

export const overlaps = (a: string, b: string): boolean => isWithin(a, b) || isWithin(b, a)

/** 是一个能用的普通文件夹（自己不是链接）。 */
export function isPlainDirectory(path: string): boolean {
  try {
    return lstatSync(resolve(path)).isDirectory()
  } catch {
    return false
  }
}
