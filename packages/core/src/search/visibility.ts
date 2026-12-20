import { WS_REF_RE } from '../schema/common.ts'
import { ENTRY_TYPES, isResourceType } from '../schema/entries.ts'

/**
 * 知识读取的 workspace 可见范围（add-worker-credential-isolation D3）。
 *
 * 经中枢读取知识时（派工令牌、角色凭据），只能看到可见集合里的内容（见 `KbVisibility`）：
 * - 条目的归属取自 frontmatter 的 `owner`（资源类）与 `workspace`（产品、手册、决策、项目卡片等）；
 *   两者都没有、且类型不要求 owner 的条目属于 global。只要任一归属不在可见范围内，条目就不可见（取严）。
 *   无法判定的归属一律不可见：资源类型（schema 要求 owner）缺少合法 owner；字段存在但为 null、空串、
 *   空数组；值不是合法的 `ws/<id>`（例如对象、含换行或空白）。
 * - journal 是按天的文件，一个文件里混有多个 workspace 的记录：按记录标题行 `## HH:MM:SS · 操作者 · ws/<id>`
 *   正向选择，只保留未标 workspace 的记录与可见 workspace 的记录。
 *
 * 不带可见范围（CLI、无绑定与唤醒绑定的 MCP）时行为不变。
 */

/** global workspace 的引用；所有 workspace 都能看到它。 */
export const GLOBAL_WORKSPACE_REF = 'ws/global'

/**
 * 读取方可见的范围（add-role-claims D6）。由中枢按认证结果生成，请求里不能传：
 * - `source: 'task'`：派工令牌，`workspaces` 是 `[任务项目, ws/global]`（行为与之前相同），日志按段过滤后可读；
 * - `source: 'role'`：角色凭据，`workspaces` 是角色的项目（`ws/global` 只在角色写了它时才有），**不读日志**。
 * 同一组项目可能来自两种身份，所以日志可不可读只看 `source`，不看项目集合。
 */
export interface KbVisibility {
  source: 'task' | 'role'
  workspaces: readonly string[]
}

/** 派工令牌的可见范围：任务所属项目加 global。 */
export const taskKbVisibility = (workspace: string): KbVisibility => ({
  source: 'task',
  workspaces: [...new Set([workspace, GLOBAL_WORKSPACE_REF])],
})

/** 这个来源读不读得到日志（journal）：本期只有派工令牌能读（角色读日志 = 不存在）。 */
export const journalReadable = (v: KbVisibility): boolean => v.source === 'task'

/** 无法判定归属时使用的标记：不是合法的 workspace 引用，永远不可见。 */
const UNKNOWN_SCOPE = '?'

/** 归属字段：资源类用 `owner`，其余类型用 `workspace`。 */
const SCOPE_KEYS = ['owner', 'workspace'] as const
/** schema 要求 `workspace` 的类型。 */
const WORKSPACE_REQUIRED = new Set(['product', 'project-card'])

/**
 * 条目的归属 workspace 列表（去重、排序）。空列表表示 global。
 * 数组只展开一层，与索引的字段展开一致；无法判定的归属记为 `?`（永远不可见）。
 */
export function entryScopes(frontmatter: Record<string, unknown>): string[] {
  const out = new Set<string>()
  // 缺少归属字段时是否可以按 global：只有类型精确等于已知、且 schema 不要求归属的类型才可以。
  // schema 要求归属的类型（资源类要求 owner，product / project-card 要求 workspace）缺少该字段、
  // 类型大小写不符（例如 `Repo`）、未知类型或没有类型，一律按无法判定（取严）。
  const type = frontmatter.type
  const known = typeof type === 'string' && (ENTRY_TYPES as readonly string[]).includes(type)
  const required = !known
    ? undefined
    : isResourceType(type)
      ? 'owner'
      : WORKSPACE_REQUIRED.has(type as string)
        ? 'workspace'
        : null
  if (required === undefined) {
    if (!SCOPE_KEYS.some((k) => k in frontmatter)) out.add(UNKNOWN_SCOPE)
  } else if (required !== null && !(required in frontmatter)) {
    out.add(UNKNOWN_SCOPE)
  }
  for (const key of SCOPE_KEYS) {
    if (!(key in frontmatter)) continue
    const value = frontmatter[key]
    const values = Array.isArray(value) ? value : [value]
    if (values.length === 0) out.add(UNKNOWN_SCOPE)
    for (const v of values) {
      out.add(typeof v === 'string' && WS_REF_RE.test(v) ? v : UNKNOWN_SCOPE)
    }
  }
  return [...out].sort()
}

