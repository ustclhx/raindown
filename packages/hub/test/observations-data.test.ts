import { afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openDatabase, sampleRefUsable, subjectKey } from '@raindown/core'
import { openObservations, type SampleSource } from '../src/data/observations.ts'
import { openLedger } from '../src/index.ts'

/**
 * 采样数据文件（add-observations-and-triage D5；tasks 1B.6）：建库与库标识、写读与读时过滤、清除与截断、
 * 只在缺失或确认损坏时换空库。第 2 节把它接到收数据口与定时清除之前，这里直接调用函数。
 * 断言先算布尔值再比：失败时不打印采样原文。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(join(d, 'observations.db'), 0o600)
    } catch {}
    rmSync(d, { recursive: true, force: true })
  }
})
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-observations-'))
  dirs.push(dir)
  return join(dir, 'observations.db')
}

const DAY = 24 * 60 * 60 * 1000
const SITE: SampleSource = {
  id: 'site',
  workspace: 'ws/demo',
  origin: 'external',
  retention_days: 2,
  max_samples: 100,
}
/** 运行时生成的标记串：只用来在文件字节里找，不写进断言说明。 */
const marker = () => `mk${randomBytes(12).toString('hex')}`
const fileHas = (path: string, needle: string) =>
  existsSync(path) && readFileSync(path).includes(Buffer.from(needle))
const onDisk = (path: string, needle: string) =>
  fileHas(path, needle) || fileHas(`${path}-wal`, needle)

describe('建库与写读', () => {
  test('新建时生成库标识与建库时刻；重开同一个文件不变', async () => {
    const path = tempDb()
    let now = Date.parse('2026-12-22T00:00:00.000Z')
    const a = await openObservations(path, { now: () => now })
    expect(a.libraryId).toMatch(/^[0-9a-f]{16}$/)
    expect(a.createdAt).toBe(now)
    a.close()
    now += DAY
    const b = await openObservations(path, { now: () => now })
    expect(b.libraryId).toBe(a.libraryId)
    expect(b.createdAt).toBe(a.createdAt)
    b.close()
  })

  test('写入存身份快照与到期时间；读取只读没过期、身份一致的行，可按对象筛', async () => {
    let now = Date.parse('2026-12-22T00:00:00.000Z')
    const store = await openObservations(tempDb(), { now: () => now })
    const rows = store.write(SITE, 'key', [
      { subject: 'home', status: 'fail' },
      { subject: 'about', value: 3, fields: { region: 'eu' } },
    ])
    expect(rows).toEqual([1, 2])
    const all = store.read(SITE)
    expect(all.map((r) => [r.row, r.subject, r.writer, r.expires_at - r.received_at])).toEqual([
      [1, 'home', 'key', 2 * DAY],
      [2, 'about', 'key', 2 * DAY],
    ])
    expect(store.read(SITE, { subject_key: subjectKey('home') }).map((r) => r.row)).toEqual([1])
    expect(store.read(SITE, { after: 1 }).map((r) => r.row)).toEqual([2])
    // 身份快照不一致（同名改了来源或项目）读不到。
    expect(store.read({ ...SITE, origin: 'internal' })).toEqual([])
    expect(store.read({ ...SITE, workspace: 'ws/other' })).toEqual([])
    expect(store.get({ lib: store.libraryId, row: 1 }, SITE)?.status).toBe('fail')
    expect(store.get({ lib: store.libraryId, row: 1 }, { ...SITE, origin: 'internal' })).toBeNull()
    // 过期没清的行读不到；之后把保留期改长，已经过期的行仍然读不到（到期时间是写入时定的）。
    now += 2 * DAY + 1
    expect(store.read(SITE)).toEqual([])
    expect(store.get({ lib: store.libraryId, row: 1 }, SITE)).toBeNull()
    store.write({ ...SITE, retention_days: 30 }, 'key', [{ subject: 'home', status: 'ok' }])
    expect(store.read(SITE).map((r) => r.row)).toEqual([3])
    store.close()
  })

  test('写入时按同一源、项目、来源删超出最多条数的最早行', async () => {
    const store = await openObservations(tempDb())
    const small = { ...SITE, max_samples: 2 }
    store.write(small, 'hub', [{ status: 'ok' }, { status: 'ok' }, { status: 'fail' }])
    store.write({ ...small, id: 'api' }, 'hub', [{ status: 'ok' }])
    expect(store.read(small).map((r) => r.row)).toEqual([2, 3])
    expect(store.read({ ...small, id: 'api' }).map((r) => r.row)).toEqual([4])
    store.close()
  })
})

