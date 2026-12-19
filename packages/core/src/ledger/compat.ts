import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fail, ok, type RaindownError, type Result } from '../result.ts'
import { type Database, isSqliteBusy, openDatabase } from '../sqlite.ts'

/**
 * 旧账本识别（add-delivery-tasks D10）。本版本起任务合同带种类（`kind`），
 * `tasks` 表多了 `kind` 列；之前版本建的账本不做迁移，一律拒绝打开。
 *
 * 检查从不以可写方式打开原库，也不在原目录新建或改动任何文件（含 `-shm` 共享索引），
 * 被检查的文件逐字节不变。中枢启动（取得单实例锁后、初始化令牌前）和直接打开账本共用这一个检查。
 */

export const LEDGER_INCOMPATIBLE = 'ledger_incompatible'

export const LEDGER_INCOMPATIBLE_MESSAGE =
  '这个数据目录是旧版本建的，请换一个新的数据目录（设置 RAINDOWN_HOME）'

/** 账本文件已损坏或内容无法判断兼容性。 */
export const LEDGER_DAMAGED = 'ledger_damaged'

export const LEDGER_DAMAGED_MESSAGE =
  '账本文件已损坏，无法启动；请从备份恢复，或换一个新的数据目录（设置 RAINDOWN_HOME）'

/** 账本路径不是本地文件路径（例如 `file:` 开头的 SQLite 地址）。 */
export const LEDGER_PATH_INVALID = 'ledger_path_invalid'

/** 账本检查结果：`exists` 为 false 表示还没有账本文件（照常新建）。 */
export interface LedgerCompatibility {
  exists: boolean
}

const SQLITE_HEADER = 'SQLite format 3\0'

/** 读文件开头的若干字节；文件更短时只返回实际读到的部分。 */
function readHead(path: string, length: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(length)
    const n = readSync(fd, buf, 0, length, 0)
    return buf.subarray(0, n)
  } finally {
    closeSync(fd)
  }
}

const sizeOf = (path: string) => (existsSync(path) ? statSync(path).size : 0)

/** SQLite 标识符只对 ASCII 字母不区分大小写。 */
const sqlIdentEq = (a: string, b: string) =>
  a.replace(/[A-Z]/g, (ch) => ch.toLowerCase()) === b.replace(/[A-Z]/g, (ch) => ch.toLowerCase())

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

/**
 * 检查账本文件是否能被本版本打开。
 *
 * - 路径以 `file:` 开头：拒绝（`ledger_path_invalid`）。SQLite 会把它当作带参数的地址，
 *   文件系统检查与实际打开会落到不同的文件；`:memory:` 不受影响。
 * - 没有文件：返回 `exists: false`，不建库。空文件交给默认打开方式按新库处理。
 * - 非空但不是 SQLite 文件头、或读取过程中出错、或历史事件无法解析：`ledger_damaged`。
 * - 已有 `tasks` 表却没有 `kind` 列，或 `events` 里有合同不带 `kind` 的 `task.created`：`ledger_incompatible`。
 *
 * 读取方式：没有待恢复日志（`-wal` / `-journal` 不存在或为空）时，用只读、`immutable=1` 的地址直接读原库，
 * 不碰 `-shm`；有非空日志时，把主文件和日志复制到隔离的临时目录再读，得到含已提交日志的一致视图。
 * 调用方须已持有单实例锁（账本此时不会被写入）。
 */
export async function checkLedgerCompatible(path: string): Promise<Result<LedgerCompatibility>> {
  if (/^file:/i.test(path)) {
    return fail(
      'usage',
      LEDGER_PATH_INVALID,
      `账本路径必须是本地文件路径，不能是 SQLite 地址：${path}`,
      { path },
    )
  }
  if (!existsSync(path)) return ok({ exists: false })
  if (statSync(path).size === 0) return ok({ exists: true })
  if (readHead(path, SQLITE_HEADER.length).toString('latin1') !== SQLITE_HEADER) {
    return damaged(path, '文件头不是 SQLite 数据库')
  }
  const journals = ['-wal', '-journal'].filter((suffix) => sizeOf(path + suffix) > 0)
  let scratch: string | undefined
  let db: Database | undefined
  try {
    if (journals.length === 0) {
      db = await openDatabase(path, { readonly: true, immutable: true })
    } else {
      scratch = mkdtempSync(join(tmpdir(), 'raindown-ledger-check-'))
      const copy = join(scratch, 'ledger.db')
      copyFileSync(path, copy)
      for (const suffix of journals) copyFileSync(path + suffix, copy + suffix)
      // 隔离副本：允许 SQLite 在这里补日志、建共享索引，原目录不受影响。
      db = await openDatabase(copy, { wal: false })
    }
    return inspect(db, path)
  } catch (err) {
    if (isSqliteBusy(err)) throw err
    return damaged(path, (err as Error).message)
  } finally {
    db?.close()
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
}

function inspect(db: Database, path: string): Result<LedgerCompatibility> {
  const tableName = (name: string) =>
    (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE LIMIT 1",
        )
        .get(name) as { name: string } | undefined
    )?.name
  const tasks = tableName('tasks')
  if (tasks !== undefined) {
    const cols = db.prepare(`PRAGMA table_info(${quoteIdent(tasks)})`).all() as { name: string }[]
    // 缺列已能确定是旧账本：直接拒绝，不再读可能损坏的历史事件。
    if (!cols.some((c) => sqlIdentEq(c.name, 'kind'))) {
      return incompatible(path, `${tasks} 表没有 kind 列`)
    }
  }
  const events = tableName('events')
  if (events !== undefined) {
    const broken = db
      .prepare(
        `SELECT seq FROM ${quoteIdent(events)} WHERE type = 'task.created' AND NOT json_valid(payload_json) LIMIT 1`,
      )
      .get() as { seq: number } | undefined
    if (broken) return damaged(path, `事件 ${broken.seq} 的内容无法解析`)
    const legacy = db
      .prepare(
        `SELECT seq FROM ${quoteIdent(events)} WHERE type = 'task.created' AND json_extract(payload_json, '$.contract.kind') IS NULL LIMIT 1`,
      )
      .get() as { seq: number } | undefined
    if (legacy) return incompatible(path, `事件 ${legacy.seq} 的任务合同没有 kind`)
  }
  return ok({ exists: true })
}

const incompatible = (path: string, reason: string) =>
  fail('failure', LEDGER_INCOMPATIBLE, LEDGER_INCOMPATIBLE_MESSAGE, { path, reasons: [reason] })

const damaged = (path: string, reason: string) =>
  fail('failure', LEDGER_DAMAGED, LEDGER_DAMAGED_MESSAGE, { path, reasons: [reason] })

/** 直接打开账本时用：检查不通过就抛出，`code` 与 `error` 同检查结果，调用方可原样转成结果。 */
export class LedgerCheckError extends Error {
  readonly code: string
  constructor(readonly error: RaindownError) {
    super(error.message)
    this.name = 'LedgerCheckError'
    this.code = error.code
  }
}

/** 检查不通过时抛出 `LedgerCheckError`；没有文件或检查通过时返回。 */
export async function assertLedgerCompatible(path: string): Promise<void> {
  const checked = await checkLedgerCompatible(path)
  if (!checked.ok) throw new LedgerCheckError(checked.error)
}
