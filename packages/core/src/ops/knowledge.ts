import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import type { suggestionsCreateData } from '../ledger/observation-protocol.ts'
import { CAPABILITY_TOOLS } from '../principals/types.ts'
import { fail } from '../result.ts'
import { type KnowledgeWriteReceipt, writeKnowledge } from '../write/knowledge.ts'
import { defineOperation, requireUser } from './operation.ts'

/**
 * 知识差异与本人直接写（add-reviewed-knowledge D3、D5、D15）：
 * - `kb_propose`：只给开了"提知识修改"的角色（`roleOnly`，命令行不生成命令），经中枢 `POST /v1/suggestions`
 *   提一份 `kind: kb_diff` 的建议，等本人在建议页或 `raindown suggestion show/approve` 里看、批；
 * - `kb_write`、`kb_remove`：只给本人（`userOnly`），在本机直接写或删一个规范、内部知识或技能里的文件，
 *   与批准同一把写锁、同一套检查；策略动作 `kb.write`。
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
    after: z
      .string()
      .max(65_536)
      .meta({ description: '改完后的完整文件内容（含头部）；规范不超过 4 KiB，其余不超过 64 KiB' }),
    why: z.string().max(4000).meta({ description: '为什么要这样改' }),
    from_task: z.string().max(200).optional().meta({ description: '出自哪张任务' }),
    replaces: z
      .string()
      .max(200)
      .optional()
      .meta({ description: '取代自己之前一份还没处理的知识修改（填它的编号）' }),
  }),
  roleOnly: true,
  run: async (
    input: { path: string; after: string; why: string; from_task?: string; replaces?: string },
    ctx,
  ) => {
    const { path, after, ...rest } = input
    return new HubClient(ctx).request('suggestions-create', {
      kind: 'kb_diff',
      kb_diff: { path, after },
      ...rest,
    })
  },
  human: (d: CreateData) =>
    [
      `已提知识修改 ${d.suggestion.id}，等使用者处理。`,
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
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string; file: string }, ctx) => {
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
    return writeKnowledge(ctx.home, { id: input.id, content }, { actor: ctx.actor })
  },
  human: writeHuman,
})

export const kbRemoveOp = defineOperation({
  name: 'kb_remove',
  cli: 'kb remove',
  summary: '本人删除一个规范、内部知识或技能里的文件（只限使用者本人）',
  input: z.strictObject({
    id: z.string().max(200).meta({ description: '条目标识' }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return writeKnowledge(ctx.home, { id: input.id, content: null }, { actor: ctx.actor })
  },
  human: writeHuman,
})
