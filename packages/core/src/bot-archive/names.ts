/**
 * 同一个文件的不同拼写（add-bot-restore D2）。常见的磁盘不分大小写，也不分字符组合方式：名字折叠后相同就当同一个。
 * 收集、退回和登记的查重都用这里的判断。
 */

/** 先小写再大写再小写：`ẞ`、`ß` 和 `ss`，词尾的 `ς` 和 `σ` 才会折成一样。 */
export const foldPath = (path: string): string =>
  path.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC')

export const samePath = (a: string, b: string): boolean => foldPath(a) === foldPath(b)

/** 不收的名单匹不匹配：写着它自己或它的上级；以 `/` 结尾的只匹配目录。文件在不在都能问。 */
export function excluder(rules: readonly string[]): (path: string, isDir: boolean) => boolean {
  const folded = new Set(rules.map(foldPath))
  return (path, isDir) => {
    const parts = foldPath(path).split('/')
    return parts.some((_, i) => {
      const at = parts.slice(0, i + 1).join('/')
      return folded.has(at) || ((isDir || i < parts.length - 1) && folded.has(`${at}/`))
    })
  }
}
