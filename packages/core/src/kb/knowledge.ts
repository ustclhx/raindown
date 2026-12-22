import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { PinnedDeliverable } from '../deliverables/types.ts'
import { fail, ok, type Result } from '../result.ts'
import { dateString } from '../schema/common.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import {
  type GitReadOptions,
  listTreeAtCommit,
  OBJECT_ID_RE,
  readFileAt,
  readHeadCommit,
  type TreeEntry,
} from './git-read.ts'
import {
  checkNormBudget,
  DEFAULT_NORM_LABELS,
  NORMS_SECTION_MAX_BYTES,
  type NormLabels,
  type NormPin,
  type NormRecord,
  normBudgetMessage,
  normsSectionBytes,
  packNorms,
} from './norms.ts'
import { classifyBrainPath, SKILL_ENTRY, SKILL_NAME_RE, TIER_DIRS } from './paths.ts'
import { SKILL_FILES_MAX, type SkillHeader, validateKbFile } from './schema.ts'
import { pinSkill, SKILLS_PER_TASK_MAX, type SkillPin } from './skills.ts'

/**
 * 规范与技能随任务固定（add-reviewed-knowledge design D8、D9、D15）。
 *
 * - **快照**：中枢在建任务的同步写段之前 `await` 一份按 `brain` 当前提交解析好的快照（规范集合、技能记录）。
 *   只缓存解析结果、按提交号缓存；生效日期、是否适用、检查器与策略是否登记每次建任务时现判。
 * - **固定**：同步段里用 `taskKnowledgeOf` 从快照构造 `task.created.knowledge`，以取快照那一刻的提交为准，
 *   不重取、不循环核对。快照只固定知识内容，不固定调用方资格与任务状态：等待之后照常按现状复核。
 * - **出口**：提交号、树编号、正文摘要只给本人；给别的读者一律用 `publicTaskKnowledge`。
 */

// ---------- 事件里的 `knowledge`（D15） ----------

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, '应为 64 位小写十六进制 SHA-256')
const objectId = z.string().regex(OBJECT_ID_RE, '应为 40 或 64 位小写十六进制的 git 对象号')

const normCheckSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('human') }),
    z.strictObject({ kind: z.literal('checker'), id: z.string().min(1), label: z.string() }),
    z.strictObject({ kind: z.literal('policy'), action: z.string().min(1), label: z.string() }),
  ])
  .meta({
    description: '检查方式：需要人核对，或由程序检查（检查器或策略动作，显示名建任务时固定）',
  })

const normPinShape = {
  id: z.string().regex(/^norms\/[a-z0-9][a-z0-9-]{0,63}$/),
  version: z.number().int().min(1),
  effective_on: dateString,
  text: z.string(),
  check: normCheckSchema,
}

const normPinSchema = z
  .strictObject({ ...normPinShape, digest: sha256Hex.meta({ description: '规范文件的 sha256' }) })
  .meta({ description: '固定的一条规范' }) satisfies z.ZodType<NormPin>

const skillPinShape = {
  id: z.string().regex(/^skills\/[a-z0-9]+(?:-[a-z0-9]+)*$/),
  version: z.string().nullable().meta({ description: '技能写的显示版本；没写为空' }),
  description: z.string().meta({ description: '描述的短副本（不超过 200 字节）' }),
}

