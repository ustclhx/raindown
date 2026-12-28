import { randomUUID } from 'node:crypto'
import { chmodSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * 换掉 `config/` 里的一个文件：先写临时文件再改名，不留半份。权限和原来的一样，临时文件从建出来起就不比原来宽；
 * 原来没有这个文件的按系统缺省。`still` 紧挨着改名再问一次，返回 false 就不换。
 *
 * `config/` 里改已有文件的都用它，不自己写临时文件（`replace-file.test.ts` 检查）。
 */
export function replaceFile(
  abs: string,
  text: string | Uint8Array,
  still: () => boolean = () => true,
): boolean {
  const tmp = join(dirname(abs), `.${basename(abs)}.raindown-${randomUUID()}.tmp`)
  const old = statSync(abs, { throwIfNoEntry: false })
  try {
    if (old === undefined) writeFileSync(tmp, text, { flag: 'wx' })
    else {
      const mode = old.mode & 0o777
      writeFileSync(tmp, text, { flag: 'wx', mode })
      // 系统的缺省掩码可能又去掉了几位，补回原来的。
      chmodSync(tmp, mode)
    }
    if (!still()) return false
    renameSync(tmp, abs)
    return true
  } finally {
    rmSync(tmp, { force: true })
  }
}
