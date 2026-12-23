import { readFileSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { CHECKERS } from './deliverables/checkers.ts'
import { listDeliverables } from './deliverables/load.ts'
import { NO_REGISTERED_SECRETS } from './deliverables/secrets.ts'
import {
  type BrainScan,
  listResearchFiles,
  researchExpiresOn,
  researchExpiresOnHead,
  scanBrain,
  type TrustedEntry,
  trustedEntryOf,
} from './entries.ts'
import { git, isRepoRoot } from './git.ts'
import { raindownPaths } from './home.ts'
import {
  type GitReadOptions,
  readHeadCommit,
  readPatrolTree,
  type TreeEntry,
} from './kb/git-read.ts'
import {
  BOT_ARCHIVE_DIR,
  type BrainPath,
  classifyBrainPath,
  type FsNodeType,
  inBotArchive,
  RESERVED_DIRS,
  RESERVED_FILES,
  TIER_DIRS,
} from './kb/paths.ts'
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

export type { PatrolIssue, PatrolKind } from './kb/patrol.ts'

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
    // 文件在、只是写坏了的不算断链：体检会报那个文件，知识条目不用改。
    if (e.name !== null && (e.ok || e.code === 'invalid_deliverable')) deliverables.add(e.name)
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
export async function hasUncommitted(brainDir: string): Promise<boolean> {
  if (!isRepoRoot(brainDir)) return false
  const r = await git(brainDir, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    '--untracked-files=all',
    // bot 的存档不是知识，不算"有改动没提交"。
    '--',
    '.',
    `:(exclude)${BOT_ARCHIVE_DIR}`,
  ])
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
  const issues = await patrolWith(
    home,
    patrolFilesOf(brainDir, scan.data, research),
    scan.data.entries,
    wsResult.data.workspaces,
    today,
    staleDays,
  )
  return ok({
    issues,
    counts: patrolCounts(issues),
    uncommitted: await hasUncommitted(brainDir),
    today,
    stale_days: staleDays,
  })
}

/** 每类问题的条数（八类都有，没有的为 0）。 */
export function patrolCounts(issues: readonly PatrolIssue[]): Record<PatrolKind, number> {
  const counts = Object.fromEntries(PATROL_KINDS.map((k) => [k, 0])) as Record<PatrolKind, number>
  for (const i of issues) counts[i.kind]++
  return counts
}

/** 工作区与提交快照共用的后半段：登记表、`raw/`、巡检、项目引用并进格式错误。 */
async function patrolWith(
  home: string,
  files: PatrolFile[],
  entries: readonly TrustedEntry[],
  workspaces: readonly Workspace[],
  today: string,
  staleDays: number,
): Promise<PatrolIssue[]> {
  return mergeInvalid(
    patrolBrain(
      { files, rawPaths: await rawPaths(home) },
      await patrolRegistry(home, today, staleDays),
    ),
    workspaceRefIssues(entries, new Map(workspaces.map((w) => [w.ref, w]))),
  )
}

const TRUSTED_ROOTS = new Set<string>([TIER_DIRS.norm, TIER_DIRS.internal, TIER_DIRS.skill])

/** 提交树里一项的真实类型：普通文件、符号链接、子模块（嵌套仓库，按其他对象）、目录。 */
function treeNodeType(e: TreeEntry): FsNodeType {
  if (e.type === 'tree') return 'directory'
  if (e.type === 'blob') return e.mode === '120000' ? 'symlink' : 'file'
  return 'other'
}

/**
 * 提交快照（D12"工作区快照与提交快照分开构造"）：按 `git ls-tree` 列出的树，套用与 `scanBrain` 相同的
 * 取舍——根上的隐藏项、保留名不进；四个级目录以外只有 `.md` 算旧格式文件；级目录里的符号链接、子模块
 * 按旧格式文件；外部调研只带头部的到期日。可信级文件的内容按需读出。
 */