const skillPinSchema = z
  .strictObject({
    ...skillPinShape,
    tree: objectId.meta({ description: '固定时技能文件夹的树编号' }),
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

/** 给本人以外的读者看的 `knowledge`：去掉提交号、规范的正文摘要与技能的树编号（D7"提交号只给本人"）。 */
export const publicTaskKnowledgeSchema = z
  .strictObject({
    state: z.enum(['ok', 'unavailable']),
    norms: z.array(z.strictObject(normPinShape)),
    norms_omitted: z.number().int().min(0),
    skills: z.array(z.strictObject(skillPinShape)),
  })
  .meta({
    title: 'Task knowledge (public)',
    description: '建任务时固定的规范与技能；不含提交号、树编号与正文摘要',
  })
export type PublicTaskKnowledge = z.infer<typeof publicTaskKnowledgeSchema>

export function publicTaskKnowledge(k: TaskKnowledge | PublicTaskKnowledge): PublicTaskKnowledge {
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
    skills: k.skills.map(({ id, version, description }) => ({ id, version, description })),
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
 * 3072 字节、技能不超过 3 个、技能与合同里写的一致；试单与托管任务不带。重放不调用它。返回问题说明，合法时为 null。
 */
export function taskKnowledgeWriteProblem(payload: {
  contract: { kind: string; trial?: unknown; skills?: readonly string[] | undefined }
  knowledge?: TaskKnowledge | undefined
}): string | null {
  const c = payload.contract
  const k = payload.knowledge
  if (c.kind !== 'delivery' || c.trial !== undefined) {
    return k === undefined ? null : '试单与托管任务的 task.created 不带 knowledge'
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
}

export type KnowledgeSnapshot =
  | {
      state: 'ok'
      /** 当前提交；`brain` 还没有任何提交时为 null（没有规范与技能）。 */
      commit: string | null
      /** 这个提交里格式合法的规范（不看日期与适用）。 */
      norms: readonly NormRecord[]
      skills: ReadonlyMap<string, KnowledgeSkill>
    }
  | { state: 'unavailable' }

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** 一个技能文件夹在提交里的样子：入口与全部文件都是允许的普通文件或目录，文件数不超过 50。 */
function skillTreeOk(root: string, entries: readonly TreeEntry[]): boolean {
  const inside = entries.filter((e) => e.path.startsWith(`${root}/`))
  if (inside.some((e) => !e.allowed)) return false
  const files = inside.filter((e) => e.type === 'blob')
  if (files.length > SKILL_FILES_MAX) return false
  return files.every((f) => {
    const p = classifyBrainPath(f.path)
    return p.kind === 'skill' || p.kind === 'skill_file'
  })
}

/**
 * 按某个提交解析规范与技能（只读：列树、按提交读文件，经 `git-read.ts`）。格式不合法的规范不进集合；
 * 技能文件夹不合法时记下名字与项目（项目读不出为 null）但没有固定记录。git 读不出时返回失败。
 */
export async function readKnowledgeAt(
  brainDir: string,
  commit: string,
  opts: GitReadOptions = {},
): Promise<Result<Extract<KnowledgeSnapshot, { state: 'ok' }>>> {
  const listed = await listTreeAtCommit(brainDir, commit, '', opts)
  if (!listed.ok) return listed
  const entries = listed.data
  const normPaths = entries
    .filter((e) => e.type === 'blob' && e.allowed && classifyBrainPath(e.path).kind === 'norm')
    .map((e) => e.path)
  const roots = entries.filter(
    (e) =>
      e.type === 'tree' &&
      e.allowed &&
      e.path.startsWith(`${TIER_DIRS.skill}/`) &&
      SKILL_NAME_RE.test(e.path.slice(TIER_DIRS.skill.length + 1)),
  )
  const norms: NormRecord[] = []
  for (const path of normPaths) {
    const read = await readFileAt(brainDir, { commit }, path, opts)
    if (!read.ok) {
      if (read.error.code === 'git_failed') return read
      continue
    }
    const parsed = validateKbFile(path, read.data.text)
    if (!parsed.ok || parsed.data.tier !== 'norm') continue
    norms.push({
      id: parsed.data.id,
      header: parsed.data.header,
      text: parsed.data.body.trim(),
      digest: sha256(read.data.text),
    })
  }
  const skills = new Map<string, KnowledgeSkill>()
  for (const root of roots) {
    const name = root.path.slice(TIER_DIRS.skill.length + 1)
    const entryPath = `${root.path}/${SKILL_ENTRY}`
    const entry = entries.find((e) => e.path === entryPath)
    let header: SkillHeader | null = null
    if (entry?.type === 'blob' && entry.allowed) {
      const read = await readFileAt(brainDir, { commit }, entryPath, opts)
      if (!read.ok && read.error.code === 'git_failed') return read
      const parsed = read.ok ? validateKbFile(entryPath, read.data.text) : null
      if (parsed?.ok && parsed.data.tier === 'skill') header = parsed.data.header
    }
    const workspace = header?.metadata?.workspace
    const valid = header !== null && skillTreeOk(root.path, entries)
    skills.set(name, {
      name,
      workspace: typeof workspace === 'string' ? workspace : null,
      pin: valid && header !== null ? pinSkill(header, root.oid) : null,
    })
  }
  norms.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return ok({ state: 'ok', commit, norms, skills })
}

export interface KnowledgeSnapshots {
  /** 取一份快照：读当前提交，按提交号取缓存的解析结果（没有就解析）。读不到知识库时 `unavailable`。 */
  take(): Promise<KnowledgeSnapshot>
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
      if (head.data === null) return { state: 'ok', commit: null, norms: [], skills: new Map() }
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
  /** 这张任务固定的约定副本：规范按约定名判适用，检查方式按它实际用了的检查器判。 */
  deliverable: Pick<PinnedDeliverable, 'name' | 'spec'>
  /** 中枢本地当天，`YYYY-MM-DD`。 */
  today: string
  /** 策略里确实有的动作。 */
  policyActions: ReadonlySet<string>
  /** 合同里指定的技能名（0–3 个）。 */
  skills?: readonly string[]
  creator: KnowledgeCreator
  labels?: NormLabels
}

/** 指定的技能核不了（读不到知识库）时的说明。 */
export const SKILLS_UNAVAILABLE_MESSAGE =
  '现在读不到知识库，核不了指定的技能；请稍后再建，或先不指定技能'
export const skillMissingMessage = (name: string) => `技能 ${name} 不存在`

/** 技能对建任务的人可见：本人与中枢都可见；角色要能进它所属的项目（全局技能要有 ws/global）。 */
function skillVisible(skill: KnowledgeSkill, creator: KnowledgeCreator): boolean {
  if (creator.kind !== 'role') return true
  return creator.workspaces.includes(skill.workspace ?? GLOBAL_WORKSPACE_REF)
}

/**
 * 从快照构造这张任务的 `knowledge`（D8、D9）：规范按当天、项目、约定现判适用并打包进 3072 字节；
 * 指定的技能必须在快照里、合法、全局或属于任务的项目、对建任务的人可见，否则 `invalid_arguments`
 * （对角色而言看不到与不存在相同）。读不到知识库时：没指定技能照常建（`unavailable`），指定了就拒绝。
 */
export function taskKnowledgeOf(
  snap: KnowledgeSnapshot,
  input: TaskKnowledgeInput,
): Result<TaskKnowledge> {
  const names = input.skills ?? []
  if (snap.state === 'unavailable') {
    return names.length === 0
      ? ok(UNAVAILABLE_KNOWLEDGE)
      : fail('usage', 'invalid_arguments', SKILLS_UNAVAILABLE_MESSAGE, [
          { field: 'skills', code: 'invalid_field', message: SKILLS_UNAVAILABLE_MESSAGE },
        ])
  }
  const skills: SkillPin[] = []
  for (const name of names) {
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
  const pack = packNorms(snap.norms, {
    workspace: input.workspace,
    deliverable: input.deliverable.name,
    today: input.today,
    checkersInUse: new Set(input.deliverable.spec.checks.map((c) => c.checker)),
    policyActions: input.policyActions,
    ...(input.labels ? { labels: input.labels } : {}),
  })
  return ok({
    state: 'ok',
    commit: snap.commit,
    norms: pack.pins,
    norms_omitted: pack.omitted,
    skills,
  })
}

/** 策略配置里写到的动作（不含通配）：规范的 `enforced_by: {policy}` 只有在这里面才算"由程序检查"。 */
export function policyActionsOf(rules: readonly { rule: { action: string } }[]): Set<string> {
  return new Set(rules.map((r) => r.rule.action).filter((a) => !a.includes('*')))
}

// ---------- 写入时的预算（D8；第 6 节挂到批准与本人写入上） ----------

/**
 * `norm_budget_exceeded` 的检查（D8"预算在写入时守住"）：把全部已批准的规范（当前提交加这一处变更）当作同时生效，
 * 有组合超过 3072 字节时返回 409 `norm_budget_exceeded`，说明超得最多的那个组合（哪个项目和约定、超了多少），
 * `details.overflows` 列出全部超了的组合。没有超的返回 `ok(null)`。
 */
export function normBudgetCheck(
  norms: readonly NormRecord[],
  labels: NormLabels = DEFAULT_NORM_LABELS,
): Result<null> {
  const over = checkNormBudget(norms, labels)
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
