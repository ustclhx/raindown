import { afterEach, describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import {
  type AgentTool,
  raindownLaunch,
  renderAgentConfig,
  roleSessionToolNames,
} from '@raindown/core'
import { sha256Hex } from '../src/index.ts'
import { webWording } from '../src/ui/wording.tsx'
import { REGISTERED } from './delivery-fixtures.ts'
import {
  credentialFileOf,
  issueOnPage,
  ORIGIN,
  primaryLinks,
  type UiEnv,
  uiEnv,
  unescapeHtml,
} from './ui-fixtures.ts'

/**
 * 角色页"复制工具的配置"（add-role-claims 第 10A 节，role-onboarding "生成三种本机工具的配置"的网页部分）：
 * 页面上的每个代码块解开 HTML 实体后与命令行所用的 `renderAgentConfig` 逐字相等；沿签发结果页的
 * "下一步"进来用的就是刚签发的那一份凭据，撤销之后不悄悄换成别的凭据。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await uiEnv({ roles: true })
  envs.push(e)
  return e
}

const TOOLS: AgentTool[] = ['claude', 'codex', 'agy']

/** 配置区里的代码块（解开 HTML 实体）。 */
const configBlocks = (html: string): string[] => {
  const start = html.indexOf('data-config-blocks')
  if (start < 0) return []
  const end = html.indexOf('data-config-notes', start)
  return [...html.slice(start, end).matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)].map((m) =>
    unescapeHtml(m[1] as string),
  )
}
/** 代码块后面的说明条目（解开 HTML 实体；网页把成对反引号画成 <code>，这里还原成反引号再比）。 */
const configNotes = (html: string): string[] => {
  const start = html.indexOf('data-config-notes')
  if (start < 0) return []
  return [...html.slice(start, html.indexOf('</ul>', start)).matchAll(/<li>([\s\S]*?)<\/li>/g)].map(
    (m) => unescapeHtml((m[1] as string).replace(/<\/?code>/g, '`')),
  )
}
/** 切换工具的链接（解开 HTML 实体）。 */
const toolLink = (html: string, tool: AgentTool) => {
  const nav = /<nav aria-label="选工具"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? ''
  const href = new RegExp(`<a href="([^"]*[?;]tool=${tool}\\b[^"]*)"`).exec(nav)?.[1]
  if (!href) throw new Error(`页面上没有 ${tool} 的链接`)
  return unescapeHtml(href)
}
const rendered = (e: UiEnv, tool: AgentTool, file: string, service = 'raindown') => {
  const r = renderAgentConfig({
    tool,
    role: 'helper',
    tools: roleSessionToolNames([]),
    service,
    home: resolve(e.home),
    credentialFile: file,
    launch: raindownLaunch(),
  })
  if (!r.ok) throw new Error(r.error.message)
  return r.data
}
const expected = (e: UiEnv, tool: AgentTool, file: string, service = 'raindown') =>
  rendered(e, tool, file, service).blocks.map((b) => b.text)
const expectedNotes = (e: UiEnv, tool: AgentTool, file: string, service = 'raindown') =>
  rendered(e, tool, file, service).notes.map(webWording)

/** 签发一份，返回编号、明文、凭据文件与结果页"下一步"的链接。 */
async function issued(e: UiEnv, note: string) {
  const { r, credential, secret } = await issueOnPage(e, 'helper', note)
  expect(r.status).toBe(200)
  const next = primaryLinks(r.html).find((a) => a.text === '下一步：复制工具的配置')?.href
  const file = credentialFileOf(r.html)
  if (!next || !file) throw new Error('签发结果页没有下一步链接或凭据文件')
  return { credential, secret, next, file }
}

