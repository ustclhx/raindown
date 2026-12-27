/**
 * 删对话时停在某一点的进程（add-conversation D1）：不是测试文件，由 `ledger-chat.test.ts` 另起进程跑。
 *
 * 打开 `LEDGER`，删掉 `CHAT`。`POINT` 是 `commit` 时停在删完、提交之前，是 `clean` 时停在提交之后、清日志之前，
 * 都以 SIGKILL 结束自己；是 `error` 时头两次清日志报错，第三次放行，每次都把结果和库文件里还有没有 `WORDS`
 * 写到标准输出。没走到就结束时退出码 3。
 */
import { mock } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as core from '@raindown/core'

const { LEDGER, POINT, CHAT, WORDS } = process.env
if (!LEDGER || !POINT || !CHAT || !WORDS) throw new Error('缺少参数')
let armed = false
const die = () => process.kill(process.pid, 'SIGKILL')
const real = core.openDatabase
mock.module('@raindown/core', () => ({
  ...core,
  openDatabase: async (...args: Parameters<typeof real>): Promise<core.Database> => {
    const db = await real(...args)
    return {
      ...db,
      prepare: (sql) => {
        if (armed && sql.includes('wal_checkpoint')) {
          if (POINT === 'clean') die()
          throw new Error('清不了')
        }
        return db.prepare(sql)
      },
      transaction: (fn) =>
        db.transaction(() => {
          const out = fn()
          if (armed && POINT === 'commit') die()
          return out
        }),
    }
  },
}))
const { openLedger } = await import('../src/index.ts')
const store = await openLedger(LEDGER)
const dir = dirname(LEDGER)
const left = () =>
  readdirSync(dir).some((f) => readFileSync(join(dir, f)).includes(Buffer.from(WORDS)))
const heard: string[] = []
store.subscribe((e) => heard.push(e.type))
armed = true
const r = store.append(
  { type: 'chat.deleted', workspace: 'ws/demo', payload: { chat_id: CHAT } } as never,
  { actor: 'user' },
)
if (POINT !== 'error') process.exit(3)
const state = () => [store.chats.pendingCleanup(), left()]
const first = state()
const again = [store.chats.retryCleanup(), ...state()]
armed = false
const fixed = [store.chats.retryCleanup(), ...state()]
process.stdout.write(JSON.stringify({ ok: r.ok, heard, first, again, fixed }))
process.exit(0)
