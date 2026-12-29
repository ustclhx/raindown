import { type GitReadOptions, pageCommitted, readHeadCommit, readTouchedPaths } from './git-read.ts'
import { entryIdToPath, skillRootOf } from './paths.ts'

/**
 * 页面自动编的版本（add-playbook-pages P3）：从某个提交往前，改动过这一页的提交有几次就是第几版；技能按整个文件夹算。
 * 只用来给人看，内容一不一样按 git 的对象号比。规范用头部的 `version`，不经这里。
 */

/** 键是相对 `brain/` 的文件路径，技能是文件夹 `skills/<名>`。 */
export type PageVersions = ReadonlyMap<string, number>

const CACHE_MAX = 4
const cache = new Map<string, PageVersions>()

/** 这个提交里各页是第几版；历史读不出、只有一部分时为 null。 */
export async function pageVersionsAt(
  brainDir: string,
  commit: string,
  opts: GitReadOptions = {},
): Promise<PageVersions | null> {
  const key = `${brainDir}\0${commit}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  const read = await readTouchedPaths(brainDir, commit, opts)
  if (!read.ok || read.data === null) return null
  const versions = new Map<string, number>()
  for (const paths of read.data)
    for (const page of new Set(paths.map((p) => skillRootOf(p) ?? p)))
      versions.set(page, (versions.get(page) ?? 0) + 1)
  cache.set(key, versions)
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string)
  return versions
}

/**
 * 工作区里现在这一页是第几版。有没提交的改动、不是 git 仓库时为 null。`text` 是刚读到、要一起返回的全文：
 * 它得就是当前提交里的那一份，读完又被改过的不算。
 */
export async function currentPageVersion(
  brainDir: string,
  id: string,
  text: string | null,
): Promise<number | null> {
  const path = entryIdToPath(id)
  if (path === null) return null
  const head = await readHeadCommit(brainDir)
  if (!head.ok || head.data === null) return null
  const page = skillRootOf(path) ?? path
  const file = text === null ? null : { path, bytes: new TextEncoder().encode(text) }
  if (!(await pageCommitted(brainDir, head.data, page, file))) return null
  return (await pageVersionsAt(brainDir, head.data))?.get(page) ?? null
}
