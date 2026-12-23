import {
  cutReason,
  fixability,
  type HeadSnapshot,
  headCommitOf,
  listSources,
  readHeadSnapshot,
  unfixableWords,
} from '@raindown/core'
import { localAt, localDate } from '../inbox/cadence.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { plannedRuns } from '../reports/daily.ts'
import {
  candidatesOf,
  currentDecisionOf,
  maxPlannedRuns,
  readOf,
  sourceMapOf,
} from '../reports/outcomes.ts'

/**
 * 项目页与成效页要按当前决策现算的部分（add-decision-outcomes D3、D8，第 7 节）：
 *
 * - 下一次算日报的实际日期与时刻（按收件箱配置的摘要时间）；
 * - 这个项目里"没能生效"的度量与"已批准、下一次算日报时定下"的度量：用日报那一批同一个 `fixability`，
 *   假定下一次算日报就在那一刻，按此刻的账本、知识库当前提交与数据源目录算。不拿还开着的提醒代替；
 * - 决策条目还在不在知识库当前提交里（成效页的决策链接用）。
 *
 * 读不到知识库或数据源目录时如实返回"读不到"（null / `unknown`），不当成都生效了。
 */

export type DecisionPresence = 'present' | 'absent' | 'unknown'

export interface DecisionLine {
  decision: string
  title: string
  /** 没能生效的原因与改法；已批准、下一次定下的为 null。 */
  words: string | null
}

export interface ProjectPreview {
  /** 下一次算日报的日期与钟点。 */
  next: { date: string; time: string }
  /** 读不到知识库或数据源目录时为 null。 */
  unfixable: DecisionLine[] | null
  toFix: DecisionLine[] | null
}

export interface OutcomePreview {
  project(workspace: string, now: number, reportTime: string): Promise<ProjectPreview>
  decision(id: string, workspace: string): Promise<DecisionPresence>
}

/** 与日报按统计日期去重的规则一致。当天调晚摘要时间，已经出过的日报不会再算。 */
export function nextBatchAt(
  now: number,
  reportTime: string,
  ledger: Pick<LedgerStore, 'dailyReport'>,
): number {
  let at = localAt(now, reportTime)
  if (at <= now) at = localAt(now, reportTime, 1)
  while (ledger.dailyReport(localDate(localAt(at, '00:00', -1)))) at = localAt(at, reportTime, 1)
  return at
}

/** 夏令时切换日可能跳过设置的钟点，按实际触发时间显示。 */
export function batchTime(at: number): string {
  const d = new Date(at)
  return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':')
}

export function createOutcomePreview(o: {
  home: string
  ledger: Pick<LedgerStore, 'pendingOutcomes' | 'fixedDigests' | 'dailyReport'>
}): OutcomePreview {
  let cached: HeadSnapshot | null = null
  async function snapshot(): Promise<HeadSnapshot | null> {
    try {
      const head = await headCommitOf(o.home)
      if (!head.ok) return null
      if (cached?.commit === head.commit) return cached
      const read = await readHeadSnapshot(o.home, head.commit)
      if (!read.ok) return null
      cached = read.snapshot
      return cached
    } catch {
      return null
    }
  }
  /** 探测计划次数：同一间隔、同一观察期只算一次。 */
  const runs = new Map<string, number>()
  async function plannedFor(
    timezone: string,
    every: number,
    judgeOn: string,
    days: number,
  ): Promise<number> {
    const key = `${timezone} ${every} ${judgeOn} ${days}`
    const seen = runs.get(key)
    if (seen !== undefined) return seen
    const n = await maxPlannedRuns(every, judgeOn, days, plannedRuns)
    if (runs.size > 256) runs.clear()
    runs.set(key, n)
    return n
  }

  return {
    async project(workspace, now, reportTime) {
      const nextAt = nextBatchAt(now, reportTime, o.ledger)
      const today = localDate(nextAt)
      const next = { date: today, time: batchTime(nextAt) }
      const snap = await snapshot()
      const listed = await listSources(o.home).catch(() => null)
      const sources = sourceMapOf(listed)
      if (snap === null || sources === null) return { next, unfixable: null, toFix: null }

      // 假定下一次算日报就在 nextAt：那一批里到期的先判掉，口径改了的截断，其余仍在测。
      const stillPending = new Set<string>()
      const dueDigests = new Map<string, Set<string>>()
      for (const p of o.ledger.pendingOutcomes()) {
        const key = `${p.workspace} ${p.decision}`
        if (today >= p.fixed.judge_on) {
          dueDigests.set(key, new Set([...(dueDigests.get(key) ?? []), p.digest]))
        } else if (cutReason(p.fixed, currentDecisionOf(snap, p.decision)) === null) {
          stillPending.add(key)
        }
      }
      let pendingTotal = stillPending.size
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
      const unfixable: DecisionLine[] = []
      const toFix: DecisionLine[] = []
      // 在测上限按全部项目合计，所以全部候选按决策标识依次算，只留这个项目的。
      for (const d of candidatesOf(snap)) {
        const key = `${d.workspace} ${d.id}`
        const read = readOf(sources, d.measure.source)
        const probe = read.kind === 'ok' ? read.source.probe : undefined
        const r = fixability(d, read, {
          today,
          nextBatchDate: today,
          timezone,
          pendingTotal,
          decisionHasPending: stillPending.has(key),
          judgedDigests: new Set([
            ...o.ledger.fixedDigests(d.workspace, d.id),
            ...(dueDigests.get(key) ?? []),
          ]),
          maxPlannedRuns:
            probe === undefined
              ? null
              : await plannedFor(timezone, probe.every_minutes, d.judge_on, d.measure.observe_days),
        })
        if (r.kind === 'fix') {
          stillPending.add(key)
          pendingTotal++
          if (d.workspace === workspace) toFix.push({ decision: d.id, title: d.title, words: null })
        } else if (r.kind === 'unfixable' && d.workspace === workspace) {
          unfixable.push({
            decision: d.id,
            title: d.title,
            words: `${unfixableWords(r, {
              measure: d.measure,
              everyMinutes: read.kind === 'ok' ? (read.source.probe?.every_minutes ?? null) : null,
              sourceName: read.kind === 'ok' ? read.source.name : null,
            })}。`,
          })
        }
      }
      return { next, unfixable, toFix }
    },
    async decision(id, workspace) {
      const snap = await snapshot()
      const current = currentDecisionOf(snap, id)
      return current.kind === 'unreadable'
        ? 'unknown'
        : current.kind !== 'present' ||
            current.workspace !== workspace ||
            current.type !== 'decision'
          ? 'absent'
          : 'present'
    },
  }
}
