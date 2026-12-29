import { randomBytes } from 'node:crypto'
import { fail, ok, type Result } from '../result.ts'
import { WORKSPACE_ID_RE } from '../schema/common.ts'

/** 做法块的信息串，和一步的必读页最多几页（做法页自己不算）。放在这里，核做法、固定知识和写字段说明的几处才不会互相引用。 */
export const PLAYBOOK_FENCE = 'yaml raindown-run'
export const PLAYBOOK_READS_MAX = 5

/**
 * 知识库的路径（add-reviewed-knowledge design D1）：级只由 `brain/` 下的第一层目录决定，只认规范形式。
 *
 * 这里是安全边界：判定函数对任意字符串都不抛错；拿不准的一律判为不是条目（`legacy`），不读也不写。
 * 规范形式全部是 ASCII，所以大小写变体、Unicode 兼容字符变体（全角、连字等）都过不了逐段核对。
 * 真实类型（符号链接、嵌套仓库、其他对象）要看文件系统或 git 树，见 `fsNodeAllowed`、`treeEntryAllowed`。
 */

/** 四级（D1）。原件层 `raw/` 不在 `brain/` 里，不是级。 */
export const KB_TIERS = ['norm', 'internal', 'skill', 'research'] as const
export type KbTier = (typeof KB_TIERS)[number]
/** 可信三级：只有本人能直接写（D3）。 */
export const TRUSTED_TIERS = ['norm', 'internal', 'skill'] as const
export type TrustedTier = (typeof TRUSTED_TIERS)[number]

/** 每一级所在的第一层目录。 */
export const TIER_DIRS = {
  norm: 'norms',
  internal: 'internal',
  skill: 'skills',
  research: 'research',
} as const satisfies Record<KbTier, string>

/** `brain/` 根上的保留文件与保留目录（不是条目）；它们的大小写变体也不是条目。 */
export const RESERVED_FILES = ['AGENTS.md', 'index.md', 'log.md'] as const
export const RESERVED_DIRS = ['journal'] as const
/**
 * bot 的存档所在的第一层目录（add-bot-archive D1）。它不是知识：读知识的每一处都与不存在相同，写知识的入口拒绝。
 * 只有 `bot-archive/` 与 `write/bot-archive.ts` 读写它；大小写变体照旧是旧格式。
 */
export const BOT_ARCHIVE_DIR = 'bots'
/** 这个路径是不是存档目录本身或它下面的东西（枚举目录和提交树时在入口剪掉整棵子树用）。 */
export const inBotArchive = (path: string): boolean =>
  path === BOT_ARCHIVE_DIR || path.startsWith(`${BOT_ARCHIVE_DIR}/`)

/** 条目标识（与技能里文件的标识）最长多少字符，与建议的 `target` 上限一致（D1）。 */
export const KB_ID_MAX = 200

/** `<名>`、`internal/` 下的子目录名：小写字母、数字、连字符，以字母或数字开头，1–64 字符（D1）。 */
export const KB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * 技能文件夹名（也是 `SKILL.md` 的 `name`）：在 `KB_NAME_RE` 之上再按技能通行格式的公开说明
 * （agentskills.io/specification 的 name 一节）不以连字符结尾、不含连续连字符。
 */
export const SKILL_NAME_RE = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * 技能文件夹里其他文件（附件）的每一段：小写字母、数字、点、连字符、下划线，首尾不能是点（D1）；
 * 扩展名随意并原样保留（`run.sh`、`readme.md`）。
 */
export const SKILL_FILE_SEGMENT_RE = /^[a-z0-9_-](?:[a-z0-9._-]*[a-z0-9_-])?$/

/** 技能的入口文件名：技能文件夹里唯一允许大写的文件名。 */
export const SKILL_ENTRY = 'SKILL.md'

/** 外部调研的文件名：`r-<12 位小写十六进制>`。 */
export const RESEARCH_ID_RE = /^r-[0-9a-f]{12}$/

