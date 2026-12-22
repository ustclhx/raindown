import { readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { CHECKERS } from './deliverables/checkers.ts'
import { listDeliverables } from './deliverables/load.ts'
import { NO_REGISTERED_SECRETS } from './deliverables/secrets.ts'
import {
  type BrainScan,
  listResearchFiles,
  researchExpiresOn,
  scanBrain,
  type TrustedEntry,
} from './entries.ts'
import { git, isRepoRoot } from './git.ts'
import { raindownPaths } from './home.ts'
import type { FsNodeType } from './kb/paths.ts'
import {
  DEFAULT_PATROL_STALE_DAYS,
  PATROL_KINDS,
  type PatrolFile,
  type PatrolIssue,
  type PatrolKind,
  type PatrolRegistry,
  patrolBrain,
  patrolKey,
} from './kb/patrol.ts'
import { loadPoliciesConfig } from './policy/config.ts'
import { fail, ok, type Result } from './result.ts'
import { loadWorkspaces, type Workspace } from './workspaces.ts'

/**
 * `raindown kb validate`：对 `brain/` 工作区跑巡检（add-reviewed-knowledge design D12，`kb/patrol.ts`），
 * 另报"有未提交的改动"。外部调研只给巡检它的标识与到期日（不读正文）；输出里外部调研只有标识。
 * 项目引用（条目写的 `workspace` 没定义、资源归到职能 workspace）在巡检之上按格式错误（`invalid`）报。
 */

export const DEFAULT_STALE_DAYS = DEFAULT_PATROL_STALE_DAYS

export function localDate(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 巡检结果（`raindown kb validate --json` 的输出，模式导出到 `schemas/`）。 */
export const kbValidateOutput = z
  .object({
    issues: z.array(
      z.object({
        kind: z.enum(PATROL_KINDS),
        id: z.string(),
        target: z.string().optional(),
        key: z.string(),
      }),
    ),
    counts: z.record(z.enum(PATROL_KINDS), z.number().int().nonnegative()),
    /** 工作区里有没提交进知识库的改动（巡检看的是工作区）。 */
    uncommitted: z.boolean(),
    today: z.string(),
    stale_days: z.number().int().nonnegative(),
  })
  .meta({ title: 'raindown kb validate 的结果' })
export type KbValidateReport = z.infer<typeof kbValidateOutput>

export interface ValidateOptions {
  /** 超过多少天未核实视为过期，默认 90。 */
  staleDays?: number
  /** 计算过期用的"今天"（YYYY-MM-DD），默认本地日期；测试中注入。 */
  today?: string
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const RANK = new Map<string, number>(PATROL_KINDS.map((k, i) => [k, i]))

/**
 * 工作区快照（D12）：可信条目、格式不合法的可信级文件、技能附件、旧格式文件；`research` 给了才加外部调研
 * （只带到期日）。旧格式文件与外部调研的 `read` 不会被巡检调用。
 */
export function patrolFilesOf(
  brainDir: string,
  scan: BrainScan,
  research: readonly { path: string; type: FsNodeType; expiresOn: string | null }[] = [],
): PatrolFile[] {
  const fromDisk = (path: string) => () => new Uint8Array(readFileSync(join(brainDir, path)))
  const never = (): string => {
    throw new Error('巡检不读旧格式文件与外部调研的内容')
  }
  const files: PatrolFile[] = [
    ...scan.entries.map((e) => ({
      path: e.path,
      executable: scan.executable.has(e.path),
      read: () => e.text,
    })),
    ...scan.invalid.map((i) => ({
      path: i.path,
      executable: scan.executable.has(i.path),
      read: fromDisk(i.path),
    })),
    ...scan.attachments.map((a) => ({
      path: a.path,
      type: a.type,
      executable: a.executable,
      read: fromDisk(a.path),
    })),
    ...scan.legacy.map((l) => ({ path: l.path, type: l.type, read: never })),
    ...research.map((r) => ({ path: r.path, type: r.type, read: never, expiresOn: r.expiresOn })),
  ]
  return files
}

/** `raw/` 里存在的文件（形如 `raw/x.md`），不跟随符号链接。 */
async function rawPaths(home: string): Promise<Set<string>> {
  const out = new Set<string>()
  const root = raindownPaths(home).raw
  async function walk(abs: string, rel: string) {
    let items: import('node:fs').Dirent[]
    try {
      items = await readdir(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (item.name.startsWith('.')) continue
      const path = `${rel}/${item.name}`
      if (item.isDirectory()) await walk(join(abs, item.name), path)
      else if (item.isFile()) out.add(path)
    }
  }
  await walk(root, 'raw')
  return out
}

/** 巡检要用的登记表：交付约定名、检查器、策略里写到的动作。 */
async function patrolRegistry(home: string, today: string, staleDays: number) {
  const deliverables = new Set<string>()
  for (const e of listDeliverables(home, { registeredSecrets: NO_REGISTERED_SECRETS }).entries) {
    if (e.ok) deliverables.add(e.name)
  }
  const policy = await loadPoliciesConfig(home)
  const policyActions = new Set<string>(
    policy.ok ? policy.data.rules.map((r) => r.rule.action).filter((a) => !a.includes('*')) : [],
  )
  return {
    deliverables,
    checkers: new Set(Object.keys(CHECKERS)),
    policyActions,
    today,
    staleDays,
  } satisfies PatrolRegistry
}

/** 条目的项目引用问题：没定义的项目、归到职能 workspace 的资源。 */
function workspaceRefIssues(
  entries: readonly TrustedEntry[],
  workspaces: ReadonlyMap<string, Workspace>,
): string[] {
  const bad: string[] = []
  for (const e of entries) {
    for (const ws of e.workspaces) {
      const w = workspaces.get(ws)
      const resource = e.tier === 'internal' && e.header.type === 'resource'
      if (!w || (resource && w.kind === 'function')) bad.push(e.id)
    }
  }
  return bad
}

/** 把额外的格式错误并进巡检结果：同一条目只留最优先的一类，再按 (类, 标识, 目标) 稳定排序。 */
export function mergeInvalid(
  issues: readonly PatrolIssue[],
  ids: readonly string[],
): PatrolIssue[] {
  const extra = new Set(ids)
  const out = issues.filter((i) => i.kind === 'invalid' || !extra.has(i.id))
  for (const id of extra) {
    if (!out.some((i) => i.kind === 'invalid' && i.id === id)) {
      out.push({ kind: 'invalid', id, key: patrolKey('invalid', id) })
    }
  }
  return out.sort(
    (a, b) =>
      (RANK.get(a.kind) as number) - (RANK.get(b.kind) as number) ||
      cmpStr(a.id, b.id) ||
      cmpStr(a.target ?? '', b.target ?? ''),
  )
}

/** `brain/` 工作区与当前提交是否不同（含未跟踪文件）。不是仓库或 git 不能用时按"没有"。 */
async function hasUncommitted(brainDir: string): Promise<boolean> {
  if (!isRepoRoot(brainDir)) return false
  const r = await git(brainDir, ['status', '--porcelain', '--untracked-files=all'])
  return r.code === 0 && r.stdout.trim() !== ''
}

/** 对 `brain/` 工作区跑巡检（见文件头）。只有 brain 不存在时返回失败。 */
export async function validateBrain(
  home: string,
  opts: ValidateOptions = {},
): Promise<Result<KbValidateReport>> {
  const staleDays = opts.staleDays ?? DEFAULT_STALE_DAYS
  if (!Number.isInteger(staleDays) || staleDays < 0) {
    return fail('usage', 'invalid_stale_days', 'stale-days 必须是非负整数')
  }
  const today = opts.today ?? localDate()
  const brainDir = raindownPaths(home).brain
  const scan = await scanBrain(brainDir)
  if (!scan.ok) return scan
  const wsResult = await loadWorkspaces(home)
  if (!wsResult.ok) return wsResult
  const research = await Promise.all(
    (await listResearchFiles(brainDir)).map(async (f) => ({
      ...f,
      expiresOn: f.type === 'file' ? await researchExpiresOn(join(brainDir, f.path)) : null,
    })),
  )
  const issues = mergeInvalid(
    patrolBrain(
      { files: patrolFilesOf(brainDir, scan.data, research), rawPaths: await rawPaths(home) },
      await patrolRegistry(home, today, staleDays),
    ),
    workspaceRefIssues(scan.data.entries, new Map(wsResult.data.workspaces.map((w) => [w.ref, w]))),
  )
  const counts = Object.fromEntries(PATROL_KINDS.map((k) => [k, 0])) as Record<PatrolKind, number>
  for (const i of issues) counts[i.kind]++
  return ok({
    issues,
    counts,
    uncommitted: await hasUncommitted(brainDir),
    today,
    stale_days: staleDays,
  })
}

/**
 * 过期的条目标识（项目简报用）：与巡检的 `stale` 同一条规则——只看项目说明、计划、资源，`verified_on` 为空
 * 或早于过期天数。只看可信条目，不碰外部调研。
 */
export function staleEntryIds(
  entries: readonly TrustedEntry[],
  today: string = localDate(),
  staleDays = DEFAULT_STALE_DAYS,
): Set<string> {
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000
  const out = new Set<string>()
  for (const e of entries) {
    if (e.tier !== 'internal') continue
    const h = e.header
    if (h.type !== 'project' && h.type !== 'plan' && h.type !== 'resource') continue
    const v = h.verified_on
    if (typeof v !== 'string' || day(today) - day(v) > staleDays) out.add(e.id)
  }
  return out
}

const KIND_LABEL: Record<PatrolKind, { title: string; fix: string }> = {
  invalid: { title: '格式错误', fix: '按 brain/AGENTS.md 改正头部字段或篇幅' },
  legacy: {
    title: '旧格式文件（不会被读取）',
    fix: '按新目录手动挪到 norms/、internal/、skills/，或删掉',
  },
  norm_too_long: {
    title: '规范超长（某个项目与约定的组合放不下）',
    fix: '缩短或合并规范，让每个组合合计不超过 3072 字节',
  },
  broken_link: { title: '断链', fix: '改正链接，或补上被链接的条目' },
  no_source: { title: '没有出处', fix: '在 sources 里加至少一条不是外部调研的出处' },
  stale: { title: '过期（很久没核实）', fix: '核实后把 verified_on 改成今天' },
  orphan: { title: '孤页（没有条目链接它）', fix: '从项目说明或相关条目链接它' },
  research_expired: { title: '外部调研过了保质期', fix: '用不上了可以删掉' },
}

/** 人读的巡检报告。 */
export function formatValidationReport(r: KbValidateReport): string {
  const lines: string[] = []
  if (r.uncommitted) {
    lines.push('有未提交的改动：下面按工作区检查；没提交的改动还没生效。')
  }
  if (r.issues.length === 0) {
    lines.push('知识库没有发现问题。')
    return lines.join('\n')
  }
  lines.push(`发现 ${r.issues.length} 个问题：`)
  for (const kind of PATROL_KINDS) {
    const items = r.issues.filter((i) => i.kind === kind)
    if (items.length === 0) continue
    const label = KIND_LABEL[kind]
    lines.push(`${label.title}（${items.length}）：${label.fix}`)
    for (const i of items) lines.push(`  ${i.id}${i.target ? ` → ${i.target}` : ''}`)
  }
  return lines.join('\n')
}
