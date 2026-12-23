import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, raindownPaths } from '@raindown/core'
import { observationsPath } from '../src/data/observations.ts'
import { type DataHub, dataHome, sampleRows, startDataHub, WS } from './data-fixtures.ts'
import { E2eClock } from './roles-e2e-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'

/**
 * 采样的清除（add-observations-and-triage 2.8，D5）：中枢开始监听之前清一次，之后每小时清一次（零删除也截断）；
 * 过期的原文从数据文件和预写日志里都消失，账本、账本备份、知识库里从来没有它。
 * 断言先算布尔值再比：失败时不打印标记串。
 */

const roots: string[] = []
afterAll(() => cleanRoots(roots))
const running: DataHub[] = []
afterEach(async () => {
  for (const h of running.splice(0)) await h.stop()
})

const DAY = 24 * 3_600_000
const HOUR = 3_600_000
const marker = () => `mk${randomBytes(12).toString('hex')}`

/** 一个文件（或目录下全部文件）的字节里有没有这个标记串。 */
function bytesHave(path: string, needle: string): boolean {
  if (!existsSync(path)) return false
  if (statSync(path).isDirectory()) {
    return readdirSync(path).some((name) => bytesHave(join(path, name), needle))
  }
  return readFileSync(path).includes(Buffer.from(needle))
}
const dataFileHas = (home: string, needle: string) =>
  bytesHave(observationsPath(home), needle) || bytesHave(`${observationsPath(home)}-wal`, needle)
const ledgerHas = (home: string, needle: string) => {
  const db = raindownPaths(home).ledgerDb
  return bytesHave(db, needle) || bytesHave(`${db}-wal`, needle)
}
const knowledgeHas = (home: string, needle: string) =>
  bytesHave(raindownPaths(home).brain, needle) || bytesHave(raindownPaths(home).raw, needle)

/** 当天（按中枢时钟）的账本备份：非空的那份。 */
function backupOf(home: string, clock: E2eClock): string | null {
  const d = new Date(clock.now())
  const p2 = (x: number) => String(x).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
  const dir = raindownPaths(home).backups
  const name = readdirSync(dir).find(
    (n) => n.startsWith(`raindown-${stamp}-`) && statSync(join(dir, n)).size > 0,
  )
  return name ? join(dir, name) : null
}

