import {
  ASSIGNEE_FIX,
  CHAT_EXTERNAL_HIDDEN,
  CHECKERS,
  type CheckerRegistry,
  checkAssignee,
  DEFAULT_DELIVERABLE_NAME,
  ENTRY_DAILY_RELAYED_MAX,
  ENTRY_ROSTER_MAX,
  ENTRY_TASK_BY,
  ENTRY_TASKS_MAX,
  ENTRY_TITLE_MAX,
  ENTRY_WHAT_MAX,
  fail,
  isTerminalStatus,
  type KnowledgeSnapshots,
  layoutChatPack,
  loadDeliverable,
  ok,
  type Principal,
  type PrincipalRead,
  parseRoleActor,
  quotedCapability,
  type RegisteredSecrets,
  readPrincipalSync,
  readPrincipalsForAutomation,
  readWorkspaceEntrySync,
  roleActor,
  saveWorkspaceEntry,
  TASK_STAGE_LABELS,
  type TaskView,
  type WorkspaceEntry,
  workspaceEntry,
  workspaceRefsSync,
} from '@raindown/core'
import type { DeliveryHooks } from '../delivery/hooks.ts'
import { createDeliveryQueue } from '../delivery/queue.ts'
import { permitRoleOf } from '../delivery/service.ts'
import { holderOf } from '../ledger/holder.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { readTaskStage } from '../ledger/task-stage.ts'
import { bad, refuse } from './context.ts'
import { createTaskMaker } from './new-task.ts'
import { createRoute } from './route-actions.ts'
import type { EntryProblem, EntryService, EntrySetting } from './types.ts'

/**
 * 总入口（add-conversation D6–D10）：设置写在项目文件里，每次都同步现读；够不够格、能派给谁、今天派了几张
 * 都不缓存，所以暂停、换人、改名单立刻算数，重启也不清零。
 */
export interface EntryDeps {
  ledger: LedgerStore
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  /** 和交付服务一样，算名额时用。 */
  refuse?: DeliveryHooks['refuse']
  knowledge?: KnowledgeSnapshots
  registry?: CheckerRegistry
}
/** 派活的那一半要用的。 */
export interface EntryContext extends EntryDeps {
  usable: EntryService['usable']
  saving: EntryService['saving']
  /** 此刻能派给谁：在名单里、能进这个项目、不是它自己。 */
  targets(workspace: string, role: string): Principal[]
  /** 它在这个对话里派出去的，从旧到新；换过总入口的，上一任派的不算。`external` 是来历里有外部内容。 */
  sentBy(chat_id: string, role: string): { task: TaskView; external: boolean }[]
  today(workspace: string, at: number): EntrySetting['today']
}

/** 不够格的原因，直接显示。`name` 是显示的名字。 */
export const entryProblem = (code: EntryProblem, name: string): string =>
  ({
    role_missing: '这个 bot 已经不在了，请换一个',
    not_in_project: `${name} 不能进这个项目，请换一个`,
    no_task_create: `${name} 没有开${quotedCapability('task_create')}，暂时不能当总入口。去它的页面打开`,
    reads_external: `${name} 能读外部内容，不能当总入口`,
    deliverable_missing: '选的那份交付约定用不了了，请换一份',
  })[code]

/** 设置正在保存：还没记进历史的不能拿来派活，存不成会退回原来的（D6）。 */
export const entrySaving = () =>
  fail('retryable', 'hub_busy', '总入口的设置正在保存，请过几秒原样再来一次')
export const NOT_ENTRY =
  '只有这个项目的总入口能建任务。请使用者在项目页把你设为总入口，或用 task_propose 提建议'
export const ENTRY_PAUSED = '使用者把总入口暂停了，现在不能派活，也不能建任务'
export const RELAYED_FULL = '今天在别处交代的已经到数了，请使用者直接派'
export const NOT_IN_ROSTER = '不能派给它：它不在你能派的名单里'

