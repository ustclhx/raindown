import {
  type AddRoleData,
  type AddRoleRequest,
  type AffectedGroup,
  type AffectedTasksView,
  createPrincipal,
  type EditRoleData,
  type EditRoleRequest,
  editPrincipal,
  fail,
  type HubTokenView,
  type ListRolesData,
  listPrincipals,
  ok,
  type Principal,
  type PrincipalKind,
  type PrincipalProblem,
  type RemoveRoleData,
  type Result,
  type RevokeRoleCredentialData,
  type RoleCredentialView,
  type RoleSummaryView,
  readPrincipal,
  removePrincipalFile,
  type ShowRoleData,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'
import type { HubTokenStore } from '../server/tokens.ts'

/**
 * 角色管理（add-role-claims D2、D3、D16）：建、改、删、列出角色，撤销角色凭据。都只给使用者本人，
 * 由路由挂 `userOnly`。角色文件与凭据的写入都排在登记表的同一条写入队列里（`tokens.exclusive`），
 * 两个请求同时到达也不会撞上 config 仓库的索引锁。
 *
 * 删除、撤销最后一份凭据、缩小项目范围都不放回或改派它手里的任务，只按组列出来交给使用者处理。
 * 本节不签发凭据（签发入口在 9B）。
 */

export interface PrincipalServiceDeps {
  home: string
  tokens: HubTokenStore
  ledger: Pick<LedgerStore, 'roleCredentialKind' | 'roleHeldTasks'>
}

export interface PrincipalService {
  list(): Promise<Result<ListRolesData>>
  show(id: string): Promise<Result<ShowRoleData>>
  add(req: AddRoleRequest): Promise<Result<AddRoleData>>
  edit(id: string, req: EditRoleRequest): Promise<Result<EditRoleData>>
  remove(id: string): Promise<Result<RemoveRoleData>>
  revokeCredential(id: string): Promise<Result<RevokeRoleCredentialData>>
  /**
   * 这个标识已有依据固定下来的类别（D2）：登记表里的签发记录（含已撤销的），或账本里用角色凭据写入的事实。
   * 都没有时为 null，任何类别都允许。
   */
  kindEvidence(id: string): PrincipalKind | null
}

const GROUP_ACTIONS: Record<AffectedGroup, AffectedTasksView[number]['actions']> = {
  running: ['takeover', 'reassign'],
  blocked: ['takeover', 'reassign'],
  verifying: ['takeover', 'reassign'],
  expired: ['takeover', 'reassign'],
  assigned: ['change_assignee'],
}
const GROUP_ORDER: readonly AffectedGroup[] = [
  'running',
  'blocked',
  'verifying',
  'expired',
  'assigned',
]

export function createPrincipalService(deps: PrincipalServiceDeps): PrincipalService {
  const { home, tokens, ledger } = deps

  const kindEvidence = (id: string): PrincipalKind | null =>
    tokens.issuedKind(id) ?? ledger.roleCredentialKind(id)

  const credentialView = (t: HubTokenView): RoleCredentialView => ({
    id: t.id,
    kind: t.role?.kind ?? 'automated',
    delegate: t.role?.delegate ?? false,
    issued_at: t.issued_at,
    ...(t.note === undefined ? {} : { note: t.note }),
    last_used_at: t.last_used_at,
    revoked_at: t.revoked_at,
    file: t.revoked_at === null ? tokens.credentialPath(t.id) : null,
  })

  const summary = (
    id: string,
    role: Principal | null,
    problems: PrincipalProblem[],
  ): RoleSummaryView => {
    const creds = tokens.roleCredentials(id)
    const used = creds.map((c) => c.last_used_at).filter((t): t is string => t !== null)
    return {
      id,
      role,
      problems,
      active_credentials: creds.filter((c) => c.revoked_at === null).length,
      last_used_at: used.length > 0 ? (used.sort().at(-1) as string) : null,
    }
  }

  /** 这个角色手里的普通任务按组列出；给了 `workspaces` 时只列这些项目里的。空组不出现。 */
  const affected = (id: string, workspaces?: readonly string[]): AffectedTasksView => {
    const groups = new Map<AffectedGroup, AffectedTasksView[number]['tasks']>()
    for (const { task, via, due_at } of ledger.roleHeldTasks(id)) {
      if (workspaces && !workspaces.includes(task.workspace)) continue
      const group: AffectedGroup | null =
        via === 'expired'
          ? 'expired'
          : via === 'assigned'
            ? 'assigned'
            : task.status === 'running' || task.status === 'blocked' || task.status === 'verifying'
              ? task.status
              : null
      if (!group) continue
      const list = groups.get(group) ?? []
      list.push({ id: task.id, goal: task.contract.goal, status: task.status, due_at })
      groups.set(group, list)
    }
    return GROUP_ORDER.flatMap((group) => {
      const list = groups.get(group)
      return list ? [{ group, actions: [...GROUP_ACTIONS[group]], tasks: list }] : []
    })
  }

  const notFound = (id: string): Result<never> =>
    fail('failure', 'role_not_found', `没有角色 ${id}`)

  return {
    kindEvidence,

    async list() {
      const { entries } = await listPrincipals(home)
      return ok({
        roles: entries.map((e) =>
          e.ok
            ? summary(e.id, e.principal, [])
            : summary(e.id ?? e.file.slice(0, -'.yaml'.length), null, e.problems),
        ),
      })
    },

    async show(id) {
      const read = await readPrincipal(home, id)
      if (read.state === 'absent') return notFound(id)
      return ok({
        role:
          read.state === 'ok' ? summary(id, read.principal, []) : summary(id, null, read.problems),
        credentials: tokens.roleCredentials(id).map(credentialView),
      })
    },

    add(req) {
      const { id, ...input } = req
      return tokens.exclusive(async () => {
        const created = await createPrincipal(home, id, input, kindEvidence)
        return created.ok ? ok({ role: created.data }) : created
      })
    },

    edit(id, req) {
      return tokens.exclusive(async () => {
        const edited = await editPrincipal(home, id, req, kindEvidence)
        if (!edited.ok) return edited
        const { before, after } = edited.data
        const dropped = before
          ? before.workspaces.filter((ws) => !after.workspaces.includes(ws))
          : []
        return ok({ role: after, affected: dropped.length > 0 ? affected(id, dropped) : [] })
      })
    },

    remove(id) {
      return tokens.exclusive(async (tx) => {
        if ((await readPrincipal(home, id)).state === 'absent') return notFound(id)
        const ids = tokens
          .roleCredentials(id)
          .filter((c) => c.revoked_at === null)
          .map((c) => c.id)
        // D2 的删除次序：全部凭据先在内存里失效并整体落盘；落盘失败就停止，角色文件保留。
        const batch = await tx.revoke(ids, { stopIfUnsaved: true })
        if (!batch.saved) {
          return fail(
            'failure',
            'hub_tokens_write_failed',
            `角色 ${id} 没有删除：它的凭据已在本次运行中失效，但没能写进登记表，中枢重启后可能恢复；角色文件还在，请重试删除`,
          )
        }
        const list = affected(id)
        const removed = await removePrincipalFile(home, id)
        if (!removed.ok) return removed
        return ok({ id, revoked: ids, affected: list })
      })
    },

    async revokeCredential(credentialId) {
      const record = tokens.list().find((t) => t.id === credentialId && t.role)
      if (!record?.role) {
        return fail('failure', 'not_found', `没有这份角色凭据：${credentialId}`)
      }
      const roleId = record.role.id
      // 与 `hub token revoke`、删除角色用的是同一个撤销过程（D3）。
      const revoked = await tokens.revoke(credentialId)
      if (!revoked.ok) return revoked
      const last = tokens.roleCredentials(roleId).every((c) => c.revoked_at !== null)
      const wasActive = record.revoked_at === null
      return ok({
        credential: credentialView(revoked.data.token),
        role: roleId,
        credential_file: revoked.data.credential_file ?? {
          path: tokens.credentialPath(credentialId),
          removed: true,
        },
        affected: last && wasActive ? affected(roleId) : [],
      })
    },
  }
}