/**
 * 归属列表在可见范围内：每个归属都在可见集合里；空列表按 `ws/global` 处理，无法判定的归属（`?`）
 * 永远不在集合里。与 `visibleScopeSql` 是同一条规则。
 */
export function scopesVisible(scopes: readonly string[], visibility: KbVisibility): boolean {
  const owned = scopes.length === 0 ? [GLOBAL_WORKSPACE_REF] : scopes
  return owned.every((s) => visibility.workspaces.includes(s))
}

/** 索引中保存归属列表的编码：排序去重后的 JSON 数组（无歧义，检索与 kb_get 的判定一致）。 */
export const encodeScopes = (scopes: readonly string[]): string =>
  JSON.stringify([...new Set(scopes)].sort())

/**
 * 检索与字段查询共用的可见条件（D6）：索引里的 `scope` 是排序去重后的 JSON 数组，"每个归属都在可见集合里"，
 * 空数组按 `ws/global` 处理。不再枚举子集（n 个项目要 2ⁿ 个编码），参数只有一个：可见项目的 JSON 数组。
 */
export function visibleScopeSql(
  visibility: KbVisibility,
  column = 'e.scope',
): { sql: string; params: string[] } {
  return {
    sql: `NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN ${column} = '[]' THEN '["${GLOBAL_WORKSPACE_REF}"]' ELSE ${column} END) j
      WHERE j.value NOT IN (SELECT value FROM json_each(?)))`,
    params: [JSON.stringify([...visibility.workspaces])],
  }
}

/** journal 记录标题行；与 `renderJournalRecord` 的格式严格一致（身份同 `ACTOR_RE`，workspace 同 `WS_REF_RE`）。 */
const JOURNAL_HEADING_RE =
  /^## (\d{2}:\d{2}:\d{2}) · ([A-Za-z0-9._:@-]{1,64})(?: · (ws\/[a-z0-9][a-z0-9-]*))?$/
/**
 * 切段（取严）：任何行首（可有缩进）是 `#` 的行都开始一个新段——包括 `###`、`##09:00` 这类不规范或缩进的
 * 标题行，避免把一条不可见记录并入上一条可见记录。代价是旧记录正文中的小标题会切出一个不合规的段而被丢弃。
 * 新写入的正文行首 `#` 一律被转义（`escapeJournalHeadings`），不会切段。
 */
const SEGMENT_START_RE = /^[ \t]*#/
/** 文件头只承认 `# YYYY-MM-DD` 标题行。 */
const JOURNAL_TITLE_RE = /^# \d{4}-\d{2}-\d{2}$/

/**
 * 只保留可见的 journal 记录（正向选择）：按任何 `^##\s` 行切段，只保留首行严格匹配记录标题、且未标
 * workspace 或标了可见 workspace 的段；格式不规范的段（例如小时一位、多余空格、多余字段）一律丢弃。
 * 文件头（第一段之前）只保留 `# YYYY-MM-DD` 标题行。
 *
 * - 没有任何可见记录时返回空串：调用方据此把整个 journal 视为不可见（kb_get 返回 not_found）。
 * - 全部内容都被保留时返回原文，便于调用方判断是否需要重算摘要片段。
 */
export function filterJournalBody(body: string, visibility: KbVisibility): string {
  const lines = body.split('\n')
  const header: string[] = []
  const segments: string[][] = []
  for (const line of lines) {
    // 第一段之前的 `# YYYY-MM-DD` 是文件标题，不开始新段。
    if (segments.length === 0 && JOURNAL_TITLE_RE.test(line.replace(/\r$/, ''))) header.push(line)
    else if (SEGMENT_START_RE.test(line)) segments.push([line])
    else if (segments.length > 0) (segments[segments.length - 1] as string[]).push(line)
    else header.push(line)
  }
  let changed = false
  const kept: string[] = []
  for (const seg of segments) {
    const m = JOURNAL_HEADING_RE.exec((seg[0] as string).replace(/\r$/, ''))
    const ws = m?.[3]
    if (m && (ws === undefined || scopesVisible([ws], visibility))) kept.push(seg.join('\n'))
    else changed = true
  }
  if (kept.length === 0) return ''
  const title = header.find((l) => JOURNAL_TITLE_RE.test(l.replace(/\r$/, '')))
  if (header.some((l) => l.trim() !== '' && l !== title)) changed = true
  if (!changed) return body
  return [...(title ? [title, ''] : []), ...kept].join('\n')
}
