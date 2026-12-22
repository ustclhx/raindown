import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openDatabase, type SourceIdentity } from '@raindown/core'
import { openObservations, type SampleSource } from '../src/data/observations.ts'

/**
 * 采样库的覆盖起点与读函数（add-decision-outcomes D4、tasks 2.3、2.4）。
 * 覆盖起点 `covered_after`：这个数据源身份在这个时刻之后收到的采样一条没被删，只增不减。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-coverage-'))
  dirs.push(dir)
  return join(dir, 'observations.db')
}

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const D0 = Date.parse('2026-12-01T00:00:00.000Z')
const SRC: SampleSource = {
  id: 'site',
  workspace: 'ws/demo',
  origin: 'internal',
  retention_days: 2,
  max_samples: 1000,
}
const ID: SourceIdentity = { id: 'site', workspace: 'ws/demo', origin: 'internal' }

async function open(path = tempDb()) {
  const clock = { t: D0 }
  const store = await openObservations(path, { now: () => clock.t })
  return { path, clock, store }
}
const read = (s: Awaited<ReturnType<typeof open>>, at = s.clock.t) =>
  s.store.measureRows(ID, 0, Number.MAX_SAFE_INTEGER, at, 'value')

describe('覆盖起点', () => {
  test('第一次写入取此刻；没删过、没回拨时一直是这个时刻（正向对照）', async () => {
    const s = await open()
    s.clock.t = D0 + 7 * HOUR
    s.store.write(SRC, 'hub', [{ value: 1 }])
    const first = s.clock.t
    expect(read(s).covered_after).toBe(first)
    for (let k = 1; k <= 5; k++) {
      s.clock.t = first + k * HOUR
      s.store.write(SRC, 'hub', [{ value: 1 }])
    }
    expect(read(s).covered_after).toBe(first)
    expect(read(s).rows).toHaveLength(6)
    s.store.close()
  })

  test('一个身份还没写过：读到的是读取时刻', async () => {
    const s = await open()
    s.clock.t = D0 + 3 * HOUR
    expect(read(s)).toEqual({ rows: [], covered_after: D0 + 3 * HOUR })
    s.store.close()
  })

  test('保留 2 天、每天 07:00 推一次：到期那条的时间就是覆盖起点，早于这一天 0 点', async () => {
    const s = await open()
    for (let d = 0; d < 4; d++) {
      s.clock.t = D0 + d * DAY + 7 * HOUR
      s.store.write(SRC, 'hub', [{ value: 1 }])
    }
    // 第 3 天 07:00 写入后，第 1 天 07:00 那条恰好到期；第 4 天 08:30 统计时第 2 天 07:00 那条也到期。
    s.clock.t = D0 + 3 * DAY + 8.5 * HOUR
    const r = read(s)
    expect(r.covered_after).toBe(D0 + 1 * DAY + 7 * HOUR)
    expect(r.covered_after < D0 + 2 * DAY).toBe(true)
    // 到期的不返回；没到期的两条还在。
    expect(r.rows.map((x) => x.received_at)).toEqual([
      D0 + 2 * DAY + 7 * HOUR,
      D0 + 3 * DAY + 7 * HOUR,
    ])
    // 物理删除后，覆盖起点不变。
    s.store.purge([SRC])
    expect(read(s).covered_after).toBe(D0 + 1 * DAY + 7 * HOUR)
    s.store.close()
  })

  for (const physical of [false, true]) {
    test(`每小时 5 条、第一小时后保留从 2 天改成 90 天：第三天 01:00 覆盖起点落在第一小时（${
      physical ? '已物理删除' : '只是到期'
    }）`, async () => {
      const s = await open()
      s.clock.t = D0
      s.store.write(
        SRC,
        'key',
        Array.from({ length: 5 }, () => ({ value: 0 })),
      )
      const firstHour = D0
      const longer = { ...SRC, retention_days: 90 }
      for (let h = 1; h < 25; h++) {
        s.clock.t = D0 + h * HOUR
        s.store.write(
          longer,
          'key',
          Array.from({ length: 5 }, () => ({ value: 1 })),
        )
      }
      s.clock.t = D0 + 2 * DAY + HOUR
      if (physical) s.store.purge([longer])
      const r = read(s)
      expect(r.covered_after).toBe(firstHour)
      expect(r.covered_after >= D0 && r.covered_after < D0 + HOUR).toBe(true)
      // 第一小时那 5 条不返回，剩下的都在。
      expect(r.rows.some((x) => x.value === 0)).toBe(false)
      expect(r.rows).toHaveLength(24 * 5)
      s.store.close()
    })
  }

  test('超量写入：覆盖起点等于被删最后一条的收到时间', async () => {
    const s = await open()
    const small = { ...SRC, max_samples: 3 }
    for (let k = 0; k < 5; k++) {
      s.clock.t = D0 + k * MIN
      s.store.write(small, 'key', [{ value: k }])
    }
    // 留下最新 3 条（k=2,3,4），被删的最晚一条是 k=1。
    expect(read(s).covered_after).toBe(D0 + 1 * MIN)
    expect(read(s).rows.map((r) => r.value)).toEqual([2, 3, 4])
    // purge 按当前配置删超量行也一样；覆盖起点只增不减。
    s.store.purge([{ ...small, max_samples: 1 }])
    expect(read(s).covered_after).toBe(D0 + 3 * MIN)
    s.store.purge([{ ...small, max_samples: 10 }])
    expect(read(s).covered_after).toBe(D0 + 3 * MIN)
    s.store.close()
  })

  test('不同身份互不影响', async () => {
    const s = await open()
    const other: SampleSource = { ...SRC, id: 'other', max_samples: 1 }
    s.clock.t = D0 + MIN
    s.store.write(SRC, 'hub', [{ value: 1 }])
    for (let k = 0; k < 3; k++) {
      s.clock.t = D0 + (10 + k) * MIN
      s.store.write(other, 'hub', [{ value: k }])
    }
    expect(read(s).covered_after).toBe(D0 + MIN)
    expect(
      s.store.measureRows({ ...ID, id: 'other' }, 0, D0 + DAY, s.clock.t, 'value').covered_after,
    ).toBe(D0 + 11 * MIN)
    s.store.close()
  })

  test('旧库没有这张表：升级后第一次写入的时刻；之前的行不当作"全"', async () => {
    const path = tempDb()
    const db = await openDatabase(path)
    // 旧版本的表结构：没有 coverage。
    db.exec(`CREATE TABLE meta (library_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO meta VALUES ('0123456789abcdef', ${D0});
      CREATE TABLE samples (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, workspace TEXT NOT NULL,
        origin TEXT NOT NULL, subject TEXT, subject_key TEXT NOT NULL, received_at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT, value REAL, fields TEXT,
        text TEXT, writer TEXT NOT NULL, probe TEXT);
      INSERT INTO samples (source, workspace, origin, subject_key, received_at, observed_at, expires_at, value, writer)
        VALUES ('site', 'ws/demo', 'internal', '', ${D0}, ${D0}, ${D0 + 2 * DAY}, 1, 'hub');`)
    db.close()
    const s = await open(path)
    s.clock.t = D0 + 30 * HOUR + 30 * MIN
    expect(read(s).covered_after).toBe(s.clock.t) // 还没有这一行：读取时刻
    s.store.write(SRC, 'hub', [{ value: 2 }])
    expect(read(s).covered_after).toBe(D0 + 30 * HOUR + 30 * MIN)
    s.store.close()
  })

  test('旧库升级后第一次动作是清除：覆盖起点取清除时刻，不取被删行的时间', async () => {
    const path = tempDb()
    const db = await openDatabase(path)
    db.exec(`CREATE TABLE meta (library_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO meta VALUES ('0123456789abcdef', ${D0});
      CREATE TABLE samples (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, workspace TEXT NOT NULL,
        origin TEXT NOT NULL, subject TEXT, subject_key TEXT NOT NULL, received_at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT, value REAL, fields TEXT,
        text TEXT, writer TEXT NOT NULL, probe TEXT);
      INSERT INTO samples (source, workspace, origin, subject_key, received_at, observed_at, expires_at, value, writer)
        VALUES ('site', 'ws/demo', 'internal', '', ${D0}, ${D0}, ${D0 + DAY}, 1, 'hub');`)
    db.close()
    const s = await open(path)
    s.clock.t = D0 + 5 * DAY
    s.store.purge([SRC])
    expect(read(s).covered_after).toBe(D0 + 5 * DAY)
    s.store.close()
  })

  test('换库（文件没了）后从新库第一次写入算', async () => {
    const a = await open()
    a.store.write(SRC, 'hub', [{ value: 1 }])
    a.store.close()
    rmSync(dirname(a.path), { recursive: true, force: true })
    const b = await open(tempDb())
    b.clock.t = D0 + 9 * HOUR
    b.store.write(SRC, 'hub', [{ value: 1 }])
    expect(read(b).covered_after).toBe(D0 + 9 * HOUR)
    b.store.close()
  })

  test('时钟回拨：D+1 00:05 写入后拨回 D 23:55 再写，覆盖起点推到 D+1 00:05', async () => {
    const s = await open()
    s.clock.t = D0 + DAY - 10 * MIN
    s.store.write(SRC, 'hub', [{ value: 1 }])
    s.clock.t = D0 + DAY + 5 * MIN
    s.store.write(SRC, 'hub', [{ value: 1 }])
    s.clock.t = D0 + DAY - 5 * MIN
    s.store.write(SRC, 'hub', [{ value: 1 }])
    expect(read(s).covered_after).toBe(D0 + DAY + 5 * MIN)
    // 再往前走：last_received_at 取最大值，覆盖起点不回退。
    s.clock.t = D0 + DAY + 10 * MIN
    s.store.write(SRC, 'hub', [{ value: 1 }])
    expect(read(s).covered_after).toBe(D0 + DAY + 5 * MIN)
    s.store.close()
  })

  test('回拨不到一分钟不算（正向对照）', async () => {
    const s = await open()
    s.clock.t = D0 + HOUR
    s.store.write(SRC, 'hub', [{ value: 1 }])
    s.clock.t = D0 + HOUR - 30_000
    s.store.write(SRC, 'hub', [{ value: 1 }])
    expect(read(s).covered_after).toBe(D0 + HOUR)
    // 整个小时里最早的那条其实比第一次写入还早 30 秒，但覆盖起点不动。
    s.store.close()
  })

  test('覆盖起点表里只有时间，没有采样原文', async () => {
    const path = tempDb()
    const s = await open(path)
    const marker = `mk${Math.random().toString(16).slice(2)}${Date.now()}`
    s.store.write({ ...SRC, max_samples: 1 }, 'key', [
      { text: marker, subject: marker, fields: { k: marker } },
      { text: marker, subject: marker },
    ])
    s.store.close()
    const db = await openDatabase(path)
    const rows = db.prepare('SELECT * FROM coverage').all() as Record<string, unknown>[]
    db.close()
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      'covered_after',
      'last_received_at',
      'origin',
      'source',
      'workspace',
    ])
    expect(JSON.stringify(rows).includes(marker)).toBe(false)
  })
})

describe('读函数 measureRows', () => {
  test('[from, to) 边界：正好 from 的属于，正好 to 的不属于', async () => {
    const s = await open()
    for (const k of [0, 1, 2, 3]) {
      s.clock.t = D0 + k * MIN
      s.store.write(SRC, 'hub', [{ value: k }])
    }
    const r = s.store.measureRows(ID, D0 + MIN, D0 + 3 * MIN, D0 + 4 * MIN, 'value')
    expect(r.rows.map((x) => x.value)).toEqual([1, 2])
    s.store.close()
  })

  test('到期未删的行不返回，但推进覆盖起点；不同身份互不影响', async () => {
    const s = await open()
    s.clock.t = D0
    s.store.write(SRC, 'hub', [{ value: 1 }])
    s.store.write({ ...SRC, id: 'other' }, 'hub', [{ value: 9 }])
    s.clock.t = D0 + 3 * DAY
    s.store.write(SRC, 'hub', [{ value: 2 }])
    const r = read(s)
    expect(r.rows.map((x) => x.value)).toEqual([2])
    expect(r.covered_after).toBe(D0)
    const other = s.store.measureRows({ ...ID, id: 'other' }, 0, D0 + 9 * DAY, s.clock.t, 'value')
    expect(other.rows).toHaveLength(0)
    // 读取时刻往前拨到没到期：行回来，覆盖起点是写入时的那个。
    const early = s.store.measureRows(ID, 0, D0 + 9 * DAY, D0 + HOUR, 'value')
    expect(early.rows.map((x) => x.value)).toEqual([1, 2])
    expect(early.covered_after).toBe(D0)
    s.store.close()
  })

  test('number 按 field 取有限数；探测行带 manual、every_minutes、criteria；observed_at 与收到时间相同为 null；没有 text 与整个 fields', async () => {
    const s = await open()
    s.clock.t = D0 + HOUR
    s.store.write(SRC, 'key', [
      {
        value: 5,
        fields: { rate: 0.25, ok: true, name: 'x' },
        observed_at: D0,
        subject: 'a',
        text: 'zz',
      },
      { fields: { rate: 'x' } },
      {
        status: 'fail',
        value: 120,
        probe: { code: 'http_5xx', manual: true, every_minutes: 5, criteria: 'c'.repeat(64) },
      },
    ])
    const num = (field: Parameters<typeof s.store.measureRows>[4]) =>
      s.store.measureRows(ID, 0, D0 + DAY, s.clock.t, field).rows.map((r) => r.number)
    expect(num('value')).toEqual([5, null, 120])
    expect(num('fields.rate')).toEqual([0.25, null, null])
    expect(num('fields.ok')).toEqual([null, null, null])
    expect(num('fields.name')).toEqual([null, null, null])
    expect(num('fields.missing')).toEqual([null, null, null])
    const [a, b, c] = s.store.measureRows(ID, 0, D0 + DAY, s.clock.t, 'value').rows
    expect(a?.observed_at).toBe(D0)
    expect(b?.observed_at).toBeNull()
    expect(a).toMatchObject({
      writer: 'key',
      manual: false,
      subject: 'a',
      status: null,
      every_minutes: null,
      criteria: null,
    })
    expect(c).toMatchObject({
      manual: true,
      every_minutes: 5,
      criteria: 'c'.repeat(64),
      status: 'fail',
      writer: 'key',
    })
    for (const r of [a, b, c]) {
      expect('text' in (r as object)).toBe(false)
      expect('fields' in (r as object)).toBe(false)
    }
    expect(JSON.stringify([a, b, c]).includes('zz')).toBe(false)
    s.store.close()
  })
})

describe('覆盖起点的补充场景', () => {
  test('升级后先清除再写入：覆盖起点取清除那一刻，后面的写入不改它；同身份多条乱序删除取最大', async () => {
    const path = tempDb()
    const db = await openDatabase(path)
    db.exec(`CREATE TABLE meta (library_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO meta VALUES ('0123456789abcdef', ${D0});
      CREATE TABLE samples (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, workspace TEXT NOT NULL,
        origin TEXT NOT NULL, subject TEXT, subject_key TEXT NOT NULL, received_at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT, value REAL, fields TEXT,
        text TEXT, writer TEXT NOT NULL, probe TEXT);`)
    // 行号小的收到时间反而晚：删除时要取最大的收到时间，不是最后一行的。
    for (const [at, exp] of [
      [D0 + 5 * HOUR, D0 + 6 * HOUR],
      [D0 + 1 * HOUR, D0 + 2 * HOUR],
      [D0 + 3 * HOUR, D0 + 4 * HOUR],
    ] as const) {
      db.exec(`INSERT INTO samples (source, workspace, origin, subject_key, received_at, observed_at, expires_at, value, writer)
        VALUES ('site', 'ws/demo', 'internal', '', ${at}, ${at}, ${exp}, 1, 'hub')`)
    }
    db.close()
    const s = await open(path)
    s.clock.t = D0 + 20 * HOUR
    s.store.purge([SRC])
    // 清除那一刻（20 小时）比被删行最晚的收到时间（5 小时）晚，取清除那一刻。
    expect(read(s).covered_after).toBe(D0 + 20 * HOUR)
    s.clock.t = D0 + 21 * HOUR
    s.store.write(SRC, 'hub', [{ value: 1 }])
    expect(read(s).covered_after).toBe(D0 + 20 * HOUR)
    s.store.close()
  })

  test('到期未删行与被删行的最大收到时间在全库按身份取，不受读取范围限制', async () => {
    const s = await open()
    s.clock.t = D0
    s.store.write(SRC, 'hub', [{ value: 1 }])
    s.clock.t = D0 + 30 * MIN
    s.store.write(SRC, 'hub', [{ value: 1 }])
    s.clock.t = D0 + 10 * DAY
    s.store.write(SRC, 'hub', [{ value: 1 }])
    // 读取范围只含最新那条，前两条已到期未删：覆盖起点仍是第二条的时间。
    const r = s.store.measureRows(ID, D0 + 9 * DAY, D0 + 11 * DAY, s.clock.t, 'value')
    expect(r.rows).toHaveLength(1)
    expect(r.covered_after).toBe(D0 + 30 * MIN)
    // 物理删除后范围再窄也一样。
    s.store.purge([SRC])
    const r2 = s.store.measureRows(ID, D0 + 9 * DAY, D0 + 11 * DAY, s.clock.t, 'value')
    expect(r2.covered_after).toBe(D0 + 30 * MIN)
    s.store.close()
  })
})

describe('observed_explicit：明确给了观测时间', () => {
  test('按请求有没给记，不看两个时间是否相等；原有查询返回的时间戳不变', async () => {
    const s = await open()
    s.clock.t = D0 + HOUR
    s.store.write(SRC, 'key', [
      { value: 1, observed_at: D0 + HOUR }, // 明确给了，恰好等于收到时间
      { value: 2 }, // 没给
      { value: 3, observed_at: D0 },
    ])
    s.clock.t = D0 + HOUR + MIN
    s.store.write(SRC, 'key', [{ value: 4, observed_at: D0 + HOUR }]) // 同日重试，明确给了同一个时间
    const rows = s.store.measureRows(ID, 0, D0 + DAY, s.clock.t, 'value').rows
    expect(rows.map((r) => r.observed_at)).toEqual([D0 + HOUR, null, D0, D0 + HOUR])
    // 原有读取接口返回的仍是原来的时间戳。
    const old = s.store.read(ID)
    expect(old.map((r) => r.observed_at)).toEqual([D0 + HOUR, D0 + HOUR, D0, D0 + HOUR])
    expect('observed_explicit' in (old[0] as object)).toBe(false)
    // 同批省略时间的 100 条都是 null。
    s.store.write(
      SRC,
      'key',
      Array.from({ length: 100 }, (_, k) => ({ value: k })),
    )
    const tail = s.store.measureRows(ID, D0 + HOUR + MIN, D0 + DAY, s.clock.t, 'value').rows
    expect(tail.filter((r) => r.observed_at === null)).toHaveLength(100)
    s.store.close()
  })

  test('旧库打开时幂等补列：旧行两时刻不等的算明确给过，相等的不算；重开不再变', async () => {
    const path = tempDb()
    const db = await openDatabase(path)
    db.exec(`CREATE TABLE meta (library_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO meta VALUES ('0123456789abcdef', ${D0});
      CREATE TABLE samples (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, workspace TEXT NOT NULL,
        origin TEXT NOT NULL, subject TEXT, subject_key TEXT NOT NULL, received_at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT, value REAL, fields TEXT,
        text TEXT, writer TEXT NOT NULL, probe TEXT);
      INSERT INTO samples (source, workspace, origin, subject_key, received_at, observed_at, expires_at, value, writer)
        VALUES ('site', 'ws/demo', 'internal', '', ${D0 + HOUR}, ${D0}, ${D0 + 9 * DAY}, 1, 'key'),
               ('site', 'ws/demo', 'internal', '', ${D0 + HOUR}, ${D0 + HOUR}, ${D0 + 9 * DAY}, 2, 'key');`)
    db.close()
    for (let round = 0; round < 2; round++) {
      const s = await open(path)
      s.clock.t = D0 + 2 * HOUR
      const rows = s.store.measureRows(ID, 0, D0 + DAY, s.clock.t, 'value').rows
      expect(rows.map((r) => r.observed_at).slice(0, 2)).toEqual([D0, null])
      expect(rows).toHaveLength(round === 0 ? 2 : 3)
      if (round === 0) s.store.write(SRC, 'key', [{ value: 3, observed_at: D0 + 2 * HOUR }])
      s.store.close()
    }
  })
})

describe('检查：删采样的路径都要推进覆盖起点', () => {
  const changesSamples = (src: string) => {
    const sql = src
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/['"`]\s*\+\s*['"`]/g, '')
      .replace(/['"`[\]]/g, '')
    return (
      /\b(?:DELETE\s+FROM|(?:INSERT\s+OR\s+)?REPLACE\s+INTO|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE)\s+(?:main\s*\.\s*)?samples\b/i.test(
        sql,
      ) || /\bobservations\.db\b|\bobservationsPath\s*\(/.test(sql)
    )
  }
  test('换行、拼接、替换、删表和另开文件都能被发现', () => {
    for (const code of [
      `'deLE' + 'te\nfrom main."samples"'`,
      'REPLACE INTO samples',
      'DROP TABLE IF EXISTS [samples]',
      'rmSync(observationsPath(home))',
      "renameSync(tmp,'observations.db')",
    ])
      expect(changesSamples(code)).toBe(true)
  })
  test('超量删除不能在取最大时间和删除时各构造一次整份保留名单', () => {
    const src = readFileSync(join(import.meta.dir, '../src/data/observations.ts'), 'utf8')
    expect(
      /\bid\s+NOT\s+IN\s*\(\s*SELECT\s+id\s+FROM\s+samples\b/i.test(src)
        ? '请只查一次超量分界行号，避免满库时每次写入重复构造十万条保留名单'
        : 'ok',
    ).toBe('ok')
  })
  test('仅允许采样库内的删除、补列和损坏重建，以及启动时打开文件', () => {
    const { readdirSync, statSync } = require('node:fs') as typeof import('node:fs')
    const root = join(import.meta.dir, '../src')
    const bad: string[] = []
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n)
        if (statSync(p).isDirectory()) walk(p)
        else if (/\.tsx?$/.test(p)) {
          let code = readFileSync(p, 'utf8')
          if (p === join(root, 'data/observations.ts')) {
            const start = code.indexOf('const deleteSamples')
            const end = code.indexOf('const trim', start)
            const helper = code.slice(start, end)
            const allowed = 'DELETE FROM samples WHERE '
            expect(
              helper.includes(allowed)
                ? 'ok'
                : '请把删除放在 deleteSamples 内，先推进覆盖起点再删除',
            ).toBe('ok')
            code = code
              .replace(helper, helper.replace(allowed, ''))
              .replace(
                'ALTER TABLE samples ADD COLUMN observed_explicit INTEGER NOT NULL DEFAULT 0',
                '',
              )
              .replace("join(raindownPaths(home).state, 'observations.db')", '')
              .replace('if (existsSync(f)) rmSync(f, { force: true })', '')
            if (/\b(?:rm|unlink|rename|copyFile|truncate|writeFile)(?:Sync)?\s*\(/.test(code))
              bad.push(p)
          }
          if (p === join(root, 'server/run.ts'))
            code = code.replace('openObservations(observationsPath(options.home)', '')
          if (changesSamples(code)) bad.push(p)
        }
      }
    }
    walk(root)
    expect(
      bad.length === 0
        ? 'ok'
        : `这些文件直接改动采样表或换库：${bad.join('、')}。请用 ObservationsStore.purge，库内用 deleteSamples 在同一事务推进覆盖起点；只有确认损坏才能重建。`,
    ).toBe('ok')
  })
})
