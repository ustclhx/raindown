import { z } from 'zod'
import { botFile } from '../bot-archive/schema.ts'
import { channelsConfigSchema } from '../channels/config.ts'
import { chatPage, chatReportData, chatReportRequest } from '../chat/schema.ts'
import { deliverableSpec } from '../deliverables/schema.ts'
import { flowDefinition } from '../flows/schema.ts'
import { inboxConfigSchema } from '../inbox/config.ts'
import { inboxItemView } from '../inbox/schema.ts'
import { kbJsonSchemas } from '../kb/schema.ts'
import { ledgerSchemaEntries } from '../ledger/index.ts'
import { roleClaimData, roleCreateTaskData, roleShowTaskQuery } from '../ledger/protocol.ts'
import { briefHistoryPageSchema, flowDocPage, taskBriefSchema } from '../principals/brief.ts'
import { principalFile } from '../principals/file.ts'
import { roleTaskContract, roleTaskListData } from '../principals/visibility.ts'
import { kbValidateOutput } from '../validate.ts'
import { searchSchemas } from './search.ts'
import { workspaceSchema } from './workspace.ts'

export * from './common.ts'
export * from './search.ts'
export * from './workspace.ts'

type JsonSchema = Record<string, unknown>

const SCHEMA_BASE = 'https://raindown.local/schemas/'

function toJson(schema: z.ZodType, file: string, io: 'input' | 'output' = 'output'): JsonSchema {
  const json = z.toJSONSchema(schema, { io }) as JsonSchema
  return { $id: `${SCHEMA_BASE}${file}`, ...json }
}

/**
 * 导出到仓库根 `schemas/` 的全部 JSON Schema（design D12：跨语言的磁盘格式契约）。
 * 键是相对 `schemas/` 的文件路径，值是 JSON Schema 对象。
 */
export function jsonSchemas(): Record<string, JsonSchema> {
  const out: Record<string, JsonSchema> = {
    // 用户编写的配置文件：input 形态，带默认值的字段可省略。
    'workspace.schema.json': toJson(workspaceSchema, 'workspace.schema.json', 'input'),
    'config/inbox.schema.json': toJson(inboxConfigSchema, 'config/inbox.schema.json', 'input'),
    'config/channels.schema.json': toJson(
      channelsConfigSchema,
      'config/channels.schema.json',
      'input',
    ),
    // 交付约定 config/deliverables/<名字>.yaml（add-delivery-tasks D2）：input 形态，缺省值可省略。
    'config/deliverable.schema.json': toJson(
      deliverableSpec,
      'config/deliverable.schema.json',
      'input',
    ),
    // 角色文件 config/principals/<标识>.yaml（add-role-claims D2）：input 形态，领取时长可省略。
    'config/principal.schema.json': toJson(principalFile, 'config/principal.schema.json', 'input'),
    // bot 的登记文件 config/bots/<标识>.yaml（add-bot-archive D2）。
    'config/bot.schema.json': toJson(botFile, 'config/bot.schema.json', 'input'),
    // 工作流 config/flows/<项目标识>/<工作流标识>.yaml（add-flows D1）：input 形态，上限可省略。
    'config/flow.schema.json': toJson(flowDefinition, 'config/flow.schema.json', 'input'),
    'inbox/item.schema.json': toJson(inboxItemView, 'inbox/item.schema.json'),
    // 角色读任务的几种响应（add-role-claims D6、D8；add-flows D8）：列表、任务说明、历史分页、合同、长文的一页。
    'role/task-list.schema.json': toJson(roleTaskListData, 'role/task-list.schema.json'),
    'role/task-show.request.schema.json': toJson(
      roleShowTaskQuery,
      'role/task-show.request.schema.json',
      'input',
    ),
    'role/task-brief.schema.json': toJson(taskBriefSchema, 'role/task-brief.schema.json'),
    'role/history-page.schema.json': toJson(
      briefHistoryPageSchema,
      'role/history-page.schema.json',
    ),
    'role/task-contract.schema.json': toJson(roleTaskContract, 'role/task-contract.schema.json'),
    'role/doc-page.schema.json': toJson(flowDocPage, 'role/doc-page.schema.json'),
    // 角色建任务与领取的响应（add-role-claims D9、D16）。
    'role/task-create.schema.json': toJson(roleCreateTaskData, 'role/task-create.schema.json'),
    'role/task-claim.schema.json': toJson(roleClaimData, 'role/task-claim.schema.json'),
    // 编号是一轮对话时（add-conversation D2、D3）：翻看的一页、上报的请求和回执。
    'role/chat-page.schema.json': toJson(chatPage, 'role/chat-page.schema.json'),
    'role/chat-report.request.schema.json': toJson(
      chatReportRequest,
      'role/chat-report.request.schema.json',
      'input',
    ),
    'role/chat-report.response.schema.json': toJson(
      chatReportData,
      'role/chat-report.response.schema.json',
    ),
  }
  // 四级知识的头部模式（add-reviewed-knowledge D2），与 brain/AGENTS.md 的字段说明同源。
  for (const [file, schema] of Object.entries(kbJsonSchemas())) {
    out[file] = { $id: `${SCHEMA_BASE}${file}`, ...schema }
  }
  // `raindown kb validate --json` 的输出（巡检报告）。
  out['kb/validate-report.schema.json'] = toJson(kbValidateOutput, 'kb/validate-report.schema.json')
  for (const [name, schema] of Object.entries(searchSchemas)) {
    const file = `operations/${name}.schema.json`
    out[file] = toJson(schema, file, name.endsWith('.input') ? 'input' : 'output')
  }
  // M1：tasks/、events/、protocol/、config/（add-m1-ledger-daemon 1.1、1.2）
  for (const [file, { schema, io }] of Object.entries(ledgerSchemaEntries())) {
    out[file] = toJson(schema, file, io)
  }
  return out
}
