import { afterEach, expect, test } from 'bun:test'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkLedgerCompatible,
  type Database,
  initRaindownHome,
  LEDGER_DAMAGED,
  LEDGER_INCOMPATIBLE,
  LEDGER_PATH_INVALID,
  LedgerCheckError,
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

const INSERT_CREATED = (events: string) =>
  `INSERT INTO ${events} (ts, type, workspace, task_id, actor, payload_json) VALUES ('2026-10-24T00:00:00.000Z', 'task.created', 'ws/global', 't_old', 'user', ?)`

/** 旧版本的建表：`tasks` 没有 `kind` 列。表名可换大小写（SQLite 视为同一张表）。 */
function createOldTables(db: Database, names = { tasks: 'tasks', events: 'events' }) {
  db.exec(`
    CREATE TABLE ${names.events} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL,
      workspace TEXT, task_id TEXT, actor TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE TABLE ${names.tasks} (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL, status TEXT NOT NULL,
      contract_json TEXT NOT NULL, created_seq INTEGER NOT NULL
    );
  `)
}

/** 旧版本的账本：`tasks` 表没有 `kind` 列，`task.created` 的合同也没有 `kind`。 */
async function writeOldLedger(path: string, wal: boolean) {
  const db = await openDatabase(path, { wal })
  createOldTables(db)
  db.prepare(INSERT_CREATED('events')).run(JSON.stringify({ contract: OLD_CONTRACT }))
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
  db.prepare(INSERT_CREATED('events')).run(JSON.stringify({ contract: OLD_CONTRACT }))
  db.close()
}

/** 只有任务表一个条件：表名 `Tasks` 且缺 `kind` 列，事件表为空。 */
async function writeUpperTasks(path: string) {
  const db = await openDatabase(path, { wal: false })
  createOldTables(db, { tasks: 'Tasks', events: 'events' })
  db.close()
}

/** 只有事件表一个条件：表名 `Events` 里有不带 `kind` 的创建事件；任务表有 `kind` 列。 */
async function writeUpperEvents(path: string) {
  const db = await openDatabase(path, { wal: false })
  createOldTables(db, { tasks: 'old_tasks', events: 'Events' })
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, kind TEXT NOT NULL)')
  db.prepare(INSERT_CREATED('Events')).run(JSON.stringify({ contract: OLD_CONTRACT }))
  db.close()
}

/** 缺 `kind` 列，同时有内容损坏的创建事件：缺列已能判定，按旧账本拒绝。 */
async function writeOldWithBrokenEvent(path: string) {
  const db = await openDatabase(path, { wal: false })
  createOldTables(db)
  db.prepare(INSERT_CREATED('events')).run('{')
  db.close()
}

/** `kind` 列存在，但创建事件内容无法解析：判断不了兼容性，按损坏拒绝。 */
async function writeCurrentWithBrokenEvent(path: string) {
  const store = await openLedger(path)
  store.close()
  const db = await openDatabase(path, { wal: false })
  db.prepare(INSERT_CREATED('events')).run('{')
  db.close()
}

/** 非空、文件头不是 SQLite 的文件。 */
async function writeText(path: string) {
  writeFileSync(path, 'this is a damaged database\n')
}

/** 另建一个临时目录做源库。 */
function scratchDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-legacy-src-'))
  roots.push(dir)
  return join(dir, 'src.db')
}

/** 把日志合入主文件并清空 `-wal`。 */
async function checkpoint(path: string) {
  const db = await openDatabase(path)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
}

/** WAL 旧库写完、日志已合入主文件，只把主文件复制到新目录（不带 `-wal`、`-shm`）。 */
async function writeOldWalMainOnly(path: string) {
  const src = scratchDb()
  await writeOldLedger(src, true)
  await checkpoint(src)
  expect(statSync(`${src}-wal`).size).toBe(0)
  copyFileSync(src, path)
}

/** WAL 旧库：旧表和创建事件只在尚未合入主文件的 `-wal` 里，只复制主文件和日志（不带 `-shm`）。 */
async function writeOldInUncheckpointedWal(path: string) {
  const src = scratchDb()
  const db = await openDatabase(src)
  db.exec('PRAGMA wal_autocheckpoint = 0')
  createOldTables(db)
  db.prepare(INSERT_CREATED('events')).run(JSON.stringify({ contract: OLD_CONTRACT }))
  // 连接仍开着、日志未合入时复制，副本的主文件里还没有这些表。
  copyFileSync(src, path)
  copyFileSync(`${src}-wal`, `${path}-wal`)
  db.close()
  expect(statSync(`${path}-wal`).size).toBeGreaterThan(0)
}

/** 数据库及其日志、共享索引的字节快照（不存在的记为 null）。 */
const snapshot = (path: string) =>
  ['', '-wal', '-journal', '-shm'].map((suffix) =>
    existsSync(path + suffix) ? readFileSync(path + suffix).toString('base64') : null,
  )

const start = (home: string) =>
  runHub({ home, port: 0, logger: { info() {}, warn() {} }, secrets: { watch: false } })

