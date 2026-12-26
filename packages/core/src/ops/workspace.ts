import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import { scanHomeBrain, type TrustedEntry } from '../entries.ts'
import { renderTable } from '../format/table.ts'
import { raindownPaths } from '../home.ts'
import { buildCatalogue, catalogueEntryOf } from '../kb/catalogue.ts'
import { isCurrent, RESOURCE_KINDS } from '../kb/schema.ts'
import { fail, ok, type Result } from '../result.ts'
import { staleEntryIds } from '../validate.ts'
import { loadWorkspaces, type Workspace, workspaceProblemText } from '../workspaces.ts'
import { WORKSPACE_DESCRIPTION_MAX, WORKSPACE_NAME_MAX } from '../workspaces-write.ts'
import { transferResource } from '../write/api.ts'
import { withWriteLock } from '../write/lock.ts'
import { type BriefSection, fitBrief } from './brief-fit.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/** 两种公开参数写法统一为完整引用，并通过已定义集合判断合法性。 */
async function workspaceOf(ctx: OpContext, value: string): Promise<Result<Workspace>> {
  const loaded = await loadWorkspaces(ctx.home)
  if (!loaded.ok) return loaded
  const ref = value.startsWith('ws/') ? value : `ws/${value}`
  const ws = loaded.data.workspaces.find((w) => w.ref === ref)
  if (ws) return ok(ws)
  const text = workspaceProblemText(ctx.home, ref, requireUser(ctx).ok)
  return fail('failure', 'unknown_workspace', text)
}

/** 内部知识里某一种、属于这个项目的条目（独立的可信枚举，不碰外部调研，D7）。 */
type InternalEntry = Extract<TrustedEntry, { tier: 'internal' }>
const internalOf = (entries: readonly TrustedEntry[], ref: string, type: string) =>
  entries.filter(
    (e): e is InternalEntry =>
      e.tier === 'internal' && e.header.type === type && e.header.workspace === ref,
  )

/** 这个项目的资源（内部知识 `type: resource`），按种类、标识排序。调用方先去掉不现行的。 */
function resourcesFor(entries: readonly TrustedEntry[], ref: string) {
  return internalOf(entries, ref, 'resource')
    .map((e) => ({
      id: e.id,
      type: String((e.header as { resource_kind?: unknown }).resource_kind),
      title: e.header.title,
      summary: e.header.summary,
    }))
    .sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id))
}

export const wsListOp = defineOperation({
  name: 'ws_list',
  access: 'read',
  cli: 'ws list',
  summary: '列出全局与已定义的 workspace',
  input: z.object({}),
  run: async (_input: Record<string, never>, ctx) => {
    const loaded = await loadWorkspaces(ctx.home)
    if (!loaded.ok) return loaded
    // 写坏的项目文件只告诉本人：其他身份只看列表。
    const problems = requireUser(ctx).ok
      ? loaded.data.issues.map(({ file, message }) => ({ file, message }))
      : []
    return ok({
      workspaces: loaded.data.workspaces.map(({ ref, kind, name }) => ({ ref, kind, name })),
      ...(problems.length > 0 ? { problems } : {}),
    })
  },
  human: (o) =>
    [
      renderTable(o.workspaces, [
        { header: 'WORKSPACE', value: (w) => w.ref },
        { header: 'KIND', value: (w) => w.kind },
        { header: 'NAME', value: (w) => w.name },
      ]),
      ...(o.problems
        ? [
            '',
            '这些项目文件有问题，改好之前不会出现在上面：',
            ...o.problems.map((p) => `  ${p.file}：${p.message}`),
          ]
        : []),
    ].join('\n'),
})