describe('复制工具的配置', () => {
  test('沿签发页的真实链接打开：甲、乙两份各用各的，三种工具的每个代码块与生成函数逐字相等；撤销甲后不换成乙', async () => {
    const e = await setup()
    const a = await issued(e, '给甲')
    const b = await issued(e, '给乙')
    expect(a.next).toBe(`/ui/roles/helper?credential=${a.credential}#config`)
    const pages: string[] = []
    for (const one of [a, b]) {
      const first = await e.get(one.next.replace('#config', ''))
      expect(first.status).toBe(200)
      expect(first.html).toContain(`<option value="${one.credential}" selected`)
      expect(first.html).toContain('data-config-tool="claude"')
      expect(configBlocks(first.html)).toEqual(expected(e, 'claude', one.file))
      expect(configNotes(first.html)).toEqual(expectedNotes(e, 'claude', one.file))
      pages.push(first.html)
      for (const tool of TOOLS) {
        const link = toolLink(first.html, tool)
        expect(link).toContain(`credential=${one.credential}`)
        const page = await e.get(link.replace('#config', ''))
        expect(page.html).toContain(`data-config-tool="${tool}"`)
        const blocks = configBlocks(page.html)
        expect(blocks.length).toBeGreaterThan(0)
        expect(blocks).toEqual(expected(e, tool, one.file))
        expect(configNotes(page.html)).toEqual(expectedNotes(e, tool, one.file))
        expect(configNotes(page.html).length).toBeGreaterThan(0)
        expect(page.html).not.toContain('[REDACTED')
        pages.push(page.html)
      }
    }

    // 撤销甲，再打开甲的配置链接：请使用者重选，不生成乙的配置。
    expect((await e.post(`/ui/roles/helper/credentials/${a.credential}/revoke`)).status).toBe(303)
    const stale = await e.get(a.next.replace('#config', ''))
    expect(stale.html).toContain('data-config-error')
    expect(stale.html).toContain('所选的这份凭据已经撤销或不存在，没有生成配置')
    expect(configBlocks(stale.html)).toEqual([])
    expect(stale.html).toMatch(/<option value=""[^>]* selected/)
    expect(stale.html).not.toContain(`<option value="${b.credential}" selected`)
    // 切换工具也还是甲：同样请人重选，不生成乙的配置。
    for (const tool of TOOLS) {
      const link = toolLink(stale.html, tool)
      expect(link).toContain(`credential=${a.credential}`)
      expect(configBlocks((await e.get(link.replace('#config', ''))).html)).toEqual([])
    }
    pages.push(stale.html)

    for (const html of pages) {
      for (const one of [a, b]) {
        expect(html).not.toContain(one.secret)
        expect(html).not.toContain(sha256Hex(one.secret))
      }
    }
  })

  test('切换工具保留已选凭据和合法的服务名；不合规的服务名不生成配置，回填时也遮蔽', async () => {
    const e = await setup()
    const a = await issued(e, '给甲')
    await issued(e, '给乙')
    const page = await e.get(
      `/ui/roles/helper?tool=claude&credential=${a.credential}&service=svc_two`,
    )
    expect(configBlocks(page.html)).toEqual(expected(e, 'claude', a.file, 'svc_two'))
    const codex = toolLink(page.html, 'codex')
    expect(codex).toContain(`credential=${a.credential}`)
    expect(codex).toContain('service=svc_two')
    expect(configBlocks((await e.get(codex.replace('#config', ''))).html)).toEqual(
      expected(e, 'codex', a.file, 'svc_two'),
    )

    const bad = await e.get(
      `/ui/roles/helper?tool=claude&credential=${a.credential}&service=${encodeURIComponent(REGISTERED)}`,
    )
    expect(bad.html).toContain('服务名只能用小写字母、数字和下划线')
    expect(configBlocks(bad.html)).toEqual([])
    expect(bad.html).not.toContain(REGISTERED)
    expect(toolLink(bad.html, 'codex')).not.toContain('service=')
  })

  test('没带凭据编号时取最新的一份', async () => {
    const e = await setup()
    await issued(e, '给甲')
    const b = await issued(e, '给乙')
    const page = await e.get('/ui/roles/helper')
    expect(page.html).toContain(`<option value="${b.credential}" selected`)
    expect(configBlocks(page.html)).toEqual(expected(e, 'claude', b.file))
  })

  test('重选凭据时留空：失效 → 不选直接点"重新生成" → 切换工具，全程不生成配置，链接保留空的凭据参数；完全没带参数时才取最新', async () => {
    const e = await setup()
    const a = await issued(e, '给甲')
    const b = await issued(e, '给乙')
    expect((await e.post(`/ui/roles/helper/credentials/${a.credential}/revoke`)).status).toBe(303)
    const stale = await e.get(a.next.replace('#config', ''))
    expect(stale.html).toMatch(/<select [^>]*name="credential" id="cfg-credential" required/)
    expect(stale.html).toMatch(/<option value=""[^>]* selected/)
    // 不选，直接点"重新生成"：表单提交的是空的 credential=。
    const blank = await e.get('/ui/roles/helper?tool=claude&credential=&service=raindown')
    expect(configBlocks(blank.html)).toEqual([])
    expect(blank.html).toContain('还没有选凭据，没有生成配置')
    expect(blank.html).not.toContain(`<option value="${b.credential}" selected`)
    for (const tool of TOOLS) {
      const link = toolLink(blank.html, tool)
      expect(link).toBe(`/ui/roles/helper?tool=${tool}&credential=#config`)
      const page = await e.get(link.replace('#config', ''))
      expect(configBlocks(page.html)).toEqual([])
      expect(page.html).toContain('还没有选凭据')
    }
    // 地址里完全没有这一项：取最新的一份（乙）。
    const none = await e.get('/ui/roles/helper?tool=codex')
    expect(configBlocks(none.html)).toEqual(expected(e, 'codex', b.file))
  })

  test('格式合法但会被遮蔽的服务名：不生成配置，输入框和三个切换链接都不出现原值', async () => {
    const e = await setup()
    const svc = ['svc', 'sample', 'name'].join('_')
    e.redactor.add('test/service', svc)
    const a = await issued(e, '给甲')
    const page = await e.get(
      `/ui/roles/helper?tool=claude&credential=${a.credential}&service=${svc}`,
    )
    expect(page.status).toBe(200)
    expect(configBlocks(page.html)).toEqual([])
    expect(page.html).toContain('data-config-error')
    expect(page.html).toContain('服务名或角色标识里有看起来像密钥的内容，为防止泄露，没有生成配置')
    expect(page.html).not.toContain(svc)
    for (const tool of TOOLS) {
      const link = toolLink(page.html, tool)
      expect(link).not.toContain(svc)
      expect(link).toContain(`credential=${a.credential}`)
    }
  })
})

test('网络接入：网页命令与命令行逐字一致，说明只换网页用语，链接与配置页没有凭据明文', async () => {
  const e = await setup()
  const a = await issued(e, '网络')
  for (const tool of [...TOOLS, 'generic'] as const) {
    const link = `/ui/roles/helper?connect=network&tool=${tool}&credential=${a.credential}`
    const page = await e.get(link)
    expect(page.status).toBe(200)
    expect((a.next + page.html).includes(a.secret)).toBe(false)
    const r = renderAgentConfig({
      connect: 'network',
      tool,
      role: 'helper',
      tools: roleSessionToolNames([]),
      url: `${ORIGIN}/v1/mcp`,
      credentialFile: a.file,
    })
    if (!r.ok) throw new Error(r.error.message)
    expect(configBlocks(page.html)).toEqual(r.data.blocks.map((b) => b.text))
    expect(configNotes(page.html)).toEqual(r.data.notes.map(webWording))
  }
})
