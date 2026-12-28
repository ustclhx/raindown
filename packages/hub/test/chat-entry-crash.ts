/**
 * 裁决写到一半就没了的进程（add-conversation 4.3）：不是测试文件，由 `chat-entry-crash.test.ts` 另起进程跑。
 *
 * 总入口一次派五张。`POINT` 是第几次写库时以 SIGKILL 结束自己；是 `commit` 时停在写完、提交之前，
 * 是 `done` 时停在提交之后、回话之前；是 `count` 时不停，写出一共写了几次。动手前先把账本在哪、写到第几条
 * 写到标准输出。没走到就结束时退出码 3。
 */
import { mock } from 'bun:test'
import { writeSync } from 'node:fs'
import * as core from '@raindown/core'

const { POINT } = process.env
if (!POINT) throw new Error('缺少参数')
let armed = false
let depth = 0
let wrote = 0
const die = () => process.kill(process.pid, 'SIGKILL')
const real = core.openDatabase
mock.module('@raindown/core', () => ({
  ...core,
  openDatabase: async (...args: Parameters<typeof real>): Promise<core.Database> => {
    const db = await real(...args)
    return {
      ...db,
      prepare: (sql) => {
        const s = db.prepare(sql)
        return {
          ...s,
          run: (...p) => {
            if (armed && depth > 0 && String(++wrote) === POINT) die()
            return s.run(...p)
          },
        }
      },
      transaction: (fn) => {
        const out = db.transaction(() => {
          depth++
          try {
            const made = fn()
            if (armed && POINT === 'commit') die()
            return made
          } finally {
            depth--
          }
        })
        if (armed && POINT === 'done') die()
        return out
      },
    }
  },
}))
const { entryRig, sends } = await import('./entry-rig.ts')
const s = await entryRig()
const { pack } = await s.taken('一起办')
writeSync(
  1,
  `${JSON.stringify({ home: s.env.home, dir: s.env.dir, path: s.env.ledgerPath, seq: s.store.seq() })}\n`,
)
armed = true
const r = await s.route(pack, sends(5, [1]))
armed = false
if (POINT !== 'count' || r.status !== 200) process.exit(3)
writeSync(1, `${JSON.stringify({ wrote })}\n`)
await s.close()
process.exit(0)
