// 故意违规的夹具（kb-no-process.test.ts）：别名导入通用进程封装。
import { execCommand as run } from '../../../src/git.ts'

export const listFiles = () => run('ls', [])
