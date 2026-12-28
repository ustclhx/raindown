import type { FlowRole } from './types.ts'

/**
 * 写给使用者看的句子里怎么称呼一个 bot：此刻的显示名；同一批角色里有重名的，后面带上标识；角色已经删了，只写标识。
 * 算法、真服务和假服务都用它，页面原样显示，不替换。给 bot 看的说明不用它，写标识：要拿去对编号。
 */
export function flowPersonName(
  roles: readonly Pick<FlowRole, 'id' | 'name'>[],
  id: string,
): string {
  const role = roles.find((r) => r.id === id)
  if (role === undefined) return id
  return roles.some((r) => r.id !== id && r.name === role.name)
    ? `${role.name}（${id}）`
    : role.name
}

/** 收件箱里工作流的提醒：写下就不再变，所以名字后面一律带标识，以后谁改名、重名都分得清；角色已经删了，只写标识。 */
export const flowPersonTag = (name: string | null, id: string): string =>
  name === null ? id : `${name}（${id}）`
