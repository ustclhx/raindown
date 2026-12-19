import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkLedgerCompatible,
  initRaindownHome,
  LEDGER_INCOMPATIBLE,
  LedgerIncompatibleError,
  openDatabase,
  raindownPaths,
} from '@raindown/core'
import { acquireHubLock, hubTokensPath, openLedger, type RunningHub, runHub } from '../src/index.ts'

/**
 * 旧账本保护（add-delivery-tasks D10；task-ledger「用旧数据目录启动」）：本版本之前建的账本
 * 拒绝打开、锁释放、令牌不初始化、旧库文件逐字节不变；空目录与本版本数据目录照常启动。
 */

const roots: string[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

async function setupHome(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'raindown-legacy-ledger-'))
  roots.push(root)
  const home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  // 预置今天与明天的备份：启动时不补做备份。
  const backups = raindownPaths(home).backups
  mkdirSync(backups, { recursive: true })
  for (const offset of [0, 1]) {
    const d = new Date(Date.now() + offset * 86_400_000)
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    writeFileSync(join(backups, `raindown-${day}.db`), '')
  }
  mkdirSync(raindownPaths(home).state, { recursive: true })
  return home
}

const OLD_CONTRACT = { goal: '旧任务', workspace: 'ws/global', role: 'developer', executor: 'fake' }

/** 旧版本的账本：`tasks` 表没有 `kind` 列，`task.created` 的合同也没有 `kind`。 */
async function writeOldLedger(path: string, wal: boolean) {
  const db = await openDatabase(path, { wal })
  db.exec(`
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL,
      workspace TEXT, task_id TEXT, actor TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL, status TEXT NOT NULL,
      contract_json TEXT NOT NULL, created_seq INTEGER NOT NULL
    );
  `)
  db.prepare(
    "INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES ('2026-10-24T00:00:00.000Z', 'task.created', 'ws/global', 't_old', 'user', ?)",
  ).run(JSON.stringify({ contract: OLD_CONTRACT }))
  db.prepare(
    "INSERT INTO tasks (id, workspace, status, contract_json, created_seq) VALUES ('t_old', 'ws/global', 'queued', ?, 1)",
  ).run(JSON.stringify(OLD_CONTRACT))
  db.close()
}

/** 列已存在，但历史 `task.created` 的合同没有 `kind`：用本版本建表，再直接插入一条旧事件。 */
async function writeKindlessEvents(path: string) {
  const store = await openLedger(path)
  store.close()
  const db = await openDatabase(path)
  db.prepare(
    "INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES ('2026-10-24T00:00:00.000Z', 'task.created', 'ws/global', 't_old', 'user', ?)",
  ).run(JSON.stringify({ contract: OLD_CONTRACT }))
  db.close()
}

/** 数据库及其日志文件的字节快照（不存在的记为 null）。 */
const snapshot = (path: string) =>
  ['', '-wal', '-journal'].map((suffix) =>
    existsSync(path + suffix) ? readFileSync(path + suffix).toString('base64') : null,
  )

const start = (home: string) =>
  runHub({ home, port: 0, logger: { info() {}, warn() {} }, secrets: { watch: false } })

test.each([
  ['tasks 缺 kind 列（回滚日志模式）', (p: string) => writeOldLedger(p, false)],
  ['tasks 缺 kind 列（WAL 模式）', (p: string) => writeOldLedger(p, true)],
  ['列已存在但历史 task.created 的合同没有 kind', writeKindlessEvents],
])('旧账本：%s → 启动与直接打开都被拒，锁已释放，文件逐字节不变', async (_name, write) => {
  const home = await setupHome()
  const paths = raindownPaths(home)
  await write(paths.ledgerDb)
  const before = snapshot(paths.ledgerDb)
  const tokenBefore = existsSync(paths.hubToken)
  expect(existsSync(hubTokensPath(home))).toBe(false)

  const started = await start(home)
  expect(started).toMatchObject({ ok: false, error: { code: LEDGER_INCOMPATIBLE } })
  if (started.ok) throw new Error('应该拒绝启动')
  expect(started.error.message).toContain('RAINDOWN_HOME')
  expect(snapshot(paths.ledgerDb)).toEqual(before)
  // 令牌在检查之后才初始化：被拒时不会新建。
  expect(existsSync(paths.hubToken)).toBe(tokenBefore)
  expect(existsSync(hubTokensPath(home))).toBe(false)
  // 锁已释放：可以再次取得。
  const lock = await acquireHubLock(home)
  if (!lock.ok) throw new Error(lock.error.message)
  await lock.data.release()

  // 直接打开账本同样被拒，文件不变。
  const direct = openLedger(paths.ledgerDb)
  await expect(direct).rejects.toBeInstanceOf(LedgerIncompatibleError)
  await expect(direct).rejects.toMatchObject({ code: LEDGER_INCOMPATIBLE })
  expect(snapshot(paths.ledgerDb)).toEqual(before)

  // 只读检查本身可重复调用，结果一致。
  expect(await checkLedgerCompatible(paths.ledgerDb)).toMatchObject({
    ok: false,
    error: { code: LEDGER_INCOMPATIBLE },
  })
  expect(snapshot(paths.ledgerDb)).toEqual(before)
})

test('没有账本文件：检查不建库；空目录照常启动并新建账本，本版本数据目录正常重启', async () => {
  const home = await setupHome()
  const paths = raindownPaths(home)
  expect(await checkLedgerCompatible(paths.ledgerDb)).toEqual({ ok: true, data: { exists: false } })
  expect(existsSync(paths.ledgerDb)).toBe(false)

  const first = await start(home)
  if (!first.ok) throw new Error(first.error.message)
  hub = first.data
  expect(existsSync(paths.ledgerDb)).toBe(true)
  const token = readFileSync(paths.hubToken, 'utf8').trim()
  const created = await fetch(`${hub.url}/v1/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      goal: '本版本任务',
      workspace: 'ws/global',
      role: 'dev',
      executor: 'fake',
    }),
  })
  const body = (await created.json()) as { ok: boolean; data?: { task: { contract: unknown } } }
  expect(body.ok).toBe(true)
  expect(body.data?.task.contract).toMatchObject({ kind: 'managed', executor: 'fake' })
  await hub.stop()
  hub = undefined

  expect(await checkLedgerCompatible(paths.ledgerDb)).toEqual({ ok: true, data: { exists: true } })
  const again = await start(home)
  if (!again.ok) throw new Error(again.error.message)
  hub = again.data
})
