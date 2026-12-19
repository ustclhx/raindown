import { closeSync, existsSync, openSync, readSync } from 'node:fs'
import { fail, ok, type RaindownError, type Result } from '../result.ts'
import { openDatabase } from '../sqlite.ts'

/**
 * 旧账本识别（add-delivery-tasks D10）。本版本起任务合同带种类（`kind`），
 * `tasks` 表多了 `kind` 列；之前版本建的账本不做迁移，一律拒绝打开。
 *
 * 检查用只读、不创建、不切换日志模式的连接，被检查的文件逐字节不变。
 * 中枢启动（取得单实例锁后、初始化令牌前）、直接打开账本、`raindown doctor` 共用这一个检查。
 */

export const LEDGER_INCOMPATIBLE = 'ledger_incompatible'

export const LEDGER_INCOMPATIBLE_MESSAGE =
  '这个数据目录是旧版本建的，请换一个新的数据目录（设置 RAINDOWN_HOME）'

/** 账本检查结果：`exists` 为 false 表示还没有账本文件（照常新建）。 */
export interface LedgerCompatibility {
  exists: boolean
}

const SQLITE_HEADER = 'SQLite format 3\0'

/** 文件开头是不是 SQLite 数据库的文件头；空文件或其他内容返回 false。 */
function hasSqliteHeader(path: string): boolean {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(SQLITE_HEADER.length)
    const n = readSync(fd, buf, 0, buf.length, 0)
    return n === buf.length && buf.toString('latin1') === SQLITE_HEADER
  } finally {
    closeSync(fd)
  }
}

/**
 * 检查账本文件是否能被本版本打开。没有文件时返回 `exists: false`，不建库；
 * 不是 SQLite 数据库的文件（例如空文件）不属于旧账本，交给默认打开方式按原样处理；
 * 识别为旧账本时返回 `ledger_incompatible`。判定条件：已有 `tasks` 表却没有 `kind` 列，
 * 或 `events` 里有合同不带 `kind` 的 `task.created`。
 * 文件损坏等打不开的情况照常抛出，由调用方按原有方式报错。
 */
export async function checkLedgerCompatible(path: string): Promise<Result<LedgerCompatibility>> {
  if (!existsSync(path)) return ok({ exists: false })
  if (!hasSqliteHeader(path)) return ok({ exists: true })
  const db = await openDatabase(path, { readonly: true })
  try {
    const hasTable = (name: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
      undefined
    const reasons: string[] = []
    if (hasTable('tasks')) {
      const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
      if (!cols.some((c) => c.name === 'kind')) reasons.push('tasks 表没有 kind 列')
    }
    if (hasTable('events')) {
      const legacy = db
        .prepare(
          "SELECT seq FROM events WHERE type = 'task.created' AND json_extract(payload_json, '$.contract.kind') IS NULL LIMIT 1",
        )
        .get() as { seq: number } | undefined
      if (legacy) reasons.push(`事件 ${legacy.seq} 的任务合同没有 kind`)
    }
    if (reasons.length > 0) {
      return fail('failure', LEDGER_INCOMPATIBLE, LEDGER_INCOMPATIBLE_MESSAGE, { path, reasons })
    }
    return ok({ exists: true })
  } finally {
    db.close()
  }
}

/** 直接打开账本时用：检查不通过就抛出，错误带 `ledger_incompatible`，调用方可原样转成结果。 */
export class LedgerIncompatibleError extends Error {
  readonly code = LEDGER_INCOMPATIBLE
  constructor(readonly error: RaindownError) {
    super(error.message)
    this.name = 'LedgerIncompatibleError'
  }
}

/** 检查不通过时抛出 `LedgerIncompatibleError`；没有文件或检查通过时返回。 */
export async function assertLedgerCompatible(path: string): Promise<void> {
  const checked = await checkLedgerCompatible(path)
  if (!checked.ok) throw new LedgerIncompatibleError(checked.error)
}
