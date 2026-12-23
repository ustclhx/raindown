import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return null
  }
}

const COMMIT_RE = /^[0-9a-f]{40,64}$/

/**
 * `root` 当前检出的提交编号（前 8 位）；`root` 自己不是 git 检出的根时返回 null（不往上层找，
 * 装在别人的仓库里时不会报成别人的提交）。直接读 git 目录里的文件，不起进程：每次运行命令都会读一次。
 */
export function checkoutCommit(root: string): string | null {
  let gitDir = join(root, '.git')
  try {
    if (statSync(gitDir).isFile()) {
      // 工作树：`.git` 是一行 `gitdir: <路径>`。
      const target = /^gitdir: (.+)$/m.exec(readText(gitDir) ?? '')?.[1]
      if (!target) return null
      gitDir = resolve(root, target)
    }
  } catch {
    return null
  }
  const head = readText(join(gitDir, 'HEAD'))
  if (head === null) return null
  const ref = /^ref: (.+)$/.exec(head)?.[1]
  if (ref === undefined) return COMMIT_RE.test(head) ? head.slice(0, 8) : null
  // 分支存在公共目录里（工作树的 `commondir` 指向它），可能已经打包进 packed-refs。
  const common = resolve(gitDir, readText(join(gitDir, 'commondir')) ?? '.')
  const packed = () =>
    readText(join(common, 'packed-refs'))
      ?.split('\n')
      .find((line) => line.endsWith(` ${ref}`))
      ?.split(' ')[0]
  const commit = readText(join(common, ref)) ?? packed() ?? ''
  return COMMIT_RE.test(commit) ? commit.slice(0, 8) : null
}

/** 代码所在的目录（仓库根）。 */
export const CODE_ROOT = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '')

const commit = checkoutCommit(CODE_ROOT)

/**
 * 版本号；代码是 git 检出时带上提交编号，例如 `0.0.0+f6734067`。加载时读一次，
 * 所以常驻的中枢报的是它启动那一刻的代码，与新开的命令一比就知道升级有没有生效。
 */
export const VERSION: string = commit === null ? pkg.version : `${pkg.version}+${commit}`
