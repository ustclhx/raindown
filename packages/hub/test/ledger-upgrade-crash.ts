/**
 * 升级账本时停在某一点的进程（add-bot-connect 2.2）：不是测试文件，由 `ledger-connect-upgrade.test.ts` 另起进程跑。
 *
 * 打开 `LEDGER`；第一张投影表删掉之后再执行 `POINT` 条语句，就以 SIGKILL 结束自己，不回滚、不关账本。
 * `POINT` 为 `commit` 时停在升级的最后一条语句之后、提交之前。没走到就结束时退出码 3。
 */
import { Database } from 'bun:sqlite'
import { openLedger } from '../src/index.ts'

const { LEDGER, POINT } = process.env
if (!LEDGER || !POINT) throw new Error('缺少参数')
let left: number | null = null
const die = () => process.kill(process.pid, 'SIGKILL')
const watch = (name: 'run' | 'query') => {
  const original = Database.prototype[name] as (...args: unknown[]) => unknown
  Database.prototype[name] = function (this: Database, ...args: unknown[]) {
    const sql = String(args[0])
    const out = original.apply(this, args)
    if (POINT === 'commit') {
      if (sql.includes('events_kb_missed ON events')) die()
    } else if (left !== null && --left <= 0) die()
    else if (left === null && sql.startsWith('DROP TABLE')) left = Number(POINT)
    return out
  } as never
}
watch('run')
watch('query')
await openLedger(LEDGER)
process.exit(3)
