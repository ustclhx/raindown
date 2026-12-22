import { randomBytes } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  type Database,
  isSqliteBusy,
  isSqliteCorrupt,
  openDatabase,
  type ProbeOutcome,
  raindownPaths,
  type SampleRef,
  type SampleWriterKind,
  type SourceSnapshot,
  subjectKey,
} from '@raindown/core'
import type { HubLogger } from '../server/maintenance.ts'

/**
 * 采样数据文件 `state/observations.db`（add-observations-and-triage D5）：和搜索索引一样可以随时丢弃，
 * 账本与知识库都不存采样原文。
 *
 * - 库标识：每次新建文件随机生成，存在 `meta`；账本里的采样引用、游标都带它，换库后旧引用一律不可用。
 * - 只有文件不存在，或打开时 SQLite 报 `SQLITE_CORRUPT`/`SQLITE_NOTADB` 才新建：损坏的旧文件连同 `-wal`、`-shm`
 *   删掉并记一行日志；忙、无权限、磁盘满照常报错，不删文件。
 * - 读取一律带 `expires_at > now` 与身份快照一致的条件：过期没清的行、身份变了的数据源的行都读不到。
 * - 连接一直开着 `secure_delete`；清除（零删除也一样）后 `wal_checkpoint(TRUNCATE)` 并检查返回行，忙就留到下次。
 *
 * 收数据口、查数据与定时清除在 `routes.ts` 与 `run.ts`（第 2 节）。
 */

/** 采样数据文件的位置：`state/observations.db`。 */
export const observationsPath = (home: string) => join(raindownPaths(home).state, 'observations.db')