describe('清除', () => {
  test('没有长读者时，清除后主文件与预写日志里都找不到原文（清除前能找到）', async () => {
    const path = tempDb()
    let now = Date.parse('2026-12-22T00:00:00.000Z')
    const store = await openObservations(path, { now: () => now })
    const mk = marker()
    store.write(SITE, 'key', [{ subject: 'home', text: mk, fields: { note: mk } }])
    expect(onDisk(path, mk)).toBe(true)
    now += 2 * DAY + 60 * 60 * 1000
    const r = store.purge([SITE])
    expect(r).toEqual({ deleted: 1, truncated: true })
    expect(onDisk(path, mk)).toBe(false)
    // 零删除也截断。
    expect(store.purge([SITE])).toEqual({ deleted: 0, truncated: true })
    store.close()
  })

  test('有长读者时截断返回忙、原文还在；读者走后下一次清掉', async () => {
    const path = tempDb()
    let now = Date.parse('2026-12-22T00:00:00.000Z')
    const store = await openObservations(path, { now: () => now })
    const mk = marker()
    store.write(SITE, 'key', [{ subject: 'home', text: mk }])
    const reader = await openDatabase(path)
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) FROM samples').get()
    now += 3 * DAY
    const started = Date.now()
    const busy = store.purge([SITE])
    // 维护期的忙等是短值：长读者不会拖住这个连接。
    expect(Date.now() - started < 2000).toBe(true)
    expect(busy.truncated).toBe(false)
    // 读不到是立即的。
    expect(store.read(SITE)).toEqual([])
    expect(onDisk(path, mk)).toBe(true)
    reader.exec('COMMIT')
    reader.close()
    expect(store.purge([SITE]).truncated).toBe(true)
    expect(onDisk(path, mk)).toBe(false)
    store.close()
  })

  test('按当前配置删超量行', async () => {
    const store = await openObservations(tempDb())
    store.write(SITE, 'hub', [{ status: 'ok' }, { status: 'ok' }, { status: 'ok' }])
    expect(store.purge([{ ...SITE, max_samples: 1 }]).deleted).toBe(2)
    expect(store.read(SITE).map((r) => r.row)).toEqual([3])
    store.close()
  })
})

