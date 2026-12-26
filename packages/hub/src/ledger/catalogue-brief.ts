import {
  type CatalogueEntry,
  catalogueEntryOf,
  GLOBAL_WORKSPACE_REF,
  type Principal,
  scanHomeBrain,
  scopesVisible,
} from '@raindown/core'

/**
 * 任务说明"知识目录"一节的条目（add-knowledge-finding D4）：这张任务的项目加全局、且在角色此刻的范围里的现行
 * 内部知识与技能（不现行的由 `buildCatalogue` 去掉）。不含规范（说明里已单独给）；外部调研与日志不在枚举里。
 */
export type CatalogueReader = (
  principal: Pick<Principal, 'workspaces'>,
  workspace: string,
) => Promise<CatalogueEntry[]>

/** 每次现读知识库。读不出来时没有目录：说明照常给出，不能因为目录让领取失败。 */
export function catalogueReaderFromHome(home: string): CatalogueReader {
  return async (principal, workspace) => {
    const scan = await scanHomeBrain(home).catch(() => null)
    if (!scan?.ok) return []
    const workspaces = [workspace, GLOBAL_WORKSPACE_REF].filter((w) =>
      principal.workspaces.includes(w),
    )
    return scan.data.entries
      .filter(
        (e) => e.tier !== 'norm' && scopesVisible(e.workspaces, { source: 'role', workspaces }),
      )
      .map(catalogueEntryOf)
  }
}
