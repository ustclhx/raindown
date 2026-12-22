import { BRAIN_BRIEFS_DIR, BRAIN_JOURNAL_DIR } from '../entries.ts'
import { classifyBrainPath as classifyKbPath, type TrustedTier, tierOf } from '../kb/paths.ts'
import { fail, type Result } from '../result.ts'

/**
 * 写入边界（add-reviewed-knowledge design D3；knowledge-access "AI 写入边界"、knowledge-tiers "谁能写哪一级"）。
 * `actor !== 'user'` 即不是本人。这里的规则在统一写入路径的最前面执行，按目标的级裁决：
 * - 规范、内部知识、技能（可信三级）只有本人能写，其他身份 `ai_forbidden_file`；
 * - 任何身份经普通写入口写 `research/` 或旧格式路径都是 `invalid_path`（外部调研只有它自己的写入函数）；
 * - `journal/` 任何操作者都能追加；`briefs/` 只能经中枢的 `brief_update`；`index.md`、`log.md` 由 Raindown 维护。
 */

export const USER_ACTOR = 'user'
export const isAiActor = (actor: string): boolean => actor !== USER_ACTOR

const ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$/
export const isValidActor = (actor: string): boolean => ACTOR_RE.test(actor)

export type WriteRepo = 'brain' | 'raw'

export type FileChange =
  /** 新建文件；文件已存在时失败。 */
  | { op: 'create'; path: string; content: string }
  /** 整体替换已有文件；`baseHash` 给出时必须与当前内容的哈希一致。 */
  | { op: 'replace'; path: string; content: string; baseHash?: string }
  /** 追加到文件末尾（不存在则新建，此时先写入 `header`）。 */
  | { op: 'append'; path: string; content: string; header?: string }
  /** 删除已有文件；`baseHash` 给出时必须与当前内容的哈希一致。 */
  | { op: 'delete'; path: string; baseHash?: string }

/** brain 中由 Raindown 维护、不能经文件操作直接写入的文件。 */
const BRAIN_INDEX = 'index.md'
const BRAIN_LOG = 'log.md'
const BRAIN_AGENTS = 'AGENTS.md'
const JOURNAL_FILE_RE = new RegExp(`^${BRAIN_JOURNAL_DIR}/\\d{4}-\\d{2}-\\d{2}\\.md$`)
/** `briefs/<id>.md`，`<id>` 与 workspace 标识去掉 `ws/` 前缀后的写法一致。 */
const BRIEF_FILE_RE = new RegExp(`^${BRAIN_BRIEFS_DIR}/[a-z0-9][a-z0-9-]*\\.md$`)

/** brain 内一个可写路径的种类；条目带上它的级。 */
export type BrainFileKind =
  | { kind: 'entry'; tier: TrustedTier }
  | { kind: 'journal' }
  | { kind: 'agents' }
  | { kind: 'brief' }

/** 可以经中枢写简报笔记的身份（design D7：supervisor、user）。 */
export const BRIEF_WRITERS = ['user', 'supervisor'] as const

/** 仓库内相对路径是否安全：posix、不越界、不含隐藏段（`.git`、`.gitleaks.toml` 等）。 */
export function checkRepoPath(path: string): Result<never> | null {
  const segs = path.split('/')
  if (
    path === '' ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    segs.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.'))
  ) {
    return fail(
      'usage',
      'invalid_path',
      '不合法的仓库内路径：要写成相对路径，不能含 .、.. 或隐藏段',
    )
  }
  return null
}

/** 外部调研经普通写入口写时的说明（D3）。 */
export const RESEARCH_WRITE_MESSAGE =
  '外部调研不能经普通写入口写；请用 raindown kb research add（路径由 Raindown 生成）'
/** 旧格式路径的说明（D1、D4）。 */
export const LEGACY_PATH_MESSAGE =
  '这个路径不是知识条目：名字或目录不符合 brain/AGENTS.md 里的写法（四级目录：norms/、internal/、skills/、research/）'

/**
 * brain 内路径的分类（D1、D3）：保留文件、`journal/`、`briefs/` 与可信三级的条目；外部调研与旧格式路径
 * （大小写变体、非规范名字、四个级目录以外的文件）一律 `invalid_path`；`index.md`、`log.md` 不能直接写。
 */
