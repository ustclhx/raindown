import {
  classifyBrainPath,
  entryWorkspaces,
  parseFrontmatter,
  pathToEntryId,
  raindownPaths,
  readFileAt,
  readHeadCommit,
  readPatrolTree,
  readSkillPin,
  researchHead,
  researchHeader,
  type TaskKnowledge,
  type TreeEntry,
  type TrustedEntry,
  trustedEntryOf,
} from '@raindown/core'
import type { PinnedNormView, PinnedSkillView, TaskKnowledgeView } from './task-views.tsx'
import { webWording } from './wording.tsx'

/**
 * 知识页读的是 `brain` 的**当前提交**（add-reviewed-knowledge D16）：任务固定规范与技能、批准知识修改都以提交为准，
 * 没提交的改动还没生效，首页另有一句提示。只经 `@raindown/core` 的只读 git 函数读，不另起进程。
 *
 * 外部调研只读头部（标题、摘要、项目、出处、到期日），正文只在它自己的条目页现读。
 */

/** 外部调研的一条（头部字段都是外部写来的文字，显示前要经出口、清洗、遮蔽）。 */
export interface ResearchItem {
  id: string
  workspace: string
  title: string
  summary: string
  sources: string[]
  written_by: string
  written_at: string
  expires_on: string
  /** 过了保质期（`expires_on` 早于今天）。 */
  expired: boolean
}

/** 技能里除 `SKILL.md` 以外的一个文件。 */
export interface AttachmentItem {
  id: string
  /** 所属技能的标识（`skills/<名>`）。 */
  skill: string
}

export type KbSnapshot =
  | {
      ok: true
      /** 四级里格式不对、列不出来的条目的标识。 */
      broken: Record<'norm' | 'internal' | 'skill' | 'research', string[]>
      /** 当前提交；还没有任何提交时为 null。 */
      commit: string | null
      /** 合法的规范、内部知识、技能入口，按标识排序。 */
      entries: TrustedEntry[]
      attachments: AttachmentItem[]
      research: ResearchItem[]
      /** 这次读到的整棵树（同一次请求里巡检照这份，不再读一遍）；没有提交时为 null。 */
      tree: { tree: TreeEntry[]; blobs: Map<string, Buffer> } | null
    }
  | { ok: false }

/** 外部调研的头部（不读正文）。格式不对的返回 null，不列出。 */
function researchOf(id: string, bytes: Buffer, today: string): ResearchItem | null {
  const head = researchHead(bytes).toString('utf8')
  const parsed = parseFrontmatter(`${head}\n`)
  if (!parsed.ok) return null
  const h = researchHeader.safeParse(parsed.data.data)
  if (!h.success) return null
  return {
    id,
    workspace: h.data.workspace,
    title: h.data.title,
    summary: h.data.summary,
    sources: h.data.sources,
    written_by: h.data.written_by,
    written_at: h.data.written_at,
    expires_on: h.data.expires_on,
    expired: h.data.expires_on < today,
  }
}

/** 读 `brain` 当前提交里的四级条目。读不到（没初始化、不是仓库、git 失败）返回 `{ ok: false }`。 */
export async function readKbSnapshot(home: string, today: string): Promise<KbSnapshot> {
  const brain = raindownPaths(home).brain
  const head = await readHeadCommit(brain)
  if (!head.ok) return { ok: false }
  const broken = {
    norm: [] as string[],
    internal: [] as string[],
    skill: [] as string[],
    research: [] as string[],
  }
  if (head.data === null) {
    return {
      ok: true,
      commit: null,
      entries: [],
      attachments: [],
      research: [],
      broken,
      tree: null,
    }
  }
  const tree = await readPatrolTree(brain, head.data, {})
  if (!tree.ok) return { ok: false }
  const entries: TrustedEntry[] = []
  const attachments: AttachmentItem[] = []
  const research: ResearchItem[] = []
  for (const e of tree.data.tree) {
    if (e.type !== 'blob' || !e.allowed) continue
    const p = classifyBrainPath(e.path)
    const bytes = tree.data.blobs.get(e.oid)
    if (bytes === undefined) {
      if (p.kind in broken)
        broken[p.kind as keyof typeof broken].push(pathToEntryId(e.path) ?? e.path)
      continue
    }
    if (p.kind === 'norm' || p.kind === 'internal' || p.kind === 'skill') {
      const r = trustedEntryOf(e.path, bytes)
      if (r.ok) entries.push(r.entry)
      else broken[p.kind].push(pathToEntryId(e.path) ?? e.path)
    } else if (p.kind === 'skill_file') {
      const id = pathToEntryId(e.path)
      if (id !== null) attachments.push({ id, skill: `skills/${e.path.split('/')[1]}` })
    } else if (p.kind === 'research') {
      const id = pathToEntryId(e.path)
      const item = id === null ? null : researchOf(id, bytes, today)
      if (item) research.push(item)
      else broken.research.push(id ?? e.path)
    }
  }
  const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return {
    ok: true,
    commit: head.data,
    entries: entries.sort(byId),
    // 技能附件只列入口合法的技能里的。
    attachments: attachments.filter((a) => entries.some((x) => x.id === a.skill)).sort(byId),
    research: research.sort(byId),
    broken,
    tree: tree.data,
  }
}

