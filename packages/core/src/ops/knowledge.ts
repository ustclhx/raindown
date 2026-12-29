import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import { researchWriteInput } from '../kb/research-input.ts'
import {
  kbDiffAppend,
  kbDiffEdits,
  type suggestionsCreateData,
} from '../ledger/observation-protocol.ts'
import type { KbResearchWriteData } from '../ledger/protocol.ts'
import { CAPABILITY_TOOLS } from '../principals/types.ts'
import { fail, ok } from '../result.ts'
import type { KbAppend, KbEdit } from '../write/edits.ts'
import { type KnowledgeWriteReceipt, writeKnowledge } from '../write/knowledge.ts'
import { removeResearch, writeResearch } from '../write/research.ts'
import { impactParam, withImpactHint } from './impact.ts'
import { defineOperation, requireUser } from './operation.ts'

/**
 * 知识差异与本人直接写（add-reviewed-knowledge D3、D5、D15）：
 * - `kb_propose`：只给开了"提知识修改"的角色（`roleOnly`，命令行不生成命令），经中枢 `POST /v1/suggestions`
 *   提一份 `kind: kb_diff` 的建议，等本人在建议页或 `raindown suggestion show/approve` 里看、批，按规则可以自动生效的由中枢写入；
 * - `kb_write`、`kb_remove`：只给本人（`userOnly`），在本机直接写或删一个规范、内部知识或技能里的文件，
 *   与批准同一把写锁、同一套检查。
 * - `kb_research`：只给开了"写外部调研"的角色（`roleOnly`），经中枢 `POST /v1/kb/research` 写一条外部调研；
 * - `kb_research_add`、`kb_research_remove`：只给本人（`userOnly`，命令行 `raindown kb research add|remove`），
 *   在本机经同一个写入函数写或删。
 */

type CreateData = z.infer<typeof suggestionsCreateData>

export const kbProposeOp = defineOperation({
  name: 'kb_propose',
  cli: 'kb propose',
  summary: CAPABILITY_TOOLS.kb_propose.description,
  input: z.strictObject({
    path: z.string().max(200).meta({
      description:
        '要改的条目标识：norms/<名>、internal/<名>、skills/<名>（SKILL.md）或 skills/<名>/<文件>；一份只改一个文件',
    }),
    after: z.string().max(65_536).optional().meta({
      description:
        '改完后的完整文件内容（含头部），新建时用；规范不超过 4 KiB，其余不超过 64 KiB；与 edits、append 三选一',
    }),
    edits: kbDiffEdits.optional(),
    append: kbDiffAppend.optional(),
    why: z.string().max(4000).meta({ description: '为什么要这样改' }),
    from_task: z.string().max(200).optional().meta({ description: '出自哪张任务' }),
    replaces: z
      .string()
      .max(200)
      .optional()
      .meta({ description: '取代自己之前一份还没处理的知识修改（填它的编号）' }),
  }),
  roleParams: {
    path: 'norms/<名>、internal/<名>、skills/<名>（即 SKILL.md）或 skills/<名>/<文件>',
    after: '新建时写完整文件（含头部）；规范不超过 4 KiB，其余不超过 64 KiB',
    edits: '按顺序逐字替换',
    append: '补在文末；sources、aliases 只写新增的',
    why: '',
    from_task: '出自哪张任务',
    replaces: '取代自己哪一份还没处理的修改（编号）',
  },
  roleOnly: true,
  run: async (
    input: {
      path: string
      after?: string
      edits?: KbEdit[]
      append?: KbAppend
      why: string
      from_task?: string
      replaces?: string
    },
    ctx,
  ) => {
    const { path, after, edits, append, ...rest } = input
    return new HubClient(ctx).request('suggestions-create', {
      kind: 'kb_diff',
      kb_diff: {
        path,
        ...(after === undefined ? {} : { after }),
        ...(edits === undefined ? {} : { edits }),
        ...(append === undefined ? {} : { append }),
      },
      ...rest,
    })
  },
  human: (d: CreateData) =>
    [
      d.suggestion.auto
        ? `知识修改 ${d.suggestion.id} 已自动生效，没有经过使用者确认。`
        : `已提知识修改 ${d.suggestion.id}，等使用者处理。`,
      d.superseded ? `取代了 ${d.superseded}。` : '',
    ]
      .filter(Boolean)
      .join('\n'),
})

