import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { loadSyncTargets } from '../src/agents-sync/targets.ts'
import { renderManagedBlock } from '../src/index.ts'
import { internalHeaderOf, tempHome, writeKbFile, writeText, writeWorkspace } from './helpers.ts'

function fixture(): string {
  const home = tempHome()
  writeWorkspace(home, 'website-saas', {
    id: 'website-saas',
    kind: 'product',
    name: 'Website',
    description: '东西方双站',
    repos: ['/tmp/repo-website'],
  })
  writeWorkspace(home, 'radar', {
    id: 'radar',
    kind: 'function',
    name: '热点',
    description: '职能 workspace',
  })
  writeKbFile(
    home,
    'internal/website-saas.md',
    internalHeaderOf('project', { title: 'Website', summary: '项目说明' }),
  )
  for (const [name, workspace] of [
    ['autumn-example', 'ws/website-saas'],
    ['other-com', 'ws/global'],
  ] as const) {
    writeKbFile(
      home,
      `internal/domains/${name}.md`,
      internalHeaderOf('resource', { title: name, summary: `${name} 摘要`, workspace }),
    )
  }
  return home
}

test('每个产品 workspace 的每个仓库生成一个目标，只带本 workspace 拥有的资源', async () => {
  const home = fixture()
  const result = await loadSyncTargets(home)
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.data).toEqual([
    {
      workspaceId: 'ws/website-saas',
      repoPath: '/tmp/repo-website',
      input: {
        workspace: { id: 'ws/website-saas', name: 'Website', kind: 'product' },
        projectId: 'internal/website-saas',
        resources: [
          {
            id: 'internal/domains/autumn-example',
            type: 'domain',
            title: 'autumn-example',
            summary: 'autumn-example 摘要',
          },
        ],
      },
    },
  ])
})

test('旧格式文件和坏的外部调研不影响受管区块：有它与删掉它逐字节相同', async () => {
  const home = fixture()
  const render = async () => {
    const r = await loadSyncTargets(home)
    if (!r.ok) throw new Error(r.error.message)
    return r.data.map((t) => renderManagedBlock(t.input)).join('\n')
  }
  const before = await render()
  writeText(
    join(home, 'brain/research/website-saas/r-0123456789ab.md'),
    '---\n坏: [\n---\n标记串\n',
  )
  writeText(
    join(home, 'brain/resources/domains/legacy.com.md'),
    '---\ntype: domain\nowner: ws/website-saas\n---\n',
  )
  expect(await render()).toBe(before)
})

test('存在格式错误的可信条目时拒绝生成目标', async () => {
  const home = fixture()
  writeKbFile(home, 'internal/bad.md', { type: 'note' })
  const result = await loadSyncTargets(home)
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('invalid_raindown_home')
})

test('项目说明换了新的一条：区块里是新的，没有被取代的资源', async () => {
  const home = fixture()
  // 旧的标识排在前面：先过滤再取第一条才会取到新的。
  writeKbFile(
    home,
    'internal/a-about.md',
    internalHeaderOf('project', { title: '旧说明', superseded_by: 'internal/website-saas' }),
  )
  writeKbFile(
    home,
    'internal/domains/old-com.md',
    internalHeaderOf('resource', { superseded_by: 'internal/domains/autumn-example' }),
  )
  const r = await loadSyncTargets(home)
  if (!r.ok) throw new Error(r.error.message)
  const block = r.data.map((t) => renderManagedBlock(t.input)).join('\n')
  expect(block).toContain('`internal/website-saas`')
  expect(block).toContain('internal/domains/autumn-example')
  expect(block).not.toContain('internal/a-about')
  expect(block).not.toContain('old-com')
})
