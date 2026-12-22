import type { ManagedBlockInput } from './types.ts'

export const BEGIN_MARKER = '<!-- BEGIN:raindown-managed -->'
export const END_MARKER = '<!-- END:raindown-managed -->'

/** 按类型、标识排序，避免系统区域设置影响渲染结果。 */
function compareResources(
  a: ManagedBlockInput['resources'][number],
  b: ManagedBlockInput['resources'][number],
): number {
  for (const key of ['type', 'id', 'title', 'summary'] as const) {
    if (a[key] < b[key]) return -1
    if (a[key] > b[key]) return 1
  }
  return 0
}

export function renderManagedBlock(
  input: ManagedBlockInput,
  opts: { maxChars?: number } = {},
): string {
  const { workspace, projectId } = input
  const resources = input.resources.slice().sort(compareResources)
  const grouped = new Map<string, string[]>()
  for (const resource of resources) {
    const ids = grouped.get(resource.type) ?? []
    ids.push(resource.id)
    grouped.set(resource.type, ids)
  }

  const prefix = [
    BEGIN_MARKER,
    '## Raindown 工作区上下文',
    '',
    '> 由 `raindown agents sync` 生成，请勿手动修改本区块。',
    '',
    `- 所属 workspace：\`${workspace.id}\`（${workspace.name}，${workspace.kind === 'product' ? '产品' : '职能'}）`,
    projectId === null
      ? '- 项目说明：尚未建立'
      : `- 项目说明：brain 条目 \`${projectId}\`（\`raindown kb get ${projectId}\`）`,
    '- 关键资源：',
  ]
  const suffix = [
    `- 访问知识库：MCP 工具 \`kb_search\`、\`kb_get\`、\`kb_query\`、\`ws_brief\`；或 CLI \`raindown kb search <词>\`、\`raindown ws brief ${workspace.id}\``,
    '- 写入规则：工作日志用 `kb_journal`；随手记用 `capture`；规范、内部知识、技能只有使用者本人能改，agent 只能提知识差异，等使用者批准。',
    END_MARKER,
  ]
  const levels = [
    resources.map((r) => `  - ${r.type} \`${r.id}\`：${r.title}，${r.summary}`),
    Array.from(grouped, ([type, ids]) => `  - ${type}：${ids.map((id) => `\`${id}\``).join('、')}`),
    [
      ...Array.from(grouped, ([type, ids]) => `  - ${type}：${ids.length} 个`),
      `  - 完整列表：raindown ws resources ${workspace.id}`,
    ],
  ]

  let block = ''
  for (const lines of levels) {
    block = [...prefix, ...(lines.length === 0 ? ['  - 暂无资源'] : lines), ...suffix].join('\n')
    if (block.length <= (opts.maxChars ?? 2000)) return block
  }
  // 第三级保留全部类型计数与查询入口，即使预算小于固定指引所需长度。
  return block
}
