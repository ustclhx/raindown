/**
 * SQLite 薄封装：业务代码只依赖这里的接口，不直接引用 `bun:sqlite`，
 * 以便必要时切换到 Node 的 `node:sqlite` 运行（design D12）。
 */

import { pathToFileURL } from 'node:url'

export type SqlValue = string | number | bigint | boolean | null | Uint8Array

export interface Statement {
  all(...params: SqlValue[]): unknown[]
  get(...params: SqlValue[]): unknown
  run(...params: SqlValue[]): void
}

export interface Database {
  exec(sql: string): void
  prepare(sql: string): Statement
  transaction<T>(fn: () => T): T
  close(): void
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'

export interface OpenDatabaseOptions {
  /** 默认启用 WAL。设为 false 保持 SQLite 默认的回滚日志模式（例如只用来持有文件锁的数据库）。 */
  wal?: boolean
  /** 等待其他连接释放锁的毫秒数，默认 5000；0 表示遇到锁立即返回 SQLITE_BUSY。 */
  busyTimeoutMs?: number
  /**
   * 只读探测：文件不存在时报错而不创建，不切换日志模式、不写入（`wal` 被忽略）。
   * 用于在默认打开之前检查已有数据库（例如识别旧账本），保证被检查的文件逐字节不变。
   */
  readonly?: boolean
  /**
   * 与 `readonly` 一起用：按 SQLite 的 `immutable=1` 打开，不读写 `-wal` / `-shm`、不加锁。
   * 只用于确认没有待恢复日志、且不会被并发写入的文件；地址由这里从本地路径编码，调用方只传普通路径。
   */
  immutable?: boolean
}

export async function openDatabase(
  path: string,
  options: OpenDatabaseOptions = {},
): Promise<Database> {
  const readonly = options.readonly ?? false
  if (options.immutable && !readonly) throw new Error('immutable 只能与 readonly 一起使用')
  const target = options.immutable ? `${pathToFileURL(path).href}?immutable=1` : path
  const db = isBun ? await openBun(target, readonly) : await openNode(target, readonly)
  try {
    // 先设置 busy_timeout：切换 WAL 需要读库，若库被他人锁住，应按调用方给的超时等待。
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(options.busyTimeoutMs ?? 5000))}`)
    if (!readonly && (options.wal ?? true)) db.exec('PRAGMA journal_mode = WAL')
  } catch (err) {
    db.close()
    throw err
  }
  return db
}

/** 判断错误是否为 SQLITE_BUSY（数据库被其他连接锁住）；兼容 bun:sqlite 与 node:sqlite 的错误形态。 */
export function isSqliteBusy(err: unknown): boolean {
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown } | null
  if (!e || typeof e !== 'object') return false
  // bun:sqlite：code 为 'SQLITE_BUSY'；node:sqlite：errcode 为扩展结果码，低 8 位 5 即 BUSY。
  if (e.code === 'SQLITE_BUSY') return true
  if (typeof e.errcode === 'number' && (e.errcode & 0xff) === 5) return true
  return false
}

async function openBun(path: string, readonly: boolean): Promise<Database> {
  const { Database: BunDatabase } = await import('bun:sqlite')
  const db = new BunDatabase(path, readonly ? { readonly: true } : { create: true })
  return {
    exec: (sql) => db.run(sql),
    prepare: (sql) => {
      const stmt = db.query(sql)
      return {
        all: (...params) => stmt.all(...params),
        get: (...params) => stmt.get(...params) ?? undefined,
        run: (...params) => {
          stmt.run(...params)
        },
      }
    },
    transaction: (fn) => db.transaction(fn)(),
    close: () => db.close(),
  }
}

async function openNode(path: string, readonly: boolean): Promise<Database> {
  // node:sqlite 在 Node 22.5+ 可用；类型按最小接口声明，避免引入 @types/node 依赖。
  type NodeStmt = {
    all(...p: unknown[]): unknown[]
    get(...p: unknown[]): unknown
    run(...p: unknown[]): unknown
  }
  type NodeDb = { exec(sql: string): void; prepare(sql: string): NodeStmt; close(): void }
  const mod = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeDb
  }
  // 不能显式传第二个参数 undefined：node:sqlite 会报 "The "options" argument must be an object."
  const db = readonly ? new mod.DatabaseSync(path, { readOnly: true }) : new mod.DatabaseSync(path)
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const stmt = db.prepare(sql)
      return {
        all: (...params) => stmt.all(...params),
        get: (...params) => stmt.get(...params),
        run: (...params) => {
          stmt.run(...params)
        },
      }
    },
    transaction: (fn) => {
      db.exec('BEGIN')
      try {
        const out = fn()
        db.exec('COMMIT')
        return out
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    close: () => db.close(),
  }
}
