import type { KbReader } from '../kb/access.ts'

/**
 * 知识读取的 workspace 可见范围（add-worker-credential-isolation D3；add-reviewed-knowledge D7）。
 *
 * 读取上下文（`KbReader`）决定可见范围：
 * - 本人（`user`）与本机其他调用（`local`）：不按项目过滤，日志可读；
 * - 派工（`task`）：任务项目加 global，日志按记录过滤后可读；
 * - 角色（`role`）：角色文件里的项目，读不到日志。
 * 条目的归属取自四级头部的 `workspace`（技能取 `metadata.workspace`），没写的属于 global；
 * 只要任一归属不在可见范围内，条目就不可见（取严）。
 * journal 是按天的文件，一个文件里混有多个 workspace 的记录：按记录标题行 `## HH:MM:SS · 操作者 · ws/<id>`
 * 正向选择，只保留未标 workspace 的记录与可见 workspace 的记录。
 */

/** global workspace 的引用；所有 workspace 都能看到它。 */
export const GLOBAL_WORKSPACE_REF = 'ws/global'

/**
 * 按项目过滤的可见范围（派工与角色）。由中枢按认证结果生成，请求里不能传：
 * - `source: 'task'`：派工令牌，`workspaces` 是 `[任务项目, ws/global]`，日志按段过滤后可读；
 * - `source: 'role'`：角色凭据，`workspaces` 是角色的项目（`ws/global` 只在角色写了它时才有），**不读日志**。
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

/** 读取上下文 → 可见范围；本人与本机其他调用不按项目过滤（null）。 */
export function visibilityOfReader(reader: KbReader): KbVisibility | null {
  if (reader.kind === 'task') return taskKbVisibility(reader.workspace)
  if (reader.kind === 'role')
    return { source: 'role', workspaces: [...reader.principal.workspaces] }
  return null
}

/** 这个来源读不读得到日志（journal）：本期只有派工令牌能读（角色读日志 = 不存在）。 */
export const journalReadable = (v: KbVisibility): boolean => v.source === 'task'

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

/** 日志里的一段。`scope` 是它的归属：没标项目为空（全局），标题不规范的是 `['?']`，按项目过滤的读者都看不到。 */
export interface JournalSegment {
  text: string
  scope: string[]
  /** 记录标题里的时间；标题不规范的没有。 */
  time: string | null
}

/** 无法判定的归属：永远不在任何可见集合里。 */
export const UNKNOWN_SCOPE = '?'

/** 把一天的日志切成文件头与各段：`kb_get` 的过滤与检索按记录入索引用的是同一个函数。 */
export function splitJournal(body: string): { header: string[]; segments: JournalSegment[] } {
  const header: string[] = []
  const segments: string[][] = []
  for (const line of body.split('\n')) {
    // 第一段之前的 `# YYYY-MM-DD` 是文件标题，不开始新段。
    if (segments.length === 0 && JOURNAL_TITLE_RE.test(line.replace(/\r$/, ''))) header.push(line)
    else if (SEGMENT_START_RE.test(line)) segments.push([line])
    else if (segments.length > 0) (segments[segments.length - 1] as string[]).push(line)
    else header.push(line)
  }
  return {
    header,
    segments: segments.map((seg) => {
      const m = JOURNAL_HEADING_RE.exec((seg[0] as string).replace(/\r$/, ''))
      return {
        text: seg.join('\n'),
        scope: m === null ? [UNKNOWN_SCOPE] : m[3] ? [m[3]] : [],
        time: m?.[1] ?? null,
      }
    }),
  }
}

/**
 * 只保留可见的 journal 记录（正向选择）：只保留首行严格匹配记录标题、且未标 workspace 或标了可见 workspace
 * 的段；格式不规范的段（例如小时一位、多余空格、多余字段）一律丢弃。
 * 文件头（第一段之前）只保留 `# YYYY-MM-DD` 标题行。
 *
 * - 没有任何可见记录时返回空串：调用方据此把整个 journal 视为不可见（kb_get 返回 not_found）。
 * - 全部内容都被保留时返回原文。
 */
export function filterJournalBody(body: string, visibility: KbVisibility): string {
  const { header, segments } = splitJournal(body)
  // 没标项目的记录总是可见，不看 `ws/global` 在不在范围里。
  const kept = segments.filter((s) => s.scope.length === 0 || scopesVisible(s.scope, visibility))
  if (kept.length === 0) return ''
  const title = header.find((l) => JOURNAL_TITLE_RE.test(l.replace(/\r$/, '')))
  const extra = header.some((l) => l.trim() !== '' && l !== title)
  if (!extra && kept.length === segments.length) return body
  return [...(title ? [title, ''] : []), ...kept.map((s) => s.text)].join('\n')
}
