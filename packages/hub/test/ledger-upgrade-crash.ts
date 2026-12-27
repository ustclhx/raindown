/**
 * 升级账本时停在某一点的进程（add-bot-connect 2.2）：不是测试文件，由 `ledger-connect-upgrade.test.ts` 另起进程跑。
 *
 * 打开 `LEDGER`；把 `openDatabase` 返回的连接包一层，第一张投影表删掉之后再执行 `POINT` 条语句，就以 SIGKILL 结束自己，不回滚、不关账本。
 * `POINT` 为 `commit` 时停在升级全部做完、提交之前。没走到就结束时退出码 3。
 */
import { mock } from 'bun:test'
import * as core from '@raindown/core'

const { LEDGER, POINT } = process.env
if (!LEDGER || !POINT) throw new Error('缺少参数')
let left: number | null = null
const die = () => process.kill(process.pid, 'SIGKILL')
/** 每执行完一条语句数一次。 */
const done = (sql: string) => {
  if (left !== null && --left <= 0) die()
  else if (left === null && POINT !== 'commit' && sql.startsWith('DROP TABLE')) left = Number(POINT)
}
const after = <T>(sql: string, out: T): T => {
  done(sql)
  return out
}
const real = core.openDatabase
mock.module('@raindown/core', () => ({
  ...core,
  openDatabase: async (...args: Parameters<typeof real>): Promise<core.Database> => {
    const db = await real(...args)
    return {
      ...db,
      exec: (sql) => after(sql, db.exec(sql)),
      prepare: (sql) => {
        const stmt = db.prepare(sql)
        return {
          all: (...p) => after(sql, stmt.all(...p)),
          get: (...p) => after(sql, stmt.get(...p)),
          run: (...p) => after(sql, stmt.run(...p)),
        }
      },
      transaction: (fn) =>
        db.transaction(() => {
          const out = fn()
          if (POINT === 'commit') die()
          return out
        }),
    }
  },
}))
const { openLedger } = await import('../src/index.ts')
await openLedger(LEDGER)
process.exit(3)