/** `research/<项目>/` 里的 `<项目>`：项目标识去掉 `ws/`，`global` 表示全局。 */
const researchProjectOk = (p: string): boolean => KB_NAME_RE.test(p) && WORKSPACE_ID_RE.test(p)

/** 一个路径在知识库里是什么（相对 `brain/`）。 */
export type BrainPath =
  | { kind: 'norm'; id: string; name: string }
  | { kind: 'internal'; id: string }
  | { kind: 'skill'; id: string; skill: string }
  | { kind: 'skill_file'; id: string; skill: string; root: string }
  | { kind: 'research'; id: string; workspace: string; rid: string }
  | { kind: 'reserved'; name: string }
  /** bot 的存档，不是知识：调用方一律当它不存在。 */
  | { kind: 'bot_archive' }
  | { kind: 'legacy' }

const LEGACY: BrainPath = { kind: 'legacy' }

/**
 * 整条路径的通用要求：非空、相对、`/` 分隔、没有空段（重复斜杠、首尾斜杠）、没有 `.`/`..`、
 * 只有可打印 ASCII（排除反斜杠与控制字符）。不满足的返回 null。
 */
function segmentsOf(path: unknown): string[] | null {
  if (typeof path !== 'string' || path.length === 0 || path.length > KB_ID_MAX + 16) return null
  if (!/^[\x21-\x7e]+$/.test(path) || path.includes('\\')) return null
  const segs = path.split('/')
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return null
  return segs
}

/** `<名>.md` 里的 `<名>`；不是规范形式时为 null。 */
const mdName = (file: string): string | null => {
  if (!file.endsWith('.md')) return null
  const name = file.slice(0, -3)
  return KB_NAME_RE.test(name) ? name : null
}

/**
 * 判定 `brain/` 下一个文件路径（相对、含扩展名）属于哪一级（D1）。对任意输入不抛错。
 *
 * - `norms/<名>.md` → `norm`；`internal/<名>.md`、`internal/<子目录>/<名>.md` → `internal`；
 * - `skills/<名>/SKILL.md` → `skill`；`skills/<名>/<段>/…` → `skill_file`（技能根要另外核对存在）；
 * - `research/<项目>/r-<12 位十六进制>.md` → `research`；
 * - 根上的 `AGENTS.md`、`index.md`、`log.md` 与 `journal/` 下的文件 → `reserved`；
 * - `bots/` 下的一切（含中文、空格、长名）→ `bot_archive`；
 * - 其余一切（大小写变体、非 `.md`、多一层目录、点开头的附件、超长、非 ASCII……）→ `legacy`。
 */
