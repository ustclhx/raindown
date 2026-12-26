import type { Database } from '../sqlite.ts'

/** 多个进程可能同时首次检索。先取得写事务再读版本和旧记录，避免读完再升级锁时快照已经失效。 */
export function syncTransaction<T>(db: Database, apply: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = apply()
    db.exec('COMMIT')
    return out
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
