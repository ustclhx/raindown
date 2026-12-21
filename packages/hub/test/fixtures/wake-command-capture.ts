/**
 * 叫醒命令的记录夹具（add-bot-access 3A.2，由 wake-command.test.ts 当作登记的命令运行）：
 * 把收到的参数、环境变量、标准输入和工作目录写进第一个参数给的文件。不是测试文件。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const [out, ...args] = process.argv.slice(2)
if (out === undefined) process.exit(9)
let stdin = ''
try {
  stdin = readFileSync(0, 'utf8')
} catch {
  stdin = '<unreadable>'
}
writeFileSync(out, JSON.stringify({ args, env: { ...process.env }, stdin, cwd: process.cwd() }))