const writeHuman = (r: KnowledgeWriteReceipt) =>
  `${r.op === 'remove' ? '已删除' : '已写入'} ${r.id}（提交 ${r.sha.slice(0, 12)}）。`

export const kbWriteOp = defineOperation({
  name: 'kb_write',
  cli: 'kb write',
  summary:
    '本人直接写一个规范、内部知识或技能里的文件（只限使用者本人）：内容取自 --file，提交前检查格式、项目、版本与规范篇幅',
  input: z.strictObject({
    id: z.string().max(200).meta({ description: '条目标识，例如 norms/report-how-verified' }),
    file: z.string().max(4096).meta({ description: '新内容所在的文件（完整内容，含头部）' }),
    impact: impactParam,
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string; file: string; impact?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    let content: string
    try {
      const bytes = await readFile(resolve(input.file))
      content = bytes.toString('utf8')
      if (!Buffer.from(content, 'utf8').equals(bytes))
        return fail('usage', 'invalid_arguments', '文件不是有效的 UTF-8 文本，请转换编码再写入')
    } catch {
      return fail('usage', 'invalid_arguments', '读不到 --file 指定的文件')
    }
    const { id, impact } = input
    return withImpactHint(
      await writeKnowledge(ctx.home, { id, content, impact }, { actor: ctx.actor }),
    )
  },
  human: writeHuman,
})

export const kbRemoveOp = defineOperation({
  name: 'kb_remove',
  cli: 'kb remove',
  summary: '本人删除一个规范、内部知识或技能里的文件（只限使用者本人）',
  input: z.strictObject({
    id: z.string().max(200).meta({ description: '条目标识' }),
    impact: impactParam,
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string; impact?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, impact } = input
    return withImpactHint(
      await writeKnowledge(ctx.home, { id, content: null, impact }, { actor: ctx.actor }),
    )
  },
  human: writeHuman,
})

/** 写外部调研的回执（命令行与工具都只给编号、项目、到期日）。 */
const researchHuman = (r: KbResearchWriteData) =>
  `已写入外部调研 ${r.id}（${r.workspace}，未核实，${r.expires_on} 后不再出现在检索里）。`

export const kbResearchOp = defineOperation({
  name: 'kb_research',
  cli: 'kb research',
  summary: CAPABILITY_TOOLS.kb_research.description,
  input: researchWriteInput,
  roleParams: {
    workspace: '形如 ws/<id>',
    title: '',
    summary: '',
    body: '',
    sources: '网址或说明；网址不能带登录信息',
    expires_in_days: '保质期天数，缺省 90',
  },
  roleOnly: true,
  run: async (input, ctx) => new HubClient(ctx).request('kb-research-write', input),
  human: researchHuman,
})

export const kbResearchAddOp = defineOperation({
  name: 'kb_research_add',
  cli: 'kb research add',
  summary:
    '本人写一条外部调研（只限使用者本人）：未核实，默认检索查不到；编号、写入人、写入时间和到期日由 Raindown 填写。出处用 --source 写，可写多次；也可用 --file 给完整 JSON',
  input: researchWriteInput,
  cliFlags: { sources: 'source' },
  fileInput: true,
  userOnly: true,
  run: async (input, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const written = await writeResearch(ctx.home, input, { writer: { kind: 'user' } })
    if (!written.ok) return written
    const { id, workspace, expires_on } = written.data
    return ok({ id, workspace, expires_on })
  },
  human: researchHuman,
})

export const kbResearchRemoveOp = defineOperation({
  name: 'kb_research_remove',
  cli: 'kb research remove',
  summary: '本人删除一条外部调研（只限使用者本人）',
  input: z.strictObject({
    id: z.string().max(200).meta({ description: '外部调研的标识 research/<项目>/r-<编号>' }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const removed = await removeResearch(ctx.home, input.id, { actor: ctx.actor })
    return removed.ok ? ok({ id: removed.data.id }) : removed
  },
  human: (r: { id: string }) => `已删除外部调研 ${r.id}。`,
})
