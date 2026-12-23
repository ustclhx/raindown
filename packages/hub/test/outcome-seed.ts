import type { OutcomeFixed, OutcomeJudged, OutcomeTallied, ReportOutcomeRow } from '@raindown/core'
import { VALID_PAYLOADS } from '../../core/test/fixtures/observation-events.ts'
import type { EventInput, LedgerStore } from '../src/index.ts'

/**
 * 直接往账本写成效记录（add-decision-outcomes 第 6 节的测试夹具）：定下、计数、判定各走一批真实的写入收口，
 * 不等日报那一步（第 5 节）。每批带一份日报，日期用递增的虚构日期（同一日期只有一份）。
 */
const dailyFixture = VALID_PAYLOADS.find((f) => f.type === 'report.daily')?.payload as Record<
  string,
  unknown
>
const reportDays = new WeakMap<LedgerStore, number>()
function nextReportDate(store: LedgerStore): string {
  const n = (reportDays.get(store) ?? 0) + 1
  reportDays.set(store, n)
  return new Date(Date.parse('2026-01-01T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10)
}

const reportEv = (store: LedgerStore, rows: ReportOutcomeRow[]) =>
  ({
    type: 'report.daily',
    payload: {
      ...dailyFixture,
      date: nextReportDate(store),
      attention: false,
      attention_reasons: [],
      insufficient: false,
      sources: [],
      ...(rows.length > 0 ? { outcomes: rows } : {}),
    },
  }) as unknown as EventInput

function write(
  store: LedgerStore,
  drafts: EventInput[],
  today: string,
  timezone: string,
  rows: ReportOutcomeRow[] = [],
) {
  const r = store.appendMany([...drafts, reportEv(store, rows)], {
    actor: 'hub',
    outcomes: { today, timezone },
  })
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
}

/** 往账本里写一份成效：定下；有计数就记；有判定就判。返回编号。 */
export function seedOutcome(
  store: LedgerStore,
  o: { fixed: OutcomeFixed; tallies?: OutcomeTallied[]; judged?: OutcomeJudged },
): string {
  const { fixed, tallies = [], judged } = o
  const tz = fixed.timezone
  write(
    store,
    [{ type: 'outcome.fixed', workspace: fixed.workspace, payload: fixed }],
    fixed.fixed_on,
    tz,
  )
  if (tallies.length > 0) {
    const last = [...tallies]
      .map((t) => t.date)
      .sort()
      .at(-1) as string
    const next = new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
    write(
      store,
      tallies.map((payload) => ({
        type: 'outcome.tallied',
        workspace: fixed.workspace,
        payload,
      })) as EventInput[],
      next,
      tz,
    )
  }
  if (judged) {
    write(
      store,
      [{ type: 'outcome.judged', workspace: fixed.workspace, payload: judged }],
      judged.judged_on,
      tz,
      [
        {
          record: fixed.record,
          decision: fixed.decision,
          title: fixed.title,
          verdict: judged.verdict,
          ...(judged.cut === undefined ? {} : { cut: judged.cut }),
        },
      ],
    )
  }
  return fixed.record
}