export function commitPatrolFiles(
  tree: readonly TreeEntry[],
  blobs: ReadonlyMap<string, Buffer>,
): { files: PatrolFile[]; entries: TrustedEntry[] } {
  function content(e: TreeEntry) {
    const bytes = blobs.get(e.oid)
    if (!bytes) throw new Error('提交树缺少文件内容')
    return bytes
  }
  const files: PatrolFile[] = []
  const entries: TrustedEntry[] = []
  const never = (): string => {
    throw new Error('巡检不读旧格式文件与外部调研的内容')
  }
  for (const e of tree) {
    const type = treeNodeType(e)
    if (type === 'directory') continue
    const segs = e.path.split('/')
    const root = segs[0] as string
    if (root.startsWith('.') || inBotArchive(e.path)) continue
    if (
      segs.length === 1 &&
      type === 'file' &&
      (RESERVED_FILES as readonly string[]).includes(root)
    )
      continue
    if (segs.length > 1 && (RESERVED_DIRS as readonly string[]).includes(root)) continue
    if (root === TIER_DIRS.research) {
      if (segs.length === 1) continue
      let expiresOn: string | null = null
      if (type === 'file' && classifyBrainPath(e.path).kind === 'research') {
        expiresOn = researchExpiresOnHead(content(e))
      }
      files.push({ path: e.path, type, read: never, expiresOn })
      continue
    }
    if (!TRUSTED_ROOTS.has(root)) {
      // 级目录以外：隐藏路径与子模块不看，只有 .md 算旧格式文件。
      if (type === 'other' || segs.some((x) => x.startsWith('.'))) continue
      if (e.path.endsWith('.md')) files.push({ path: e.path, type, read: never })
      continue
    }
    const p = classifyBrainPath(e.path) as BrainPath
    if (type !== 'file' || p.kind === 'legacy') {
      files.push({ path: e.path, type, read: never })
      continue
    }
    const bytes = content(e)
    files.push({ path: e.path, executable: e.mode === '100755', read: () => bytes })
    if (p.kind === 'norm' || p.kind === 'internal' || p.kind === 'skill') {
      const r = trustedEntryOf(e.path, bytes)
      if (r.ok) entries.push(r.entry)
    }
  }
  return { files, entries }
}

/** 读不到 `brain` 当前提交的原因。 */
export type HeadUnreadable = 'not_initialized' | 'not_repository' | 'no_commit' | 'unreadable'

/** 对 `brain` 当前提交跑巡检的结果；`reason` 说明为什么跑不了。 */
export type HeadPatrol =
  | { ok: true; commit: string; issues: PatrolIssue[] }
  | { ok: false; reason: HeadUnreadable }

/**
 * `brain` 当前提交的快照：提交号、巡检要看的文件、头部合法的可信条目。日报的知识一节和决策成效
 * （add-decision-outcomes D3）共用这一份，同一个提交不重复读。
 */
export interface HeadSnapshot {
  commit: string
  files: PatrolFile[]
  entries: TrustedEntry[]
}

/** 当前提交号（便宜，先比提交号再决定要不要重读整棵树）。 */
export async function headCommitOf(
  home: string,
  gitOpts: GitReadOptions = {},
): Promise<{ ok: true; commit: string } | { ok: false; reason: HeadUnreadable }> {
  const brainDir = raindownPaths(home).brain
  const dir = await lstat(brainDir).catch(() => null)
  if (dir === null || !dir.isDirectory()) return { ok: false, reason: 'not_initialized' }
  if (!isRepoRoot(brainDir)) return { ok: false, reason: 'not_repository' }
  const head = await readHeadCommit(brainDir, gitOpts)
  if (!head.ok) return { ok: false, reason: 'unreadable' }
  if (head.data === null) return { ok: false, reason: 'no_commit' }
  return { ok: true, commit: head.data }
}

/** 读某个提交的快照（只读这个提交里的对象，不读工作区）。 */
export async function readHeadSnapshot(
  home: string,
  commit: string,
  gitOpts: GitReadOptions = {},
): Promise<{ ok: true; snapshot: HeadSnapshot } | { ok: false; reason: 'unreadable' }> {
  const tree = await readPatrolTree(raindownPaths(home).brain, commit, gitOpts)
  if (!tree.ok) return { ok: false, reason: 'unreadable' }
  const snap = commitPatrolFiles(tree.data.tree, tree.data.blobs)
  return { ok: true, snapshot: { commit, ...snap } }
}

/** 对一份提交快照跑巡检；项目登记读不出来时为 null。 */
export async function patrolSnapshot(
  home: string,
  snap: HeadSnapshot,
  opts: ValidateOptions = {},
): Promise<PatrolIssue[] | null> {
  const ws = await loadWorkspaces(home)
  if (!ws.ok) return null
  return patrolWith(
    home,
    snap.files,
    snap.entries,
    ws.data.workspaces,
    opts.today ?? localDate(),
    opts.staleDays ?? DEFAULT_STALE_DAYS,
  )
}

/**
 * 对 `brain/` 当前提交跑巡检（日报的知识一节，D12）：与 `kb validate` 同一个巡检、同一套登记表与项目引用，
 * 只是快照取自提交而不是工作区。不调用模型、不写任何东西。
 */
export async function patrolHeadCommit(
  home: string,
  opts: ValidateOptions & { git?: GitReadOptions } = {},
): Promise<HeadPatrol> {
  const head = await headCommitOf(home, opts.git)
  if (!head.ok) return head
  const read = await readHeadSnapshot(home, head.commit, opts.git)
  if (!read.ok) return read
  const issues = await patrolSnapshot(home, read.snapshot, opts)
  if (issues === null) return { ok: false, reason: 'unreadable' }
  return { ok: true, commit: head.commit, issues }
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
