import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { DeliverableSpec, PinnedDeliverable } from '../deliverables/types.ts'
import type { StepGraph } from '../flows/steps.ts'
import { principalId } from '../principals/types.ts'
import { fail, ok, type Result } from '../result.ts'
import { dateString, workspaceRef } from '../schema/common.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import {
  blobObjectId,
  type GitReadOptions,
  OBJECT_ID_RE,
  readHeadCommit,
  readPatrolTree,
  type TreeEntry,
} from './git-read.ts'
import {
  type BrokenNorm,
  brokenNorm,
  checkNormBudget,
  NORMS_SECTION_MAX_BYTES,
  type NormPin,
  type NormRecord,
  normBudgetMessage,
  normsSectionBytes,
  packNorms,
  requiredFieldsOf,
} from './norms.ts'
import {
  classifyBrainPath,
  classifyEntryId,
  PLAYBOOK_READS_MAX,
  pathToEntryId,
  SKILL_ENTRY,
  SKILL_NAME_RE,
  skillRootOf,
  TIER_DIRS,
} from './paths.ts'
import {
  type Playbook,
  type PlaybookPageFact,
  type PlaybookProblem,
  parsePlaybook,
  playbookIssues,
  playbookProblemText,
  playbookRefProblems,
} from './playbook.ts'
import { isCurrent, SKILL_FILES_MAX, type SkillHeader, validateKbFile } from './schema.ts'
import { pinSkill, SKILLS_PER_TASK_MAX, type SkillPin } from './skills.ts'
import { pageVersionsAt } from './versions.ts'

/**
 * 规范与技能随任务固定（add-reviewed-knowledge design D8、D9、D15）。
 *
 * - **快照**：中枢在建任务的同步写段之前 `await` 一份按 `brain` 当前提交解析好的快照（规范集合、技能记录）。
 *   只缓存解析结果、按提交号缓存；生效日期、是否适用、交付要求里哪些必填每次建任务时现判。
 * - **固定**：同步段里用 `taskKnowledgeOf` 从快照构造 `task.created.knowledge`，以取快照那一刻的提交为准，
 *   不重取、不循环核对。快照只固定知识内容，不固定调用方资格与任务状态：等待之后照常按现状复核。
 * - **出口**：提交号、树编号、正文摘要只给本人；给别的读者一律用 `publicTaskKnowledge`。
 */

// ---------- 事件里的 `knowledge`（D15） ----------

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, '应为 64 位小写十六进制 SHA-256')
export const objectId = z.string().regex(OBJECT_ID_RE, '应为 40 或 64 位小写十六进制的 git 对象号')

const normCheckSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('hint') }),
    z.strictObject({
      kind: z.literal('fields'),
      fields: z.array(z.string().min(1)).min(1).meta({ description: '交齐就算核过的必填字段' }),
    }),
    z.strictObject({ kind: z.literal('reviewer'), role: principalId }),
    z.strictObject({ kind: z.literal('human') }),
    z.strictObject({ kind: z.literal('checker'), id: z.string().min(1), label: z.string() }),
  ])
  .meta({
    description:
      '怎么核（建任务时固定）：hint 提醒，不拦（规范文件里写 remind）；fields 由程序核这几个必填字段；reviewer 交结果后由这个角色核。human、checker 只在升级前的任务里有',
  })

const normPinShape = {
  id: z.string().regex(/^norms\/[a-z0-9][a-z0-9-]{0,63}$/),
  version: z.number().int().min(1),
  effective_on: dateString,
  text: z.string(),
  check: normCheckSchema,
}

export const normPinSchema = z
  .strictObject({ ...normPinShape, digest: sha256Hex.meta({ description: '规范文件的 sha256' }) })
  .meta({ description: '固定的一条规范' }) satisfies z.ZodType<NormPin>
export type NormPinned = z.infer<typeof normPinSchema>

