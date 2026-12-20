import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { AGENT_TOOLS } from '../packages/core/src/index.ts'
import { DOC_PATH, docSnippet, REGENERATE_HINT, regenerate } from './docs-agent-config.ts'

/**
 * 接入配置片段的文档守卫（add-role-claims 9B.3；D14；role-onboarding "文档与生成一致"）：
 * `docs/agent-access.md` 三段生成区与 `renderAgentConfig` 的当前输出逐字相同。
 */

/** 守卫的判定：文档与重新生成的结果不一致时返回带修改方法的问题。 */
function docProblems(doc: string, render: (doc: string) => string = regenerate): string[] {
  let next: string
  try {
    next = render(doc)
  } catch (err) {
    return [`${(err as Error).message}；${REGENERATE_HINT}`]
  }
  return next === doc ? [] : [`docs/agent-access.md 的配置片段与生成结果不一致：${REGENERATE_HINT}`]
}

describe('docs/agent-access.md 的接入配置片段', () => {
  const doc = readFileSync(DOC_PATH, 'utf8')

  test('三段生成区与配置生成逐字一致', () => {
    expect(docProblems(doc)).toEqual([])
    for (const tool of AGENT_TOOLS) {
      expect(doc).toContain(
        `<!-- generated:role-config:${tool} -->\n\n${docSnippet(tool)}\n\n<!-- /generated:role-config:${tool} -->`,
      )
    }
  })

  test('反向：改了生成结果或手改了片段，守卫失败并提示运行 bun run docs:agent-config', () => {
    const tampered = doc.replace('tools.task_list.approval_mode = "approve"', '')
    expect(docProblems(tampered)).toEqual([
      'docs/agent-access.md 的配置片段与生成结果不一致：改了配置生成就运行 `bun run docs:agent-config` 重新生成文档片段',
    ])
    // 模拟改了生成函数而没重新生成文档。
    const changedRender = (d: string) => regenerate(d).replace('--strict-mcp-config', '--strict')
    expect(docProblems(doc, changedRender)[0]).toContain('bun run docs:agent-config')
    expect(docProblems(doc.replace('<!-- /generated:role-config:agy -->', ''))[0]).toContain(
      '缺少 <!-- generated:role-config:agy -->',
    )
  })

  test('接入配置不再写成未绑定会话：没有 mcp --actor <角色标识>，也没有 checkMcpActor', () => {
    expect(doc).not.toContain('checkMcpActor')
    expect(doc).not.toMatch(/"--actor",\s*"<角色标识>"/)
    expect(doc).not.toContain('mcp --actor "<角色标识>"')
    for (const tool of AGENT_TOOLS) expect(docSnippet(tool)).toContain('--role')
  })
})
