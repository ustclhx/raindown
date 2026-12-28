import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { editWorkspaceEntry, raindownPaths, type WorkspaceEntry } from '@raindown/core'

/**
 * 把一个角色设成项目的总入口：照网页保存的写法直接改项目文件，中枢每次都现读（add-conversation D10）。
 * 另起进程的中枢、只有接口可用的测试用它；角色里只有总入口能建任务，还要开了 `task_create`。
 */
export function entryInFile(
  home: string,
  workspace: string,
  role: string,
  over: Partial<WorkspaceEntry> = {},
): void {
  const id = workspace.replace(/^ws\//, '')
  const file = join(raindownPaths(home).config, 'workspaces', `${id}.yaml`)
  const before = existsSync(file) ? readFileSync(file, 'utf8') : `name: ${id}\n`
  const next = editWorkspaceEntry(before, { role, ...over })
  if (next === null) throw new Error(`没有把 ${role} 设成 ${workspace} 的总入口`)
  writeFileSync(file, next)
}