const pageVersion = z
  .number()
  .int()
  .min(1)
  .nullable()
  .meta({ description: '第几版：改动过这一页的提交有几次；算不出为空' })
/** 所属项目，全局是 `ws/global`。 */
const pageWorkspace = workspaceRef.meta({ description: '固定时属于哪个项目；全局是 ws/global' })
/** 固定的一页在事件和给人看的副本里都有的三样；`task.page_read` 也用它。 */
export const pinnedPageShape = {
  id: z
    .string()
    .refine((s) => ['internal', 'skill'].includes(classifyEntryId(s)?.kind ?? ''), {
      message: '要是内部知识或技能的标识',
    })
    .meta({ description: '做法或必读页的标识' }),
  version: pageVersion,
  content: objectId.meta({ description: '内容编号：笔记是文件的、技能是整个文件夹的 git 对象号' }),
}
export const pinnedPageSchema = z
  .strictObject({ ...pinnedPageShape, workspace: pageWorkspace })
  .meta({ description: '固定的一页做法或必读页' })
export type PinnedPage = z.infer<typeof pinnedPageSchema>

const skillPinShape = {
  id: z.string().regex(/^skills\/[a-z0-9]+(?:-[a-z0-9]+)*$/),
  version: z
    .union([z.string(), z.number().int().min(1)])
    .nullable()
    .meta({ description: '第几版（数字）；算不出为空。升级前的任务是技能自己写的文字或空' }),
  description: z.string().meta({ description: '描述的短副本（不超过 200 字节）' }),
}

const skillPinSchema = z
  .strictObject({
    ...skillPinShape,
    tree: objectId.meta({ description: '固定时技能文件夹的树编号' }),
    workspace: pageWorkspace.optional(),
  })
  .meta({ description: '固定的一个技能' }) satisfies z.ZodType<SkillPin>

/**
 * `task.created.knowledge`：只由中枢计算，任何请求模式都不接受它。读不到知识库时 `state: 'unavailable'`，
 * 这时没有提交号、规范与技能。规范整节 3072 字节、技能最多 3 个在写入收口核对（`taskKnowledgeWriteProblem`），
 * 重放只验结构。
 */
export const taskKnowledgeSchema = z
  .discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('ok'),
      commit: objectId
        .nullable()
        .meta({ description: '取快照时 brain 的当前提交；还没有提交时为空' }),
      norms: z.array(normPinSchema),
      norms_omitted: z.number().int().min(0).meta({ description: '放不下而整条省略的规范条数' }),
      skills: z.array(skillPinSchema),
      playbook: pinnedPageSchema.optional().meta({ description: '按哪一页做法建的任务' }),
      reads: z
        .array(pinnedPageSchema)
        .min(1)
        .max(PLAYBOOK_READS_MAX)
        .optional()
        .meta({ description: '这页做法写的必读页' }),
      norms_broken: z
        .array(
          z.strictObject({
            id: z.string().min(1),
            problem: z.string().min(1).meta({ description: '哪一处写坏了' }),
          }),
        )
        .min(1)
        .optional()
        .meta({ description: '适用这张任务、但文件写坏了没带上的规范；只有中枢自动建的任务会有' }),
    }),
    z.strictObject({
      state: z.literal('unavailable'),
      commit: z.null(),
      norms: z.array(normPinSchema).max(0),
      norms_omitted: z.literal(0),
      skills: z.array(skillPinSchema).max(0),
    }),
  ])
  .meta({
    title: 'Task knowledge',
    description: '建任务时由中枢固定的规范与技能（add-reviewed-knowledge D8、D9）；调用方不能提供',
  })
export type TaskKnowledge = z.infer<typeof taskKnowledgeSchema>

const publicPageSchema = z.strictObject({
  id: pinnedPageShape.id,
  version: pinnedPageShape.version,
})

