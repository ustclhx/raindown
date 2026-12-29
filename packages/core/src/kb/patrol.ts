import { createHash } from 'node:crypto'
import { parseFrontmatter } from '../frontmatter.ts'
import { dateString } from '../schema/common.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { extractLinks, type KbLink } from './links.ts'
import {
  checkNormBudget,
  type NormRecord,
  normCovers,
  normFieldsText,
  requiredFieldsOf,
  uncheckedFields,
} from './norms.ts'
import { type BrainPath, classifyBrainPath, type FsNodeType } from './paths.ts'
import {
  type Playbook,
  parsePlaybook,
  playbookIssues,
  playbookProblemText,
  playbookRefProblems,
} from './playbook.ts'
import {
  checkSkillFolderSize,
  isCurrent,
  type NormHeader,
  onlyNoTrustedSource,
  validateKbFile,
} from './schema.ts'

/**
 * 知识库巡检（add-reviewed-knowledge design D12）：纯函数，不读文件、不取当前时间、不启动进程。
 *
 * 输入是一份 `brain/` 文件快照（相对 `brain/` 的路径；工作区与提交各自构造）、`raw/` 里存在的路径集合、
 * 登记表与当天日期；输出按 `(类, 标识, 目标)` 稳定排序的问题清单。每个条目只报最优先的一类。
 * 外部调研只用标识与到期日：快照对它的 `read` 永远不会被调用，输出里也没有它的标题与正文。
 */

/** 九类，顺序即优先级（靠前的优先）。 */
export const PATROL_KINDS = [
  'invalid',
  'legacy',
  'norm_too_long',
  'playbook_broken',
  'broken_link',
  'no_source',
  'stale',
  'orphan',
  'research_expired',
] as const
export type PatrolKind = (typeof PATROL_KINDS)[number]

/** 缺省的"过期"天数：核实日期早于这么多天前算过期。 */
export const DEFAULT_PATROL_STALE_DAYS = 90

/**
 * 内部知识该重新核实了：没核实过，或核实日期太早。决策是当时的记录、笔记不要求核实，都不谈过期。
 * 巡检、检索与 `kb_get` 用同一条；被取代的由调用方先去掉。
 */
export function isStale(
  header: { type?: unknown; verified_on?: unknown },
  today: string,
  staleDays: number = DEFAULT_PATROL_STALE_DAYS,
): boolean {
  if (header.type !== 'project' && header.type !== 'plan' && header.type !== 'resource')
    return false
  const v = header.verified_on
  return !isDate(v) || dayNumber(today) - dayNumber(v) > staleDays
}

/** 快照里的一个文件。 */
export interface PatrolFile {
  /** 相对 `brain/` 的路径。 */
  path: string
  /** 可执行位。快照构造方带上，巡检不据此判断。 */
  executable?: boolean
  /** 真实类型（不跟随链接）；缺省是普通文件。符号链接、嵌套仓库与其他对象一律按旧格式文件算，不读。 */
  type?: FsNodeType
  /** 读内容。旧格式文件与外部调研不会调用它。 */
  read: () => string | Uint8Array
  /** 只给外部调研：头部的 `expires_on`（读不出来给 null）。 */
  expiresOn?: string | null
}

export interface PatrolSnapshot {
  files: readonly PatrolFile[]
  /** `raw/` 里存在的文件路径（形如 `raw/x.md`）。 */
  rawPaths: ReadonlySet<string>
}

export interface PatrolRegistry {
  /** 交付约定名。 */
  deliverables: ReadonlySet<string>
  /** 检查器登记名。 */
  checkers: ReadonlySet<string>
  /** 当天，`YYYY-MM-DD`（调用方按中枢本地日算好）。 */
  today: string
  /** 过期天数，缺省 90。 */
  staleDays?: number
}

export interface PatrolIssue {
  kind: PatrolKind
  /** 条目标识；旧格式文件是它的路径。 */
  id: string
  /** 同一条目同一类里区分问题的对象（断链的目标、超限的组合、做法哪一处不对和怎么改）。 */
  target?: string
  /** sha256(类、标识、目标) 的前 12 位十六进制：同一问题两次运行相同。 */
  key: string
}

