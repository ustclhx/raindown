/** @jsxImportSource hono/jsx */
import {
  fixWhenWords,
  hideSecrets,
  NO_OUTCOMES_TEXT,
  nextJudgeWords,
  OUTCOME_RECORD_RE,
  type OutcomeSummaryView,
  progressParts,
  type RegisteredSecrets,
  sanitizeExternal,
  savedMeasureWords,
  type TaskView,
} from '@raindown/core'
import type { Hono } from 'hono'
import { html } from 'hono/html'
import { localDate } from '../inbox/cadence.ts'
import type { LedgerStore, OutcomeRecord, SuggestionRecord } from '../ledger/store.ts'
import { detailOf, type SourceNames, summaryOf } from '../outcomes/present.ts'
import type { OutcomePreview } from '../outcomes/preview.ts'
import { batchTime, nextBatchAt } from '../outcomes/preview.ts'
import { redactDeep } from '../secrets/redactor.ts'
import {
  OutcomeNotFoundPage,
  OutcomePage,
  type ProjectOutcomesModel,
  type TaskOutcomeLine,
  type TaskSuggestionLine,
} from './outcome-views.tsx'
import { loadProjectNames } from './project-names.ts'
import type { UiGate } from './task-routes.tsx'
import { webWording } from './wording.tsx'

/** 建议要做的事（已遮蔽）；含外部内容的为 null，只给编号，全文在建议页看（与项目页、看板一致）。 */
export const suggestionGoal = (
  ledger: Pick<LedgerStore, 'inboxItemProvenance'>,
  s: SuggestionRecord,
  hide: (text: string) => string,
): string | null =>
  s.payload.provenance || ledger.inboxItemProvenance(`sug.${s.id}`)
    ? null
    : hide(
        sanitizeExternal(
          s.payload.kind === 'kb_diff'
            ? `知识修改：${s.payload.kb_diff.path}`
            : s.payload.task.goal,
        ),
      )

/**
 * 决策成效的网页数据（add-decision-outcomes D8，第 7 节）：成效页 `/ui/outcomes/<编号>`，以及项目页顶部、
 * 任务页两节、日报页一节要的模型。只给本人（每个路由先查会话）；只读，没有表单。
 *
 * - 成效按项目取（`outcomesByWorkspace`），不读全部再筛；
 * - "没能生效"与"等待生效"按当前决策现算（`OutcomePreview`），不拿还开着的提醒代替；
 * - 说法只取 `present.ts` 与 `words.ts`。
 */

export interface OutcomePagesDeps {
  ledger: Pick<
    LedgerStore,
    | 'dailyReport'
    | 'outcomeById'
    | 'outcomesByWorkspace'
    | 'talliesOf'
    | 'getTask'
    | 'listSuggestions'
    | 'inboxItemProvenance'
  >
  preview: OutcomePreview
  /** 每天算日报的钟点 `HH:MM`（收件箱配置的摘要时间）。 */
  reportTime: () => string
  /** 数据源显示名（度量那句用）；数据源已删时句子里用标识。 */
  names: () => Promise<SourceNames>
  registeredSecrets: RegisteredSecrets
  home: string
  now: () => number
}

/** 项目页"最近判定的"列几条（D8）。 */
const RECENT_JUDGED = 5

const byJudgeOn = (a: OutcomeRecord, b: OutcomeRecord) =>
  a.judge_on < b.judge_on
    ? -1
    : a.judge_on > b.judge_on
      ? 1
      : a.decision < b.decision
        ? -1
        : a.decision > b.decision
          ? 1
          : 0