/** 给本人以外的读者看的 `knowledge`：去掉提交号、规范的正文摘要与技能的树编号（D7"提交号只给本人"）。 */
export const publicTaskKnowledgeSchema = z
  .strictObject({
    state: z.enum(['ok', 'unavailable']),
    norms: z.array(z.strictObject(normPinShape)),
    norms_omitted: z.number().int().min(0),
    skills: z.array(z.strictObject(skillPinShape)),
    playbook: publicPageSchema.optional(),
    reads: z.array(publicPageSchema).optional(),
  })
  .meta({
    title: 'Task knowledge (public)',
    description: '建任务时固定的规范与技能；不含提交号、树编号与正文摘要',
  })
export type PublicTaskKnowledge = z.infer<typeof publicTaskKnowledgeSchema>

/** `canRead` 是这位读者读得到哪几页（`kb/pinned.ts`）：读不到的整条去掉，也不写少了几条。 */
export function publicTaskKnowledge(
  k: TaskKnowledge | PublicTaskKnowledge,
  canRead: (id: string) => boolean,
): PublicTaskKnowledge {
  const { playbook, reads } = k.state === 'ok' ? k : {}
  const shown = (pages: readonly { id: string; version: number | null }[]) =>
    pages.filter((p) => canRead(p.id)).map(({ id, version }) => ({ id, version }))
  const [book] = playbook === undefined ? [] : shown([playbook])
  const must = shown(reads ?? [])
  return {
    state: k.state,
    norms: k.norms.map(({ id, version, effective_on, text, check }) => ({
      id,
      version,
      effective_on,
      text,
      check,
    })),
    norms_omitted: k.norms_omitted,
    skills: k.skills
      .filter((s) => canRead(s.id))
      .map(({ id, version, description }) => ({ id, version, description })),
    ...(book === undefined ? {} : { playbook: book }),
    ...(must.length === 0 ? {} : { reads: must }),
  }
}

/** 读不到知识库时固定的那一份。 */
export const UNAVAILABLE_KNOWLEDGE: TaskKnowledge = {
  state: 'unavailable',
  commit: null,
  norms: [],
  norms_omitted: 0,
  skills: [],
}

/**
 * 写入收口（D15）：非试单的交付任务新写入的 `task.created` 必须带 `knowledge`，规范整节按最终编码不超过
 * 3072 字节、技能不超过 3 个、技能与合同里写的一致；试单不带。重放不调用它。返回问题说明，合法时为 null。
 */
export function taskKnowledgeWriteProblem(payload: {
  contract: {
    kind: string
    trial?: unknown
    skills?: readonly string[] | undefined
    playbook?: string | undefined
  }
  knowledge?: TaskKnowledge | undefined
}): string | null {
  const c = payload.contract
  const k = payload.knowledge
  if (c.trial !== undefined) {
    return k === undefined ? null : '试单的 task.created 不带 knowledge'
  }
  if (k === undefined) {
    return '交付任务的 task.created 必须带中枢算好的 knowledge：建单入口要在同步写段之前 await 知识快照（KnowledgeSnapshots.take），再用 taskKnowledgeOf 构造'
  }
  if (normsSectionBytes(k.norms, k.norms_omitted) > NORMS_SECTION_MAX_BYTES) {
    return `knowledge 里的规范整节超过 ${NORMS_SECTION_MAX_BYTES} 字节`
  }
  if (k.skills.length > SKILLS_PER_TASK_MAX) {
    return `knowledge 里的技能超过 ${SKILLS_PER_TASK_MAX} 个`
  }
  const wanted = (c.skills ?? []).map((name) => `skills/${name}`)
  const pinned = k.skills.map((s) => s.id)
  if (wanted.length !== pinned.length || wanted.some((id, i) => id !== pinned[i])) {
    return 'knowledge 里的技能要与合同里写的技能一一对应'
  }
  if (k.skills.some((s) => s.workspace === undefined)) return 'knowledge 里的技能要带所属项目'
  const book = k.state === 'ok' ? k.playbook : undefined
  if (book?.id !== (c.playbook === undefined ? undefined : `skills/${c.playbook}`)) {
    return 'knowledge 里的做法要与合同里写的做法一致'
  }
  const reads = k.state === 'ok' ? (k.reads ?? []) : []
  if (book === undefined && reads.length > 0) return '没有做法的任务不能带必读页'
  const pages = [...(book === undefined ? [] : [book]), ...reads, ...k.skills].map((p) => p.id)
  if (new Set(pages).size !== pages.length) return '做法、必读页、指定的技能不能是同一页'
  return null
}