describe('只在缺失或确认损坏时换空库', () => {
  test('删掉文件后重开为空库，库标识变了；同源同对象的新采样重占旧行号，旧引用仍不可用', async () => {
    const path = tempDb()
    const first = await openObservations(path)
    const [row] = first.write(SITE, 'key', [{ subject: 'home', status: 'fail' }])
    const oldRef = { lib: first.libraryId, row: row as number }
    first.close()
    for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true })
    const second = await openObservations(path)
    expect(second.libraryId === first.libraryId).toBe(false)
    expect(second.read(SITE)).toEqual([])
    const [again] = second.write(SITE, 'key', [{ subject: 'home', status: 'ok' }])
    expect(again).toBe(oldRef.row)
    expect(second.get(oldRef, SITE)).toBeNull()
    expect(sampleRefUsable(oldRef, second.libraryId)).toBe(false)
    second.close()
  })

  test('文件是乱码时换成空库，日志一行"采样文件损坏，已换成空库"', async () => {
    const path = tempDb()
    const first = await openObservations(path)
    const oldLib = first.libraryId
    first.close()
    writeFileSync(path, randomBytes(8192))
    writeFileSync(`${path}-wal`, randomBytes(64))
    const warned: string[] = []
    const store = await openObservations(path, { logger: { warn: (m) => warned.push(m) } })
    expect(warned).toEqual(['采样文件损坏，已换成空库'])
    expect(store.libraryId === oldLib).toBe(false)
    expect(store.read(SITE)).toEqual([])
    store.close()
  })

  test('无权限读取时照常报错，不删文件、不记损坏', async () => {
    const path = tempDb()
    const first = await openObservations(path)
    first.write(SITE, 'key', [{ status: 'ok' }])
    first.close()
    const before = readFileSync(path)
    chmodSync(path, 0o000)
    const warned: string[] = []
    let threw = false
    try {
      const s = await openObservations(path, { logger: { warn: (m) => warned.push(m) } })
      s.close()
    } catch {
      threw = true
    }
    expect(threw).toBe(true)
    expect(warned).toEqual([])
    expect(existsSync(path)).toBe(true)
    chmodSync(path, 0o600)
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  test('被别的连接独占时照常报错，不删文件', async () => {
    const path = tempDb()
    const first = await openObservations(path)
    const lib = first.libraryId
    first.close()
    const holder = await openDatabase(path)
    holder.exec('PRAGMA locking_mode = EXCLUSIVE')
    holder.exec('BEGIN EXCLUSIVE')
    holder.prepare('INSERT INTO meta (library_id, created_at) VALUES (?, ?)').run('0'.repeat(16), 0)
    const warned: string[] = []
    let threw = false
    try {
      const s = await openObservations(path, { logger: { warn: (m) => warned.push(m) } })
      s.close()
    } catch {
      threw = true
    }
    holder.exec('ROLLBACK')
    holder.close()
    expect(threw).toBe(true)
    expect(warned).toEqual([])
    const again = await openObservations(path)
    expect(again.libraryId).toBe(lib)
    again.close()
  }, 20_000)
})

describe('重建投影不碰数据文件', () => {
  test('数据文件里有 30 条采样时重建投影：前后行数与内容相同', async () => {
    const path = tempDb()
    const store = await openObservations(path)
    store.write(
      SITE,
      'key',
      Array.from({ length: 30 }, (_, i) => ({
        subject: `p${i % 3}`,
        value: i,
        text: `第 ${i} 条`,
      })),
    )
    const before = store.read(SITE)
    expect(before).toHaveLength(30)
    const ledger = await openLedger(join(dirname(path), 'ledger.db'))
    const r = ledger.rebuild()
    ledger.close()
    expect(r.ok).toBe(true)
    expect(store.read(SITE)).toEqual(before)
    store.close()
  })
})

test('探测没测成可入库，同毫秒倒序翻页不丢行，时间起点包含等号', async () => {
  let now = 1
  const db = await openObservations(tempDb(), { now: () => now })
  try {
    const source = { ...SITE, origin: 'internal' as const }
    db.write(source, 'hub', [{ status: 'fail' }])
    now = 2
    const rows = db.write(source, 'hub', [{ status: 'unknown' }, { status: 'ok' }])
    const page = db.read(source, { descending: true, since: 2, limit: 1 })
    if (!page[0] || rows[1] === undefined) throw new Error('缺少第一页')
    expect(page[0].row).toBe(rows[1])
    expect(
      db.read(source, { descending: true, since: 2, before: page[0].row }).map((s) => s.status),
    ).toEqual(['unknown'])
  } finally {
    db.close()
  }
})

test('写锁阻塞清除时单独报告删除事务尚未执行', async () => {
  const path = tempDb()
  const store = await openObservations(path)
  const writer = await openDatabase(path)
  writer.exec('BEGIN IMMEDIATE')
  try {
    expect(store.purge([SITE]).busy).toBe(true)
  } finally {
    writer.exec('ROLLBACK')
    writer.close()
    store.close()
  }
})