export function createOutcomePages(deps: OutcomePagesDeps) {
  const { ledger } = deps
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideDeep = <T,>(value: T): T => redactDeep(value, hide)
  /** 任务页、日报页只用结论那句和标题，不用目标那句，不读数据源目录。 */
  const summary = (r: OutcomeRecord, names?: SourceNames) =>
    summaryOf(r, ledger.talliesOf(r.record), names)

  /** 观察中的下一次判定：判定日在下一次算日报之后就是判定日，否则是下一次算日报（停过机、还没补判的）。 */
  const nextJudge = (judgeOn: string): string => {
    const time = deps.reportTime()
    const at = nextBatchAt(deps.now(), time, ledger)
    const next = localDate(at)
    return judgeOn > next
      ? nextJudgeWords(judgeOn, batchTime(new Date(`${judgeOn}T${time}`).getTime()))
      : nextJudgeWords(next, batchTime(at))
  }

  return {
    async project(workspace: string): Promise<ProjectOutcomesModel> {
      const pending = ledger.outcomesByWorkspace(workspace, { state: 'pending' }).sort(byJudgeOn)
      const judged = ledger
        .outcomesByWorkspace(workspace, { state: 'judged' })
        .sort((a, b) => (b.judged_seq ?? 0) - (a.judged_seq ?? 0))
        .slice(0, RECENT_JUDGED)
      const time = deps.reportTime()
      const preview = await deps.preview.project(workspace, deps.now(), time)
      const names = await deps.names()
      return hideDeep({
        pending: pending.map((r) => ({
          view: summary(r, names),
          next: nextJudge(r.judge_on),
          progress: progressParts(r.fixed, ledger.talliesOf(r.record)),
        })),
        judged: judged.map((r) => summary(r, names)),
        unfixable: preview.unfixable,
        toFix: preview.toFix,
        fixWhen: fixWhenWords(preview.next.date, preview.next.time),
        emptyText: NO_OUTCOMES_TEXT,
      })
    },

    /** 任务页两节：这张任务提出的建议、出处里写了这张任务的决策的成效（都在任务所在的项目里找）。 */
    task(task: TaskView): { suggestions: TaskSuggestionLine[]; outcomes: TaskOutcomeLine[] } {
      const suggestions = ledger
        .listSuggestions({ workspace: task.workspace })
        .filter((s) => s.payload.from_task === task.id)
        .map((s) => ({
          id: s.id,
          goal: suggestionGoal(ledger, s, hide),
          state: s.state,
          at: s.created_at,
        }))
      const outcomes = ledger
        .outcomesByWorkspace(task.workspace)
        .filter((r) => r.fixed.tasks.includes(task.id))
        .map((r) => ({
          view: summary(r),
          progress:
            r.state === 'pending' ? progressParts(r.fixed, ledger.talliesOf(r.record)) : null,
        }))
      return hideDeep({ suggestions, outcomes })
    },

    /** 日报页：这份日报里判出的每一份的结论那句话（按编号）。 */
    report(records: readonly string[]): Map<string, OutcomeSummaryView> {
      const out = new Map<string, OutcomeSummaryView>()
      for (const id of records) {
        const r = ledger.outcomeById(id)
        if (r) out.set(id, hideDeep(summary(r)))
      }
      return out
    },

    /** 刚保存的决策写了成效目标：现在怎样、什么时候开始检查（和项目页的"等待生效""没能生效"同一份现算）。 */
    async savedMeasure(d: {
      id: string
      workspace: string
      approved: boolean
      judge_on: string
    }): Promise<string> {
      const say = (s: Parameters<typeof savedMeasureWords>[0]) =>
        hide(webWording(savedMeasureWords(s)))
      if (!d.approved) return say({ state: 'not_approved' })
      const p = await deps.preview.project(d.workspace, deps.now(), deps.reportTime())
      if (p.toFix?.some((l) => l.decision === d.id))
        return say({ state: 'to_fix', ...p.next, judge_on: d.judge_on })
      const stuck = p.unfixable?.find((l) => l.decision === d.id)
      if (stuck) return say({ state: 'unfixable', words: stuck.words ?? '' })
      if (p.toFix === null) return say({ state: 'unknown' })
      const mine = ledger.outcomesByWorkspace(d.workspace).filter((r) => r.decision === d.id)
      const pending = mine.find((r) => r.state === 'pending')
      if (pending) return say({ state: 'pending', judge_on: pending.judge_on })
      return say({ state: mine.length > 0 ? 'judged' : 'unknown' })
    },

    mount(app: Hono, gate: UiGate) {
      app.get('/outcomes/:id', async (c) => {
        if (!gate.authed(c)) return gate.login(c)
        const id = c.req.param('id')
        const rec = OUTCOME_RECORD_RE.test(id) ? ledger.outcomeById(id) : null
        if (!rec) return c.html(html`<!doctype html>${<OutcomeNotFoundPage />}`, 404)
        const tallies = ledger.talliesOf(rec.record)
        const detail = detailOf(rec, tallies, await deps.names())
        const model = hideDeep({
          detail,
          project: (await loadProjectNames(deps.home, hide)).of(rec.workspace),
          progress: rec.state === 'pending' ? progressParts(rec.fixed, tallies) : null,
          decision: await deps.preview.decision(rec.decision, rec.workspace),
          next: rec.state === 'pending' ? nextJudge(rec.judge_on) : null,
          tasks: detail.tasks.map((t) => ({
            id: t,
            goal: ledger.getTask(t)?.contract.goal ?? null,
          })),
        })
        return c.html(html`<!doctype html>${<OutcomePage model={model} />}`)
      })
    },
  }
}

export type OutcomePages = ReturnType<typeof createOutcomePages>