/** 清除维护期间这个连接的忙等（D5）：长读者占着时不拖住其他请求。 */
const MAINTENANCE_BUSY_MS = 100
/** 平时的忙等（与 `openDatabase` 的默认值相同）。 */
const NORMAL_BUSY_MS = 5000
const DAY_MS = 24 * 60 * 60 * 1000

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  library_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS samples (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT NOT NULL,
  workspace   TEXT NOT NULL,
  origin      TEXT NOT NULL,
  subject     TEXT,
  subject_key TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  status      TEXT,
  value       REAL,
  fields      TEXT,
  text        TEXT,
  writer      TEXT NOT NULL,
  probe       TEXT
);
CREATE INDEX IF NOT EXISTS samples_subject ON samples (source, subject_key, id);
CREATE INDEX IF NOT EXISTS samples_window ON samples (source, subject_key, received_at, id);
CREATE INDEX IF NOT EXISTS samples_source ON samples (source, id);
CREATE INDEX IF NOT EXISTS samples_expires ON samples (expires_at);
`

/** 写入时用到的数据源事实：身份快照，加保留天数与最多存的条数。 */
export interface SampleSource extends SourceSnapshot {
  retention_days: number
  max_samples: number
}

/** 要写入的一条采样（已按 `sampleInput` 校验过）。 */
export interface NewSample {
  subject?: string
  /** 观测时间（毫秒）；缺省为收到的时间。 */
  observed_at?: number
  status?: ProbeOutcome
  value?: number
  fields?: Record<string, number | boolean | string>
  text?: string
  /** 读取器写的探测细节（结果码、状态码、用时等）。 */
  probe?: Record<string, unknown>
}

/** 读出来的一条采样。 */
export interface StoredSample {
  row: number
  source: string
  workspace: string
  origin: SourceSnapshot['origin']
  subject: string | null
  subject_key: string
  received_at: number
  observed_at: number
  expires_at: number
  status: ProbeOutcome | null
  value: number | null
  fields: Record<string, number | boolean | string> | null
  text: string | null
  writer: SampleWriterKind
  probe: Record<string, unknown> | null
}

type StatusRow = Pick<
  StoredSample,
  'row' | 'received_at' | 'expires_at' | 'workspace' | 'origin' | 'subject_key' | 'status' | 'probe'
>

export interface PurgeResult {
  /** 删除事务未执行成功，区别于只有截断遇忙。 */
  busy?: true
  deleted: number
  /** `wal_checkpoint(TRUNCATE)` 成功：删掉的行在磁盘上也没了。忙时为 false，留到下次。 */
  truncated: boolean
}

export interface ObservationsStore {
  /** 本库的库标识（16 位十六进制）。 */
  readonly libraryId: string
  /** 建库时刻（毫秒），日报据此识别中途重建。 */
  readonly createdAt: number
  /** 写一批采样（一个事务），并按同一源、项目、来源删超出 `max_samples` 的最早行。返回各条的行号。 */
  write(source: SampleSource, writer: SampleWriterKind, samples: readonly NewSample[]): number[]
  /** 按未过期的同快照读。默认升序；查询翻页用 descending 和 before，since 是收到时间（毫秒，含）。 */
  read(
    source: SourceSnapshot,
    o?: {
      subject_key?: string
      after?: number
      before?: number
      /** 规则窗口按收到时间和行号倒序，null 从最新开始。普通查询仍按行号。 */
      windowBefore?: Pick<StoredSample, 'received_at' | 'row'> | null
      since?: number
      descending?: boolean
      limit?: number
    },
  ): StoredSample[]
  /** 算状态不用取出原文、字段或对象名。 */
  statusRows(source: SourceSnapshot): StatusRow[]
  /** 按采样引用取一条：库标识不同、行不在、过期或身份不一致都是 null。 */
  get(ref: SampleRef, source: SourceSnapshot): StoredSample | null
  /** 清除：删过期行，再按给出的当前配置删超量行；之后截断预写日志。 */
  purge(
    sources: readonly Pick<SampleSource, 'id' | 'workspace' | 'origin' | 'max_samples'>[],
  ): PurgeResult
  close(): void
}

export interface ObservationsOptions {
  now?: () => number
  logger?: Pick<HubLogger, 'warn'>
}

interface Row {
  id: number
  source: string
  workspace: string
  origin: SourceSnapshot['origin']
  subject: string | null
  subject_key: string
  received_at: number
  observed_at: number
  expires_at: number
  status: ProbeOutcome | null
  value: number | null
  fields: string | null
  text: string | null
  writer: SampleWriterKind
  probe: string | null
}

const toSample = (r: Row): StoredSample => ({
  row: r.id,
  source: r.source,
  workspace: r.workspace,
  origin: r.origin,
  subject: r.subject,
  subject_key: r.subject_key,
  received_at: r.received_at,
  observed_at: r.observed_at,
  expires_at: r.expires_at,
  status: r.status,
  value: r.value,
  fields: r.fields === null ? null : (JSON.parse(r.fields) as StoredSample['fields']),
  text: r.text,
  writer: r.writer,
  probe: r.probe === null ? null : (JSON.parse(r.probe) as Record<string, unknown>),
})

/** 建表并取（或首次生成）库标识。 */
function init(db: Database, now: number): { libraryId: string; createdAt: number } {
  db.exec('PRAGMA secure_delete = ON')
  return db.transaction(() => {
    db.exec(DDL)
    const meta = db.prepare('SELECT library_id, created_at FROM meta LIMIT 1').get() as
      | { library_id: string; created_at: number }
      | undefined
    if (meta) return { libraryId: meta.library_id, createdAt: meta.created_at }
    const libraryId = randomBytes(8).toString('hex')
    db.prepare('INSERT INTO meta (library_id, created_at) VALUES (?, ?)').run(libraryId, now)
    return { libraryId, createdAt: now }
  })
}

/** 打开（必要时新建）采样数据文件。 */
export async function openObservations(
  path: string,
  opts: ObservationsOptions = {},
): Promise<ObservationsStore> {
  const now = opts.now ?? Date.now
  let db: Database | null = null
  let meta: { libraryId: string; createdAt: number }
  try {
    db = await openDatabase(path)
    meta = init(db, now())
  } catch (err) {
    db?.close()
    // 只有确认损坏才删：忙、无权限、磁盘满原样抛出，文件不动。
    if (!isSqliteCorrupt(err)) throw err
    for (const f of [path, `${path}-wal`, `${path}-shm`]) {
      if (existsSync(f)) rmSync(f, { force: true })
    }
    opts.logger?.warn('采样文件损坏，已换成空库')
    db = await openDatabase(path)
    meta = init(db, now())
  }
  const conn = db
  const live = '(source = ? AND workspace = ? AND origin = ? AND expires_at > ?)'
  const identity = (s: SourceSnapshot) => [s.id, s.workspace, s.origin] as const

  const trim = (s: Pick<SampleSource, 'id' | 'workspace' | 'origin' | 'max_samples'>) =>
    conn
      .prepare(
        `DELETE FROM samples WHERE source = ? AND workspace = ? AND origin = ? AND id NOT IN (
           SELECT id FROM samples WHERE source = ? AND workspace = ? AND origin = ?
           ORDER BY id DESC LIMIT ?)`,
      )
      .run(...identity(s), ...identity(s), s.max_samples)
  const changes = () => (conn.prepare('SELECT changes() AS n').get() as { n: number }).n

  return {
    libraryId: meta.libraryId,
    createdAt: meta.createdAt,

    write(source, writer, samples) {
      const received = now()
      const expires = received + source.retention_days * DAY_MS
      const insert = conn.prepare(
        `INSERT INTO samples (source, workspace, origin, subject, subject_key, received_at,
           observed_at, expires_at, status, value, fields, text, writer, probe)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      return conn.transaction(() => {
        const rows = samples.map((s) => {
          const r = insert.get(
            ...identity(source),
            s.subject ?? null,
            subjectKey(s.subject),
            received,
            s.observed_at ?? received,
            expires,
            s.status ?? null,
            s.value ?? null,
            s.fields === undefined ? null : JSON.stringify(s.fields),
            s.text ?? null,
            writer,
            s.probe === undefined ? null : JSON.stringify(s.probe),
          ) as { id: number }
          return r.id
        })
        trim(source)
        return rows
      })
    },

    read(source, o = {}) {
      const where = [live]
      const params: (string | number)[] = [...identity(source), now()]
      if (o.subject_key !== undefined) {
        where.push('subject_key = ?')
        params.push(o.subject_key)
      }
      if (o.after !== undefined) {
        where.push('id > ?')
        params.push(o.after)
      }
      if (o.before !== undefined) {
        where.push('id < ?')
        params.push(o.before)
      }
      if (o.windowBefore) {
        where.push('(received_at, id) < (?, ?)')
        params.push(o.windowBefore.received_at, o.windowBefore.row)
      }
      if (o.since !== undefined) {
        where.push('received_at >= ?')
        params.push(o.since)
      }
      return (
        conn
          .prepare(
            `SELECT * FROM samples WHERE ${where.join(' AND ')} ORDER BY ${o.windowBefore !== undefined ? 'received_at DESC, id DESC' : o.descending ? 'id DESC' : 'id ASC'} LIMIT ?`,
          )
          .all(...params, o.limit ?? -1) as Row[]
      ).map(toSample)
    },

    statusRows(source) {
      const rows = conn
        .prepare(
          `SELECT id AS row,received_at,expires_at,workspace,origin,subject_key,status,probe FROM samples WHERE ${live}`,
        )
        .all(...identity(source), now()) as (Omit<StatusRow, 'probe'> & { probe: string | null })[]
      return rows.map((r) => ({ ...r, probe: r.probe === null ? null : JSON.parse(r.probe) }))
    },
    get(ref, source) {
      if (ref.lib !== meta.libraryId) return null
      const r = conn
        .prepare(`SELECT * FROM samples WHERE id = ? AND ${live}`)
        .get(ref.row, ...identity(source), now()) as Row | undefined
      return r ? toSample(r) : null
    },

    purge(sources) {
      conn.exec(`PRAGMA busy_timeout = ${MAINTENANCE_BUSY_MS}`)
      try {
        let deleted = 0
        try {
          conn.transaction(() => {
            conn.prepare('DELETE FROM samples WHERE expires_at <= ?').run(now())
            deleted += changes()
            for (const s of sources) {
              trim(s)
              deleted += changes()
            }
          })
        } catch (err) {
          if (!isSqliteBusy(err)) throw err
          return { deleted: 0, truncated: false, busy: true }
        }
        // 零删除也截断；返回行的 busy 不为 0 表示有读者占着，留到下次。
        const row = conn.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
          | { busy: number }
          | undefined
        return { deleted, truncated: row?.busy === 0 }
      } finally {
        conn.exec(`PRAGMA busy_timeout = ${NORMAL_BUSY_MS}`)
      }
    },

    close() {
      conn.close()
    },
  }
}