// ---------- 快照（D8"建单时取一份快照"） ----------

/** 快照里的一个技能文件夹：合法的才有固定记录。 */
export interface KnowledgeSkill {
  name: string
  /** 所属项目；全局为 null。 */
  workspace: string | null
  /** 合法（入口格式对、文件不超过 50 个、没有符号链接等）时的固定记录；不合法为 null。 */
  pin: SkillPin | null
  /** 正文里的"怎么跑"；没有这个代码块为 null。 */
  run: SkillRun | null
}

/** 一页做法在这个提交里的"怎么跑"。`problems` 不为空就不能用来建任务。 */
export interface SkillRun extends Pick<Playbook, 'opens' | 'deliverable' | 'graph' | 'post'> {
  /** 全部必读页，每一步另写的也在。 */
  reads: string[]
  problems: PlaybookProblem[]
}

/** 快照里的一条内部知识：能当必读页。 */
export interface KnowledgeNote {
  id: string
  /** 所属项目；全局是 `ws/global`。 */
  workspace: string
  current: boolean
  /** 文件的 git 对象号。 */
  content: string
  version: number | null
}

export type KnowledgeSnapshot =
  | {
      state: 'ok'
      /** 当前提交；`brain` 还没有任何提交时为 null（没有规范与技能）。 */
      commit: string | null
      /** 这个提交里格式合法的规范（不看日期与适用）。 */
      norms: readonly NormRecord[]
      /** 这个提交里写坏了的规范。 */
      norms_broken: readonly BrokenNorm[]
      skills: ReadonlyMap<string, KnowledgeSkill>
      /** 这个提交里格式合法的内部知识，键是标识。 */
      notes: ReadonlyMap<string, KnowledgeNote>
    }
  | { state: 'unavailable' }

/** 一个技能文件夹在提交里的样子：入口与全部文件都是允许的普通文件或目录，文件数不超过 50。 */
function skillTreeOk(
  root: string,
  entries: readonly TreeEntry[],
  blobs: ReadonlyMap<string, Buffer>,
): boolean {
  const inside = entries.filter((e) => e.path.startsWith(`${root}/`))
  if (inside.some((e) => !e.allowed)) return false
  const files = inside.filter((e) => e.type === 'blob')
  if (files.length > SKILL_FILES_MAX) return false
  return files.every((f) => {
    const p = classifyBrainPath(f.path)
    const bytes = blobs.get(f.oid)
    return (
      p.kind === 'skill' ||
      (p.kind === 'skill_file' && bytes !== undefined && validateKbFile(f.path, bytes).ok)
    )
  })
}

/** 这个提交里的文件，换上还没写进去的那一处。 */
function changedTree(
  tree: readonly TreeEntry[],
  blobs: Map<string, Buffer>,
  commit: string,
  { path, text }: { path: string; text: string | null },
): TreeEntry[] {
  const rest = tree.filter((e) => e.path !== path)
  if (text === null) return rest
  const bytes = Buffer.from(text, 'utf8')
  const oid = blobObjectId(bytes, commit)
  blobs.set(oid, bytes)
  const root = skillRootOf(path)
  return [
    ...rest,
    ...(root === null || rest.some((e) => e.path === root)
      ? []
      : [{ path: root, mode: '040000', type: 'tree', oid, allowed: true }]),
    { path, mode: '100644', type: 'blob', oid, allowed: true },
  ]
}