/** 备份能打开、里面有这张任务的事件（复制到临时目录再打开）。 */
async function backupHolds(path: string, taskId: string): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-backup-'))
  try {
    const copy = join(dir, 'backup.db')
    copyFileSync(path, copy)
    const db = await openDatabase(copy)
    try {
      const row = db
        .prepare("SELECT count(*) AS n FROM events WHERE type = 'task.created' AND task_id = ?")
        .get(taskId) as { n: number }
      return row.n === 1
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function waitFor(check: () => boolean, ms = 5000) {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await Bun.sleep(50)
}

const FEED2 = { name: '外部订阅', workspace: WS, origin: 'external', retention_days: 2 }

async function newTask(h: DataHub): Promise<string> {
  const r = await h.user('/v1/delivery-tasks', {
    goal: '整理周报',
    workspace: WS,
    owner_sign_off: true,
  })
  if (r.status !== 201 && r.status !== 200) throw new Error(`${r.status}`)
  return r.body.data.task.id as string
}

describe('保留期（data-sources）', () => {
  test('到了保留期：查不到；定时清除截断后，数据文件、预写日志、当天账本备份、账本、知识库里都没有标记串', async () => {
    const home = await dataHome(roots)
    const clock = new E2eClock()
    const h = await startDataHub(home, clock)
    running.push(h)
    await h.addSource('feed', FEED2)
    const task = await newTask(h)
    const mk = marker()
    const put = await h.call('/v1/data/feed', h.userToken, {
      body: { samples: [{ subject: 'home', text: mk, fields: { note: mk } }] },
    })
    expect(put.status).toBe(200)
    // 到期之前：数据文件里有，账本、备份、知识库里从来没有。
    expect(dataFileHas(home, mk)).toBe(true)
    expect([ledgerHas(home, mk), knowledgeHas(home, mk)]).toEqual([false, false])
    expect(bytesHave(raindownPaths(home).backups, mk)).toBe(false)

    await clock.advance(2 * DAY + HOUR)
    const q = await h.call('/v1/data/feed', h.userToken)
    expect([q.status, q.body.data.samples.length]).toEqual([200, 0])
    await waitFor(() => backupOf(home, clock) !== null)
    const backup = backupOf(home, clock)
    expect(backup !== null).toBe(true)
    expect(await backupHolds(backup as string, task)).toBe(true)
    // 清除在定时回调里异步进行：等最近一轮做完。
    await waitFor(() => !dataFileHas(home, mk))
    expect([
      dataFileHas(home, mk),
      ledgerHas(home, mk),
      knowledgeHas(home, mk),
      bytesHave(raindownPaths(home).backups, mk),
    ]).toEqual([false, false, false, false])
    expect(await sampleRows(home)).toBe(0)
  }, 120_000)

  test('超过最多条数：最多 100 条的数据源已有 100 条，又收到 5 条，最早的 5 条被删', async () => {
    const home = await dataHome(roots)
    const h = await startDataHub(home)
    running.push(h)
    await h.addSource('feed', { ...FEED2, max_samples: 100 })
    const batch = (from: number, n: number) => ({
      samples: Array.from({ length: n }, (_, i) => ({ value: from + i })),
    })
    expect((await h.call('/v1/data/feed', h.userToken, { body: batch(0, 100) })).status).toBe(200)
    expect((await h.call('/v1/data/feed', h.userToken, { body: batch(100, 5) })).status).toBe(200)
    expect(await sampleRows(home)).toBe(100)
    const values: number[] = []
    let cursor: string | null = null
    do {
      const r = await h.user(`/v1/data/feed?limit=50${cursor ? `&cursor=${cursor}` : ''}`)
      values.push(...r.body.data.samples.map((s: { value: number }) => s.value))
      cursor = r.body.data.next_cursor
    } while (cursor)
    expect(Math.min(...values)).toBe(5)
    expect(values.length).toBe(100)
  })
})

describe('停机与重启（hub-daemon）', () => {
  test('停机期间过期：开始监听之前已删除；数据文件与预写日志里没有标记串；当天账本备份能打开、也没有', async () => {
    const home = await dataHome(roots)
    const first = await startDataHub(home)
    await first.addSource('feed', FEED2)
    const task = await newTask(first)
    const mk = marker()
    expect(
      (
        await first.call('/v1/data/feed', first.userToken, {
          body: { samples: [{ text: mk }] },
        })
      ).status,
    ).toBe(200)
    await first.stop()
    expect(await sampleRows(home)).toBe(1)

    // 监听那一刻直接查表：另开的连接在 Bun.serve 被调用时数一下行数。
    const reader = await openDatabase(observationsPath(home))
    const bun = globalThis as unknown as { Bun: { serve: (o: unknown) => unknown } }
    const serve = bun.Bun.serve
    let atListen = -1 as number
    bun.Bun.serve = (o: unknown) => {
      atListen = (reader.prepare('SELECT count(*) AS n FROM samples').get() as { n: number }).n
      return serve.call(bun.Bun, o)
    }
    const clock = new E2eClock()
    await clock.advance(3 * DAY)
    let second: DataHub
    try {
      second = await startDataHub(home, clock)
    } finally {
      bun.Bun.serve = serve
      reader.close()
    }
    running.push(second)
    expect(atListen).toBe(0)
    const q = await second.call('/v1/data/feed', second.userToken)
    expect(q.body.data.samples.length).toBe(0)
    expect(dataFileHas(home, mk)).toBe(false)
    await waitFor(() => backupOf(home, clock) !== null)
    const backup = backupOf(home, clock)
    expect(backup !== null).toBe(true)
    expect(await backupHolds(backup as string, task)).toBe(true)
    expect(bytesHave(backup as string, mk)).toBe(false)
  }, 60_000)

  test('采样文件被删：正常启动，暂无数据，任务还在，旧游标 400', async () => {
    const home = await dataHome(roots)
    const first = await startDataHub(home)
    await first.addSource('feed', FEED2)
    const task = await newTask(first)
    const samples = Array.from({ length: 3 }, (_, i) => ({ value: i }))
    expect((await first.call('/v1/data/feed', first.userToken, { body: { samples } })).status).toBe(
      200,
    )
    const cursor = (await first.user('/v1/data/feed?limit=1')).body.data.next_cursor as string
    expect(typeof cursor).toBe('string')
    await first.stop()
    for (const suffix of ['', '-wal', '-shm'])
      rmSync(`${observationsPath(home)}${suffix}`, { force: true })

    const second = await startDataHub(home)
    running.push(second)
    const show = await second.user('/v1/sources/feed')
    expect(show.body.data.status).toEqual({ state: 'no_data' })
    expect((await second.user(`/v1/tasks/${task}`)).status).toBe(200)
    const stale = await second.user(`/v1/data/feed?cursor=${cursor}`)
    expect([stale.status, stale.body.error?.code]).toEqual([400, 'invalid_arguments'])
    expect(
      (await second.call('/v1/data/feed', second.userToken, { body: { samples } })).status,
    ).toBe(200)
  })
})

describe('维护期不拖住别的请求（D5）', () => {
  test('长读者不拖住签收：一个连接一直占着数据文件，到点清除时签收照常返回，截断留到下一轮', async () => {
    const home = await dataHome(roots)
    const clock = new E2eClock()
    const h = await startDataHub(home, clock)
    running.push(h)
    await h.addSource('feed', FEED2)
    expect(
      (await h.call('/v1/data/feed', h.userToken, { body: { samples: [{ value: 1 }] } })).status,
    ).toBe(200)
    const task = await newTask(h)
    const claim = (await h.user(`/v1/tasks/${task}/claim`, {})).body.data.claim.claim_id
    const report = await h.user(`/v1/tasks/${task}/report`, {
      claim_id: claim,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '周报正文' },
    })
    const submission = report.body.data.submission.submission_id as string
    const wal = `${observationsPath(home)}-wal`
    expect(statSync(wal).size > 0).toBe(true)

    // 长读者：开着读事务不放。
    const reader = await openDatabase(observationsPath(home))
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) FROM samples').get()
    try {
      const started = Date.now()
      // 推进一小时，经过整点后的那次清除；同时签收。清除在定时回调里异步开始，
      // 之后再发一个请求，确认这一轮清除（含遇忙等待）已经过去、没有长时间占住中枢。
      const [, accepted] = await Promise.all([
        clock.advance(HOUR),
        h.user(`/v1/tasks/${task}/accept`, { submission_id: submission }),
      ])
      await waitFor(() => h.logs.some((l) => l.includes('没能截断预写日志')))
      expect((await h.call('/v1/health', null)).status).toBe(200)
      const elapsed = Date.now() - started
      expect(accepted.status).toBe(200)
      // 维护期的忙等是短值（100 毫秒）：换成默认的 5 秒忙等，这一轮会超过这个上限。
      expect(elapsed < 3000).toBe(true)
      // 截断遇忙，预写日志还在。
      expect(statSync(wal).size > 0).toBe(true)
    } finally {
      reader.exec('COMMIT')
      reader.close()
    }
    // 读者走后，下一轮清除截断成功（零删除也截断）。
    await clock.advance(HOUR)
    await waitFor(() => statSync(wal).size === 0)
    expect(statSync(wal).size).toBe(0)
  }, 120_000)
})

test('采样文件被写事务占用时不启动，不换库，释放后能启动', async () => {
  const home = await dataHome(roots)
  const first = await startDataHub(home)
  await first.stop()
  const db = await openDatabase(observationsPath(home))
  const identity = () => db.prepare('SELECT library_id FROM meta').get()
  const original = identity()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = await startDataHub(home).then(
      (h) => {
        running.push(h)
        return 'started'
      },
      (e: Error) => e.message,
    )
    expect(result).toContain('hub_start_failed')
  } finally {
    db.exec('ROLLBACK')
    db.close()
  }
  const second = await startDataHub(home)
  running.push(second)
  const check = await openDatabase(observationsPath(home))
  try {
    expect(check.prepare('SELECT library_id FROM meta').get()).toEqual(original)
  } finally {
    check.close()
  }
}, 15000)
