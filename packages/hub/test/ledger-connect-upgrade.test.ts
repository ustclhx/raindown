import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '@raindown/core'
import { type LedgerStore, openLedger, PROJECTION_KEYS, PROJECTION_TABLES } from '../src/index.ts'
import {
  answerDrafts,
  at,
  awaitOf,
  awaitOverdueDraft,
  reclaimDraft,
  stateOf,
  submitDrafts,
  write,
} from './connect-ledger-fixtures.ts'
import { claimIdOf, must } from './ledger-helpers.ts'
import { roleCred, T0 } from './wake-ledger-fixtures.ts'

/**
 * 旧数据目录升级（add-bot-connect 2.1、2.2；task-ledger "旧库升级""旧账本重放"）：用上一版真实写出的账本
 * （`fixtures/claims-v2`），核对原有事件和投影不变、旧任务照新规则接着走，以及升级中途强行停掉不丢不重。
 */

const dirs: string[] = []
const open: LedgerStore[] = []
afterEach(() => {
  for (const s of open.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-claims-v2-'))
  dirs.push(dir)
  const path = join(dir, 'ledger.db')
  copyFileSync(join(import.meta.dir, 'fixtures', 'claims-v2', 'ledger.db'), path)
  return path
}
async function openAt(path: string) {
  const store = await openLedger(path, { now: () => T0 })
  open.push(store)
  return store
}
const NEW_TABLE = 'claim_reports'

/** 直接读库：全部事件、上一版就有的投影（不含新列）、全部定义。不经过 `openLedger`。 */
async function raw(path: string) {
  const db = await openDatabase(path)
  try {
    const all = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[]
    return {
      events: all('SELECT * FROM events ORDER BY seq'),
      projections: Object.fromEntries(
        PROJECTION_TABLES.filter((t) => t !== NEW_TABLE).map((t) => [
          t,
          all(`SELECT * FROM ${t} ORDER BY ${PROJECTION_KEYS[t]}`).map(
            ({ await_pickup_seq: _new, ...row }) => row,
          ),
        ]),
      ),
      schema: all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name'),
    }
  } finally {
    db.close()
  }
}
const names = (s: { schema: Record<string, unknown>[] }) =>
  s.schema.map((d) => `${d.type} ${d.name}`)

test('升级：原有事件逐条不变，投影逐行相同，没有一张变成等它来取；再打开、重建也一样', async () => {
  const path = fixture()
  const before = await raw(path)
  // 夹具真的是旧结构，也真的有各种状态的任务。
  expect(names(before)).not.toContain(`table ${NEW_TABLE}`)
  expect(JSON.stringify(before.schema)).not.toMatch(/reclaimed|await_pickup_seq/)
  expect(before.projections.tasks?.length).toBe(12)

  const store = await openAt(path)
  const upgraded = await raw(path)
  expect(upgraded.events).toEqual(before.events)
  expect(upgraded.projections).toEqual(before.projections)
  expect(store.snapshot().tasks.filter((t) => t.await_pickup_seq !== null)).toEqual([])
  expect(store.awaitPickupCandidates()).toEqual([])
  expect(store.snapshot().claim_reports).toEqual([])
  // 回答后把剩余时间用完的那张：到期时间与升级前相同。
  const expired = store.taskEvents('t-expired').at(-1)
  expect([expired?.type, expired?.ts]).toEqual(['task.claim_expired', at(270)])
  expect(store.taskClaims('t-expired')[0]).toMatchObject({ end_reason: 'expired', due_at: at(270) })
  // 升级好的库与新建的库有同样的表和索引。
  const fresh = join(path, '..', 'fresh.db')
  await openAt(fresh)
  expect(names(upgraded)).toEqual(names(await raw(fresh)))

  const snapshot = store.snapshot()
  must(store.rebuild())
  expect(store.snapshot()).toEqual(snapshot)
  store.close()
  open.shift()
  expect((await openAt(path)).snapshot()).toEqual(snapshot)
})

test('旧任务照新规则接着走：接手、回答后等它来取、旧号续报、试单接手；重建两次逐行相同', async () => {
  const store = await openAt(fixture())
  write(store, 300, reclaimDraft('t-held', 10, 20, 360))
  expect(stateOf(store, 't-held')).toMatchObject({ claim: claimIdOf(20), due: at(360) })
  // 升级前就回答、退回过的，没在等它来取，旧号照常交、也能接手。
  write(store, 300, submitDrafts('t-answered', 2, 20))
  write(store, 300, reclaimDraft('t-returned', 5, 21, 360))
  // 升级前的提问，升级后才回答。
  const seq = write(store, 300, answerDrafts('t-asking', { await_pickup: awaitOf() }))
  write(store, 315, awaitOverdueDraft('t-asking', seq, 3))
  write(store, 316, submitDrafts('t-asking', 3, 22))
  expect(stateOf(store, 't-asking')).toMatchObject({ status: 'verifying', overdue_seq: null })
  write(store, 317, reclaimDraft('t-trial', 9, 23, null, { credential: roleCred('aa', 9) }))
  const snapshot = store.snapshot()
  for (let i = 0; i < 2; i++) {
    must(store.rebuild())
    expect(store.snapshot()).toEqual(snapshot)
  }
})

test('升级中途强行停掉：数据和结构都还是旧的；再启动就升级好，不丢不重', async () => {
  const path = fixture()
  const before = await raw(path)
  const whole = fixture()
  const expected = (await openAt(whole)).snapshot()
  // 刚删掉一张表、重放开头、重放中间、提交之前。
  for (const point of ['1', '30', '150', 'commit']) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'ledger-upgrade-crash.ts')], {
      env: { ...process.env, LEDGER: path, POINT: point },
      stdout: 'ignore',
      stderr: 'pipe',
    })
    await child.exited
    expect([point, child.signalCode, await new Response(child.stderr).text()]).toEqual([
      point,
      'SIGKILL',
      '',
    ])
    expect([point, await raw(path)]).toEqual([point, before])
  }
  const store = await openAt(path)
  expect(store.snapshot()).toEqual(expected)
  expect((await raw(path)).events).toEqual(before.events)
}, 30_000)
