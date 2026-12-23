import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { measureDigest, openDatabase, ownerOnlyEvent, type ReportOutcomeRow } from '@raindown/core'
import { type EventInput, type LedgerStore, openLedger } from '../src/ledger/store.ts'

let dir: string
let store: LedgerStore
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'outcome-batch-'))
  store = await openLedger(join(dir, 'ledger.db'))
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const workspace = 'ws/demo',
  record = 'oc-00000000000a',
  decision = 'internal/feb',
  title = '二月目标'
const measure = {
  metric: 'fail_rate',
  source: 'site',
  baseline: 5,
  target: 2,
  observe_days: 1,
  min_samples: 100,
} as const
const judge_on = '2028-03-01',
  date = '2028-02-29',
  fixed_on = '2028-02-28'
const fixed: EventInput = {
  type: 'outcome.fixed',
  workspace,
  payload: {
    record,
    workspace,
    decision,
    title,
    commit: 'c'.repeat(40),
    measure,
    judge_on,
    digest: measureDigest(measure, judge_on),
    first_day: date,
    last_day: date,
    fixed_on,
    timezone: 'UTC',
    source: { id: 'site', workspace, origin: 'internal' },
    collect: { kind: 'push', every_minutes: 15 },
    tasks: [],
  },
}
const tally: EventInput = {
  type: 'outcome.tallied',
  workspace,
  payload: {
    record,
    date,
    counted: 100,
    bad: 2,
    unknown: 0,
    complete: true,
    reasons: [],
    gaps: [],
  },
}
const judged: EventInput = {
  type: 'outcome.judged',
  workspace,
  payload: { record, judged_on: judge_on, verdict: 'met' },
}
const row: ReportOutcomeRow = { record, decision, title, verdict: 'met' }
function report(day: string, rows?: ReportOutcomeRow[]): EventInput {
  return {
    type: 'report.daily',
    payload: {
      date: day,
      planned_at: `${judge_on}T08:00:00.000Z`,
      sources: [],
      invalid_sources: [],
      automation: {
        opened: [],
        observations: 0,
        limit_reached: [],
        misconfigured: [],
        observation_limit: [],
      },
      tasks: { created: 0, done: 0, failed: [] },
      waiting: { verifying: 0, questions: 0, suggestions: 0, unclaimed: 0 },
      other: {
        policy: 0,
        retries: 0,
        quiet_blocked: 0,
        quiet_pickups: 0,
        decision_reviews: 0,
        supervisor_replies: 0,
        decide_items: 0,
        patrol_reports: 0,
      },
      attention: false,
      attention_reasons: [],
      insufficient: false,
      ...(rows ? { outcomes: rows } : {}),
    },
  }
}
const options = (today: string, timezone = 'UTC') => ({
  actor: 'hub',
  outcomes: { today, timezone },
})
const begin = () =>
  expect(store.appendMany([report('2028-02-27'), fixed], options(fixed_on)).ok).toBe(true)
function refused(events: EventInput[], today: string, zone = 'UTC') {
  const before = store.snapshot(),
    seq = store.seq()
  const r = store.appendMany(events, options(today, zone))
  expect(r.ok ? null : r.error.code).toBe('invalid_event')
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
}
test('定下和计数各自也要有同批日报', () => {
  refused([fixed], fixed_on)
  begin()
  refused([tally], judge_on)
  expect(store.appendMany([tally, report(date)], options(judge_on)).ok).toBe(true)
})
test('同一次判定不可写进两份日报，先写日报再计数判定可以', () => {
  begin()
  refused([report(date, [row]), tally, judged, report(fixed_on, [row])], judge_on)
  expect(store.appendMany([report(date, [row]), tally, judged], options(judge_on)).ok).toBe(true)
})
test('批次时区变了只能记时区变化，不能按原计数判达标', () => {
  begin()
  const zone = 'Asia/Taipei'
  refused([tally, judged, report(date, [row])], judge_on, zone)
  const changed: EventInput = {
    type: 'outcome.tallied',
    workspace,
    payload: {
      record,
      date,
      complete: false,
      reasons: ['timezone_changed'],
      counted: 0,
      bad: 0,
      unknown: 0,
      gaps: [],
    },
  }
  refused([changed, report(date)], judge_on)
  expect(store.appendMany([changed, report(date)], options(judge_on, zone)).ok).toBe(true)
})
test('单条和事件流共用的本人可见清单包含成效及带成效的日报，旧日报不变', () => {
  for (const e of [fixed, tally, judged, report(date, [row])]) expect(ownerOnlyEvent(e)).toBe(true)
  expect(ownerOnlyEvent(report(date))).toBe(false)
  expect(ownerOnlyEvent(report(date, []))).toBe(false)
})
test('投影插入出错时回滚已写的事件，其他约束错误不能当成重复成效', async () => {
  const db = await openDatabase(join(dir, 'ledger.db'))
  try {
    db.exec(
      'CREATE TABLE unrelated(id INTEGER PRIMARY KEY); INSERT INTO unrelated VALUES(1); CREATE TRIGGER other_failure BEFORE INSERT ON outcomes BEGIN INSERT INTO unrelated VALUES(1); END',
    )
    expect(() => store.appendMany([report(date), fixed], options(fixed_on))).toThrow('unrelated.id')
    expect(store.seq()).toBe(0)
    expect(store.dailyReport(date)).toBeNull()
    db.exec('DROP TRIGGER other_failure')
    begin()
  } finally {
    db.close()
  }
})

test('旧账本的单日十万条与二十行日报不能因调低新写入上限而无法重放', async () => {
  const db = await openDatabase(join(dir, 'ledger.db'))
  try {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      ...row,
      record: `oc-${i.toString(16).padStart(12, '0')}`,
    }))
    const insert = db.prepare(
      "INSERT INTO events(ts,type,workspace,actor,payload_json) VALUES(?,?,?,'hub',?)",
    )
    for (const e of [
      fixed,
      { ...tally, payload: { ...tally.payload, counted: 100_000 } },
      report(date, rows),
    ]) {
      insert.run('2028-03-01T08:00:00.000Z', e.type, e.workspace ?? null, JSON.stringify(e.payload))
    }
    expect(store.rebuild().ok).toBe(true)
    expect(store.talliesOf(record)[0]?.counted).toBe(100_000)
    expect(store.dailyReport(date)?.outcomes?.length).toBe(20)
  } finally {
    db.close()
  }
})