export function classifyBrainPath(path: unknown): BrainPath {
  // 先按精确的前缀判：存档里的名字不受下面"只有 ASCII、不超长"的限制。
  if (typeof path === 'string' && path.startsWith(`${BOT_ARCHIVE_DIR}/`)) {
    return path.split('/').some((s) => s === '' || s === '.' || s === '..')
      ? LEGACY
      : { kind: 'bot_archive' }
  }
  const segs = segmentsOf(path)
  if (segs === null) return LEGACY
  const [top, ...rest] = segs as [string, ...string[]]
  if (rest.length === 0) {
    return (RESERVED_FILES as readonly string[]).includes(top)
      ? { kind: 'reserved', name: top }
      : LEGACY
  }
  if ((RESERVED_DIRS as readonly string[]).includes(top)) return { kind: 'reserved', name: top }
  const full = segs.join('/')
  switch (top) {
    case TIER_DIRS.norm: {
      if (rest.length !== 1) return LEGACY
      const name = mdName(rest[0] as string)
      return name === null ? LEGACY : { kind: 'norm', id: `norms/${name}`, name }
    }
    case TIER_DIRS.internal: {
      if (rest.length > 2) return LEGACY
      if (rest.length === 2 && !KB_NAME_RE.test(rest[0] as string)) return LEGACY
      const name = mdName(rest[rest.length - 1] as string)
      if (name === null) return LEGACY
      const id = full.slice(0, -3)
      return id.length > KB_ID_MAX ? LEGACY : { kind: 'internal', id }
    }
    case TIER_DIRS.skill: {
      const [skill, ...inner] = rest as [string, ...string[]]
      if (!SKILL_NAME_RE.test(skill) || inner.length === 0) return LEGACY
      const root = `skills/${skill}`
      if (inner.length === 1 && inner[0] === SKILL_ENTRY) return { kind: 'skill', id: root, skill }
      if (!inner.every((s) => SKILL_FILE_SEGMENT_RE.test(s))) return LEGACY
      // 大小写不敏感的文件系统上 `skill.md` 与 `SKILL.md` 是同一个文件：入口只认大写那一个、只经技能根寻址。
      if (inner[0] === 'skill.md') return LEGACY
      if (full.length > KB_ID_MAX) return LEGACY
      return { kind: 'skill_file', id: full, skill, root }
    }
    case TIER_DIRS.research: {
      if (rest.length !== 2) return LEGACY
      const [project, file] = rest as [string, string]
      if (!researchProjectOk(project) || !file.endsWith('.md')) return LEGACY
      const rid = file.slice(0, -3)
      if (!RESEARCH_ID_RE.test(rid)) return LEGACY
      return { kind: 'research', id: `research/${project}/${rid}`, workspace: `ws/${project}`, rid }
    }
    default:
      return LEGACY
  }
}

/** 条目（四级之一）的路径判定结果。 */
export type EntryPath = Exclude<
  BrainPath,
  { kind: 'reserved' } | { kind: 'legacy' } | { kind: 'bot_archive' }
>

/** 路径判定结果对应的级；保留名、存档与旧格式为 null。 */
export function tierOf(p: BrainPath): KbTier | null {
  switch (p.kind) {
    case 'norm':
    case 'internal':
    case 'research':
      return p.kind
    case 'skill':
    case 'skill_file':
      return 'skill'
    default:
      return null
  }
}

/** 文件路径 → 条目标识（去掉 `.md`；技能入口是 `skills/<名>`；技能里其他文件保留扩展名）。不是条目返回 null。 */
export function pathToEntryId(path: unknown): string | null {
  const p = classifyBrainPath(path)
  return p.kind === 'reserved' || p.kind === 'legacy' || p.kind === 'bot_archive' ? null : p.id
}

/**
 * 条目标识 → 文件路径。只接受规范形式的标识：换算出的路径再判定必须得到同一个标识
 * （所以 `skills/x/SKILL.md`、`norms/x.md` 这类写法都不是标识）。不合法返回 null。
 */
export function entryIdToPath(id: unknown): string | null {
  if (typeof id !== 'string') return null
  const segs = segmentsOf(id)
  if (segs === null) return null
  const path =
    segs[0] === TIER_DIRS.skill ? (segs.length === 2 ? `${id}/${SKILL_ENTRY}` : id) : `${id}.md`
  return pathToEntryId(path) === id ? path : null
}

/** 标识判定（不读文件）：合法条目标识时给出它的路径判定结果。 */
export function classifyEntryId(id: unknown): EntryPath | null {
  const path = entryIdToPath(id)
  return path === null ? null : (classifyBrainPath(path) as EntryPath)
}

/** 这个字符串是不是一条外部调研的标识。 */
export const isResearchId = (id: unknown): boolean => classifyEntryId(id)?.kind === 'research'

/** 技能里的文件（或技能入口）所属的技能根标识 `skills/<名>`；不是技能返回 null。 */
export function skillRootOf(idOrPath: unknown): string | null {
  const p = classifyEntryId(idOrPath) ?? classifyBrainPath(idOrPath)
  if (p === null) return null
  if (p.kind === 'skill') return p.id
  if (p.kind === 'skill_file') return p.root
  return null
}

/**
 * `brain/` 下一个可以列出或读树编号的目录（相对、不带尾斜杠）：根（空串）、四个级目录、
 * `internal/<子目录>`、`skills/<名>` 及其规范形式的子目录、`research/<项目>`。
 */
