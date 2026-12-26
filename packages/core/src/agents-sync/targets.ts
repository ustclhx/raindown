import { homedir } from 'node:os'
import { join } from 'node:path'
import { scanHomeBrain } from '../entries.ts'
import { isCurrent } from '../kb/schema.ts'
import { fail, ok, type Result } from '../result.ts'
import { loadWorkspaces } from '../workspaces.ts'
import type { SyncTarget } from './types.ts'

const expandHome = (p: string) =>
  p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p

/**
 * 由 raindown-home 构造受管区块的同步目标：每个产品 workspace 的每个关联仓库一个目标。
 * 用独立的可信枚举（add-reviewed-knowledge D7）：外部调研从枚举第一步就跳过，一条坏的外部调研不会让同步中止，
 * 区块里也不会出现它。
 */
export async function loadSyncTargets(home: string): Promise<Result<SyncTarget[]>> {
  const ws = await loadWorkspaces(home)
  if (!ws.ok) return ws
  const brain = await scanHomeBrain(home)
  if (!brain.ok) return brain
  // workspace 定义或可信条目有格式错误时拒绝同步，避免把半残的数据写进项目 AGENTS.md。
  const errors = [
    ...ws.data.issues,
    ...brain.data.invalid.map((i) => ({
      file: `brain/${i.path}`,
      id: i.id,
      code: 'validation_failed',
      message: i.issues.map((x) => x.message).join('；'),
    })),
  ]
  if (errors.length > 0) {
    return fail(
      'failure',
      'invalid_raindown_home',
      '存在格式错误的 workspace 定义或条目，请先运行 raindown kb validate 修复',
      errors,
    )
  }

  const targets: SyncTarget[] = []
  for (const w of ws.data.workspaces) {
    if (w.kind !== 'product') continue
    const internal = brain.data.entries.flatMap((e) =>
      e.tier === 'internal' && e.header.workspace === w.ref && isCurrent(e) ? [e] : [],
    )
    const project = internal.find((e) => e.header.type === 'project')
    const resources = internal
      .filter((e) => e.header.type === 'resource')
      .map((e) => ({
        id: e.id,
        type: String((e.header as { resource_kind?: unknown }).resource_kind),
        title: e.header.title,
        summary: e.header.summary,
      }))
    for (const repo of w.repos) {
      targets.push({
        workspaceId: w.ref,
        repoPath: expandHome(repo),
        input: {
          workspace: { id: w.ref, name: w.name, kind: 'product' },
          projectId: project?.id ?? null,
          resources,
        },
      })
    }
  }
  return ok(targets)
}
