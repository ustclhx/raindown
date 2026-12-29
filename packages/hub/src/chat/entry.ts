import {
  ASSIGNEE_FIX,
  CHAT_EXTERNAL_HIDDEN,
  type CheckerRegistry,
  checkAssignee,
  ENTRY_DAILY_RELAYED_MAX,
  ENTRY_NO_NOTICE,
  ENTRY_ROSTER_MAX,
  ENTRY_SELF,
  ENTRY_TASK_BY,
  ENTRY_TASKS_MAX,
  ENTRY_TITLE_MAX,
  ENTRY_WHAT_MAX,
  entryRule,
  fail,
  isTerminalStatus,
  type KnowledgeSnapshots,
  knowledgeSnapshots,
  layoutChatPack,
  ok,
  PLAYBOOK_UNAVAILABLE_MESSAGE,
  type Principal,
  type PrincipalRead,
  parseRoleActor,
  quotedCapability,
  type RegisteredSecrets,
  type Result,
  raindownPaths,
  readAddedAt,
  readPrincipalSync,
  readPrincipalsForAutomation,
  readWorkspaceEntrySync,
  readWorkspaceItemsSync,
  roleActor,
  saveWorkspaceEntry,
  switchedOn,
  TASK_STAGE_LABELS,
  type TaskView,
  UNRECORDED_CHECK,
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
import type { HubTokenStore } from '../server/tokens.ts'
import { bad, notifiable, refuse } from './context.ts'
import { pageForEntry, writtenPage } from './entry-page.ts'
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
  /** 凭据登记：一份有效的都没有的角色领不了，不进名单。 */
  credentials: Pick<HubTokenStore, 'roleCredentials'>
  registeredSecrets: RegisteredSecrets
  now: () => number
  /** 和交付服务一样，算名额时用；没有要写 null。 */
  refuse: DeliveryHooks['refuse'] | null
  knowledge?: KnowledgeSnapshots
  registry?: CheckerRegistry
}
/** 派活的那一半要用的。 */
export interface EntryContext extends EntryDeps {
  usable: EntryService['usable']
  /** 此刻能派给哪几个别的 bot：在名单里、能进这个项目、有有效的凭据。派给它自己的不看名单。 */
  targets(workspace: string, role: string): Principal[]
  /**
   * 它在这个对话里建的，从旧到新：派给别人的、给自己接的都算；换过总入口的，上一任建的不算。
   * `external` 是来历里有外部内容。
   */
  sentBy(chat_id: string, role: string): { task: TaskView; external: boolean }[]
  today(workspace: string, at: number): EntrySetting['today']
}

/** 不够格的原因，直接显示。`name` 是显示的名字。 */
export const entryProblem = (
  code: Exclude<EntryProblem, 'playbook_unusable'>,
  name: string,
): string =>
  ({
    role_missing: '这个 bot 已经不在了，请换一个',
    not_in_project: `${name} 不能进这个项目，请换一个`,
    no_task_create: `${name} 没有开${quotedCapability('task_create')}，暂时不能当总入口。去它的页面打开`,
    reads_external: `${name} 能读外部内容，不能当总入口`,
  })[code]

/** 存成了，只是没记进历史：设置照样算数（D6）。 */
export const ENTRY_UNRECORDED = `总入口的设置已经生效，但没能记进配置的历史，下次保存时会一起补记。${UNRECORDED_CHECK}`
export const NOT_ENTRY =
  '只有这个项目的总入口能建任务。请使用者在项目页把你设为总入口，或用 task_propose 提建议'
export const ENTRY_PAUSED = '使用者把总入口暂停了，现在不能派活，也不能建任务'
export const RELAYED_FULL = '今天在别处交代的已经到数了，请使用者直接派'
export const NOT_IN_ROSTER = '不能派给它：它不在你能派的名单里'
/** 没指定给它的和不存在的同一句，不让它试出有哪几页。 */
const notOpened = (page: string) =>
  `做法 ${page} 没有指定给你用。换成用 assignee 指给人，或请使用者在项目页让你用这一页`
const RELAYED_TO_SELF = '别处交代的活要指给别的 bot。你自己转交的不用建任务'

