import {
  listPrincipals,
  type PlatformSignOffStatus,
  type ProgressView,
  type TaskView,
} from '@raindown/core'
import type { PlatformSignOffReader } from '../ledger/tasks.ts'
import type { RoleNames } from './task-shared.tsx'

/** 看板和任务页都要读的几样东西。 */

/** 现读的合法角色（换手的目标、显示名）。不合法或已删除的不在里面，页面上显示标识。 */
export async function readRoles(home: string) {
  const { entries } = await listPrincipals(home)
  return entries.flatMap((e) => (e.ok ? [e.principal] : []))
}

export const roleNames = (
  roles: readonly { id: string; name: string }[],
  hide: (text: string) => string,
): RoleNames => new Map(roles.map((r) => [r.id, hide(r.name)] as const))

/** 平台那边到哪一步了：只问在等本人签收的交付任务。 */
export const signOffOfTask = (
  read: PlatformSignOffReader | undefined,
  task: TaskView,
): PlatformSignOffStatus | null =>
  task.contract.kind === 'delivery' && task.status === 'verifying'
    ? (read?.(task.id) ?? null)
    : null

export const NO_PROGRESS: ProgressView = {
  bots: [],
  registrations_unreadable: false,
  items: [],
  not_shown: { needs_owner: 0, open: 0, closed: 0 },
}