/** 条目属于哪个项目：全局为 null。 */
export const entryWorkspace = (e: TrustedEntry): string | null => entryWorkspaces(e)[0] ?? null

/** 外部调研的正文（只在它自己的条目页读）。读不到返回 null。 */
export async function readResearchBody(
  home: string,
  commit: string,
  id: string,
): Promise<string | null> {
  const brain = raindownPaths(home).brain
  const r = await readFileAt(brain, { commit }, `${id}.md`)
  if (!r.ok) return null
  const parsed = parseFrontmatter(r.data.text)
  return parsed.ok ? parsed.data.body : null
}

/** 技能里一个文件的全文（只在它自己的条目页读）。读不到是 null，图片这类不是文字的是 `not_text`。 */
export async function readAttachmentText(
  home: string,
  commit: string,
  id: string,
): Promise<{ text: string } | 'not_text' | null> {
  const brain = raindownPaths(home).brain
  const r = await readFileAt(brain, { commit }, id)
  if (r.ok) return { text: r.data.text }
  return r.error.code === 'not_text' ? 'not_text' : null
}

/**
 * 任务页"规范与技能"（add-reviewed-knowledge D9、D10）：建单事件里固定的那份，加上每一项在知识库当前提交里的情况
 * （还是这一版、已有新版、已不在、现在读不到）。旧任务没有 `knowledge` 时是 `missing`，不当作"没有规范"。
 */
export async function taskKnowledgeView(
  home: string,
  today: string,
  fixed: TaskKnowledge | undefined,
): Promise<TaskKnowledgeView> {
  if (fixed === undefined) return { state: 'missing' }
  if (fixed.state === 'unavailable') return { state: 'unavailable' }
  const snap =
    fixed.norms.length > 0 || fixed.skills.length > 0 ? await readKbSnapshot(home, today) : null
  const current = snap?.ok ? snap : null
  const normNow = (id: string, version: number): PinnedNormView['now'] => {
    if (current === null) return 'unknown'
    const e = current.entries.find((x) => x.id === id)
    if (e?.tier !== 'norm') return 'gone'
    return e.header.version > version ? 'newer' : 'same'
  }
  const skills: PinnedSkillView[] = []
  for (const s of fixed.skills) {
    let now: PinnedSkillView['now'] = 'unknown'
    if (current !== null) {
      if (current.commit === null) now = 'gone'
      else {
        const pin = await readSkillPin(
          raindownPaths(home).brain,
          current.commit,
          s.id.slice('skills/'.length),
        )
        now = pin.ok
          ? pin.data.tree === s.tree
            ? 'same'
            : 'newer'
          : pin.error.code === 'not_found'
            ? 'gone'
            : 'unknown'
      }
    }
    skills.push({ id: s.id, version: s.version, description: s.description, now })
  }
  // 规范的标题：建单时没存，取知识库里现在的（读不到或已删时为 null，页面写标识）。
  const titleOf = (id: string): string | null => {
    const e = current?.entries.find((x) => x.id === id)
    return e?.tier === 'norm' ? e.header.title : null
  }
  return {
    state: 'ok',
    norms: fixed.norms.map((n) => ({
      id: n.id,
      title: titleOf(n.id),
      version: n.version,
      effective_on: n.effective_on,
      text: n.text,
      checked_by: n.check.kind === 'checker' ? webWording(n.check.label) : null,
      now: normNow(n.id, n.version),
    })),
    omitted: fixed.norms_omitted,
    skills,
  }
}