export function classifyBrainPath(path: string): Result<never> | BrainFileKind {
  if (path === BRAIN_LOG) {
    return fail('failure', 'log_append_only', 'log.md 只能由 Raindown 在写入时追加，已有行不得修改')
  }
  if (path === BRAIN_INDEX) {
    return fail('failure', 'index_generated', 'index.md 由 Raindown 自动生成，不能直接写入')
  }
  if (path === BRAIN_AGENTS) return { kind: 'agents' }
  if (path.startsWith(`${BRAIN_JOURNAL_DIR}/`)) {
    if (!JOURNAL_FILE_RE.test(path)) {
      return fail('usage', 'invalid_path', 'journal 文件应为 journal/YYYY-MM-DD.md')
    }
    return { kind: 'journal' }
  }
  if (path.startsWith(`${BRAIN_BRIEFS_DIR}/`)) {
    if (!BRIEF_FILE_RE.test(path)) {
      return fail('usage', 'invalid_path', '简报笔记文件应为 briefs/<workspace id>.md')
    }
    return { kind: 'brief' }
  }
  const p = classifyKbPath(path)
  if (p.kind === 'research') return fail('usage', 'invalid_path', RESEARCH_WRITE_MESSAGE)
  const tier = tierOf(p)
  if (tier === null || tier === 'research')
    return fail('usage', 'invalid_path', LEGACY_PATH_MESSAGE)
  return { kind: 'entry', tier }
}

/** 非本人写可信三级时的说明（D3）。 */
export const TRUSTED_WRITE_MESSAGE =
  '规范、内部知识、技能只有使用者本人能直接改；其他身份请改为提一份知识差异，等使用者批准'

export interface PolicyOptions {
  /**
   * 本次写入来自中枢的简报写入函数（`writeBrief`）。简报笔记（design D8）只能这样写：
   * 条目写入等其他路径一律拒绝，包括 user 身份。
   */
  briefWrite?: boolean
  /**
   * 本次写入来自外部调研的写入或删除函数（`write/research.ts`，D6）。带着它只能新建或删除 `research/` 下的文件：
   * 新建由写入函数生成路径，删除只有本人；其他路径一律 `invalid_path`。
   */
  researchWrite?: boolean
}

/** 对单个文件操作做策略检查。返回 null 表示允许。 */
export function checkPolicy(
  repo: WriteRepo,
  change: FileChange,
  actor: string,
  options: PolicyOptions = {},
): Result<never> | null {
  const bad = checkRepoPath(change.path)
  if (bad) return bad
  const ai = isAiActor(actor)
  if (repo === 'raw') {
    // raw 只追加：任何人都只能新建文件，已有文件不得修改或删除。
    if (change.op !== 'create') {
      return fail(
        'failure',
        'raw_immutable',
        `raw 中已有的文件不得修改或删除，只能新增文件：${change.path}`,
      )
    }
    return null
  }

  if (options.researchWrite) return checkResearchChange(change, actor)
  const classified = classifyBrainPath(change.path)
  if ('ok' in classified) return classified
  const kind = classified.kind
  if (kind === 'brief') {
    if (!options.briefWrite) {
      return fail(
        'failure',
        'brief_hub_only',
        `简报笔记只能经中枢的 brief_update 写入，不能直接写：${change.path}`,
      )
    }
    if (!(BRIEF_WRITERS as readonly string[]).includes(actor)) {
      return fail('failure', 'role_not_allowed', `身份 ${actor} 不能写简报笔记`)
    }
    if (change.op !== 'create' && change.op !== 'replace') {
      return fail('usage', 'invalid_op', `简报笔记只能整体替换：${change.path}`)
    }
    return null
  }
  if (kind === 'agents') {
    if (ai) return fail('failure', 'ai_forbidden_file', 'brain/AGENTS.md 只能由用户修改')
    return change.op === 'append' ? fail('usage', 'invalid_op', 'AGENTS.md 只能整体替换') : null
  }
  if (kind === 'journal') {
    if (ai && change.op !== 'append') {
      return fail(
        'failure',
        'journal_append_only',
        `AI 只能追加 journal，不能改写或删除：${change.path}`,
      )
    }
    return null
  }

  // 条目：可信三级只有本人能写（D3）；整体写入，不支持追加。
  if (ai) return fail('failure', 'ai_forbidden_file', TRUSTED_WRITE_MESSAGE)
  if (change.op === 'append') {
    return fail('usage', 'invalid_op', '条目只能整体新建、替换或删除，不能追加')
  }
  return null
}

/** 外部调研写入函数的文件操作（D3、D6）：只能新建或删除 `research/` 下的文件，删除只有本人。 */
function checkResearchChange(change: FileChange, actor: string): Result<never> | null {
  if (classifyKbPath(change.path).kind !== 'research')
    return fail(
      'usage',
      'invalid_path',
      '外部调研的写入函数只能写 research/ 下由 Raindown 生成的文件',
    )
  if (change.op === 'create') return null
  if (change.op === 'delete') {
    return isAiActor(actor) ? fail('failure', 'ai_forbidden_file', RESEARCH_REMOVE_MESSAGE) : null
  }
  return fail('usage', 'invalid_op', '外部调研只能新建或删除，不能改写')
}

/** 非本人删除外部调研时的说明（D3）。 */
export const RESEARCH_REMOVE_MESSAGE = '外部调研只有使用者本人能删除'
