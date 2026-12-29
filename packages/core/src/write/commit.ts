import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { countSkillFiles, pathReadable, scanBrain, trustedEntryOf } from '../entries.ts'
import { parseFrontmatter } from '../frontmatter.ts'
import { type GitOptions, git, gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { datasetProblems } from '../kb/dataset.ts'
import { headerWorkspace } from '../kb/diff.ts'
import { readFileAt, readHeadCommit } from '../kb/git-read.ts'
import { entryIdToPath, skillRootOf } from '../kb/paths.ts'
import {
  checkSkillFolderSize,
  type KbIssue,
  NORM_CHECK_TEXT,
  nextNormVersion,
  VERSION_BROKEN_TEXT,
  validateKbFile,
} from '../kb/schema.ts'
import { supersededProblem } from '../kb/superseded.ts'
import {
  measureSourceProblem,
  measureSourceReader,
  measureSourceWords,
} from '../outcomes/source-check.ts'
import { fail, ok, type Result } from '../result.ts'
import type { DataSource } from '../sources/schema.ts'
import { localDate } from '../validate.ts'
import {
  loadWorkspaces,
  missingWorkspaceText,
  unusableWorkspaceText,
  type Workspace,
} from '../workspaces.ts'
import { acquireWriteLock, type WriteLock } from './lock.ts'
import { OWNER_CHANGE } from './owner-change-capability.ts'
import {
  checkPolicy,
  checkRepoPath,
  classifyBrainPath,
  type FileChange,
  isValidActor,
  type WriteRepo,
} from './policy.ts'
import { formatLogLine, isLogOp, type LogOp, renderIndex } from './render.ts'
import { RESEARCH_WRITE } from './research-capability.ts'
import { type SecretFinding, scanForSecrets } from './secrets.ts'

/**
 * 统一写入路径（design D5–D8，knowledge-base "写入即提交"）。CLI 与 MCP 的所有写操作都经过
 * `commitWrite`：
 *
 *   加锁 → 策略检查 → 校验 → 密钥扫描 → 写文件 → 重新生成 index.md → 追加 log.md
 *   → git 提交（作者 `Raindown (<actor>)`）→ 释放锁
 *
 * 一次调用只写一个仓库、恰好产生一次提交。任一步失败都会把文件恢复到写入前的内容、
 * 撤销暂存，不留下半写入状态，也不产生提交。
 *
 * brain 写入会重新生成 index.md 并向 log.md 追加一行，三者在同一次提交里。
 * raw 写入（随手记）只在 raw 仓库产生一次提交，不触碰 brain：随手记的 spec 要求
 * "brain/ 没有任何变化"，raw 提交信息本身（`capture(<actor>): ...`）就是审计记录。
 */

export interface WriteChange {
  repo: WriteRepo
  /** 操作类型：决定 log 行与提交信息的前缀。 */
  op: LogOp
  /** 一句话简述，写入 log 行与提交信息（压成单行）。 */
  summary: string
  /** 本次的文件操作，路径相对仓库根（posix），不能重复。 */
  files: FileChange[]
}

export interface WriteContext {
  /** 操作者；`user` 是用户本人，其他值一律视为 AI（design D8）。 */
  actor: string
  /** 写入时间，决定 log 日期等；测试中注入。 */
  now?: Date
  /** 调用方已持有的写锁（见 `withWriteLock`）；给出时不再重复加锁。 */
  lock?: WriteLock
  /** 等待写锁的超时，默认 10 秒。 */
  lockTimeoutMs?: number
  /** gitleaks 可执行文件，默认 `gitleaks`。 */
  gitleaksBin?: string
  /** 传给 git 调用的选项（例如替换 git 可执行文件），测试用。 */
  git?: GitOptions
  /** 资源换项目能力，只由 `transferResource` 设置（见 owner-change-capability.ts）。 */
  [OWNER_CHANGE]?: true
  /** 外部调研写入能力，只由 `write/research.ts` 设置（见 research-capability.ts）。 */
  [RESEARCH_WRITE]?: true
}

export interface WriteReceipt {
  repo: WriteRepo
  op: LogOp
  actor: string
  /** 新提交的 sha。 */
  sha: string
  /** 本次提交涉及的文件（相对 raindown-home，posix），含 index.md / log.md。 */
  files: string[]
  /** 追加到 log.md 的行；raw 写入为 null。 */
  logLine: string | null
  /** index.md 是否因本次写入而改变。 */
  indexChanged: boolean
}

/** 内容哈希（sha256 十六进制），用于提案的 base_hash 冲突检测（design D4）。 */
export const hashContent = (content: string): string =>
  createHash('sha256').update(content, 'utf8').digest('hex')

const repoDir = (home: string, repo: WriteRepo): string => raindownPaths(home)[repo]

/** 仓库内某文件当前内容的哈希；文件不存在返回 null。 */
export async function currentHash(
  home: string,
  repo: WriteRepo,
  path: string,
): Promise<string | null> {
  const text = await readText(join(repoDir(home, repo), path))
  return text === null ? null : hashContent(text)
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

const countLines = (text: string): number => (text === '' ? 0 : text.split('\n').length - 1)
const withTrailingNewline = (s: string) => (s === '' || s.endsWith('\n') ? s : `${s}\n`)

/** 一个文件在本次写入后的完整内容，以及新写入部分在文件中的起始行。 */
interface Planned {
  change: FileChange
  abs: string
  before: string | null
  after: string | null
  /** 需要扫描的新文本；删除时为空。 */
  newText: string
  /** newText 在最终文件中的起始行（从 1 开始）。 */
  firstLine: number
}

function plan(change: FileChange, abs: string, before: string | null): Planned {
  switch (change.op) {
    case 'create':
    case 'replace':
      return { change, abs, before, after: change.content, newText: change.content, firstLine: 1 }
    case 'delete':
      return { change, abs, before, after: null, newText: '', firstLine: 1 }
    case 'append': {
      const base = before === null ? (change.header ?? '') : withTrailingNewline(before)
      const added = withTrailingNewline(change.content)
      const newText = before === null ? base + added : added
      return {
        change,
        abs,
        before,
        after: base + added,
        newText,
        firstLine: before === null ? 1 : countLines(base) + 1,
      }
    }
  }
}

/** 存在性与 base hash 检查。 */
function checkPreconditions(p: Planned): Result<never> | null {
  const { change, before } = p
  if (change.op === 'create' && before !== null) {
    return fail('failure', 'already_exists', `文件已存在，不能新建：${change.path}`)
  }
  if ((change.op === 'replace' || change.op === 'delete') && before === null) {
    return fail('failure', 'not_found', `文件不存在：${change.path}`)
  }
  if (
    (change.op === 'replace' || change.op === 'delete') &&
    change.baseHash !== undefined &&
    before !== null &&
    hashContent(before) !== change.baseHash
  ) {
    return fail(
      'failure',
      'base_conflict',
      `目标文件在此之后已被改动，不予写入，请基于当前内容重新生成：${change.path}`,
      { path: change.path, expected: change.baseHash, actual: hashContent(before) },
    )
  }
  return null
}

/** 可信条目的出错说明：逐项，只写哪一项、要什么，不回显值（D2）。 */
export interface EntryIssue {
  file: string
  field: string
  code: string
  message: string
}

const headerOf = (text: string | null): Record<string, unknown> | null => {
  if (text === null) return null
  const parsed = parseFrontmatter(text)
  return parsed.ok ? parsed.data.data : null
}

/** 头部里的项目：规范、内部知识取 `workspace`，技能取 `metadata.workspace`。 */
const workspaceOf = (path: string, header: Record<string, unknown> | null): unknown => {
  if (header === null) return undefined
  if (path.startsWith('skills/')) {
    const meta = header.metadata
    return meta !== null && typeof meta === 'object'
      ? (meta as Record<string, unknown>).workspace
      : undefined
  }
  return header.workspace
}

export interface EntryCheckContext {
  workspaces: ReadonlyMap<string, Workspace>
  /** 当前提交里同一文件的内容；没有提交或文件不在提交里为 null。 */
  head: (path: string) => Promise<string | null>
  /**
   * 当前提交里另一个条目的内容（取代关系的目标）；没有、不是文本等读不成条目的都是 null。
   * 不提供就不查：知识差异与本人直接写另由 `kbRefsProblem` 和 `sources` 引用一起核。
   */
  target?: (path: string) => Promise<string | null>
  exists: (path: string) => Promise<boolean>
  skillFileCount: (root: string) => Promise<number>
  ownerChange: boolean
  /** 退回以前的内容：旧规范没写怎么核也放行。 */
  restoring?: boolean
  /** 本人直接保存：原来的项目写了但不合格式（写坏了）时，改成对的不算换项目。 */
  fixWorkspace?: boolean
  /**
   * 读决策度量指向的数据源（不存在或读不出为 null）。只有本人写入与批准知识差异的路径提供；
   * 不提供就不查（角色提差异时不能从说明里打听数据源，add-decision-outcomes D1）。
   */
  measureSource?: (id: string) => Promise<DataSource | null>
  /** 项目用不了时的说明；只有本人的路径提供，能说清是没有这个项目还是它的设置文件写坏了。 */
  workspaceText?: (ref: string) => string
}

/**
 * 可信条目的写入校验（D2、D3）：按级的模式；项目必须已定义（资源不能归职能 workspace）；技能附件要有技能根、
 * 文件夹不超过 50 个文件；改已有条目时 `workspace` 不能变（只有 `resource_transfer` 能改资源的），
 * 改已有规范时 `version` 要比当前提交里的大。
 */
async function validateEntries(entries: Planned[], ctx: EntryCheckContext): Promise<EntryIssue[]> {
  const issues: EntryIssue[] = []
  const at = (path: string, field: string, code: string, message: string) =>
    issues.push({ file: `brain/${path}`, field, code, message })
  const planned = new Map(entries.map((p) => [p.change.path, p]))
  for (const p of entries) {
    const path = p.change.path
    const root = skillRootOf(path)
    if (root !== null) {
      const inRoot = entries.filter((q) => skillRootOf(q.change.path) === root)
      const created = inRoot.filter((q) => q.before === null && q.after !== null).length
      const removed = inRoot.filter((q) => q.before !== null && q.after === null).length
      const size = checkSkillFolderSize((await ctx.skillFileCount(root)) + created - removed)
      if (!size.ok && p.after !== null) at(path, '', 'invalid_file', size.error.message)
    }
    if (p.after === null) continue
    // 头部不对时也查，缺的一次列全。
    if (path.startsWith('internal/'))
      for (const d of datasetProblems(p.after)) at(path, d.field, 'dataset', d.message)
    const checked = validateKbFile(path, p.after)
    if (!checked.ok) {
      const list = (checked.error.details as { issues?: KbIssue[] } | undefined)?.issues
      if (list === undefined) at(path, '', checked.error.code, checked.error.message)
      else for (const i of list) at(path, i.field, i.code, i.message)
      continue
    }
    const file = checked.data
    if (file.tier === 'skill_file') {
      const rootPath = `${root}/SKILL.md`
      const rootPlanned = planned.get(rootPath)
      const rootThere = rootPlanned ? rootPlanned.after !== null : await ctx.exists(rootPath)
      if (!rootThere) {
        at(
          path,
          '',
          'invalid_file',
          '技能里的文件要和 SKILL.md 在同一个技能文件夹里，先写 SKILL.md',
        )
      }
      continue
    }
    if (file.tier === 'research') continue
    const header = file.header as Record<string, unknown>
    if (file.tier === 'norm' && ctx.restoring !== true) {
      if (file.header.enforced_by !== undefined)
        at(
          path,
          'enforced_by',
          'invalid_field',
          `enforced_by 不再使用，请删掉它，改写 check。${NORM_CHECK_TEXT}`,
        )
      else if (file.header.check === undefined)
        at(path, 'check', 'missing_field', `规范要写明怎么核。${NORM_CHECK_TEXT}`)
    }
    const ws = workspaceOf(path, header)
    if (typeof ws === 'string') {
      const defined = ctx.workspaces.get(ws)
      if (!defined)
        at(path, 'workspace', 'unknown_workspace', (ctx.workspaceText ?? missingWorkspaceText)(ws))
      else if (header.type === 'resource' && defined.kind === 'function') {
        at(path, 'workspace', 'function_owner', '职能项目不能拥有资源，请换一个项目')
      }
    }
    const readTarget = ctx.target
    const self = trustedEntryOf(path, new TextEncoder().encode(p.after))
    if (readTarget && self.ok) {
      const find = async (id: string) => {
        const file = entryIdToPath(id) as string
        const other = planned.get(file)
        const text = other ? other.after : await readTarget(file)
        const read = text === null ? null : trustedEntryOf(file, new TextEncoder().encode(text))
        return read?.ok ? read.entry : null
      }
      const problem = await supersededProblem(self.entry, find, { kind: 'user' })
      if (problem !== null) at(path, 'superseded_by', 'superseded_by', problem)
    }
    const measure = header.measure
    if (ctx.measureSource && measure !== null && typeof measure === 'object') {
      const id = (measure as { source?: unknown }).source
      if (typeof id === 'string') {
        const found = measureSourceProblem(
          typeof ws === 'string' ? ws : '',
          await ctx.measureSource(id),
        )
        if (found !== null) {
          at(path, 'measure.source', 'measure_source', measureSourceWords(id, found))
        }
      }
    }
    const headText = await ctx.head(path)
    const before = headerOf(headText)
    if (before === null) continue
    const transfer = ctx.ownerChange && file.tier === 'internal' && header.type === 'resource'
    const was = headerWorkspace(before, path.startsWith('skills/'))
    const same = was.kind === 'at' ? was.ref === ws : was.kind === 'none' && ws === undefined
    const fixing = ctx.fixWorkspace === true && was.kind === 'unreadable'
    if (!same && !transfer && !fixing) {
      at(
        path,
        'workspace',
        'workspace_changed',
        '已有条目不能换项目；要换就新建一条、删掉旧的（资源可以用 raindown resource transfer 转过去）',
      )
    }
    if (file.tier === 'norm' && headText !== p.after) {
      const next = nextNormVersion(before.version)
      if (next === null) at(path, 'version', 'version_broken', VERSION_BROKEN_TEXT)
      else if (file.header.version < next)
        at(path, 'version', 'version_not_increased', '规范改了内容要把 version 加 1')
    }
  }
  return issues
}

/**
 * 一处可信条目改动的校验（add-reviewed-knowledge D3、D5）：与统一写入同一套规则（按级的模式、项目已定义、
 * 技能附件要有技能根且文件夹不超过 50 个、已有条目不能改 `workspace`、改已有规范要加 version）。
 * `before` 是这次写之前的内容（新建为 null），`after` 是写后的内容（删除为 null）。知识差异的批准与本人直接写用它。
 */
export function trustedChangeIssues(
  path: string,
  before: string | null,
  after: string | null,
  ctx: EntryCheckContext,
): Promise<EntryIssue[]> {
  const change: FileChange =
    after === null
      ? { op: 'delete', path }
      : before === null
        ? { op: 'create', path, content: after }
        : { op: 'replace', path, content: after }
  return validateEntries([plan(change, path, before)], ctx)
}

/** 把多段新文本合在一次 gitleaks 调用里扫描，再把行号映射回各自的文件。 */
async function scanPieces(
  pieces: { file: string; text: string; firstLine: number }[],
  ctx: WriteContext,
  configPath: string,
): Promise<Result<{ file: string; line: number; ruleId: string }[]>> {
  const nonEmpty = pieces.filter((p) => p.text !== '')
  if (nonEmpty.length === 0) return ok([])
  const ranges: { piece: (typeof nonEmpty)[number]; start: number; lines: number }[] = []
  let combined = ''
  let line = 1
  for (const piece of nonEmpty) {
    const text = withTrailingNewline(piece.text)
    const lines = countLines(text)
    ranges.push({ piece, start: line, lines })
    combined += `${text}\n`
    line += lines + 1
  }
  const scanned = await scanForSecrets(combined, {
    configPath,
    ...(ctx.gitleaksBin === undefined ? {} : { gitleaksBin: ctx.gitleaksBin }),
  })
  if (!scanned.ok) return scanned
  return ok(
    scanned.data.findings.map((f: SecretFinding) => {
      const r = ranges.find((x) => f.line >= x.start && f.line < x.start + x.lines) ?? ranges[0]
      if (!r) return { file: '?', line: f.line, ruleId: f.ruleId }
      return { file: r.piece.file, line: r.piece.firstLine + (f.line - r.start), ruleId: f.ruleId }
    }),
  )
}

/** 写文件时记录的回滚信息。 */
class Rollback {
  private readonly originals = new Map<string, string | null>()
  private readonly createdDirs: string[] = []

  async ensureDir(dir: string): Promise<void> {
    const missing: string[] = []
    let d = dir
    while (!existsSync(d)) {
      missing.push(d)
      const parent = dirname(d)
      if (parent === d) break
      d = parent
    }
    if (missing.length === 0) return
    await mkdir(dir, { recursive: true })
    this.createdDirs.push(...missing)
  }

  /**
   * 原子写入（临时文件 + rename）。首次触碰某文件时记录其原始内容。已有文件保留原来的权限位，
   * 新文件一律 0644（技能里的脚本不会因写入变成可执行，也不会因改写失去原有的权限位，D9）。
   */
  async write(abs: string, before: string | null, content: string | null): Promise<void> {
    if (!this.originals.has(abs)) this.originals.set(abs, before)
    if (content === null) {
      await unlink(abs)
      return
    }
    await this.ensureDir(dirname(abs))
    const mode = before === null ? 0o644 : (await lstat(abs)).mode & 0o7777
    const tmp = `${abs}.raindown-${process.pid}-${Date.now()}.tmp`
    await writeFile(tmp, content, { mode, flag: 'wx' })
    await chmod(tmp, mode)
    await rename(tmp, abs)
  }

  async restore(): Promise<void> {
    for (const [abs, before] of [...this.originals].reverse()) {
      try {
        if (before === null) await unlink(abs).catch(() => {})
        else await writeFile(abs, before)
      } catch {}
    }
    // 从最深的目录开始，只删除本次新建且已为空的目录。
    for (const dir of [...this.createdDirs].sort((a, b) => b.length - a.length)) {
      await rmdir(dir).catch(() => {})
    }
  }
}

function describeFindings(findings: { file: string; line: number; ruleId: string }[]): string {
  return findings.map((f) => `${f.file} 第 ${f.line} 行（${f.ruleId}）`).join('；')
}

export function describeEntryIssues(issues: readonly EntryIssue[]): string {
  const shown = issues.slice(0, 5).map((i) => `${i.file}：${i.message}`)
  const more = issues.length > 5 ? `；另有 ${issues.length - 5} 项` : ''
  return `${shown.join('；')}${more}`
}

/** 目标仓库是否已由 `raindown init` 初始化；未初始化返回 `not_initialized`。 */
export function checkRepoReady(home: string, repo: WriteRepo): Result<never> | null {
  const dir = repoDir(home, repo)
  if (existsSync(join(dir, '.git'))) return null
  return fail('failure', 'not_initialized', `未找到 ${dir} 仓库，请先运行 raindown init`)
}

/** 统一写入：见文件头说明。成功返回提交回执。 */
export async function commitWrite(
  home: string,
  change: WriteChange,
  ctx: WriteContext,
): Promise<Result<WriteReceipt>> {
  if (!isValidActor(ctx.actor)) {
    return fail('usage', 'invalid_actor', `操作者标识不合法：${JSON.stringify(ctx.actor)}`)
  }
  if (change.repo !== 'brain' && change.repo !== 'raw') {
    return fail('usage', 'invalid_change', `不支持写入仓库：${String(change.repo)}`)
  }
  if (!isLogOp(change.op)) {
    return fail('usage', 'invalid_change', `未知操作类型：${String(change.op)}`)
  }
  // brain 允许只追加审计日志（例如拒绝提案），raw 仍必须包含文件操作。
  if (change.files.length === 0 && change.repo !== 'brain') {
    return fail('usage', 'invalid_change', '没有任何文件操作')
  }
  const seen = new Set<string>()
  for (const f of change.files) {
    if (seen.has(f.path)) return fail('usage', 'invalid_change', `同一文件出现多次：${f.path}`)
    seen.add(f.path)
  }
  const notReady = checkRepoReady(home, change.repo)
  if (notReady) return notReady

  let ownLock: WriteLock | undefined
  if (!ctx.lock) {
    const acquired = await acquireWriteLock(
      home,
      ctx.lockTimeoutMs === undefined ? {} : { timeoutMs: ctx.lockTimeoutMs },
    )
    if (!acquired.ok) return acquired
    ownLock = acquired.data
  }
  try {
    return await commitLocked(home, change, ctx)
  } catch (err) {
    return fail('failure', 'write_failed', `写入失败：${(err as Error).message}`)
  } finally {
    await ownLock?.release()
  }
}

/**
 * 写入目标在磁盘上是不是规范形式（add-reviewed-knowledge D2"只认规范形式"）：已存在的每一段名字逐字存在于
 * 父目录（大小写不敏感的文件系统上不借道大小写变体），中间段是普通目录且不是嵌套仓库，最后一段是普通文件；
 * 不存在的段之后由写入新建。不跟随符号链接。
 */
export async function canonicalOnDisk(dir: string, path: string): Promise<boolean> {
  if (!(await lstat(dir)).isDirectory()) return false
  const segs = path.split('/')
  let abs = dir
  for (let i = 0; i < segs.length; i++) {
    const name = segs[i] as string
    let names: string[]
    try {
      names = await readdir(abs)
    } catch {
      return false
    }
    if (!names.includes(name)) {
      // 不存在，或者只有大小写不同的同名项。
      return !names.some((n) => n.toLowerCase() === name.toLowerCase())
    }
    abs = join(abs, name)
    const st = await lstat(abs)
    if (i === segs.length - 1) return st.isFile()
    if (!st.isDirectory()) return false
    if ((await readdir(abs)).some((n) => n.toLowerCase() === '.git')) return false
  }
  return true
}

async function commitLocked(
  home: string,
  change: WriteChange,
  ctx: WriteContext,
): Promise<Result<WriteReceipt>> {
  const paths = raindownPaths(home)
  const dir = paths[change.repo]
  const brain = change.repo === 'brain'
  const now = ctx.now ?? new Date()
  const rel = (p: string) => `${change.repo}/${p}`

  const generated = ['log.md', 'index.md']
  if (
    brain &&
    !(await Promise.all(generated.map((path) => canonicalOnDisk(dir, path)))).every(Boolean)
  )
    return fail('usage', 'invalid_path', '请检查知识库的日志和索引是否为普通文件')
  // 1. 策略检查（AI 写入边界、只追加规则）。
  const planned: Planned[] = []
  for (const f of change.files) {
    const abs = join(dir, f.path)
    // 路径不合法时不能去读文件（可能越界），先单独判断。
    const pathBad = checkRepoPath(f.path)
    if (pathBad) return pathBad
    const denied = checkPolicy(change.repo, f, ctx.actor, {
      researchWrite: ctx[RESEARCH_WRITE] === true,
    })
    if (denied) return denied
    if (brain && !(await canonicalOnDisk(dir, f.path))) {
      return fail(
        'usage',
        'invalid_path',
        '这个路径在磁盘上经过符号链接、嵌套仓库、大小写不同的同名目录，或不是普通文件，不能写入',
      )
    }
    const before = await readText(abs)
    planned.push(plan(f, abs, before))
  }

  // 2. 校验：存在性、base hash、条目格式。
  for (const p of planned) {
    const bad = checkPreconditions(p)
    if (bad) return bad
  }
  if (brain) {
    const entries = planned.filter((p) => {
      const k = classifyBrainPath(p.change.path)
      return !('ok' in k) && k.kind === 'entry'
    })
    if (entries.length > 0) {
      const ws = await loadWorkspaces(home)
      if (!ws.ok) return ws
      const gitRead = {
        ...(ctx.git?.bin ? { bin: ctx.git.bin } : {}),
        ...(ctx.git?.env ? { env: ctx.git.env } : {}),
      }
      const commit = await readHeadCommit(dir, gitRead)
      if (!commit.ok) return commit
      const head = commit.data
      const workspaces = new Map(ws.data.workspaces.map((w) => [w.ref, w]))
      const readHead = async (path: string) =>
        head === null
          ? fail('failure', 'not_found', '还没有提交')
          : readFileAt(dir, { commit: head }, path, gitRead)
      const issues = await validateEntries(entries, {
        workspaces,
        measureSource: measureSourceReader(home, workspaces),
        workspaceText: (ref) => unusableWorkspaceText(home, [ref]),
        ownerChange: ctx[OWNER_CHANGE] === true,
        head: async (path) => {
          const r = await readHead(path)
          if (!r.ok && r.error.code !== 'not_found')
            throw new RaindownWriteError(r.error.code, r.error.message)
          return r.ok ? r.data.text : null
        },
        target: async (path) => {
          const r = await readHead(path)
          if (!r.ok && r.error.code === 'git_failed')
            throw new RaindownWriteError(r.error.code, r.error.message)
          return r.ok ? r.data.text : null
        },
        exists: (path) => pathReadable(dir, path),
        skillFileCount: (root) => countSkillFiles(join(dir, root)),
      })
      if (issues.length > 0) {
        return fail(
          'failure',
          'validation_failed',
          `条目校验未通过：${describeEntryIssues(issues)}`,
          {
            issues,
          },
        )
      }
    }
  }

  // 3. 密钥扫描：只扫描本次新写入的文本（含 log 行），已有内容不重复扫描。
  const logPath = paths.brainLog
  const logBefore = brain ? ((await readText(logPath)) ?? '') : ''
  const logLine = brain ? formatLogLine(localDate(now), change.op, ctx.actor, change.summary) : null
  const pieces = planned.map((p) => ({
    file: rel(p.change.path),
    text: p.newText,
    firstLine: p.firstLine,
  }))
  // 同时扫描相邻字段拼合的文字，避免 YAML 的字段名和换行隔断同一段密钥。
  if (ctx[RESEARCH_WRITE] && change.op === 'research') {
    for (const p of planned) {
      const doc = parseFrontmatter(p.newText)
      if (doc.ok) {
        const { title, summary, sources } = doc.data.data
        const fields = [title, summary, doc.data.body, ...(sources as string[])].map((v) =>
          String(v).trim(),
        )
        const text =
          fields
            .slice(1)
            .map((v, i) => fields[i] + v)
            .join('\n') +
          '\n' +
          fields.join('')
        pieces.push({ file: rel(p.change.path), text, firstLine: 1 })
      }
    }
  }
  if (logLine !== null) {
    pieces.push({
      file: 'brain/log.md',
      text: logLine,
      firstLine: countLines(withTrailingNewline(logBefore)) + 1,
    })
  }
  const scan = await scanPieces(pieces, ctx, join(dir, '.gitleaks.toml'))
  if (!scan.ok) return scan
  if (scan.data.length > 0) {
    return fail(
      'failure',
      'secret_detected',
      `检测到疑似密钥，写入已拒绝：${describeFindings(scan.data)}。请改用 secret://<路径> 引用；确属误报可把规则加入该仓库 .gitleaks.toml 的允许列表`,
      { findings: scan.data },
    )
  }

  // 扫描与读取提交会等待外部进程，落盘前再核对目录与工作区基线。
  if (brain) {
    for (const path of [...generated, ...planned.map((p) => p.change.path)]) {
      if (!(await canonicalOnDisk(dir, path)))
        return fail('usage', 'invalid_path', '知识库路径已变化，请检查后重试')
    }
    for (const p of planned) {
      if ((await readText(p.abs)) !== p.before)
        return fail('failure', 'base_conflict', '扫描期间文件已变化，请重新读取后再写')
    }
  }
  // 4–7. 写文件 → index → log → 提交；任何失败都回滚。
  const rollback = new Rollback()
  const committed: string[] = planned.map((p) => p.change.path)
  let indexChanged = false
  try {
    for (const p of planned) await rollback.write(p.abs, p.before, p.after)

    if (brain) {
      const read = await scanBrain(dir)
      if (!read.ok) throw new RaindownWriteError(read.error.code, read.error.message)
      const indexBefore = await readText(paths.brainIndex)
      const index = renderIndex(read.data.entries)
      if (index !== indexBefore) {
        await rollback.write(paths.brainIndex, indexBefore, index)
        committed.push('index.md')
        indexChanged = true
      }
      await rollback.write(logPath, logBefore, `${withTrailingNewline(logBefore)}${logLine}\n`)
      committed.push('log.md')
    }

    const summary = change.summary.replace(/\s+/g, ' ').trim()
    const c = await gitCommit(dir, {
      ...(ctx.git ?? {}),
      message: `${change.op}(${ctx.actor}): ${summary || change.op}`,
      author: raindownAuthor(ctx.actor),
      paths: committed,
    })
    if (!c.ok) throw new RaindownWriteError(c.error.code, c.error.message)
    return ok({
      repo: change.repo,
      op: change.op,
      actor: ctx.actor,
      sha: c.data.sha,
      files: committed.map(rel),
      logLine,
      indexChanged,
    })
  } catch (err) {
    await rollback.restore()
    // gitCommit 会先 git add；恢复内容后把这些路径的暂存区也恢复到 HEAD。
    await git(dir, ['reset', '-q', '--', ...committed], ctx.git ?? {})
    if (err instanceof RaindownWriteError) return fail('failure', err.code, err.message)
    throw err
  }
}

class RaindownWriteError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