/**
 * 按某个提交解析规范与技能（只读：列树、按提交读文件，经 `git-read.ts`）。格式不合法的规范另记在 `norms_broken`；
 * 技能文件夹不合法时记下名字与项目（项目读不出为 null）但没有固定记录。git 读不出时返回失败。
 * `change` 是还没写进去的一处改动（`text` 为 null 是删掉）：算改完以后的样子，不能拿去固定。
 */
export async function readKnowledgeAt(
  brainDir: string,
  commit: string,
  opts: GitReadOptions = {},
  change?: { path: string; text: string | null },
): Promise<Result<Extract<KnowledgeSnapshot, { state: 'ok' }>>> {
  const listed = await readPatrolTree(brainDir, commit, opts, 'knowledge')
  if (!listed.ok) return listed
  const { blobs } = listed.data
  const entries =
    change === undefined ? listed.data.tree : changedTree(listed.data.tree, blobs, commit, change)
  const normPaths = entries.filter(
    (e) => e.type !== 'tree' && classifyBrainPath(e.path).kind === 'norm',
  )

  const roots = entries.filter(
    (e) =>
      e.type === 'tree' &&
      e.allowed &&
      e.path.startsWith(`${TIER_DIRS.skill}/`) &&
      SKILL_NAME_RE.test(e.path.slice(TIER_DIRS.skill.length + 1)),
  )
  const norms: NormRecord[] = []
  const norms_broken: BrokenNorm[] = []
  for (const { path, oid, allowed } of normPaths) {
    const id = pathToEntryId(path) as string
    const bytes = allowed ? blobs.get(oid) : undefined
    if (!bytes) {
      norms_broken.push(brokenNorm(id, '', '它不是普通文件，请换成普通的文件'))
      continue
    }
    const parsed = validateKbFile(path, bytes)
    if (!parsed.ok) {
      norms_broken.push(brokenNorm(id, bytes.toString('utf8'), parsed.error.message))
      continue
    }
    if (parsed.data.tier !== 'norm') continue
    norms.push({
      id: parsed.data.id,
      header: parsed.data.header,
      text: parsed.data.body.trim(),
      digest: createHash('sha256').update(bytes).digest('hex'),
    })
  }
  const versions = await pageVersionsAt(brainDir, commit, opts)
  const notes = new Map<string, KnowledgeNote>()
  for (const { path, oid, type, allowed } of entries) {
    if (type !== 'blob' || !allowed || classifyBrainPath(path).kind !== 'internal') continue
    const bytes = blobs.get(oid)
    const parsed = bytes ? validateKbFile(path, bytes) : null
    if (!parsed?.ok || parsed.data.tier !== 'internal') continue
    const { id, header } = parsed.data
    notes.set(id, {
      id,
      workspace: header.workspace ?? GLOBAL_WORKSPACE_REF,
      current: isCurrent(parsed.data),
      content: oid,
      version: versions?.get(path) ?? null,
    })
  }
  const skills = new Map<string, KnowledgeSkill>()
  const books = new Map<string, Playbook>()
  for (const root of roots) {
    const name = root.path.slice(TIER_DIRS.skill.length + 1)
    const entryPath = `${root.path}/${SKILL_ENTRY}`
    const entry = entries.find((e) => e.path === entryPath)
    let header: SkillHeader | null = null
    if (entry?.type === 'blob' && entry.allowed) {
      const bytes = blobs.get(entry.oid)
      const parsed = bytes ? validateKbFile(entryPath, bytes) : null
      if (bytes && parsed?.ok && parsed.data.tier === 'skill') {
        header = parsed.data.header
        const book = parsePlaybook({
          text: bytes.toString('utf8'),
          body: parsed.data.body,
          header,
        })
        if (book !== null) books.set(name, book)
      }
    }
    const workspace = header?.metadata?.workspace
    const valid = header !== null && skillTreeOk(root.path, entries, blobs)
    skills.set(name, {
      name,
      workspace: typeof workspace === 'string' ? workspace : null,
      pin:
        valid && header !== null
          ? pinSkill(header, root.oid, versions?.get(root.path) ?? null)
          : null,
      run: null,
    })
  }
  const pageOf = (id: string): PlaybookPageFact | null => {
    if (!id.startsWith('skills/')) return notes.get(id) ?? null
    const skill = skills.get(id.slice('skills/'.length))
    return skill?.pin ? { workspace: skill.workspace ?? GLOBAL_WORKSPACE_REF, current: true } : null
  }
  for (const [name, book] of books) {
    const skill = skills.get(name) as KnowledgeSkill
    const self = { id: `skills/${name}`, workspace: skill.workspace ?? GLOBAL_WORKSPACE_REF }
    skill.run = {
      opens: book.opens,
      deliverable: book.deliverable,
      graph: book.graph,
      post: book.post,
      reads: [...new Set(book.reads.map((r) => r.id))],
      problems: playbookIssues(book, playbookRefProblems(self, book.reads, pageOf)),
    }
  }
  norms.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return ok({ state: 'ok', commit, norms, norms_broken, skills, notes })
}