const HOUR = 60 * 60_000
/** 截短的留一个省略号，算在字数里。 */
const cut = (text: string, max: number) => {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

const entrySettingIn = (home: string, workspace: string) =>
  readWorkspaceEntrySync(home, workspace)?.entry ?? null
const readRole = (home: string, id: string): PrincipalRead =>
  readPrincipalSync(home, id, workspaceRefsSync(home))

/** 这个角色当不当得了总入口。 */
function entryUnfit(home: string, workspace: string, s: WorkspaceEntry): EntrySetting['problem'] {
  const role = readRole(home, s.role)
  const wrong = (code: Parameters<typeof entryProblem>[0], name = s.role) => ({
    code,
    message: entryProblem(code, name),
  })
  if (role.state !== 'ok') return wrong('role_missing')
  const { name, workspaces, can, reads_external } = role.principal
  if (!workspaces.includes(workspace)) return wrong('not_in_project', name)
  if (reads_external) return wrong('reads_external', name)
  return can.includes('task_create') ? null : wrong('no_task_create', name)
}
const entryNow = (home: string, workspace: string): WorkspaceEntry | null => {
  const s = entrySettingIn(home, workspace)
  return s === null || s.paused === true || entryUnfit(home, workspace, s) !== null ? null : s
}
/** 此刻有效的总入口是谁；没设、暂停、不够格是 null。 */
export const entryRoleNow = (home: string, workspace: string): string | null =>
  entryNow(home, workspace)?.role ?? null

export function createEntryService(d: EntryDeps): EntryService {
  const { ledger, home } = d
  const knowledge = d.knowledge ?? knowledgeSnapshots(raindownPaths(home).brain)

  const settingIn = (workspace: string) => entrySettingIn(home, workspace)
  const read = (id: string) => readRole(home, id)
  const problemOf = (workspace: string, s: WorkspaceEntry) => entryUnfit(home, workspace, s)
  /** 派出的活按的那一页用不用得了；没选是用得了。 */
  async function pageProblem(workspace: string, s: WorkspaceEntry): Promise<Result<null>> {
    const page = writtenPage(s)
    if (!page.ok) return page
    if (page.data === null) return ok(null)
    const read = pageForEntry(await knowledge.take(), page.data, workspace)
    return read.ok ? ok(null) : read
  }
  const usableNow = (workspace: string) => entryNow(home, workspace)

  /** 能进这个项目的全部角色，按标识排。 */
  const rolesIn = (workspace: string): Principal[] =>
    readPrincipalsForAutomation(home, workspaceRefsSync(home)).flatMap((r) =>
      r.ok && r.principal.workspaces.includes(workspace) ? [r.principal] : [],
    )
  const targets: EntryContext['targets'] = (workspace, role) => {
    const names = settingIn(workspace)?.can_send_to
    return rolesIn(workspace).filter(
      (r) =>
        r.id !== role &&
        (names?.includes(r.id) ?? true) &&
        d.credentials.roleCredentials(r.id).some((c) => c.revoked_at === null),
    )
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
    const runs = ledger
      .eventsBetween('flow.started', from, day.toISOString(), Number.MAX_SAFE_INTEGER)
      .filter(
        (e) =>
          e.type === 'flow.started' &&
          e.workspace === workspace &&
          'by' in e.payload &&
          e.payload.by.kind === 'entry',
      )
    return {
      chat: made.filter((b) => b.kind === 'chat' && b.via === 'entry').length,
      relayed: made.filter((b) => b.kind === 'relayed').length + runs.length,
    }
  }

  const settingOf = async (workspace: string): Promise<EntrySetting | null> => {
    const s = settingIn(workspace)
    if (s === null) return null
    const page = await pageProblem(workspace, s)
    const role = read(s.role)
    return {
      role: s.role,
      name: role.state === 'ok' ? role.principal.name : s.role,
      can_send_to: s.can_send_to ?? null,
      playbook: s.playbook ?? null,
      paused: s.paused === true,
      problem:
        problemOf(workspace, s) ??
        // 暂时读不到知识库，说不准那一页怎样，不写成用不了。
        (page.ok || page.error.kind === 'retryable'
          ? null
          : { code: 'playbook_unusable', message: page.error.message }),
      today: today(workspace, d.now()),
    }
  }

  const sentBy: EntryContext['sentBy'] = (chat_id, role) =>
    ledger.chats.tasks(chat_id).flatMap((e) => {
      if (e.actor !== roleActor(role)) return []
      const task = ledger.getTask(e.task_id as string)
      return task === null ? [] : [{ task, external: e.payload.provenance !== undefined }]
    })

  const usable: EntryService['usable'] = (workspace) => {
    const s = usableNow(workspace)
    return s && { role: s.role, page: writtenPage(s) }
  }
  const context: EntryContext = { ...d, usable, targets, sentBy, today }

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
    setting: settingOf,
    leftover: async (workspace) => readWorkspaceEntrySync(home, workspace)?.leftover ?? null,
    version: async (workspace) => readWorkspaceEntrySync(home, workspace)?.version ?? '',

    async save(workspace, i, seen) {
      let next: WorkspaceEntry | null = null
      if (i.role !== null) {
        const parsed = workspaceEntry.safeParse({
          role: i.role,
          ...(i.can_send_to === null ? {} : { can_send_to: i.can_send_to }),
          ...(i.playbook === null ? {} : { playbook: i.playbook }),
          ...(i.paused ? { paused: true } : {}),
        })
        if (!parsed.success) return bad('总入口的设置不对，请重新选一遍')
        next = parsed.data
      }
      const s = next
      const page = s === null ? ok(null) : await pageProblem(workspace, s)
      const saved = await saveWorkspaceEntry(home, workspace, s, seen, () => {
        if (s === null) return ok(null)
        const problem = problemOf(workspace, s)
        if (problem !== null) return bad(problem.message)
        if (!page.ok) return page
        if (s.can_send_to?.includes(s.role)) return bad('能派给谁里不用选总入口自己')
        const inside = rolesIn(workspace).map((r) => r.id)
        return s.can_send_to?.some((id) => !inside.includes(id))
          ? bad('名单里有不能进这个项目的 bot')
          : ok(null)
      })
      if (!saved.ok) return saved
      return ok({
        setting: await settingOf(workspace),
        note: saved.data.recorded ? null : ENTRY_UNRECORDED,
      })
    },

    async pack(turn, base, rule) {
      return () => {
        const now = d.now()
        const me = read(turn.role)
        const names = [
          ...(me.state === 'ok' ? [me.principal] : []),
          ...targets(turn.workspace, turn.role),
        ]
        const queue = createDeliveryQueue({
          ledger,
          home,
          principal: (id) => names.find((r) => r.id === id) ?? null,
          ...(d.refuse === null ? {} : { refuse: d.refuse }),
        })
        /** 一句话说明：它自己的写明是它自己，收不到通知的写明收不到。 */
        const whatOf = (r: Principal) => {
          if (r.id === turn.role) return ENTRY_SELF
          const name = cut(r.name, ENTRY_WHAT_MAX)
          return notifiable(r) ? name : `${name}，${ENTRY_NO_NOTICE}`
        }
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
            ...(rule && me.state === 'ok' ? { rule: entryRule(me.principal.claim_minutes) } : {}),
            roster: names.slice(0, ENTRY_ROSTER_MAX).map((r) => {
              const { used, max } = queue.slots(r.id)
              return [r.id, `${used}/${max}`, whatOf(r)]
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

    route: createRoute(context, createTaskMaker({ ...d, entry: { usable } })),

    mayCreate(caller, workspace, assignee) {
      const s = settingIn(workspace)
      const me = caller.principal.id
      if (s?.role !== me) return refuse('not_entry', NOT_ENTRY)
      if (s.paused === true) return refuse('not_entry', ENTRY_PAUSED)
      const problem = problemOf(workspace, s)
      if (problem !== null) return refuse('not_entry', problem.message)
      const page = ok({ page: writtenPage(s) })
      if (assignee === null) return page
      if (assignee === me) return bad(RELAYED_TO_SELF)
      const to = targets(workspace, me).find((r) => r.id === assignee)
      if (to === undefined) return bad(NOT_IN_ROSTER)
      const code = checkAssignee(permitRoleOf(to), {
        workspace,
        readonly: false,
        external: false,
        trial: null,
        review_submitter: null,
        pages: [],
      })
      return code === null ? page : fail('failure', code, ASSIGNEE_FIX[code], { field: 'assignee' })
    },

    async mayOpen(snapshot, workspace, page) {
      if (snapshot.state !== 'ok')
        return fail('retryable', 'hub_busy', PLAYBOOK_UNAVAILABLE_MESSAGE)
      const at = readWorkspaceItemsSync(home, workspace)?.playbooks[page]?.entry
      const { commit } = snapshot
      if (at === undefined || commit === null || !snapshot.skills.has(page))
        return bad(notOpened(page))
      const added = await readAddedAt(raindownPaths(home).brain, commit, `skills/${page}/SKILL.md`)
      if (!added.ok) return fail('retryable', 'hub_busy', PLAYBOOK_UNAVAILABLE_MESSAGE)
      return switchedOn(at, added.data) ? ok(null) : bad(notOpened(page))
    },

    mayGive(role, workspace, people) {
      const names = targets(workspace, role).map((r) => r.id)
      const out = people.filter((id) => !names.includes(id))
      return out.length === 0
        ? ok(null)
        : bad(`没有开始：这一页要用到的 ${out.join('、')} 不在你能派的人里。请使用者改名单或岗位`)
    },

    quotaLeft: (workspace, at) =>
      today(workspace, at).relayed >= ENTRY_DAILY_RELAYED_MAX
        ? refuse('dispatch_limit', RELAYED_FULL)
        : ok(null),
  }
}