export function isCanonicalDir(path: unknown): boolean {
  if (path === '') return true
  const segs = segmentsOf(path)
  if (segs === null) return false
  const [top, ...rest] = segs as [string, ...string[]]
  if (rest.length === 0) return (Object.values(TIER_DIRS) as string[]).includes(top)
  switch (top) {
    case TIER_DIRS.internal:
      return rest.length === 1 && KB_NAME_RE.test(rest[0] as string)
    case TIER_DIRS.research:
      return rest.length === 1 && researchProjectOk(rest[0] as string)
    case TIER_DIRS.skill: {
      const [skill, ...inner] = rest as [string, ...string[]]
      return (
        SKILL_NAME_RE.test(skill) &&
        inner[0] !== 'skill.md' &&
        inner.every((s) => SKILL_FILE_SEGMENT_RE.test(s)) &&
        (segs as string[]).join('/').length <= KB_ID_MAX
      )
    }
    default:
      return false
  }
}

// ---------- 真实类型（不跟随链接，D1） ----------

/** 工作区里一个路径组件的真实类型（`lstat` 的结果，不跟随符号链接）。 */
export type FsNodeType = 'file' | 'directory' | 'symlink' | 'other'

/**
 * 工作区里逐段核对时，这一段的真实类型能不能读：只认普通文件与目录；符号链接与其他对象不认；
 * 目录里有 `.git`（嵌套仓库）也不认。
 */
export const fsNodeAllowed = (type: FsNodeType, containsGitMarker = false): boolean =>
  type === 'file' || (type === 'directory' && !containsGitMarker)

/**
 * git 树里一项能不能读：普通文件（`100644`、`100755`）与目录（`040000`）。
 * 符号链接 `120000`、子模块（嵌套仓库）`160000` 与其他一律不认。
 */
export function treeEntryAllowed(mode: string, type: string): boolean {
  if (type === 'blob') return mode === '100644' || mode === '100755'
  if (type === 'tree') return mode === '040000'
  return false
}

// ---------- 外部调研的路径（由中枢生成，D6） ----------

/** 12 位小写十六进制的随机源；测试可以注入。 */
export type ResearchRandom = () => string
export const defaultResearchRandom: ResearchRandom = () => randomBytes(6).toString('hex')
/** 生成时最多试几次：随机源坏了（一直撞）就报错，不无限循环。 */
export const RESEARCH_ID_ATTEMPTS = 32

/** `ws/<项目>` → `research/<项目>` 目录；项目标识不合法时为 null。 */
export function researchDirOf(workspace: unknown): string | null {
  if (typeof workspace !== 'string' || !workspace.startsWith('ws/')) return null
  const project = workspace.slice(3)
  return researchProjectOk(project) ? `research/${project}` : null
}

/**
 * 给一条新的外部调研生成路径与标识（D6）：`research/<项目>/r-<12 位随机十六进制>.md`，
 * `taken(id)` 为真（已有同名文件）就重新生成。随机源给出的值不是 12 位小写十六进制时报错。
 */
export function newResearchPath(
  workspace: string,
  taken: (id: string) => boolean,
  random: ResearchRandom = defaultResearchRandom,
): Result<{ id: string; path: string; workspace: string }> {
  const dir = researchDirOf(workspace)
  if (dir === null) return fail('failure', 'unknown_workspace', '项目标识应形如 ws/<id>')
  for (let i = 0; i < RESEARCH_ID_ATTEMPTS; i++) {
    const hex = random()
    if (!/^[0-9a-f]{12}$/.test(hex)) throw new Error('外部调研标识的随机源要给出 12 位小写十六进制')
    const id = `${dir}/r-${hex}`
    if (!taken(id)) return ok({ id, path: `${id}.md`, workspace })
  }
  throw new Error(`连续 ${RESEARCH_ID_ATTEMPTS} 次生成的外部调研标识都已存在`)
}