export interface KnowledgeSnapshots {
  /** 取一份快照：读当前提交，按提交号取缓存的解析结果（没有就解析）。读不到知识库时 `unavailable`。 */
  take(): Promise<KnowledgeSnapshot>
}

/** 仓库还没有任何提交时的快照。 */
export const EMPTY_KNOWLEDGE: KnowledgeSnapshot = {
  state: 'ok',
  commit: null,
  norms: [],
  norms_broken: [],
  skills: new Map(),
  notes: new Map(),
}

/** 最多缓存几个提交的解析结果。 */
const SNAPSHOT_CACHE_MAX = 4

/** 中枢的快照来源（每个 `brain` 一份）：按提交号缓存解析结果。 */
export function knowledgeSnapshots(
  brainDir: string,
  opts: GitReadOptions = {},
): KnowledgeSnapshots {
  const cache = new Map<string, Extract<KnowledgeSnapshot, { state: 'ok' }>>()
  return {
    async take() {
      const head = await readHeadCommit(brainDir, opts)
      if (!head.ok) return { state: 'unavailable' }
      if (head.data === null) return EMPTY_KNOWLEDGE
      const hit = cache.get(head.data)
      if (hit) return hit
      const read = await readKnowledgeAt(brainDir, head.data, opts)
      if (!read.ok) return { state: 'unavailable' }
      cache.set(head.data, read.data)
      while (cache.size > SNAPSHOT_CACHE_MAX) cache.delete(cache.keys().next().value as string)
      return read.data
    },
  }
}

// ---------- 用快照构造 `knowledge`（同步段里调用） ----------

/** 谁在建这张任务（技能对谁可见）：本人与中枢看得到全部；角色按它此刻的项目范围。 */
export type KnowledgeCreator =
  | { kind: 'user' }
  | { kind: 'hub' }
  | { kind: 'role'; workspaces: readonly string[] }

export interface TaskKnowledgeInput {
  workspace: string
  /** 这张任务固定的约定副本：规范按约定名判适用，由程序核的字段要在它的必填里。 */
  deliverable: Pick<PinnedDeliverable, 'name' | 'spec'>
  /** 中枢本地当天，`YYYY-MM-DD`。 */
  today: string
  /** 合同里指定的技能名（0–3 个）。 */
  skills?: readonly string[]
  /** 按哪页做法做（`playbookOf` 的结果）。 */
  book?: PinnedPlaybook
  creator: KnowledgeCreator
}

/** 一页能用来开普通任务的做法：编好的交付要求，固定的做法页和必读页。 */
export interface PinnedPlaybook {
  opens: 'task'
  deliverable: { name: string; spec: DeliverableSpec }
  /** 写了由哪个岗位做；没写为 null。 */
  post: string | null
  playbook: PinnedPage
  reads: PinnedPage[]
}
/** 一页开出来是一次运行的做法；`reads` 是各步必读页去重后的全部。 */
export interface PinnedRunPage {
  opens: 'run'
  graph: StepGraph
  playbook: PinnedPage
  reads: PinnedPage[]
}

