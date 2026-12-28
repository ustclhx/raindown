import { internalHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import {
  callMsg,
  type EntryHub,
  type RpcDoc,
  roleSecret,
  startEntryHub,
} from './mcp-entry-fixtures.ts'
import { roleRecord } from './roles-fixtures.ts'

/**
 * 量 bot 要读多少字（slim-agent-text）：真实中枢、经网络入口，数的是响应正文与请求参数的字符数。
 * `agent-text-size.test.ts` 用它守上限；想看逐项明细：`bun packages/hub/test/agent-text-fixtures.ts`。
 * 仓库里没有分词器，只报字符数，不估 token。
 */

const WS = 'ws/demo'

/** 量的角色：凭据编号与另开的能力。前四种是常见的，后两种补齐其余工具，每个角色工具都量得到。 */
export const SIZE_ROLES = {
  'bot-min': { cred: 2, can: [], external: false },
  /** 总入口只要开"建任务"。 */
  'bot-entry': { cred: 7, can: ['task_create'], external: false },
  'bot-maker': { cred: 3, can: ['task_create', 'kb_propose'], external: false },
  'bot-advisor': { cred: 4, can: ['task_propose', 'kb_propose'], external: false },
  'bot-data': { cred: 5, can: ['data_put', 'data_query'], external: false },
  'bot-research': { cred: 6, can: ['kb_research'], external: true },
} as const
export type SizeRole = keyof typeof SIZE_ROLES

/** 有目录的样例：三十条笔记，标题长短接近真实，目录一节放不下全部。 */
export function writeSampleKnowledge(home: string): void {
  for (let i = 1; i <= 30; i++) {
    const n = String(i).padStart(2, '0')
    writeKbFile(
      home,
      `internal/feedback-${n}.md`,
      internalHeaderOf('note', { title: `第 ${n} 周用户反馈的归类与处理结论`, workspace: WS }),
    )
  }
}

export const startSizeHub = (
  roots: string[],
  beforeStart?: (home: string) => void,
): Promise<EntryHub> =>
  startEntryHub(roots, {
    ...(beforeStart ? { beforeStart } : {}),
    principals: Object.fromEntries(
      Object.entries(SIZE_ROLES).map(([id, { can, external }]) => [
        id,
        {
          name: id,
          kind: 'automated',
          workspaces: [WS],
          can: [...can],
          ...(external ? { reads_external: true } : {}),
        },
      ]),
    ),
    registry: Object.entries(SIZE_ROLES).map(([id, { cred, external }]) =>
      roleRecord(cred, id, 'automated', external ? { reads_external: true } : {}),
    ),
  })

export interface ToolSize {
  name: string
  /** 工具说明。 */
  description: number
  /** 各参数说明之和。 */
  params: number
  /** 其余：工具名、参数名、类型、限制与 JSON 符号。 */
  structure: number
  total: number
}

/** 参数结构里全部 `description` 的字数（属性名恰好叫 description 的不算）。 */
function descriptionChars(schema: unknown): number {
  if (Array.isArray(schema)) return schema.reduce((n: number, s) => n + descriptionChars(s), 0)
  if (schema === null || typeof schema !== 'object') return 0
  return Object.entries(schema).reduce((n, [key, value]) => {
    if (key === 'description' && typeof value === 'string') return n + value.length
    if (key === 'properties')
      return n + Object.values(value as object).reduce((m, s) => m + descriptionChars(s), 0)
    return n + descriptionChars(value)
  }, 0)
}

/** 一种角色的工具清单：`tools/list` 完整响应的字符数与逐个工具的明细。 */
export async function measureTools(
  h: EntryHub,
  role: SizeRole,
): Promise<{ total: number; tools: ToolSize[] }> {
  const res = await h.rpc(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { token: roleSecret(SIZE_ROLES[role].cred) },
  )
  const tools = (res.json().result.tools as RpcDoc[]).map((t): ToolSize => {
    const total = JSON.stringify(t).length
    const description = t.description.length
    const params = descriptionChars(t.inputSchema)
    return { name: t.name, description, params, structure: total - description - params, total }
  })
  return { total: res.text.length, tools }
}

export interface StepSize {
  step: string
  request: number
  response: number
}

/** 一张没有特别之处的普通任务：默认交付约定，两条上下文。 */
export const ORDINARY_TASK = {
  goal: '把上周的用户反馈整理成一页摘要：按问题归类，每类写出现次数和一条原话，最后列出最该先改的三件事。',
  workspace: WS,
  context: ['反馈原文在 docs/feedback 目录，一周一个文件。', '摘要写给不懂技术的人看。'],
}

/** 照接入文案走一张普通任务：不带编号领、交，一共两次调用。领取的返回里已经有任务说明，中间不用再读。 */
export async function measureTask(h: EntryHub, role: SizeRole) {
  const created = await h.user('/v1/delivery-tasks', { ...ORDINARY_TASK, assignee: role })
  if (created.status !== 201) throw new Error('没建成普通任务')
  const steps: StepSize[] = []
  const call = async (step: string, name: string, args: Record<string, unknown>) => {
    const msg = callMsg(name, args)
    const res = await h.rpc(msg, { token: roleSecret(SIZE_ROLES[role].cred) })
    const doc = res.json()
    if (doc.result?.isError !== undefined) throw new Error(`${step}没成功：${res.text}`)
    steps.push({ step, request: JSON.stringify(msg.params).length, response: res.text.length })
    return JSON.parse(doc.result.content[0].text).data as RpcDoc
  }
  const claimed = await call('领', 'task_claim', {})
  await call('交', 'raindown_report', {
    id: claimed.brief.id,
    claim_id: claimed.claim.claim_id,
    idempotency_key: 'feedback-1',
    status: 'ready',
    summary: '反馈摘要写好了，最该先改的是导出、登录和提醒。',
    fields: { output: '摘要在 docs/feedback/summary.md，共归成 6 类。' },
  })
  return {
    steps,
    total: steps.reduce((n, s) => n + s.request + s.response, 0),
    brief: claimed.brief as RpcDoc,
  }
}

if (import.meta.main) {
  const { cleanRoots } = await import('./roles-fixtures.ts')
  const roots: string[] = []
  const h = await startSizeHub(roots)
  try {
    for (const role of Object.keys(SIZE_ROLES) as SizeRole[]) {
      const { total, tools } = await measureTools(h, role)
      console.log(`\n${role}：工具清单 ${total} 字符`)
      console.table(tools)
    }
    for (const what of ['空库', '有目录']) {
      if (what === '有目录') writeSampleKnowledge(h.home)
      const task = await measureTask(h, 'bot-min')
      console.log(`\n一张普通任务（${what}）全程 ${task.total} 字符`)
      console.table(task.steps)
    }
  } finally {
    await h.hub.stop()
    cleanRoots(roots)
  }
}