const DAY_MS = 86_400_000
const dayNumber = (date: string): number => Date.parse(`${date}T00:00:00Z`) / DAY_MS
const isDate = (v: unknown): v is string => typeof v === 'string' && dateString.safeParse(v).success

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')

export const patrolKey = (kind: PatrolKind, id: string, target?: string): string =>
  sha(`${kind}\0${id}\0${target ?? ''}`).slice(0, 12)

/** 一个已读到、头部能解析的可信条目（规范、内部知识或技能入口）。 */
interface Entry {
  id: string
  tier: 'norm' | 'internal' | 'skill'
  /** 头部：通过校验的，或"只缺非外部出处"的原样头部。 */
  header: Record<string, unknown>
  body: string
  path: string
  /** 通过了全部校验。 */
  valid: boolean
}

const issueAt = (kind: PatrolKind, id: string, target?: string): PatrolIssue =>
  target === undefined
    ? { kind, id, key: patrolKey(kind, id) }
    : { kind, id, target, key: patrolKey(kind, id, target) }

/** 巡检。对任意快照不抛错（`today` 不是日期时除外，那是调用方的错）。 */
export function patrolBrain(snapshot: PatrolSnapshot, registry: PatrolRegistry): PatrolIssue[] {
  if (!isDate(registry.today)) throw new Error('巡检要传 YYYY-MM-DD 格式的当天日期')
  const staleDays = registry.staleDays ?? DEFAULT_PATROL_STALE_DAYS
  if (!Number.isInteger(staleDays) || staleDays < 0) throw new Error('过期天数要是非负整数')
  const today = dayNumber(registry.today)

  // 同一路径只认一份；按路径排序后处理，结果与输入顺序无关。
  const byPath = new Map<string, PatrolFile>()
  for (const f of snapshot.files) if (!byPath.has(f.path)) byPath.set(f.path, f)
  const files = [...byPath.values()].sort((a, b) => cmp(a.path, b.path))

  const issues: PatrolIssue[] = []
  const classified = files.map((f) => ({ f, p: classifyBrainPath(f.path) as BrainPath }))

  // 技能附件只有在同一文件夹有 SKILL.md 时才是条目。
  const skillRoots = new Set<string>()
  for (const { f, p } of classified)
    if (p.kind === 'skill' && (f.type ?? 'file') === 'file') skillRoots.add(p.id)
  const skillCounts = new Map<string, number>()

  /** 快照里存在的条目标识（含外部调研与技能附件）。 */
  const present = new Set<string>()
  const entries: Entry[] = []
  const normRecords: NormRecord[] = []
  const books = new Map<string, Playbook>()

  for (const { f, p } of classified) {
    if (p.kind === 'reserved' || p.kind === 'bot_archive') continue
    const typeOk = (f.type ?? 'file') === 'file'
    // 与 skillFolderValid 一样，文件数包括名字不合规的附件，但不读这些附件。
    if (f.type !== 'directory' && f.path.startsWith('skills/')) {
      const root = f.path.split('/', 2).join('/')
      if (skillRoots.has(root)) skillCounts.set(root, (skillCounts.get(root) ?? 0) + 1)
    }
    if (p.kind === 'legacy' || !typeOk || (p.kind === 'skill_file' && !skillRoots.has(p.root))) {
      issues.push(issueAt('legacy', f.path))
      continue
    }
    present.add(p.id)
    if (p.kind === 'research') {
      const exp = f.expiresOn
      if (isDate(exp) && today > dayNumber(exp)) issues.push(issueAt('research_expired', p.id))
      continue
    }
    const content = f.read()
    const checked = validateKbFile(f.path, content)
    if (p.kind === 'skill_file') {
      if (!checked.ok) issues.push(issueAt('invalid', p.id))
      continue
    }
    const text = typeof content === 'string' ? content : new TextDecoder().decode(content)
    if (checked.ok) {
      const file = checked.data
      if (file.tier === 'skill_file' || file.tier === 'research') continue
      entries.push({
        id: p.id,
        tier: file.tier,
        header: file.header as unknown as Record<string, unknown>,
        body: file.body,
        path: f.path,
        valid: true,
      })
      if (file.tier === 'skill') {
        const book = parsePlaybook({ text, body: file.body, description: file.header.description })
        if (book !== null) books.set(p.id, book)
      }
      if (file.tier === 'norm') {
        normRecords.push({
          id: p.id,
          header: file.header as NormHeader,
          text: file.body.trim(),
          digest: sha(content),
        })
      }
      continue
    }
    const details = checked.error.details as { issues?: Parameters<typeof onlyNoTrustedSource>[0] }
    if (details?.issues !== undefined && onlyNoTrustedSource(details.issues)) {
      // 结构都对，只缺一条非外部调研的出处：单列 no_source；头部原样取，供后面的链接与日期判断。
      const doc = parseFrontmatter(text)
      if (doc.ok && p.kind === 'internal') {
        issues.push(issueAt('no_source', p.id))
        entries.push({
          id: p.id,
          tier: 'internal',
          header: doc.data.data,
          body: doc.data.body,
          path: f.path,
          valid: false,
        })
        continue
      }
    }
    issues.push(issueAt('invalid', p.id))
    // 头部还能解析的，链接照算（别让一个格式错误连带出一串孤页），但不再对它报别的类。
    const doc = parseFrontmatter(text)
    if (doc.ok) {
      entries.push({
        id: p.id,
        tier: p.kind === 'skill' ? 'skill' : p.kind,
        header: doc.data.data,
        body: doc.data.body,
        path: f.path,
        valid: false,
      })
    }
  }

  // 技能文件夹文件数上限。
  for (const [root, n] of skillCounts) {
    if (!checkSkillFolderSize(n).ok) issues.push(issueAt('invalid', root))
  }

  const byId = new Map(entries.map((e) => [e.id, e]))
  const homeOf = (e: Entry): unknown =>
    (e.tier === 'skill'
      ? (e.header.metadata as Record<string, unknown> | undefined)?.workspace
      : e.header.workspace) ?? GLOBAL_WORKSPACE_REF

  const supersederOf = (e: Entry): string | null =>
    e.tier === 'internal' && typeof e.header.superseded_by === 'string'
      ? e.header.superseded_by
      : null
  const supersededInCircle = (e: Entry): boolean => {
    const seen = new Set<string>()
    let at: Entry | undefined = e
    while (at !== undefined) {
      const next = supersederOf(at)
      if (next === e.id) return true
      if (next === null || seen.has(next)) return false
      seen.add(next)
      at = byId.get(next)
    }
    return false
  }

  const invalidIds = new Set(issues.filter((i) => i.kind === 'invalid').map((i) => i.id))
  const reportable = (e: Entry): boolean => !invalidIds.has(e.id)

  // 链接：每个条目的出向链接（正文 + sources），入向用来判孤页。
  const linksOf = new Map<string, KbLink[]>()
  for (const e of entries) {
    const sources = Array.isArray(e.header.sources)
      ? (e.header.sources as unknown[]).filter((s): s is string => typeof s === 'string')
      : []
    linksOf.set(e.id, extractLinks(e.body, e.path, sources))
  }
  const inbound = new Set<string>()
  for (const [from, links] of linksOf) {
    for (const l of links) if (l.entry !== null && l.entry.id !== from) inbound.add(l.entry.id)
  }
  for (const book of books.values()) for (const read of book.reads) inbound.add(read.id)

  // 做法不能用：写法、必读页、由程序核的规范要的字段。
  const pageOf = (id: string) => {
    const e = byId.get(id)
    return e?.valid ? { workspace: homeOf(e) as string, current: isCurrent(e) } : null
  }
  const kinds = new Set(registry.deliverables)
  for (const [id, book] of books) {
    const workspace = homeOf(byId.get(id) as Entry) as string
    const refs = playbookRefProblems({ id, workspace }, book.reads, pageOf)
    for (const p of playbookIssues(book, refs))
      issues.push(issueAt('playbook_broken', id, playbookProblemText(p)))
    if (book.deliverable === null) continue
    const { name: kind, spec } = book.deliverable
    kinds.add(kind)
    const work = {
      label: id,
      kind,
      workspace: workspace === GLOBAL_WORKSPACE_REF ? undefined : workspace,
      required: requiredFieldsOf(spec),
    }
    for (const n of normRecords) {
      const loose = normCovers(n.header, work) ? uncheckedFields(n.header, work.required) : []
      if (loose.length > 0) issues.push(issueAt('playbook_broken', id, normFieldsText(n.id, loose)))
    }
  }

  // 断链：目标条目不在快照里、raw 文件不存在、规范里的检查器/交付约定没登记。
  for (const e of entries) {
    if (!reportable(e)) continue
    for (const l of linksOf.get(e.id) ?? []) {
      if (l.entry?.kind === 'research') continue // 不按外部出处的存在性报断链
      if (l.entry !== null) {
        if (!present.has(l.entry.id)) issues.push(issueAt('broken_link', e.id, l.target))
      } else if (l.kind === 'raw') {
        // sources 给的是完整原件路径，不能用同名的 Markdown 文件顶替。
        if (!snapshot.rawPaths.has(l.target)) issues.push(issueAt('broken_link', e.id, l.target))
      } else if (
        !l.target.startsWith('raw/') ||
        (!snapshot.rawPaths.has(l.target) && !snapshot.rawPaths.has(`${l.target}.md`))
      ) {
        issues.push(issueAt('broken_link', e.id, l.target))
      }
    }
    // 取代关系：目标不在、在另一个项目，或者顺着走绕回自己。目标又被别的取代是正常的；目标格式错误已单独报，不连带。
    const by = supersederOf(e)
    if (by !== null) {
      const target = byId.get(by)
      const elsewhere = target !== undefined && reportable(target) && homeOf(target) !== homeOf(e)
      if (!present.has(by) || elsewhere || supersededInCircle(e)) {
        issues.push(issueAt('broken_link', e.id, by))
      }
    }
    if (e.tier === 'norm' && e.valid) {
      const h = e.header as unknown as NormHeader
      if (h.enforced_by !== undefined && !registry.checkers.has(h.enforced_by.checker)) {
        issues.push(issueAt('broken_link', e.id, `checker:${h.enforced_by.checker}`))
      }
      for (const d of h.deliverables ?? []) {
        if (!kinds.has(d)) issues.push(issueAt('broken_link', e.id, `deliverable:${d}`))
      }
    }
  }

  // 规范组合超限：归到排序后第一条放不下的规范，每个组合一条。
  for (const o of checkNormBudget(normRecords)) {
    issues.push(
      issueAt('norm_too_long', o.first_unfit, `${o.workspace_label} × ${o.deliverable_label}`),
    )
  }

  // 过期与孤页只看内部知识；被取代的不再要求核实，也不要求有人链接。
  for (const e of entries) {
    if (e.tier !== 'internal' || !reportable(e) || !isCurrent(e)) continue
    const type = e.header.type
    if (isStale(e.header, registry.today, staleDays)) issues.push(issueAt('stale', e.id))
    if ((type === 'plan' || type === 'resource' || type === 'decision') && !inbound.has(e.id)) {
      issues.push(issueAt('orphan', e.id))
    }
  }

  // 每个条目只留最优先的一类；同类按 target 去重；稳定排序。
  const rank = new Map<string, number>(PATROL_KINDS.map((k, i) => [k, i]))
  const best = new Map<string, number>()
  for (const i of issues) best.set(i.id, Math.min(best.get(i.id) ?? 99, rank.get(i.kind) as number))
  const seen = new Set<string>()
  const out: PatrolIssue[] = []
  for (const i of issues) {
    if (rank.get(i.kind) !== best.get(i.id)) continue
    const dedupe = `${i.kind}\0${i.id}\0${i.target ?? ''}`
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    out.push(i)
  }
  return out.sort(
    (a, b) =>
      (rank.get(a.kind) as number) - (rank.get(b.kind) as number) ||
      cmp(a.id, b.id) ||
      cmp(a.target ?? '', b.target ?? ''),
  )
}
