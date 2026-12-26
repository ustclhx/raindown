import { type Caller, type Capability, quotedCapability } from '../principals/types.ts'
import { sourcePointsAt, stripResearchSources } from './links.ts'
import type { KbTier, TrustedTier } from './paths.ts'
import { isCurrent } from './schema.ts'

/**
 * 知识读取的身份与两条权限（add-reviewed-knowledge design D7，接上一步 P1–P9 的编号）：
 * - **P10**：开 `kb_research` 的角色必须 `reads_external: true`；
 * - **P11**：外部调研只对本人、以及能读外部内容且项目范围包含它所在项目的角色"存在"。
 *
 * 读取函数（检索、读取、字段查询、简报、受管区块）都收一个显式的 `KbReader`；**没传的按 `local` 处理**，
 * 不默认给本人权限。本人以外的读者读可信条目一律拿公开视图（`publicView`）。
 */

/** 外部调研的写入能力名（第 7 节进能力表，记录类）。 */
export const KB_RESEARCH_CAPABILITY = 'kb_research' satisfies Capability

/** 角色文件里与知识读写有关的最小字段。 */
export interface KbRoleFacts {
  id: string
  workspaces: readonly string[]
  reads_external: boolean
  can: readonly string[]
}

/**
 * 知识读取上下文（D7）：
 * - `user`：只来自本人命令行（`actor=user`）或已核实的本人网页会话；
 * - `task`：派工令牌，带它所属任务的项目；
 * - `role`：角色凭据认证出的角色；
 * - `local`：本机其他调用（未绑定的 agent 会话、降级身份……）。
 */
export type KbReader =
  | { kind: 'user' }
  | { kind: 'task'; workspace: string }
  | { kind: 'role'; principal: KbRoleFacts }
  | { kind: 'local' }

export const LOCAL_READER: KbReader = { kind: 'local' }

/** 缺省读取上下文：没传就是 `local`。 */
export const readerOrLocal = (reader: KbReader | undefined | null): KbReader =>
  reader ?? LOCAL_READER

/**
 * 交付服务的调用方（上一步 `callerFrom` 的结果）→ 读取上下文。本人 → `user`；角色 → `role`；
 * 其他（降级身份、派工、节点）→ `local`。派工令牌要按任务读时由调用方另建 `task`，
 * 这里不从字符串猜任务。
 */
export function kbReaderOf(caller: Caller | undefined | null): KbReader {
  if (caller == null) return LOCAL_READER
  if (caller.kind === 'user') return { kind: 'user' }
  if (caller.kind === 'role') return kbReaderOfRole(caller.principal)
  return LOCAL_READER
}

/** 角色 → 读取上下文。 */
export const kbReaderOfRole = (p: KbRoleFacts): KbReader => ({
  kind: 'role',
  principal: {
    id: p.id,
    workspaces: [...p.workspaces],
    reads_external: p.reads_external,
    can: [...p.can],
  },
})

/**
 * P10 不满足时的说明（保存角色文件时 `invalid_role`；手改文件绕过时角色不可用 `role_unavailable`）。
 * 能不能读外部内容只能在建角色时选，所以给的两条路是去掉这项能力，或新建一个能读外部内容的角色。
 */
export const P10_MESSAGE = `写外部调研的角色必须能读外部内容：去掉${quotedCapability(KB_RESEARCH_CAPABILITY)}，或新建一个能读外部内容的角色来写`

/**
 * P10：开了 `kb_research` 的角色是否满足"能读外部内容"。没开这项能力的角色不受约束。
 * 角色文件模式、保存、手改后加载、签发凭据、会话绑定、每次认证都经 `roleFileConflicts` 用这一个判定。
 */
export const p10Satisfied = (role: Pick<KbRoleFacts, 'can' | 'reads_external'>): boolean =>
  !role.can.includes(KB_RESEARCH_CAPABILITY) || role.reads_external

/** P11（读）：这条外部调研（所在项目 `workspace`，如 `ws/demo`、`ws/global`）对这位读者是否存在。 */
export function researchVisible(reader: KbReader | undefined | null, workspace: string): boolean {
  const r = readerOrLocal(reader)
  if (r.kind === 'user') return true
  if (r.kind !== 'role') return false
  return r.principal.reads_external && r.principal.workspaces.includes(workspace)
}

