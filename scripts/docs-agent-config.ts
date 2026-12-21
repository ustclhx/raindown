/**
 * 重新生成 `docs/agent-access.md` 里的接入配置片段：
 * - 本机方式三份（add-role-claims D14）：`<!-- generated:role-config:<工具> -->` 与 `<!-- /generated:role-config:<工具> -->` 之间；
 * - 网络方式四份（add-bot-access D16）：`<!-- generated:role-config-network:<工具> -->` 与对应的结束标记之间。
 * 都用占位输入调用 `renderAgentConfig`（与网页、`raindown role config` 同一个函数）生成。
 * - `bun run docs:agent-config`：重新生成并写回文档；
 * - 守卫测试 `scripts/docs-agent-config.test.ts` 逐字比较，不一致时提示运行上面的命令。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  AGENT_TOOLS,
  type AgentTool,
  agentConfigText,
  NETWORK_AGENT_TOOLS,
  NETWORK_ENTRY_PATH,
  type NetworkAgentTool,
  renderAgentConfig,
  roleSessionToolNames,
} from '../packages/core/src/index.ts'

export const DOC_PATH = fileURLToPath(new URL('../docs/agent-access.md', import.meta.url))
export const REGENERATE_HINT = '改了配置生成就运行 `bun run docs:agent-config` 重新生成文档片段'

/** 一段生成区：本机方式的名字就是工具名，网络方式是 `network:<工具>`。 */
export type DocRegion = AgentTool | `network:${NetworkAgentTool}`
export const DOC_REGIONS: readonly DocRegion[] = [
  ...AGENT_TOOLS,
  ...NETWORK_AGENT_TOOLS.map((t) => `network:${t}` as const),
]
const markName = (region: DocRegion) =>
  region.startsWith('network:') ? `role-config-network:${region.slice(8)}` : `role-config:${region}`
export const startMark = (region: DocRegion) => `<!-- generated:${markName(region)} -->`
export const endMark = (region: DocRegion) => `<!-- /generated:${markName(region)} -->`

/** 文档里用的占位输入：没开额外能力的角色（六个工具）。 */
export function docSnippet(region: DocRegion): string {
  const common = {
    role: '<角色标识>',
    tools: roleSessionToolNames([]),
    credentialFile: '<凭据文件>',
  }
  const r = region.startsWith('network:')
    ? renderAgentConfig({
        ...common,
        connect: 'network',
        tool: region.slice(8) as NetworkAgentTool,
        url: `http://127.0.0.1:<端口>${NETWORK_ENTRY_PATH}`,
      })
    : renderAgentConfig({
        ...common,
        tool: region as AgentTool,
        home: '<数据目录>',
        launch: { command: 'bun', args: ['<raindown 安装目录>/packages/cli/src/main.ts'] },
      })
  if (!r.ok) throw new Error(r.error.message)
  return agentConfigText(r.data)
}

/** 把文档里各段生成区换成当前的生成结果；缺标记时抛错。 */
export function regenerate(doc: string): string {
  let out = doc
  for (const region of DOC_REGIONS) {
    const start = out.indexOf(startMark(region))
    const end = out.indexOf(endMark(region))
    if (start < 0 || end < start) {
      throw new Error(
        `docs/agent-access.md 缺少 ${startMark(region)} 与 ${endMark(region)} 这对标记`,
      )
    }
    out = `${out.slice(0, start + startMark(region).length)}\n\n${docSnippet(region)}\n\n${out.slice(end)}`
  }
  return out
}

/** 逐段比较，说出哪几段与生成结果不同（守卫报错用）。 */
export function changedRegions(doc: string, next: string): DocRegion[] {
  const body = (text: string, region: DocRegion) => {
    const start = text.indexOf(startMark(region))
    const end = text.indexOf(endMark(region))
    return start < 0 || end < start ? null : text.slice(start, end)
  }
  return DOC_REGIONS.filter((region) => body(doc, region) !== body(next, region))
}

if (import.meta.main) {
  const doc = readFileSync(DOC_PATH, 'utf8')
  const next = regenerate(doc)
  if (next === doc) console.log('docs/agent-access.md 的配置片段已是最新')
  else {
    writeFileSync(DOC_PATH, next)
    console.log('已重新生成 docs/agent-access.md 的配置片段')
  }
}