/** 读不到知识库时按做法建不了任务。 */
export const PLAYBOOK_UNAVAILABLE_MESSAGE = '现在读不到知识库，按做法建不了任务，请稍后再试'

const badPlaybook = (message: string): Result<never> =>
  fail('usage', 'invalid_arguments', message, [
    { field: 'playbook', code: 'invalid_field', message },
  ])

/**
 * 从快照取一页做法（add-playbook-pages P1、P3；add-playbook-flows F1）：写法合法、属于全局或任务的项目、必读页都现行，
 * 才能用来建任务。开出来是普通任务还是一次运行，看 `opens`。
 */
export function playbookOf(
  snap: KnowledgeSnapshot,
  name: string,
  workspace: string,
): Result<PinnedPlaybook | PinnedRunPage> {
  if (snap.state === 'unavailable')
    return fail('retryable', 'hub_busy', PLAYBOOK_UNAVAILABLE_MESSAGE)
  const skill = snap.skills.get(name)
  if (!skill?.pin) return badPlaybook(skillMissingMessage(name))
  if (skill.workspace !== null && skill.workspace !== workspace)
    return badPlaybook(`做法 ${name} 属于别的项目，这个项目不能用`)
  if (skill.run === null)
    return badPlaybook(`技能 ${name} 里没有“怎么跑”，只供参考，不能用来建任务`)
  const { deliverable, graph, reads, problems } = skill.run
  if (problems.length > 0)
    return badPlaybook(
      `做法 ${name} 现在不能用来建任务，请先改好：${problems.map(playbookProblemText).join('；')}`,
    )
  const pinned = {
    playbook: pinPage(snap, `skills/${name}`),
    reads: reads.map((id) => pinPage(snap, id)),
  }
  if (graph !== null) return ok({ opens: 'run', graph, ...pinned })
  return ok({
    opens: 'task',
    deliverable: deliverable as NonNullable<typeof deliverable>,
    post: skill.run.post,
    ...pinned,
  })
}

/** 固定一页；调用方已经核过它在：不是笔记就是这个提交里合法的技能。 */
function pinPage(snap: Extract<KnowledgeSnapshot, { state: 'ok' }>, id: string): PinnedPage {
  const note = snap.notes.get(id)
  if (note !== undefined) {
    const { content, version, workspace } = note
    return { id, content, version, workspace }
  }
  const page = snap.skills.get(id.slice('skills/'.length)) as KnowledgeSkill
  const { tree, version, workspace } = page.pin as SkillPin
  return { id, content: tree, version: version as number | null, workspace: workspace as string }
}

/** 读不到知识库时，不知道要守哪些规范，本人和角色都建不了任务。 */
export const NORMS_UNAVAILABLE_MESSAGE =
  '现在读不到知识库，没法知道这张任务要守哪些规范，请稍后再试'
/** 规范说不清时的说明：哪一条、怎么改。 */
export const normsUnclearMessage = (gaps: readonly { id?: string; problem: string }[]): string =>
  `有 ${gaps.length} 条规范说不清，请先改好再来：${gaps
    .map((g) => (g.id === undefined ? g.problem : `${g.id}：${g.problem}`))
    .join('；')}`
const UNPLACED_NORM = '有一条规范写坏了，看不出它管哪个项目，请使用者检查'
export const skillMissingMessage = (name: string) => `技能 ${name} 不存在`

/** 技能对建任务的人可见：本人与中枢都可见；角色要能进它所属的项目（全局技能要有 ws/global）。 */
function skillVisible(skill: KnowledgeSkill, creator: KnowledgeCreator): boolean {
  if (creator.kind !== 'role') return true
  return creator.workspaces.includes(skill.workspace ?? GLOBAL_WORKSPACE_REF)
}

