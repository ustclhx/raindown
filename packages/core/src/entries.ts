import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, open, readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { raindownPaths } from './home.ts'
import {
  BOT_ARCHIVE_DIR,
  type BrainPath,
  classifyBrainPath,
  classifyEntryId,
  entryIdToPath,
  type FsNodeType,
  fsNodeAllowed,
  RESERVED_DIRS,
  RESERVED_FILES,
  TIER_DIRS,
} from './kb/paths.ts'
import {
  checkSkillFolderSize,
  type InternalHeader,
  type KbIssue,
  type NormHeader,
  RESEARCH_FILE_MAX_BYTES,
  type SkillHeader,
  validateKbFile,
} from './kb/schema.ts'
import { fail, ok, type Result } from './result.ts'

/**
 * 知识库的工作区枚举与读取（add-reviewed-knowledge 第 1B 节，design D1、D4、D7）。
 *
 * - 只认四级目录里的规范形式（`kb/paths.ts`），逐段 `lstat`、**不跟随符号链接**，嵌套仓库与其他对象不读；
 * - `research/` 从枚举第一步就跳过：这里不列、不读它下面的任何东西（外部调研有自己的入口，第 2 节）；
 * - 旧格式文件（四个级目录以外的 `.md`、级目录里路径不合规的文件）只记路径、不读内容；
 * - 可信三级按 `kb/schema.ts` 校验，合法的才是条目，不合法的只记问题（不回显字段值）。
 *
 * `journal/` 与根上的 `AGENTS.md`、`index.md`、`log.md` 是保留名，不是条目。
 */

export const BRAIN_JOURNAL_DIR = 'journal'
export const BRAIN_RESERVED_FILES = RESERVED_FILES
export const BRAIN_RESERVED_DIRS = RESERVED_DIRS

/** 一条合法的可信条目（规范、内部知识、技能入口），工作区里的当前内容。 */
export type TrustedEntry = {
  id: string
  /** 相对 `brain/` 的文件路径。 */
  path: string
  /** 相对 raindown-home 的路径，例如 `brain/norms/x.md`。 */
  file: string
  body: string
  /** 整个文件的原文。 */
  text: string
  bytes: number
  /** 整个文件字节的 sha256。 */
  digest: string
  /** 条目所属的项目：空数组表示全局。 */
  workspaces: string[]
} & (
  | { tier: 'norm'; header: NormHeader }
  | { tier: 'internal'; header: InternalHeader }
  | { tier: 'skill'; header: SkillHeader }
)

/** 一个可信级路径上的文件，但格式不合法（不是条目）。 */
export interface InvalidEntry {
  id: string
  path: string
  issues: KbIssue[]
}

/** 枚举时见到的一个旧格式文件（不读内容）。`type` 是它的真实类型。 */
export interface LegacyFile {
  path: string
  type: FsNodeType
}

/** 技能里的一个附件（不读内容；同一文件夹有 `SKILL.md` 的才列）。 */
export interface SkillAttachment {
  id: string
  root: string
  path: string
  type: FsNodeType
  executable: boolean
}

export interface BrainScan {
  /** 合法的可信条目，按标识排序。 */
  entries: TrustedEntry[]
  /** 可信级路径上格式不合法的文件。 */
  invalid: InvalidEntry[]
  /** 旧格式文件（含符号链接、嵌套仓库、名字不合规的文件），按路径排序。 */
  legacy: LegacyFile[]
  /** 技能附件。 */
  attachments: SkillAttachment[]
  /** 技能入口与附件的可执行位（巡检快照要带上）。 */
  executable: ReadonlySet<string>
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

const TRUSTED_DIRS = new Set<string>([TIER_DIRS.norm, TIER_DIRS.internal, TIER_DIRS.skill])

/** 一个目录项的真实类型（不跟随符号链接）。 */
function direntType(d: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }) {
  if (d.isSymbolicLink()) return 'symlink' as const
  if (d.isFile()) return 'file' as const
  if (d.isDirectory()) return 'directory' as const
  return 'other' as const
}

async function lstatType(abs: string): Promise<FsNodeType | null> {
  try {
    const s = await lstat(abs)
    if (s.isSymbolicLink()) return 'symlink'
    if (s.isFile()) return 'file'
    if (s.isDirectory()) return 'directory'
    return 'other'
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return null
    throw err
  }
}