/**
 * P11（写）：这位写入者能否往 `workspace` 写外部调研。本人能写任何项目；角色要满足 P10、开了 `kb_research`、
 * 项目在范围内。不满足时调用方按"项目不存在"（`unknown_workspace`）回复，不区分原因。
 */
export function researchWritable(reader: KbReader | undefined | null, workspace: string): boolean {
  const r = readerOrLocal(reader)
  if (r.kind === 'user') return true
  if (r.kind !== 'role') return false
  const p = r.principal
  return (
    p.can.includes(KB_RESEARCH_CAPABILITY) && p10Satisfied(p) && p.workspaces.includes(workspace)
  )
}

/** 这位读者能不能看可信条目的完整记录（原始头部、摘要、提交号……）：只有本人。 */
export const ownerView = (reader: KbReader | undefined | null): boolean =>
  readerOrLocal(reader).kind === 'user'

// ---------- 公开视图 ----------

/** 读出来的一条可信条目（本人视图）：包括只给本人的原始头部、文件摘要、字节数、提交号与写入者。 */
export interface TrustedEntryRecord {
  id: string
  tier: TrustedTier
  /** 校验过的头部字段。 */
  header: Record<string, unknown>
  body: string
  /** 原始头部文本。 */
  raw_header?: string
  /** 文件内容的 sha256。 */
  digest?: string
  bytes?: number
  commit?: string
  author?: string
}

/**
 * 公开视图（D7）：标识、级、标题、摘要、正文，以及去掉外部调研项后的 `sources` 与其余格式字段；
 * 不含原始头部、文件摘要、字节数、提交号、写入者。`sources` 过滤后为空（只有笔记会这样）时省略这个键，
 * 与从没写过出处的笔记同形。过滤只看标识的写法，不看被引用的条目在不在。
 * 被取代的带 `superseded: true`，**不带 `superseded_by`，`sources` 里指向同一目标的项也去掉**：目标看不看得到
 * 要读了才知道，由调用方合并 `supersededFields` 的结果（`kb/superseded.ts`）。`superseded` 只由 `isCurrent`
 * 推导，资源自己写的同名字段不算。
 */
export interface KbPublicView {
  id: string
  tier: TrustedTier
  title: string
  summary: string
  body: string
  fields: Record<string, unknown>
}

/** 头部的 `sources` 去掉外部调研项。 */
export function publicSources(header: object): string[] {
  const { sources } = header as { sources?: unknown }
  return Array.isArray(sources)
    ? stripResearchSources(sources.filter((s): s is string => typeof s === 'string'))
    : []
}

export function publicView(entry: TrustedEntryRecord): KbPublicView {
  const { title, summary, sources, superseded_by: by, superseded: _own, ...rest } = entry.header
  const fields: Record<string, unknown> = { ...rest }
  if (!isCurrent(entry)) fields.superseded = true
  if (Array.isArray(sources)) {
    const kept = publicSources(entry.header).filter(
      (s) => typeof by !== 'string' || !sourcePointsAt(s, by),
    )
    if (kept.length > 0) fields.sources = kept
  }
  // 技能按通行格式没有 title / summary：标题用 `name`，摘要用 `description`（两者仍留在 fields 里）。
  const skill = entry.tier === 'skill'
  return {
    id: entry.id,
    tier: entry.tier,
    title: String((skill ? entry.header.name : title) ?? ''),
    summary: String((skill ? entry.header.description : summary) ?? ''),
    body: entry.body,
    fields,
  }
}

/** 按读者给视图：本人拿完整记录，其他读者拿公开视图。 */
export const viewFor = (
  reader: KbReader | undefined | null,
  entry: TrustedEntryRecord,
): TrustedEntryRecord | KbPublicView => (ownerView(reader) ? entry : publicView(entry))

/** 可信三级里的级（外部调研不走公开视图，它有自己的读法，见 D7"检索"）。 */
export const isTrustedTier = (tier: KbTier): tier is TrustedTier => tier !== 'research'
