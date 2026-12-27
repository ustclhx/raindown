import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '@raindown/core'
import {
  openLedger,
  PROJECTION_KEYS,
  PROJECTION_TABLES,
  type ProjectionSnapshot,
} from '../src/index.ts'

/**
 * 旧账本（没有任何 `wake_plan`、没有 `pickup_overdue_seq` 列）照常打开、重放、重建（add-bot-access 1C.5；
 * task-ledger "旧账本"）。夹具 `fixtures/role-named-wake/ledger-v2.db` 是 07d9bbc（第 1B 节之前）真实建出的，
 * 投影由那一版的代码增量维护；新代码重建两次，每张投影表与升级前逐字段相同，只多几列空的
 * （`pickup_overdue_seq`、`await_pickup_seq` 等）、少了去掉的列（remove-managed-dispatch）。启动中枢并经接口重建的部分在 `role-named-wake.test.ts`。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const FIXTURE = join(import.meta.dir, 'fixtures', 'role-named-wake', 'ledger-v2.db')

/** 自动派活一起去掉的列（remove-managed-dispatch）：旧库里有，升级后没有。 */
const GONE: Partial<Record<(typeof PROJECTION_TABLES)[number], readonly string[]>> = {
  tasks: [
    'attempt',
    'cancel_requested',
    'result_json',
    'last_activity_at',
    'activity_json',
    'resume_json',
    'branch',
    'worktree',
    'repo_snapshot_json',
    'origin',
  ],
  replies: ['fetched_at'],
}
const without = (table: (typeof PROJECTION_TABLES)[number], row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).filter(([k]) => !GONE[table]?.includes(k)))

test('升级前的账本：新代码打开并重建两次，投影与升级前逐字段相同，事件原样、不补叫醒计划', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-wake-legacy-'))
  dirs.push(dir)
  const path = join(dir, 'ledger.db')
  copyFileSync(FIXTURE, path)

  // 升级前：直接读旧库的投影与事件（旧代码写下的原样）。
  const raw = await openDatabase(path)
  const columns = (raw.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(
    (c) => c.name,
  )
  expect(columns.includes('pickup_overdue_seq')).toBe(false)
  const old: Record<string, Record<string, unknown>[]> = {}
  const existing = new Set(
    (
      raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name),
  )
  for (const table of PROJECTION_TABLES) {
    // 之后新增的投影表（监测与分诊的状态键、建议、日报）在旧库里还没有，升级后为空。
    if (!existing.has(table)) {
      old[table] = []
      continue
    }
    old[table] = (
      raw.prepare(`SELECT * FROM ${table} ORDER BY ${PROJECTION_KEYS[table]}`).all() as Record<
        string,
        unknown
      >[]
    ).map((r) => without(table, r))
  }
  const oldEvents = raw.prepare('SELECT * FROM events ORDER BY seq').all() as {
    seq: number
    type: string
    payload_json: string
  }[]
  raw.close()
  // 夹具确实有交付任务、领取和入队事件，不是空账本。
  expect(old.tasks?.length).toBe(2)
  expect(old.task_claims?.length).toBe(1)
  const queueEvents = oldEvents.filter((e) => e.type === 'task.created')
  expect(queueEvents.length).toBe(2)
  expect(oldEvents.some((e) => e.payload_json.includes('wake_plan'))).toBe(false)

  // 升级后：补列、重建两次。期望值 = 旧投影 + 为空的 pickup_overdue_seq 和 await_pickup_seq，以及监测与分诊补的列
  // （只读为 0，自动化分组、来源标记、取证与收件箱来源为空）。
  const added: Partial<Record<(typeof PROJECTION_TABLES)[number], Record<string, unknown>>> = {
    tasks: {
      pickup_overdue_seq: null,
      await_pickup_seq: null,
      readonly: 0,
      automation_group: null,
      external: null,
      evidence: null,
      basis_kind: null,
      flow_run: null,
    },
    inbox_items: { provenance_json: null },
  }
  const expected = Object.fromEntries(
    PROJECTION_TABLES.map((t) => [t, (old[t] ?? []).map((r) => ({ ...r, ...added[t] }))]),
  ) as ProjectionSnapshot
  const store = await openLedger(path, { now: () => Date.parse('2026-12-21T02:00:00.000Z') })
  try {
    expect(store.snapshot()).toEqual(expected)
    for (let i = 0; i < 2; i++) {
      const r = store.rebuild()
      expect(r.ok).toBe(true)
      expect(store.snapshot()).toEqual(expected)
    }
    // 旧事件原样保留，不补字段。
    const after = store
      .eventsAfter(0, {}, 1000)
      .filter((e) => e.seq <= (oldEvents.at(-1)?.seq ?? 0))
    expect(after.map((e) => `${e.seq} ${e.type}`)).toEqual(
      oldEvents.map((e) => `${e.seq} ${e.type}`),
    )
    expect(after.every((e) => !('wake_plan' in (e.payload as object)))).toBe(true)
  } finally {
    store.close()
  }
  const reread = await openDatabase(path)
  const rows = reread
    .prepare('SELECT seq, type, payload_json FROM events WHERE seq <= ? ORDER BY seq')
    .all(oldEvents.at(-1)?.seq ?? 0) as { seq: number; type: string; payload_json: string }[]
  reread.close()
  expect(rows).toEqual(
    oldEvents.map(({ seq, type, payload_json }) => ({ seq, type, payload_json })),
  )
})