/** 读到一半文件没了就是 null；别的错误照常抛出。 */
async function unlessGone<T>(reading: Promise<T>): Promise<T | null> {
  try {
    return await reading
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** 目录里有 `.git`（嵌套仓库）。 */
const hasGitMarker = async (dir: string): Promise<boolean> =>
  (await lstatType(join(dir, '.git'))) !== null

/** 条目所属的项目（空数组表示全局）。 */
export function entryWorkspaces(
  e:
    | { tier: 'norm'; header: NormHeader }
    | { tier: 'internal'; header: InternalHeader }
    | {
        tier: 'skill'
        header: SkillHeader
      },
): string[] {
  const ws =
    e.tier === 'skill'
      ? e.header.metadata?.workspace
      : (e.header as { workspace?: string }).workspace
  return typeof ws === 'string' ? [ws] : []
}

/** 校验一个可信级文件，合法时给出条目。`bytes` 是原始字节。 */
export function trustedEntryOf(
  path: string,
  bytes: Uint8Array,
): { ok: true; entry: TrustedEntry } | { ok: false; issues: KbIssue[]; invalidPath: boolean } {
  const checked = validateKbFile(path, bytes)
  if (!checked.ok) {
    const details = checked.error.details as { issues?: KbIssue[] } | undefined
    return {
      ok: false,
      invalidPath: checked.error.code === 'invalid_path',
      issues: details?.issues ?? [
        { field: '', code: 'invalid_file', message: checked.error.message },
      ],
    }
  }
  const f = checked.data
  if (f.tier !== 'norm' && f.tier !== 'internal' && f.tier !== 'skill') {
    return { ok: false, invalidPath: true, issues: [] }
  }
  const text = new TextDecoder().decode(bytes)
  const base = {
    id: f.id,
    path,
    file: `brain/${path}`,
    body: f.body,
    text,
    bytes: f.bytes,
    digest: sha256(bytes),
  }
  const entry = { ...base, tier: f.tier, header: f.header } as TrustedEntry
  entry.workspaces = entryWorkspaces(entry)
  return { ok: true, entry }
}

/**
 * 枚举 `brain/` 工作区（见文件头）。`brain/` 不存在时返回 `not_initialized`。
 * 只读规范、内部知识、技能入口的内容；技能附件、旧格式文件只记路径。
 */
export async function scanBrain(brainDir: string): Promise<Result<BrainScan>> {
  if ((await lstatType(brainDir)) !== 'directory') {
    return fail('failure', 'not_initialized', `未找到 ${brainDir}，请先运行 raindown init`)
  }
  const legacy: LegacyFile[] = []
  /** 可信级目录里的文件：路径与真实类型。 */
  const tierFiles: { path: string; type: FsNodeType; executable: boolean }[] = []

  async function walk(abs: string, rel: string, inTier: boolean): Promise<void> {
    // 扫描途中被删掉的目录、文件当作不存在；`brain/` 自己没了照常报错。
    const listed = readdir(abs, { withFileTypes: true })
    const items = (rel === '' ? await listed : ((await unlessGone(listed)) ?? [])).sort((a, b) =>
      cmp(a.name, b.name),
    )
    for (const item of items) {
      const name = item.name
      const path = rel === '' ? name : `${rel}/${name}`
      const type = direntType(item)
      if (rel === '') {
        // 根上：隐藏文件（.git、.gitleaks.toml）是仓库设施；保留名与 research/ 不进枚举。
        if (name.startsWith('.')) continue
        if (name === TIER_DIRS.research) continue
        // bot 的存档不是知识（add-bot-archive D1）：整棵子树都不进，也不算旧格式文件。
        if (name === BOT_ARCHIVE_DIR) continue
        if ((RESERVED_DIRS as readonly string[]).includes(name) && type === 'directory') continue
        if ((RESERVED_FILES as readonly string[]).includes(name) && type === 'file') continue
      } else if (!inTier && name.startsWith('.')) {
        continue
      }
      const tier = rel === '' ? TRUSTED_DIRS.has(name) : inTier
      if (type === 'directory') {
        if (await hasGitMarker(join(abs, name))) {
          if (tier) legacy.push({ path, type: 'other' })
          continue
        }
        await walk(join(abs, name), path, tier)
        continue
      }
      if (tier) {
        let executable = false
        if (type === 'file') {
          const stat = await unlessGone(lstat(join(abs, name)))
          if (stat === null) continue
          executable = (stat.mode & 0o111) !== 0
        }
        tierFiles.push({ path, type, executable })
      } else if (name.endsWith('.md')) {
        legacy.push({ path, type })
      }
    }
  }
  await walk(brainDir, '', false)

  const entries: TrustedEntry[] = []
  const invalid: InvalidEntry[] = []
  const executable = new Set<string>()
  const gone = new Set<string>()
  const attachmentsRaw: SkillAttachment[] = []
  const classified = tierFiles.map((f) => ({ f, p: classifyBrainPath(f.path) as BrainPath }))
  /** 每个技能文件夹的文件数（含名字不合规的附件）。 */
  const skillCounts = new Map<string, number>()
  for (const { f } of classified) {
    if (!f.path.startsWith(`${TIER_DIRS.skill}/`)) continue
    const root = f.path.split('/', 2).join('/')
    skillCounts.set(root, (skillCounts.get(root) ?? 0) + 1)
  }
  for (const { f, p } of classified) {
    if (f.executable) executable.add(f.path)
    const typeOk = fsNodeAllowed(f.type)
    if (
      !typeOk ||
      p.kind === 'legacy' ||
      p.kind === 'reserved' ||
      p.kind === 'research' ||
      p.kind === 'bot_archive'
    ) {
      legacy.push({ path: f.path, type: f.type })
      continue
    }
    if (p.kind === 'skill_file') {
      attachmentsRaw.push({
        id: p.id,
        root: p.root,
        path: f.path,
        type: f.type,
        executable: f.executable,
      })
      continue
    }
    const bytes = await unlessGone(readFile(join(brainDir, f.path)))
    if (bytes === null) {
      gone.add(p.id)
      continue
    }
    const r = trustedEntryOf(f.path, new Uint8Array(bytes))
    if (!r.ok) {
      invalid.push({ id: p.id, path: f.path, issues: r.issues })
      continue
    }
    if (r.entry.tier === 'skill') {
      const size = checkSkillFolderSize(skillCounts.get(r.entry.id) ?? 0)
      if (!size.ok) {
        const details = size.error.details as { issues?: KbIssue[] } | undefined
        invalid.push({ id: p.id, path: f.path, issues: details?.issues ?? [] })
        continue
      }
    }
    entries.push(r.entry)
  }
  // 附件只有在同一文件夹有 SKILL.md 时才算技能里的文件（入口不合法时它也不可读）；否则按旧格式文件计（与巡检一致）。
  const rootFiles = new Set(
    classified.flatMap(({ f, p }) =>
      p.kind === 'skill' && f.type === 'file' && !gone.has(p.id) ? [p.id] : [],
    ),
  )
  const attachments: SkillAttachment[] = []
  for (const a of attachmentsRaw) {
    if (rootFiles.has(a.root)) attachments.push(a)
    else legacy.push({ path: a.path, type: a.type })
  }
  entries.sort((a, b) => cmp(a.id, b.id))
  invalid.sort((a, b) => cmp(a.id, b.id))
  legacy.sort((a, b) => cmp(a.path, b.path))
  return ok({ entries, invalid, legacy, attachments, executable })
}

/** 按 home 枚举：`scanBrain(<home>/brain)`。 */
export const scanHomeBrain = (home: string): Promise<Result<BrainScan>> =>
  scanBrain(raindownPaths(home).brain)

/**
 * 逐段核对一个文件路径的真实类型（D1）：每一级目录都是真目录（不是符号链接、不是嵌套仓库），
 * 文件本身是普通文件。不满足返回 false。
 */
export async function pathReadable(brainDir: string, path: string): Promise<boolean> {
  const segs = path.split('/')
  const { kind } = classifyBrainPath(path)
  if (kind === 'legacy' || kind === 'bot_archive' || (await lstatType(brainDir)) !== 'directory')
    return false
  let abs = brainDir
  for (let i = 0; i < segs.length; i++) {
    // 文件系统可能忽略大小写；直接读取必须与目录枚举承认完全相同的名字。
    if (!(await readdir(abs)).includes(segs[i] as string)) return false
    abs = join(abs, segs[i] as string)
    const type = await lstatType(abs)
    const last = i === segs.length - 1
    if (type === null) return false
    if (last) return type === 'file'
    if (type !== 'directory' || (await hasGitMarker(abs))) return false
  }
  return false
}

/** 一个可读的知识文件：条目，或技能附件（只有正文）。 */
export type ReadableEntry =
  | { kind: 'entry'; entry: TrustedEntry }
  | {
      kind: 'attachment'
      id: string
      root: string
      path: string
      text: string
      bytes: number
      digest: string
      workspaces: string[]
    }

/**
 * 按标识读一条可信条目或技能附件（`kb_get` 用）。外部调研、旧格式、保留名、符号链接、格式不合法、
 * 没有合法技能根的附件一律 `not_found`，与不存在相同；外部调研的标识不碰磁盘。
 */
export async function readTrustedEntry(
  brainDir: string,
  id: string,
): Promise<Result<ReadableEntry>> {
  const notFound = fail('failure', 'not_found', '知识库里没有这个条目')
  const p = classifyEntryId(id)
  if (p === null || p.kind === 'research') return notFound
  const path = entryIdToPath(id) as string
  const readEntry = async (entryPath: string): Promise<TrustedEntry | null> => {
    if (!(await pathReadable(brainDir, entryPath))) return null
    if (
      entryPath.endsWith('/SKILL.md') &&
      !checkSkillFolderSize(await countSkillFiles(join(brainDir, dirname(entryPath)))).ok
    )
      return null
    const bytes = new Uint8Array(await readFile(join(brainDir, entryPath)))
    const r = trustedEntryOf(entryPath, bytes)
    return r.ok ? r.entry : null
  }
  if (p.kind === 'skill_file') {
    const root = await readEntry(entryIdToPath(p.root) as string)
    if (root === null || !(await pathReadable(brainDir, path))) return notFound
    const bytes = new Uint8Array(await readFile(join(brainDir, path)))
    const checked = validateKbFile(path, bytes)
    if (!checked.ok || checked.data.tier !== 'skill_file') return notFound
    return ok({
      kind: 'attachment',
      id: p.id,
      root: p.root,
      path,
      text: checked.data.text,
      bytes: checked.data.bytes,
      digest: sha256(bytes),
      workspaces: root.workspaces,
    })
  }
  const entry = await readEntry(path)
  return entry === null ? notFound : ok({ kind: 'entry', entry })
}

const RESEARCH_HEAD_END = '\n---'
/** 外部调研文件的头部：从开头到结束行，最多到文件上限。出处可以很长，到期日不一定在前几千字节里。 */
export function researchHead(bytes: Buffer): Buffer {
  const file = bytes.subarray(0, RESEARCH_FILE_MAX_BYTES)
  const end = file.indexOf(RESEARCH_HEAD_END)
  return end < 0 ? file : file.subarray(0, end + RESEARCH_HEAD_END.length)
}

/** 从外部调研文件的字节里只取头部的 `expires_on`（工作区与提交快照共用）；其余内容不看。 */
export function researchExpiresOnHead(bytes: Buffer): string | null {
  const head = researchHead(bytes).toString('utf8')
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(head)
  if (!m) return null
  const line = /^expires_on:[ \t]*['"]?(\d{4}-\d{2}-\d{2})['"]?[ \t]*$/m.exec(m[1] ?? '')
  return line ? (line[1] as string) : null
}

/**
 * 外部调研的到期日（只给巡检）：只读文件开头的头部里 `expires_on` 一行，不读正文，不解析其余字段。
 * 读不出来给 null。
 */
export async function researchExpiresOn(abs: string): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined
  try {
    fh = await open(abs, 'r')
    const buf = Buffer.alloc(RESEARCH_FILE_MAX_BYTES)
    let end = 0
    while (end < buf.length) {
      const { bytesRead } = await fh.read(buf, end, Math.min(4096, buf.length - end), end)
      if (!bytesRead) break
      end += bytesRead
      if (buf.subarray(0, end).includes(RESEARCH_HEAD_END)) break
    }
    return researchExpiresOnHead(buf.subarray(0, end))
  } catch {
    return null
  } finally {
    await fh?.close()
  }
}

/**
 * 外部调研文件清单（巡检默认列全，检索与写入只列指定项目）：`research/<项目>/<文件>` 的路径与真实类型，不读内容。
 * 默认读取路径不调用它。
 */
export async function listResearchFiles(
  brainDir: string,
  scope?: readonly string[] | null,
): Promise<LegacyFile[]> {
  const out: LegacyFile[] = []
  const root = join(brainDir, TIER_DIRS.research)
  if (
    (await lstatType(root)) !== 'directory' ||
    (await hasGitMarker(root)) ||
    !(await readdir(brainDir)).includes(TIER_DIRS.research)
  )
    return out
  async function walk(abs: string, rel: string) {
    for (const item of (await unlessGone(readdir(abs, { withFileTypes: true }))) ?? []) {
      if (scope && rel === TIER_DIRS.research && !scope.includes(`ws/${item.name}`)) continue
      if (scope !== undefined && rel !== TIER_DIRS.research && item.isDirectory()) continue
      const path = `${rel}/${item.name}`
      const type = direntType(item)
      if (type === 'directory' && !(await hasGitMarker(join(abs, item.name)))) {
        await walk(join(abs, item.name), path)
      } else {
        out.push({ path, type: type === 'directory' ? 'other' : type })
      }
    }
  }
  await walk(root, TIER_DIRS.research)
  return out.sort((a, b) => cmp(a.path, b.path))
}

/** `state/proposals/` 里旧提案的个数（只数文件，不读）。 */
export async function countLegacyProposals(home: string): Promise<number> {
  const dir = join(raindownPaths(home).state, 'proposals')
  if (!existsSync(dir) || (await lstatType(dir)) !== 'directory') return 0
  try {
    return (await readdir(dir, { withFileTypes: true })).filter(
      (d) => d.isFile() && d.name.endsWith('.json'),
    ).length
  } catch {
    return 0
  }
}

export async function countSkillFiles(dir: string): Promise<number> {
  let n = 0
  try {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory()) {
        const sub = join(dir, item.name)
        if (!(await hasGitMarker(sub))) n += await countSkillFiles(sub)
      } else n++
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0
    throw err
  }
  return n
}