test.each([
  [
    'tasks 缺 kind 列（回滚日志模式）',
    (p: string) => writeOldLedger(p, false),
    LEDGER_INCOMPATIBLE,
  ],
  [
    'tasks 缺 kind 列（WAL 模式，保留日志和共享索引）',
    (p: string) => writeOldLedger(p, true),
    LEDGER_INCOMPATIBLE,
  ],
  ['列已存在但历史 task.created 的合同没有 kind', writeKindlessEvents, LEDGER_INCOMPATIBLE],
  ['只有任务表条件：表名 Tasks 且缺 kind 列', writeUpperTasks, LEDGER_INCOMPATIBLE],
  ['只有事件表条件：表名 Events 有不带 kind 的创建事件', writeUpperEvents, LEDGER_INCOMPATIBLE],
  ['缺 kind 列且有损坏的创建事件：按旧账本拒绝', writeOldWithBrokenEvent, LEDGER_INCOMPATIBLE],
  ['WAL 旧库只复制已合入的主文件到新目录', writeOldWalMainOnly, LEDGER_INCOMPATIBLE],
  [
    'WAL 旧库的旧表只在未合入的 -wal 里，复制主文件和日志',
    writeOldInUncheckpointedWal,
    LEDGER_INCOMPATIBLE,
  ],
  ['非空但文件头不是 SQLite', writeText, LEDGER_DAMAGED],
  ['kind 列存在但创建事件内容无法解析', writeCurrentWithBrokenEvent, LEDGER_DAMAGED],
] as const)(
  '%s → 启动与直接打开都被拒，锁已释放，令牌不新建，文件逐字节不变',
  async (_name, write, code) => {
    const home = await setupHome()
    const paths = raindownPaths(home)
    await write(paths.ledgerDb)
    const before = snapshot(paths.ledgerDb)
    const tokenBefore = existsSync(paths.hubToken)
    expect(existsSync(hubTokensPath(home))).toBe(false)

    const started = await start(home)
    expect(started).toMatchObject({ ok: false, error: { code } })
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
    await expect(direct).rejects.toBeInstanceOf(LedgerCheckError)
    await expect(direct).rejects.toMatchObject({ code })
    expect(snapshot(paths.ledgerDb)).toEqual(before)

    // 只读检查本身可重复调用，结果一致。
    expect(await checkLedgerCompatible(paths.ledgerDb)).toMatchObject({
      ok: false,
      error: { code },
    })
    expect(snapshot(paths.ledgerDb)).toEqual(before)
  },
)

test('直接打开账本：普通路径和 file: 地址都进不了可写打开，旧库文件逐字节不变；:memory: 照常可用', async () => {
  const home = await setupHome()
  const path = raindownPaths(home).ledgerDb
  await writeOldLedger(path, false)
  const before = snapshot(path)

  await expect(openLedger(path)).rejects.toMatchObject({ code: LEDGER_INCOMPATIBLE })
  for (const address of [`file:${path}`, `FILE:${path}`, `file:${path}?mode=rw`]) {
    await expect(openLedger(address)).rejects.toMatchObject({ code: LEDGER_PATH_INVALID })
    expect(await checkLedgerCompatible(address)).toMatchObject({
      ok: false,
      error: { kind: 'usage', code: LEDGER_PATH_INVALID },
    })
    expect(snapshot(path)).toEqual(before)
  }

  const memory = await openLedger(':memory:')
  memory.close()
})

test('列名按 SQLite 标识符规则比对：任务表的 KIND 列视为 kind，检查通过且不改文件', async () => {
  const home = await setupHome()
  const path = raindownPaths(home).ledgerDb
  const db = await openDatabase(path, { wal: false })
  db.exec('CREATE TABLE Tasks (id TEXT PRIMARY KEY, KIND TEXT NOT NULL)')
  db.close()
  const before = snapshot(path)
  expect(await checkLedgerCompatible(path)).toEqual({ ok: true, data: { exists: true } })
  expect(snapshot(path)).toEqual(before)
})

test('WAL 新库只复制主文件到新目录：检查通过、不新建共享索引，中枢正常启动', async () => {
  const src = scratchDb()
  const store = await openLedger(src)
  store.close()
  await checkpoint(src)
  const home = await setupHome()
  const paths = raindownPaths(home)
  copyFileSync(src, paths.ledgerDb)
  const before = snapshot(paths.ledgerDb)
  expect(before.slice(1)).toEqual([null, null, null])

  expect(await checkLedgerCompatible(paths.ledgerDb)).toEqual({ ok: true, data: { exists: true } })
  expect(snapshot(paths.ledgerDb)).toEqual(before)

  const started = await start(home)
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
})

test('WAL 旧库的检查不在原目录新建或改动共享索引', async () => {
  const home = await setupHome()
  const path = raindownPaths(home).ledgerDb
  // 没有共享索引：检查后仍然没有。
  await writeOldInUncheckpointedWal(path)
  expect(existsSync(`${path}-shm`)).toBe(false)
  expect(await checkLedgerCompatible(path)).toMatchObject({ error: { code: LEDGER_INCOMPATIBLE } })
  expect(existsSync(`${path}-shm`)).toBe(false)
  // 已有共享索引：内容不变。
  writeFileSync(`${path}-shm`, Buffer.alloc(32 * 1024, 7))
  const before = snapshot(path)
  expect(await checkLedgerCompatible(path)).toMatchObject({ error: { code: LEDGER_INCOMPATIBLE } })
  expect(snapshot(path)).toEqual(before)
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