/**
 * 从快照构造这张任务的 `knowledge`（D8、D9）：规范按当天、项目、约定现判适用并打包进 3072 字节；
 * 指定的技能必须在快照里、合法、全局或属于任务的项目、对建任务的人可见，否则 `invalid_arguments`
 * （对角色而言看不到与不存在相同）。
 *
 * 规范说不清（读不到知识库，或有适用的规范带不上）时，本人和角色开的拒绝；中枢自动开的照常，带不上的记进
 * `norms_broken`。运行开始时每一步也用它（`pinned-run.ts`）。
 */
export function taskKnowledgeOf(
  snap: KnowledgeSnapshot,
  input: TaskKnowledgeInput,
): Result<TaskKnowledge> {
  const names = input.skills ?? []
  const hub = input.creator.kind === 'hub'
  if (snap.state === 'unavailable')
    return hub
      ? ok(UNAVAILABLE_KNOWLEDGE)
      : fail('retryable', 'hub_busy', NORMS_UNAVAILABLE_MESSAGE)
  const skills: SkillPin[] = []
  const { book } = input
  const pages = book === undefined ? [] : [book.playbook, ...book.reads].map((p) => p.id)
  for (const name of names) {
    if (pages.includes(`skills/${name}`)) {
      const message = `${name} 已经是做法或它的必读页，不用再指定`
      return fail('usage', 'invalid_arguments', message, [
        { field: 'skills', code: 'invalid_field', message },
      ])
    }
    const skill = snap.skills.get(name)
    if (
      skill === undefined ||
      skill.pin === null ||
      (skill.workspace !== null && skill.workspace !== input.workspace) ||
      !skillVisible(skill, input.creator)
    ) {
      const message = skillMissingMessage(name)
      return fail('usage', 'invalid_arguments', message, [
        { field: 'skills', code: 'invalid_field', message },
      ])
    }
    skills.push(skill.pin)
  }
  const pack = packNorms(snap.norms, snap.norms_broken, {
    workspace: input.workspace,
    deliverable: input.deliverable.name,
    today: input.today,
    required: requiredFieldsOf(input.deliverable.spec),
  })
  const gaps = pack.gaps.map(({ id, problem, unplaced }) =>
    unplaced && input.creator.kind === 'role' ? { problem: UNPLACED_NORM } : { id, problem },
  )
  if (!hub && gaps.length > 0)
    return fail('failure', 'norms_unclear', normsUnclearMessage(gaps), { norms: gaps })
  return ok({
    state: 'ok',
    commit: snap.commit,
    norms: pack.pins,
    norms_omitted: pack.omitted,
    skills,
    ...(book === undefined ? {} : { playbook: book.playbook }),
    ...(book === undefined || book.reads.length === 0 ? {} : { reads: book.reads }),
    ...(pack.gaps.length === 0
      ? {}
      : { norms_broken: pack.gaps.map(({ id, problem }) => ({ id, problem })) }),
  })
}

// ---------- 写入时的预算（D8；第 6 节挂到批准与本人写入上） ----------

/**
 * `norm_budget_exceeded` 的检查（D8"预算在写入时守住"）：把全部已批准的规范（当前提交加这一处变更）当作同时生效，
 * 有组合超过 3072 字节时返回 409 `norm_budget_exceeded`，说明超得最多的那个组合（哪个项目和约定、超了多少），
 * `details.overflows` 列出全部超了的组合。没有超的返回 `ok(null)`。
 */
export function normBudgetCheck(norms: readonly NormRecord[]): Result<null> {
  const over = checkNormBudget(norms)
  const first = over[0]
  if (first === undefined) return ok(null)
  return fail('failure', 'norm_budget_exceeded', normBudgetMessage(first), {
    overflows: over.map((o) => ({
      workspace: o.workspace,
      deliverable: o.deliverable,
      bytes: o.bytes,
      over: o.over,
    })),
  })
}
