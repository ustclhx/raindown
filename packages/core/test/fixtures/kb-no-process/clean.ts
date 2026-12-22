// 正向对照：只用 git-read.ts 的窄函数与不启动进程的导出。
import { raindownAuthor } from '../../../src/git.ts'
import { readHeadCommit } from '../../../src/kb/git-read.ts'

export const head = (dir: string) => readHeadCommit(dir)
export const author = raindownAuthor('user')
