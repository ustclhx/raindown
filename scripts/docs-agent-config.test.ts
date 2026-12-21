import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { AGENT_TOOLS, NETWORK_AGENT_TOOLS } from '../packages/core/src/index.ts'
import {
  changedRegions,
  DOC_PATH,
  DOC_REGIONS,
  docSnippet,
  endMark,
  REGENERATE_HINT,
  regenerate,
  startMark,
} from './docs-agent-config.ts'

/**
 * 接入配置片段的文档守卫（add-role-claims 9B.3；D14；role-onboarding "文档与生成一致"；
 * add-bot-access 5.3；D16；"文档与生成结果不一致"）：
 * `docs/agent-access.md` 本机方式三段、网络方式四段生成区与 `renderAgentConfig` 的当前输出逐字相同，
 * 不一致时报错写明是哪一段。
 */

/** 守卫的判定：文档与重新生成的结果不一致时返回带修改方法的问题。 */
function docProblems(doc: string, render: (doc: string) => string = regenerate): string[] {
  let next: string
  try {
    next = render(doc)
  } catch (err) {
    return [`${(err as Error).message}；${REGENERATE_HINT}`]
  }
  if (next === doc) return []
  const which = changedRegions(doc, next).map(startMark).join('、')
  return [`docs/agent-access.md 的配置片段与生成结果不一致（${which}）：${REGENERATE_HINT}`]
}

describe('docs/agent-access.md 的接入配置片段', () => {
  const doc = readFileSync(DOC_PATH, 'utf8')

  test('本机三段、网络四段生成区与配置生成逐字一致', () => {
    expect(docProblems(doc)).toEqual([])
    expect(DOC_REGIONS).toHaveLength(AGENT_TOOLS.length + NETWORK_AGENT_TOOLS.length)
    for (const region of DOC_REGIONS) {
      const snippet = docSnippet(region)
      expect(snippet.length).toBeGreaterThan(0)
      expect(doc).toContain(`${startMark(region)}\n\n${snippet}\n\n${endMark(region)}`)
    }
    // 标记名逐字：本机沿用原来的三对，网络方式另起四对。
    for (const tool of AGENT_TOOLS) expect(doc).toContain(`<!-- generated:role-config:${tool} -->`)
    for (const tool of NETWORK_AGENT_TOOLS) {
      expect(doc).toContain(`<!-- generated:role-config-network:${tool} -->`)
    }
  })

  test('反向：改了生成结果或手改了片段，守卫失败并提示运行 bun run docs:agent-config', () => {
    // 本机 Codex 的 TOML 片段被手改：网络片段里也有同样一行，replace 只改第一处，也就是本机那段。
    const tampered = doc.replace('tools.task_list.approval_mode = "approve"', '')
    expect(docProblems(tampered)).toEqual([
      'docs/agent-access.md 的配置片段与生成结果不一致（<!-- generated:role-config:codex -->）：改了配置生成就运行 `bun run docs:agent-config` 重新生成文档片段',
    ])
    // 模拟改了生成函数而没重新生成文档。
    const changedRender = (d: string) => regenerate(d).replace('--strict-mcp-config', '--strict')
    expect(docProblems(doc, changedRender)[0]).toContain('bun run docs:agent-config')
    expect(docProblems(doc.replace('<!-- /generated:role-config:agy -->', ''))[0]).toContain(
      '缺少 <!-- generated:role-config:agy -->',
    )
  })

  test('反向：有人改了文档里 Codex 网络方式的一段、没改生成函数，守卫失败并写明是这一段', () => {
    const start = doc.indexOf(startMark('network:codex'))
    const target = '-c \'mcp_servers.raindown.bearer_token_env_var="RAINDOWN_ROLE_TOKEN"\''
    const at = doc.indexOf(target, start)
    expect(start).toBeGreaterThan(0)
    expect(at).toBeGreaterThan(start)
    expect(at).toBeLessThan(doc.indexOf(endMark('network:codex')))
    const tampered = `${doc.slice(0, at)}-c 'mcp_servers.raindown.bearer_token="<凭据>"'${doc.slice(at + target.length)}`
    expect(docProblems(tampered)).toEqual([
      'docs/agent-access.md 的配置片段与生成结果不一致（<!-- generated:role-config-network:codex -->）：改了配置生成就运行 `bun run docs:agent-config` 重新生成文档片段',
    ])
    // 缺网络方式的标记也失败。
    expect(
      docProblems(doc.replace('<!-- /generated:role-config-network:generic -->', ''))[0],
    ).toContain('缺少 <!-- generated:role-config-network:generic -->')
  })

  test('接入配置不再写成未绑定会话：没有 mcp --actor <角色标识>，也没有 checkMcpActor', () => {
    expect(doc).not.toContain('checkMcpActor')
    expect(doc).not.toMatch(/"--actor",\s*"<角色标识>"/)
    expect(doc).not.toContain('mcp --actor "<角色标识>"')
    for (const tool of AGENT_TOOLS) expect(docSnippet(tool)).toContain('--role')
  })
})
