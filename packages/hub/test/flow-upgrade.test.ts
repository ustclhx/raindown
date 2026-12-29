import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openDatabase, raindownPaths } from '@raindown/core'
import { PROJECTION_KEYS, PROJECTION_TABLES } from '../src/index.ts'
import { at } from './connect-ledger-fixtures.ts'
import { flowLive } from './flow-live.ts'
import { type EntryHub, startEntryHub } from './mcp-entry-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * 打开工作流时的升级（add-flows 第 6 块、D14）：拿以前的版本写出来的账本（`fixtures/claims-v2`）的副本，
 * 用产品那一个中枢打开。旧事件、旧任务逐条不变，页面都打得开，没有一处冒出工作流的内容。
 */

const roots: string[] = []
let h: EntryHub | undefined
afterEach(async () => {
  await h?.hub.stop()
  h = undefined
  cleanRoots(roots)
})

const FIXTURE = join(import.meta.dir, 'fixtures', 'claims-v2', 'ledger.db')
const LATER = ['chat_turns', 'claim_reports', 'flow_runs']
type Row = Record<string, unknown>
/** 直接读库（打开就会改文件，只给副本）：全部事件和以前就有的投影；后来补的列在旧任务上都是空的，核过再去掉。 */
async function raw(path: string) {
  const db = await openDatabase(path)
  try {
    const all = (sql: string) => db.prepare(sql).all() as Row[]
    const rows = (t: string) =>
      all(`SELECT * FROM ${t} ORDER BY ${PROJECTION_KEYS[t as keyof typeof PROJECTION_KEYS]}`).map(
        ({ await_pickup_seq, basis_kind, flow_run, ...row }) => {
          expect([await_pickup_seq, basis_kind, flow_run].map((v) => v ?? null)).toEqual([
            null,
            null,
            null,
          ])
          return row
        },
      )
    return {
      events: all('SELECT * FROM events ORDER BY seq'),
      rows: Object.fromEntries(
        PROJECTION_TABLES.filter((t) => !LATER.includes(t)).map((t) => [t, rows(t)]),
      ),
    }
  } finally {
    db.close()
  }
}

test('旧账本用打开工作流的中枢开：旧事件、旧任务逐条不变，页面都打得开，没有工作流的内容', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-flow-upgrade-'))
  roots.push(dir)
  const copy = join(dir, 'before.db')
  copyFileSync(FIXTURE, copy)
  const before = await raw(copy)
  let path = ''
  // 夹具里这时没有要到期的领取，变化只会来自升级本身。
  const clock = new FakeClock(Date.parse(at(271)))
  h = await startEntryHub(roots, {
    beforeStart: (home) => {
      path = raindownPaths(home).ledgerDb
      mkdirSync(dirname(path), { recursive: true })
      copyFileSync(FIXTURE, path)
    },
    hub: { clock },
  })
  await clock.advance(61_000)
  const after = await raw(path)
  expect(after.events.slice(0, before.events.length)).toEqual(before.events)
  // 开起来以后照旧开提醒，别的什么也没写。
  const added = after.events.slice(before.events.length).map((e) => String(e.type))
  expect(added.filter((t) => !/^(hub|inbox)\./.test(t))).toEqual([])
  expect(after.rows.tasks).toEqual(before.rows.tasks)
  expect(before.rows.tasks?.length).toBe(22)

  const f = await flowLive({ url: h.hub.url, home: h.home, userToken: h.userToken, people: {} })
  for (const { id } of before.rows.tasks ?? []) {
    const shown = await f.user('GET', `/v1/tasks/${id}`)
    expect([id, shown.status, shown.body.data.task.basis ?? null]).toEqual([id, 200, null])
    const page = await f.page(`/ui/tasks/${id}`)
    expect([id, page.status, page.html.includes('/ui/runs/')]).toEqual([id, 200, false])
  }
  const project = await f.page('/ui/projects/demo')
  expect([project.status, project.html.includes('/ui/runs/')]).toEqual([200, false])
}, 60_000)
