import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '@raindown/core'
import { openObservations } from '../src/data/observations.ts'

const source = {
  id: 'monitor',
  workspace: 'ws/demo',
  origin: 'internal',
  retention_days: 2,
  max_samples: 100,
} as const
const day = 86400000
test('不指定字段不取值，恰好回拨一分钟跨日时两日均不完整', async () => {
  let t = day
  const s = await openObservations(':memory:', { now: () => t })
  try {
    const read = () => s.measureRows(source, 0, 5 * day, t, null)
    s.write(source, 'key', [{ value: 3 }])
    expect(read().rows[0]?.number).toBeNull()
    const last = 2 * day + 30000
    for (t of [last, last - 59999]) s.write(source, 'key', [{ value: 2 }])
    expect(read().covered_after).toBe(day)
    t = last - 60000
    s.write(source, 'key', [{ value: 1 }])
    expect(read().covered_after).toBe(last)
  } finally {
    s.close()
  }
})

test('旧库里较晚的收到时间仍参与升级后首次写入的回拨判断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'samples-up-'))
  const file = join(dir, 'test.db')
  try {
    const old = await openObservations(file, { now: () => day * 3 })
    old.write(source, 'key', [{ value: 1 }])
    old.close()
    const db = await openDatabase(file)
    db.exec('DROP TABLE coverage')
    db.close()
    const s = await openObservations(file, { now: () => day * 2 })
    try {
      s.write(source, 'key', [{ value: 2 }])
      expect(s.measureRows(source, 0, day * 4, day * 2, 'value').covered_after).toBe(day * 3)
    } finally {
      s.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('删除失败回滚，清除在读取覆盖表后提交也不能漏报到期行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'samples-read-'))
  const file = join(dir, 'test.db')
  let t = day
  const s = await openObservations(file, { now: () => t })
  const other = await openObservations(file, { now: () => t })
  const db = await openDatabase(file)
  try {
    s.write(source, 'key', [{ value: 1 }])
    t = day * 2
    s.write(source, 'key', [{ value: 2 }])
    db.exec("CREATE TRIGGER stop BEFORE DELETE ON samples BEGIN SELECT RAISE(ABORT,'stop'); END")
    t += 1000
    expect(() => s.write({ ...source, max_samples: 1 }, 'key', [{ value: 3 }])).toThrow('stop')
    db.exec('DROP TRIGGER stop')
    expect(db.prepare('SELECT covered_after,last_received_at FROM coverage').get()).toEqual({
      covered_after: day,
      last_received_at: day * 2,
    })
    expect(
      s
        .read(source)
        .map((r) => r.value)
        .sort(),
    ).toEqual([1, 2])
    t = day * 4
    db.exec('BEGIN IMMEDIATE')
    try {
      expect(s.purge([]).busy).toBe(true)
    } finally {
      db.exec('ROLLBACK')
    }
    // 第三次绑定身份时，另一连接清除所有到期行。
    let calls = 0
    const identity = {
      ...source,
      get id() {
        if (++calls === 3) expect(other.purge([]).deleted).toBe(2)
        return source.id
      },
    }
    expect(s.measureRows(identity, 0, t, t, 'value')).toEqual({ rows: [], covered_after: day * 2 })
    expect(calls).toBeGreaterThanOrEqual(3)
  } finally {
    db.close()
    other.close()
    s.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
