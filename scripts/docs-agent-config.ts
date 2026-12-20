/**
 * 重新生成 `docs/agent-access.md` 里三份接入配置片段（add-role-claims D14）：
 * 片段放在 `<!-- generated:role-config:<工具> -->` 与 `<!-- /generated:role-config:<工具> -->` 之间，
 * 用占位输入调用 `renderAgentConfig`（与网页、`raindown role config` 同一个函数）生成。
 * - `bun run docs:agent-config`：重新生成并写回文档；
 * - 守卫测试 `scripts/docs-agent-config.test.ts` 逐字比较，不一致时提示运行上面的命令。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  AGENT_TOOLS,
  type AgentTool,
  agentConfigText,
  renderAgentConfig,
  roleSessionToolNames,
} from '../packages/core/src/index.ts'

export const DOC_PATH = fileURLToPath(new URL('../docs/agent-access.md', import.meta.url))
export const REGENERATE_HINT = '改了配置生成就运行 `bun run docs:agent-config` 重新生成文档片段'

const startMark = (tool: AgentTool) => `<!-- generated:role-config:${tool} -->`
const endMark = (tool: AgentTool) => `<!-- /generated:role-config:${tool} -->`

/** 文档里用的占位输入：没开额外能力的角色（六个工具）。 */
export function docSnippet(tool: AgentTool): string {
  const r = renderAgentConfig({
    tool,
    role: '<角色标识>',
    tools: roleSessionToolNames([]),
    home: '<数据目录>',
    credentialFile: '<凭据文件>',
    launch: { command: 'bun', args: ['<raindown 安装目录>/packages/cli/src/main.ts'] },
  })
  if (!r.ok) throw new Error(r.error.message)
  return agentConfigText(r.data)
}

/** 把文档里三段生成区换成当前的生成结果；缺标记时抛错。 */
export function regenerate(doc: string): string {
  let out = doc
  for (const tool of AGENT_TOOLS) {
    const start = out.indexOf(startMark(tool))
    const end = out.indexOf(endMark(tool))
    if (start < 0 || end < start) {
      throw new Error(`docs/agent-access.md 缺少 ${startMark(tool)} 与 ${endMark(tool)} 这对标记`)
    }
    out = `${out.slice(0, start + startMark(tool).length)}\n\n${docSnippet(tool)}\n\n${out.slice(end)}`
  }
  return out
}

if (import.meta.main) {
  const doc = readFileSync(DOC_PATH, 'utf8')
  const next = regenerate(doc)
  if (next === doc) console.log('docs/agent-access.md 的配置片段已是最新')
  else {
    writeFileSync(DOC_PATH, next)
    console.log('已重新生成 docs/agent-access.md 的三份配置片段')
  }
}
