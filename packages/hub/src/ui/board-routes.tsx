import { boardColumn, hideSecrets, type TaskView, taskStageNote, USER_ACTOR } from '@raindown/core'
import type { Context, Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { overdueTitle, overdueTurns } from '../chat/expiry.ts'
import { holderOf } from '../ledger/holder.ts'
import { autoAcceptedMark, readTaskStage } from '../ledger/task-stage.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { type BoardCard, type BoardItem, boardHref, itemId, itemsIn } from './board-cards.tsx'
import type { PaneItem, TaskDetail } from './board-pane.tsx'
import { BoardPage, isWorkColumn } from './board-views.tsx'
import { EXTERNAL_TASK, foldTask } from './chat-shown.ts'
import { runOfTask } from './flow-words.ts'
import { BOARD_LAYOUT_COOKIE, type BoardLayout, resolveBoardLayout } from './forms.ts'
import { mergeProgress } from './progress-board.ts'
import { loadProjectNames, type ProjectNames } from './project-names.ts'
import { suggestionName } from './suggestion-names.ts'
import { NO_PROGRESS, readRoles, roleNames, signOffOfTask } from './task-reads.ts'
import type { TaskPagesDeps, UiGate } from './task-routes.tsx'
import type { RoleNames } from './task-shared.tsx'

/** 完成列最多显示几张（D11）。 */
export const BOARD_DONE_LIMIT = 50
/** 排列偏好 cookie 的有效期：一年。 */
const LAYOUT_COOKIE_MAX_AGE = 365 * 24 * 60 * 60

/** 看板上的人和 bot 只写名称；角色文件不在了的写标识。 */
const nameOf = (actor: string, names: RoleNames): string => {
  if (actor === USER_ACTOR) return '你本人'
  if (actor === 'hub') return 'Raindown'
  if (!actor.startsWith('role:')) return actor
  const id = actor.slice('role:'.length)
  return names.get(id) || id
}

/** 一段话的第一行，太长截短。 */
const firstLine = (text: string): string | null => {
  const chars = [...(text.split('\n').find((l) => l.trim() !== '') ?? '').trim()]
  if (chars.length === 0) return null
  return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : chars.join('')
}

export type BoardDeps = Pick<
  TaskPagesDeps,
  'ledger' | 'home' | 'registeredSecrets' | 'progress' | 'flows' | 'signOffStatus' | 'now'
>

/** 一次取数里读过的运行，同一次运行的几张任务只读一遍。 */
type RunsRead = NonNullable<Parameters<typeof runOfTask>[2]>

/** 看板（`/ui/board`）的取数和路由；侧栏上"等你"的数量也从这里数，和看板总是同一个数。 */
export function createBoard(deps: BoardDeps) {
  const { ledger } = deps
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideDeep = <T,>(value: T): T => redactDeep(value, hide)

  /** 当前这一版是不是本人在平台上签收、退回的：退回后交了新版的不再提。 */
  const platformDecision = (task: TaskView): BoardCard['platform_decision'] => {
    if (task.status !== 'done' && task.status !== 'running') return null
    const sub = ledger.taskSubmissions(task.id).at(-1)
    const answer = sub?.decision?.platform_answer
    if (!answer || (sub?.state !== 'accepted' && sub?.state !== 'returned')) return null
    return { kind: sub.state, platform: answer.platform, at: answer.answered_at }
  }

  const card = (
    task: TaskView,
    names: RoleNames,
    projects: ProjectNames,
    runs?: RunsRead,
  ): BoardCard => {
    const stage = readTaskStage(ledger, task)
    const marks = ledger.taskObservation(task.id)
    const c = task.contract
    const holder = holderOf(task, () => ledger.taskClaims(task.id).at(-1)?.claimant)
    const who = holder === null ? '没指定' : nameOf(holder, names)
    const external = marks?.external != null
    const folded = foldTask(task, { external, secrets: deps.registeredSecrets })
    const blocked = task.status === 'blocked' ? task.blocked : null
    return {
      id: task.id,
      goal: folded ? EXTERNAL_TASK : (c.title ?? c.goal),
      ...(folded ? { folded: folded.title ?? folded.goal } : {}),
      workspace: task.workspace,
      project: projects.of(task.workspace),
      status: task.status,
      stage,
      // 没人来领、等它来取、没来取时补一句说明（add-bot-access D13、add-bot-connect D16）。
      note: taskStageNote(task, stage, task.status === 'running' ? ledger.taskEvents(task.id) : []),
      column: boardColumn(task, stage),
      who,
      blocked_reason: blocked?.reason ?? null,
      blocked_text: blocked && !external ? firstLine(blocked.message) : null,
      auto_accepted: autoAcceptedMark(ledger, task).auto_accepted === true,
      sign_off: stage === 'waiting-human-review' ? signOffOfTask(deps.signOffStatus, task) : null,
      platform_decision: platformDecision(task),
      external,
      readonly: marks?.readonly === true,
      evidence_failed: marks?.evidence?.outcome === 'fail',
      run: runOfTask(deps.flows, task, runs),
      ...(task.basis?.kind === 'relayed'
        ? { relayed_by: nameOf(`role:${task.basis.entry}`, names) }
        : {}),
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
    const runs: RunsRead = new Map()
    // 合并在筛选和截断之后：只有真的显示出来的卡片才收起平台上的那一行。
    const { cards, progress } = mergeProgress(
      hideDeep([...open, ...done].map((t) => card(t, names, projects, runs))),
      hideDeep(view),
      BOARD_DONE_LIMIT,
    )
    // 待批的建议（D18）：同一个项目筛选；带外部内容的只写固定说明，全文在建议页看。
    const suggestions = hideDeep(
      await Promise.all(
        ledger
          .listSuggestions({ state: 'pending', ...(workspace === null ? {} : { workspace }) })
          .map(async (s) => ({
            id: s.id,
            workspace: s.workspace,
            ...(await suggestionName({ home: deps.home, ledger, hide }, s, projects)),
            why: s.payload.provenance === undefined ? s.payload.why : null,
            by: nameOf(`role:${s.by}`, names),
            created_at: s.created_at,
          })),
      ),
    )
    const chats = hideDeep(
      overdueTurns(ledger, deps.now(), workspace).map((t) => {
        const who = nameOf(`role:${t.role}`, names)
        return {
          id: t.turn_id,
          chat_id: t.chat_id,
          title: overdueTitle(who),
          workspace: t.workspace,
          project: projects.of(t.workspace),
          who,
          since: t.since,
        }
      }),
    )
    return { projects, names, cards, suggestions, chats, progress }
  }

  /** 等你的全部，按清单里的次序。 */
  const waitingItems = async (workspace: string | null) =>
    itemsIn('waiting_you', await read(workspace))

  /** 全部项目里等你的有几件。 */
  const waiting = async (): Promise<number> => (await waitingItems(null)).length

  /** 出一页看板。`asked` 是清单里点名要看的那一条，`detail` 取任务的全文。 */
  const show = async (
    c: Context,
    gate: UiGate,
    o: {
      layout: BoardLayout
      workspace: string | null
      group?: string | undefined
      asked: string | null
      detail: (task: TaskView) => Promise<TaskDetail>
      status?: number
    },
  ) => {
    const { names, ...board } = await read(o.workspace)
    const find = (): BoardItem | undefined => {
      if (o.asked === null) return itemsIn('waiting_you', board)[0]
      const all: BoardItem[] = [
        ...board.suggestions.map((suggestion) => ({ suggestion })),
        ...board.chats.map((chat) => ({ chat })),
        ...board.cards.map((card) => ({ card })),
        ...(board.progress?.entries ?? []).map((entry) => ({ entry })),
      ]
      const hit = all.find((i) => itemId(i) === o.asked)
      if (hit) return hit
      // 完成很久、看板上不再列的任务照样能看；试单和筛掉的项目不行。
      const task = ledger.getTask(o.asked)
      return task &&
        (o.workspace === null || task.workspace === o.workspace) &&
        task.contract.trial === undefined
        ? { card: hideDeep(card(task, names, board.projects)) }
        : undefined
    }
    const paneItem = async (): Promise<PaneItem | null> => {
      const item = find()
      if (!item) return null
      if (!('card' in item)) return item
      const task = ledger.getTask(item.card.id)
      return task ? { card: item.card, detail: await o.detail(task) } : null
    }
    return gate.page(
      c,
      <BoardPage
        model={{
          ...board,
          layout: o.layout,
          workspace: o.workspace === null ? null : hide(o.workspace),
          reminders: ledger.listInboxItems({ state: 'open', limit: -1 }).length,
          group: isWorkColumn(o.group) ? o.group : null,
          pane: {
            item: o.layout === 'list' ? await paneItem() : null,
            asked: o.layout === 'list' && o.asked !== null,
          },
          now: deps.now(),
        }}
      />,
      o.status,
      o.workspace === null ? itemsIn('waiting_you', board).length : undefined,
    )
  }

  /**
   * 在清单里签收、退回之后去哪：留在清单、保留项目筛选，选中排在它后面的那条等你的，后面没有就从头取。
   * 要在操作之前调用，操作完再取地址：那时它可能已经不在列表里了。
   */
  const afterDecision = async (workspace: string | null, id: string) => {
    const before = (await waitingItems(workspace)).map(itemId)
    const at = before.indexOf(id)
    const order = [...before.slice(at + 1), ...before.slice(0, Math.max(at, 0))]
    return async (): Promise<string> => {
      const left = new Set((await waitingItems(workspace)).map(itemId))
      const item = order.find((x) => x !== id && left.has(x))
      return boardHref({ layout: 'list', workspace, ...(item === undefined ? {} : { item }) })
    }
  }

  const mount = (app: Hono, gate: UiGate, detail: (task: TaskView) => Promise<TaskDetail>) => {
    app.get('/board', async (c) => {
      if (!gate.authed(c)) return gate.login(c)
      const asked = c.req.query('item') || null
      const { layout, remember } = resolveBoardLayout(
        c.req.query('layout'),
        getCookie(c, BOARD_LAYOUT_COOKIE),
      )
      // 从别的排列点开一条来看，不算换了排列。
      if (remember && asked === null) {
        // 只记排列这一项显示偏好，不进账本、不进配置文件。
        setCookie(c, BOARD_LAYOUT_COOKIE, layout, {
          path: '/ui',
          sameSite: 'Lax',
          httpOnly: true,
          maxAge: LAYOUT_COOKIE_MAX_AGE,
        })
      }
      return show(c, gate, {
        layout,
        workspace: c.req.query('workspace') || null,
        group: c.req.query('group'),
        asked,
        detail,
      })
    })
  }
  return { waiting, read, mount, show, afterDecision }
}

export type Board = ReturnType<typeof createBoard>
export type BoardRead = Board['read']
