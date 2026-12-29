import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter } from '../frontmatter.ts'
import { raindownPaths } from '../home.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { readSkillEntrySync } from './git-read.ts'
import type { TaskKnowledge } from './knowledge.ts'
import { entryIdToPath, SKILL_ENTRY } from './paths.ts'
import { TRUSTED_FILE_MAX_BYTES } from './schema.ts'

/**
 * 任务固定的页谁读得到（add-playbook-pages P4）：做法、必读页、指定的技能和它们的附件都用这一条——进得了固定时所属的
 * 项目，页面还在的话也进得了它现在所属的项目，全局的页要有 `ws/global`。读正文、合同、任务说明、领取、指派、交结果都从
 * 这里取。权限判断在账本的同步段里做，所以这里全是同步读，只读小文件的头部。
 */

/** 任务固定的一页。 */
export interface PinnedRef {
  id: string
  /** 笔记是文件的、技能是整个文件夹的 git 对象号。 */
  content: string
  version: string | number | null
  /** 固定时所属的项目；升级前的任务没记技能的，从固定的那棵树里读。 */
  workspace?: string | undefined
}

/** 做法、必读页、指定的技能，按这个次序。 */
export function pinnedRefs(k: TaskKnowledge | undefined): PinnedRef[] {
  if (k?.state !== 'ok') return []
  return [
    ...mustRead(k),
    ...k.skills.map(({ id, tree, version, workspace }) => ({
      id,
      content: tree,
      version,
      workspace,
    })),
  ]
}

/** 要读过才能交结果的：做法和必读页，指定的技能不要求。 */
export const mustRead = (k: TaskKnowledge | undefined) =>
  k?.state === 'ok' && k.playbook !== undefined ? [k.playbook, ...(k.reads ?? [])] : []

/** 一页和读它要进得了的项目；`needs` 为 null 是判不出来，角色一律读不到。 */
export interface PageNeeds {
  id: string
  needs: readonly string[] | null
}

const workspaceOfHeader = (id: string, text: string): string | null => {
  const parsed = parseFrontmatter(text)
  if (!parsed.ok) return null
  const { workspace, metadata } = parsed.data.data
  const ws = id.startsWith('skills/')
    ? (metadata as { workspace?: unknown } | null | undefined)?.workspace
    : workspace
  return typeof ws === 'string' ? ws : GLOBAL_WORKSPACE_REF
}

/** 页面现在所属的项目；不在了、头部读不出来为 null。 */
function currentWorkspace(home: string, id: string): string | null {
  const path = entryIdToPath(id)
  if (path === null) return null
  const abs = join(raindownPaths(home).brain, path)
  try {
    const st = lstatSync(abs)
    if (!st.isFile() || st.size > TRUSTED_FILE_MAX_BYTES) return null
    return workspaceOfHeader(id, readFileSync(abs, 'utf8'))
  } catch {
    return null
  }
}

/** 树的内容不会变，读到过就一直作数。 */
const treeWorkspaces = new Map<string, string>()
function workspaceOfTree(home: string, ref: PinnedRef): string | null {
  const known = treeWorkspaces.get(ref.content)
  if (known !== undefined) return known
  const text = readSkillEntrySync(raindownPaths(home).brain, ref.content)
  const ws = text === null ? null : workspaceOfHeader(`${ref.id}/${SKILL_ENTRY}`, text)
  if (ws !== null) treeWorkspaces.set(ref.content, ws)
  return ws
}

export const pageNeeds = (home: string, refs: readonly PinnedRef[]): PageNeeds[] =>
  refs.map((ref) => {
    const pinned = ref.workspace ?? workspaceOfTree(home, ref)
    if (pinned === null) return { id: ref.id, needs: null }
    const now = currentWorkspace(home, ref.id)
    return { id: ref.id, needs: now === null || now === pinned ? [pinned] : [pinned, now] }
  })

export const canReadPage = (page: PageNeeds, workspaces: readonly string[]): boolean =>
  page.needs?.every((ws) => workspaces.includes(ws)) ?? false

/** 这几页里能进这些项目的角色读得到的标识。 */
export const readablePageIds = (
  home: string,
  refs: readonly PinnedRef[],
  workspaces: readonly string[],
): Set<string> =>
  new Set(
    pageNeeds(home, refs)
      .filter((p) => canReadPage(p, workspaces))
      .map((p) => p.id),
  )
