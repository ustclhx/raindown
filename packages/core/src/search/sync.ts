import type { Database } from '../sqlite.ts'

/** 多个进程可能同时首次检索。先取得写事务再读版本和旧记录，避免读完再升级锁时快照已经失效。 */
export function syncTransaction(db: Database, apply: () => void): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    apply()
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
