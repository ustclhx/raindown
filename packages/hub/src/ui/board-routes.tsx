import {
  boardColumn,
  hideSecrets,
  type TaskView,
  taskAssignee,
  taskStageNote,
} from '@raindown/core'
import type { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { autoAcceptedMark, readTaskStage } from '../ledger/task-stage.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { type BoardCard, BoardPage } from './board-views.tsx'
import { BOARD_LAYOUT_COOKIE, resolveBoardLayout } from './forms.ts'
import { mergeProgress, PROGRESS_COLUMN } from './progress-board.ts'
import { loadProjectNames, type ProjectNames } from './project-names.ts'
import { NO_PROGRESS, readRoles, roleNames, signOffOfTask } from './task-reads.ts'
import type { TaskPagesDeps, UiGate } from './task-routes.tsx'
import { personLabel, type RoleNames } from './task-shared.tsx'

/** 完成列最多显示几张（D11）。 */
export const BOARD_DONE_LIMIT = 50
/** 排列偏好 cookie 的有效期：一年。 */
const LAYOUT_COOKIE_MAX_AGE = 365 * 24 * 60 * 60

export type BoardDeps = Pick<
  TaskPagesDeps,
  'ledger' | 'home' | 'registeredSecrets' | 'progress' | 'signOffStatus' | 'now'
>

/** 看板（`/ui/board`）的取数和路由；侧栏上"等你"的数量也从这里数，和看板总是同一个数。 */
export function createBoard(deps: BoardDeps) {
  const { ledger } = deps
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideDeep = <T,>(value: T): T => redactDeep(value, hide)

  /** 当前这一版是不是本人在平台上签收、退回的：退回后交了新版的不再提。 */
  const platformDecision = (task: TaskView): BoardCard['platform_decision'] => {
    if (task.contract.kind !== 'delivery') return null
    if (task.status !== 'done' && task.status !== 'running') return null
    const sub = ledger.taskSubmissions(task.id).at(-1)
    const answer = sub?.decision?.platform_answer
    if (!answer || (sub?.state !== 'accepted' && sub?.state !== 'returned')) return null
    return { kind: sub.state, platform: answer.platform, at: answer.answered_at }
  }

  const card = (task: TaskView, names: RoleNames, projects: ProjectNames): BoardCard => {
    const stage = readTaskStage(ledger, task)
    const marks = ledger.taskObservation(task.id)
    const c = task.contract
    const who =
      c.kind === 'delivery'
        ? (task.claim?.claimant ?? null)
        : task.lease
          ? `${task.lease.node_id} · ${c.executor}`
          : null
    return {
      id: task.id,
      goal: c.goal,
      workspace: task.workspace,
      project: projects.of(task.workspace),
      kind: c.kind,
      status: task.status,
      stage,
      // 待领且通知后没人来领时，"等你安排"后面补一句说明（add-bot-access D13）。
      note: taskStageNote(task, stage),
      column: boardColumn(task, stage),
      who: who === null ? null : personLabel(who, names),
      // 还没人领、但指给了角色的交付任务：卡片上写指给谁。
      assignee:
        who === null && taskAssignee(task) !== null
          ? personLabel(`role:${taskAssignee(task)}`, names)
          : null,
      auto_accepted: autoAcceptedMark(ledger, task).auto_accepted === true,
      sign_off: stage === 'waiting-human-review' ? signOffOfTask(deps.signOffStatus, task) : null,
      platform_decision: platformDecision(task),
      external: marks?.external != null,
      readonly: marks?.readonly === true,
      evidence_failed: marks?.evidence?.outcome === 'fail',
      updated_at: task.updated_at,
    }
  }

  /** 看板上的全部东西；`workspace` 为 null 时不筛项目。 */
  const read = async (workspace: string | null) => {
    // 看板不列试单（add-role-claims D6）：与项目筛选一样在截断之前。
    const filter = { ...(workspace === null ? {} : { workspace }), trial: 'exclude' as const }
    const open = ledger
      .listTasks({ ...filter, open_only: true, limit: -1 })
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
    // 完成列：项目筛选在截断之前（第 2 节的完成列查询）。
    const done = ledger.recentFinishedTasks({ ...filter, limit: BOARD_DONE_LIMIT })
    const names = roleNames(await readRoles(deps.home), hide)
    const projects = await loadProjectNames(deps.home, hide)
    const view = (await deps.progress?.view()) ?? NO_PROGRESS
    // 合并在筛选和截断之后：只有真的显示出来的卡片才收起平台上的那一行。
    const { cards, progress } = mergeProgress(
      hideDeep([...open, ...done].map((t) => card(t, names, projects))),
      hideDeep(view),
      BOARD_DONE_LIMIT,
    )
    // 待批的建议（D18）：同一个项目筛选；带外部内容的只写固定说明，全文在建议页看。
    const suggestions = hideDeep(
      ledger
        .listSuggestions({ state: 'pending', ...(workspace === null ? {} : { workspace }) })
        .map((s) => ({
          id: s.id,
          workspace: s.workspace,
          project: projects.of(s.workspace),
          goal:
            s.payload.provenance === undefined
              ? s.payload.kind === 'kb_diff'
                ? `知识修改：${s.payload.kb_diff.path}`
                : s.payload.task.goal.replace(/\s+/g, ' ').trim()
              : null,
          by: personLabel(`role:${s.by}`, names),
          created_at: s.created_at,
        })),
    )
    return { projects, cards, suggestions, progress }
  }

  /** 全部项目里等你的有几件。 */
  const waiting = async (): Promise<number> => {
    const { cards, suggestions, progress } = await read(null)
    return (
      cards.filter((c) => c.column === 'waiting_you').length +
      suggestions.length +
      (progress?.entries ?? []).filter((e) => PROGRESS_COLUMN[e.state] === 'waiting_you').length
    )
  }

  const mount = (app: Hono, gate: UiGate) => {
    app.get('/board', async (c) => {
      if (!gate.authed(c)) return gate.login(c)
      const { layout, remember } = resolveBoardLayout(
        c.req.query('layout'),
        getCookie(c, BOARD_LAYOUT_COOKIE),
      )
      if (remember) {
        // 只记排列这一项显示偏好，不进账本、不进配置文件。
        setCookie(c, BOARD_LAYOUT_COOKIE, layout, {
          path: '/ui',
          sameSite: 'Lax',
          httpOnly: true,
          maxAge: LAYOUT_COOKIE_MAX_AGE,
        })
      }
      const workspace = c.req.query('workspace') || null
      const { projects, cards, suggestions, progress } = await read(workspace)
      const model = {
        layout,
        workspace: workspace === null ? null : hide(workspace),
        projects,
        cards,
        suggestions,
        progress,
        reminders: ledger.listInboxItems({ state: 'open', limit: -1 }).length,
        now: deps.now(),
      }
      return gate.page(c, <BoardPage model={model} />)
    })
  }
  return { read, waiting, mount }
}

export type BoardRead = ReturnType<typeof createBoard>['read']