export const wsCreateOp = defineOperation({
  name: 'ws_create',
  cli: 'ws create',
  summary: '新建一个项目，写进 config/workspaces/<标识>.yaml 并提交（只限使用者本人）',
  input: z.strictObject({
    id: z.string().meta({ description: '项目标识：小写字母、数字或短横线（-），建好后不能改' }),
    name: z.string().meta({ description: `名称，最多 ${WORKSPACE_NAME_MAX} 个字` }),
    description: z
      .string()
      .meta({ description: `一句话说明，最多 ${WORKSPACE_DESCRIPTION_MAX} 个字` }),
    kind: z
      .string()
      .optional()
      .meta({ description: 'product（产品，缺省）或 function（职能，可以没有仓库）' }),
    repo: z.array(z.string()).optional().meta({
      description: '代码仓库的完整路径，以 / 开头，可以写多次；产品至少写一个',
    }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: { id: string; name: string; description: string; kind?: string; repo?: string[] },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { repo, ...rest } = input
    return new HubClient(ctx).request('workspaces-create', {
      ...rest,
      ...(repo === undefined ? {} : { repos: repo }),
    })
  },
  human: ({ workspace: ws }) =>
    [
      `已建好项目：${ws.name}（${ws.ref}）`,
      `种类：${ws.kind === 'product' ? '产品' : '职能'}`,
      `仓库：${ws.repos.length > 0 ? ws.repos.join('、') : '无'}`,
      `文件：${ws.file}`,
    ].join('\n'),
})

export const wsResourcesOp = defineOperation({
  name: 'ws_resources',
  access: 'read',
  cli: 'ws resources',
  summary: '按归属和类型列出资源',
  input: z.object({ workspace: z.string(), type: z.enum(RESOURCE_KINDS).optional() }),
  positional: ['workspace'],
  run: async (input: { workspace: string; type?: string | undefined }, ctx) => {
    const ws = await workspaceOf(ctx, input.workspace)
    if (!ws.ok) return ws
    const read = await scanHomeBrain(ctx.home)
    if (!read.ok) return read
    const resources = resourcesFor(read.data.entries.filter(isCurrent), ws.data.ref).filter(
      (e) => !input.type || e.type === input.type,
    )
    return ok({ workspace: ws.data.ref, resources })
  },
  human: (o) =>
    renderTable(
      o.resources,
      [
        { header: 'TYPE', value: (r) => r.type },
        { header: 'ID', value: (r) => r.id },
        { header: 'SUMMARY', value: (r) => r.summary, max: 50 },
      ],
      `${o.workspace} 没有资源`,
    ),
})

export const resourceTransferOp = defineOperation({
  name: 'resource_transfer',
  cli: 'resource transfer',
  summary: '用户把一条资源换到另一个项目，并记录原归属与新归属',
  input: z.object({ resource: z.string(), workspace: z.string() }),
  positional: ['resource', 'workspace'],
  userOnly: true,
  run: async (input: { resource: string; workspace: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const ws = await workspaceOf(ctx, input.workspace)
    if (!ws.ok) return ws
    if (ws.data.kind === 'function')
      return fail('failure', 'function_owner', '职能 workspace 不能拥有资源')
    return transferResource(
      ctx.home,
      { resource: input.resource, workspace: ws.data.ref },
      { actor: 'user' },
    )
  },
})

/** 只识别 journal 的完整记录标题，正文中的 ws 字样不会被当作归属标记。 */
async function recentJournal(home: string, workspace: string, limit: number): Promise<string[]> {
  const dir = raindownPaths(home).journal
  let files: string[]
  try {
    files = (await readdir(dir))
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
      .sort()
      .reverse()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const records: { stamp: string; order: number; text: string }[] = []
  for (const file of files) {
    const text = await readFile(join(dir, file), 'utf8')
    const headings = [...text.matchAll(/^## (\d{2}:\d{2}:\d{2}) · ([^\r\n]+)$/gm)]
    headings.forEach((h, i) => {
      const fields = (h[2] ?? '').split(' · ')
      if (fields.length !== 2 || fields[1] !== workspace) return
      const end = headings[i + 1]?.index ?? text.length
      records.push({
        stamp: `${file.slice(0, -3)}T${h[1]}`,
        order: i,
        text: `### ${file.slice(0, -3)} ${h[1]} · ${fields[0]}\n${text.slice(h.index + h[0].length, end).trim()}`,
      })
    })
  }
  return records
    .sort((a, b) => b.stamp.localeCompare(a.stamp) || b.order - a.order)
    .slice(0, limit)
    .map((r) => r.text)
}

const DEFAULT_BRIEF_BUDGET = 4000
const DECISION_LIMIT = 10
const GOAL_MAX = 120
/** 简报的目录列哪几种内部知识；其余各种在别的节里。 */
const CATALOGUE_TYPES: readonly string[] = ['plan', 'note']

/** 压成单行并截断，用于列表项。 */
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 本 workspace 的近期决策（内部知识 `type: decision`，按决定日期倒序；驳回的不列）。 */
function decisionLines(entries: readonly TrustedEntry[], ref: string): string[] {
  return internalOf(entries, ref, 'decision')
    .map((e) => ({ e, h: e.header as Record<string, unknown> }))
    .filter(({ h }) => h.status !== 'rejected')
    .sort(
      (a, b) =>
        String(b.h.decided_on ?? '').localeCompare(String(a.h.decided_on ?? '')) ||
        a.e.id.localeCompare(b.e.id),
    )
    .slice(0, DECISION_LIMIT)
    .map(
      ({ e, h }) =>
        `- [${e.header.title}](${e.path}) · ${String(h.status)}${h.decided_on ? ` · 决定于 ${String(h.decided_on)}` : ''}：${oneLine(String(h.expected_outcome ?? e.header.summary), GOAL_MAX)}`,
    )
}

/** 别的节没列到的现行知识（计划、笔记、技能）的目录；整份简报只有一个项目，不写项目那一行。 */
function catalogueLines(entries: readonly TrustedEntry[], ref: string): string[] {
  const listed = entries
    .map(catalogueEntryOf)
    .filter(
      (e) => e.workspace === ref && (e.tier === 'skill' || CATALOGUE_TYPES.includes(e.type ?? '')),
    )
  const { text } = buildCatalogue(listed, { maxBytes: Number.POSITIVE_INFINITY })
  return text
    .split('\n')
    .slice(1)
    .map((line) => `- ${line}`)
}

export const wsBriefOp = defineOperation({
  name: 'ws_brief',
  access: 'read',
  cli: 'ws brief',
  summary: '在字符预算内生成 workspace 简报',
  input: z.object({
    workspace: z.string(),
    budget: z
      .number()
      .int()
      .min(64)
      .default(DEFAULT_BRIEF_BUDGET)
      .describe('字符预算（至少 64，包含省略说明）'),
    limit: z.number().int().nonnegative().default(10).describe('最近相关 journal 的条数'),
  }),
  positional: ['workspace'],
  run: async (
    input: { workspace: string; budget?: number | undefined; limit?: number | undefined },
    ctx,
  ) => {
    const budget = input.budget ?? DEFAULT_BRIEF_BUDGET
    const limit = input.limit ?? 10
    if (!Number.isInteger(budget) || budget < 64 || !Number.isInteger(limit) || limit < 0) {
      return fail('usage', 'invalid_arguments', 'budget 必须是至少 64 的整数，limit 必须是非负整数')
    }
    const ws = await workspaceOf(ctx, input.workspace)
    if (!ws.ok) return ws
    const ref = ws.data.ref
    return withWriteLock(ctx.home, async () => {
      // 独立的可信枚举（D7）：外部调研从枚举第一步就跳过，坏的外部调研不影响简报。
      const read = await scanHomeBrain(ctx.home)
      if (!read.ok) return read
      // 先去掉不现行的，再取、计数、截断（add-knowledge-finding D1）。
      const all = read.data.entries.filter(isCurrent)
      const cards = internalOf(all, ref, 'project').map(
        (e) =>
          `### ${e.header.title}\n${e.header.summary}\n\n${e.body.trim().split('\n').slice(0, 5).join('\n')}`,
      )
      const resources = resourcesFor(all, ref).map(
        (e) => `- ${e.type} [${e.title}](${e.id}.md)：${e.summary}`,
      )
      const decisions = decisionLines(all, ref)
      const catalogue = catalogueLines(all, ref)
      const journals = await recentJournal(ctx.home, ref, limit)
      // "可能过时"即巡检的 stale：只看项目说明、计划、资源。
      const stale = staleEntryIds(all)
      const facts = all
        .filter(
          (e): e is InternalEntry =>
            e.tier === 'internal' && e.header.workspace === ref && stale.has(e.id),
        )
        .map((e) => {
          const v = (e.header as { verified_on?: unknown }).verified_on
          return typeof v === 'string' ? `- 可能过时：${e.id}（${v}）` : `- 从未核实：${e.id}`
        })
      const sections: BriefSection[] = [
        { label: 'workspace 描述', text: `# ${ws.data.name}（${ref}）\n\n${ws.data.description}` },
      ]
      if (decisions.length)
        sections.push({ label: '近期决策', text: `## 近期决策\n\n${decisions.join('\n')}` })
      if (cards.length)
        sections.push({ label: '项目说明', text: `## 项目说明\n\n${cards.join('\n\n')}` })
      if (resources.length)
        sections.push({ label: '资源列表', text: `## 资源列表\n\n${resources.join('\n')}` })
      if (catalogue.length)
        sections.push({ label: '知识目录', text: `## 知识目录\n\n${catalogue.join('\n')}` })
      if (journals.length)
        sections.push({
          label: '最近 journal',
          text: `## 最近 journal\n\n${journals.join('\n\n')}`,
        })
      if (facts.length)
        sections.push({ label: '待核实事实', text: `## 待核实事实\n\n${facts.join('\n')}` })
      return ok({ workspace: ref, ...fitBrief(sections, budget) })
    })
  },
  human: (o) => o.text,
})