const HOUR = 60 * 60_000
/** 截短的留一个省略号，算在字数里。 */
const cut = (text: string, max: number) => {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

export function createEntryService(d: EntryDeps): EntryService {
  const { ledger, home } = d
  const load = { registry: d.registry ?? CHECKERS, registeredSecrets: d.registeredSecrets }

  /** 正在保存的项目，和这次保存前后的总入口。 */
  const saves = new Map<string, readonly (string | undefined)[]>()
  const saving: EntryService['saving'] = (workspace, role) => {
    const who = saves.get(workspace)
    return who !== undefined && (role === undefined || who.includes(role))
  }

  const settingIn = (workspace: string) => readWorkspaceEntrySync(home, workspace)?.entry ?? null
  const read = (id: string): PrincipalRead => readPrincipalSync(home, id, workspaceRefsSync(home))

  function problemOf(workspace: string, s: WorkspaceEntry): EntrySetting['problem'] {
    const role = read(s.role)
    const wrong = (code: EntryProblem, name = s.role) => ({
      code,
      message: entryProblem(code, name),
    })
    if (role.state !== 'ok') return wrong('role_missing')
    const { name, workspaces, can, reads_external } = role.principal
    if (!workspaces.includes(workspace)) return wrong('not_in_project', name)
    if (reads_external) return wrong('reads_external', name)
    if (!can.includes('task_create')) return wrong('no_task_create', name)
    return loadDeliverable(home, s.deliverable ?? DEFAULT_DELIVERABLE_NAME, load).ok
      ? null
      : wrong('deliverable_missing')
  }
  const usableNow = (workspace: string) => {
    const s = settingIn(workspace)
    return s === null || s.paused === true || problemOf(workspace, s) !== null ? null : s
  }

  /** 能进这个项目的全部角色，按标识排。 */
  const rolesIn = (workspace: string): Principal[] =>
    readPrincipalsForAutomation(home, workspaceRefsSync(home)).flatMap((r) =>
      r.ok && r.principal.workspaces.includes(workspace) ? [r.principal] : [],
    )
  const targets: EntryContext['targets'] = (workspace, role) => {
    const names = settingIn(workspace)?.can_send_to
    return rolesIn(workspace).filter((r) => r.id !== role && (names?.includes(r.id) ?? true))
  }

  const today: EntryContext['today'] = (workspace, at) => {
    const day = new Date(at)
    day.setHours(0, 0, 0, 0)
    const from = day.toISOString()
    day.setDate(day.getDate() + 1)
    const made = ledger
      .eventsBetween('task.created', from, day.toISOString(), Number.MAX_SAFE_INTEGER)
      .flatMap((e) =>
        e.type === 'task.created' && e.workspace === workspace && e.payload.basis !== undefined
          ? [e.payload.basis]
          : [],
      )
    return {
      chat: made.filter((b) => b.kind === 'chat' && b.via === 'entry').length,
      relayed: made.filter((b) => b.kind === 'relayed').length,
    }
  }

  const settingOf = (workspace: string): EntrySetting | null => {
    const s = settingIn(workspace)
    if (s === null) return null
    const role = read(s.role)
    return {
      role: s.role,
      name: role.state === 'ok' ? role.principal.name : s.role,
      can_send_to: s.can_send_to ?? null,
      deliverable: s.deliverable ?? DEFAULT_DELIVERABLE_NAME,
      paused: s.paused === true,
      problem: problemOf(workspace, s),
      today: today(workspace, d.now()),
    }
  }

  const sentBy: EntryContext['sentBy'] = (chat_id, role) =>
    ledger.chats.tasks(chat_id).flatMap((e) => {
      const { basis, provenance } = e.payload
      if (basis?.kind !== 'chat' || basis.via !== 'entry' || e.actor !== roleActor(role)) return []
      const task = ledger.getTask(e.task_id as string)
      return task === null ? [] : [{ task, external: provenance !== undefined }]
    })

  const usable: EntryService['usable'] = (workspace) => {
    const s = usableNow(workspace)
    return s && { role: s.role, deliverable: s.deliverable ?? DEFAULT_DELIVERABLE_NAME }
  }
  const context: EntryContext = { ...d, usable, saving, targets, sentBy, today }

  /** 现在是谁在做，和页面同一个判法。 */
  function doing(task: TaskView): string {
    const by = holderOf(task, () => task.last_claimant)
    if (by === null) return ENTRY_TASK_BY.nobody
    return parseRoleActor(by) ?? ENTRY_TASK_BY.user
  }

  /** 到哪一步；结束了的只分做完没做完。 */
  function stageOf(task: TaskView): string {
    const stage = readTaskStage(ledger, task)
    if (stage !== null) return TASK_STAGE_LABELS[stage]
    return task.status === 'done' ? '已完成' : '已停'
  }

  return {
    usable,
    saving,
    setting: async (workspace) => settingOf(workspace),
    leftover: async (workspace) => readWorkspaceEntrySync(home, workspace)?.leftover ?? null,
    version: async (workspace) => readWorkspaceEntrySync(home, workspace)?.version ?? '',

    async save(workspace, i, seen) {
      let next: WorkspaceEntry | null = null
      if (i.role !== null) {
        const parsed = workspaceEntry.safeParse({
          role: i.role,
          ...(i.can_send_to === null ? {} : { can_send_to: i.can_send_to }),
          ...(i.deliverable === null ? {} : { deliverable: i.deliverable }),
          ...(i.paused ? { paused: true } : {}),
        })
        if (!parsed.success) return bad('总入口的设置不对，请重新选一遍')
        next = parsed.data
      }
      const s = next
      // 从换文件之前到记进历史（或退回）为止，都算没落定。
      const begin = () => {
        saves.set(workspace, [settingIn(workspace)?.role, s?.role])
        return ok(null)
      }
      const saved = await saveWorkspaceEntry(home, workspace, s, seen, () => {
        if (s === null) return begin()
        const problem = problemOf(workspace, s)
        if (problem !== null) return bad(problem.message)
        if (s.can_send_to?.includes(s.role)) return bad('不能派给它自己')
        const inside = rolesIn(workspace).map((r) => r.id)
        return s.can_send_to?.some((id) => !inside.includes(id))
          ? bad('名单里有不能进这个项目的 bot')
          : begin()
      }).finally(() => saves.delete(workspace))
      return saved.ok ? ok(settingOf(workspace)) : saved
    },

    async pack(turn, base) {
      return () => {
        const now = d.now()
        const names = targets(turn.workspace, turn.role)
        const queue = createDeliveryQueue({
          ledger,
          principal: (id) => names.find((r) => r.id === id) ?? null,
          ...(d.refuse === undefined ? {} : { refuse: d.refuse }),
        })
        const mine = sentBy(turn.chat_id, turn.role).filter(
          ({ task: t }) =>
            !isTerminalStatus(t.status) ||
            (t.finished_at !== null && Date.parse(t.finished_at) > now - 24 * HOUR),
        )
        const listed = mine.slice(-ENTRY_TASKS_MAX)
        return ok(
          layoutChatPack({
            ...base,
            kind: 'entry',
            roster: names.slice(0, ENTRY_ROSTER_MAX).map((r) => {
              const { used, max } = queue.slots(r.id)
              return [r.id, `${used}/${max}`, cut(r.name, ENTRY_WHAT_MAX)]
            }),
            ...(names.length > ENTRY_ROSTER_MAX
              ? { roster_more: names.length - ENTRY_ROSTER_MAX }
              : {}),
            ...(listed.length > 0
              ? {
                  tasks: listed.map(({ task: t, external }) => [
                    t.id,
                    doing(t),
                    stageOf(t),
                    cut(
                      external
                        ? CHAT_EXTERNAL_HIDDEN
                        : ((t.contract as { title?: string }).title ?? ''),
                      ENTRY_TITLE_MAX,
                    ),
                  ]),
                }
              : {}),
            ...(mine.length > listed.length ? { tasks_more: mine.length - listed.length } : {}),
          }),
        )
      }
    },

    route: createRoute(context, createTaskMaker({ ...d, entry: { usable, saving } })),

    mayCreate(caller, workspace, assignee) {
      if (saving(workspace, caller.principal.id)) return entrySaving()
      const s = settingIn(workspace)
      const me = caller.principal.id
      if (s?.role !== me) return refuse('not_entry', NOT_ENTRY)
      if (s.paused === true) return refuse('not_entry', ENTRY_PAUSED)
      const problem = problemOf(workspace, s)
      if (problem !== null) return refuse('not_entry', problem.message)
      const to = targets(workspace, me).find((r) => r.id === assignee)
      if (to === undefined) return bad(NOT_IN_ROSTER)
      const code = checkAssignee(permitRoleOf(to), {
        workspace,
        readonly: false,
        external: false,
        trial: null,
        review_submitter: null,
      })
      return code === null
        ? ok({ deliverable: s.deliverable ?? DEFAULT_DELIVERABLE_NAME })
        : fail('failure', code, ASSIGNEE_FIX[code], { field: 'assignee' })
    },

    quotaLeft: (workspace, at) =>
      today(workspace, at).relayed >= ENTRY_DAILY_RELAYED_MAX
        ? refuse('dispatch_limit', RELAYED_FULL)
        : ok(null),
  }
}
