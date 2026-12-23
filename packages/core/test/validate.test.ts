import { describe, expect, test } from 'bun:test'
import { readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { git } from '../src/git.ts'
import { initRaindownHome } from '../src/init.ts'
import {
  formatValidationReport,
  hasUncommitted,
  kbValidateOutput,
  validateBrain,
} from '../src/validate.ts'
import { writeEntry } from '../src/write/api.ts'
import {
  internalHeaderOf,
  normHeaderOf,
  tempHome,
  writeKbFile,
  writeText,
  writeWorkspace,
} from './helpers.ts'

/**
 * `raindown kb validate`（add-reviewed-knowledge 1B.8）：对 brain 工作区跑第 3 节的巡检，另报"有未提交的改动"；
 * 项目引用问题并进 `invalid`；外部调研只出现标识。
 */

const TODAY = '2026-10-24'

async function fixture(): Promise<string> {
  const home = tempHome('raindown-validate-')
  const r = await initRaindownHome(home)
  if (!r.ok) throw new Error(r.error.message)
  writeWorkspace(home, 'xuanxue-saas', {
    id: 'xuanxue-saas',
    kind: 'product',
    name: 'Xuanxue SaaS',
    description: '东方玄学站',
    repos: ['~/workspace/xuanxue-saas'],
  })
  writeWorkspace(home, 'marketing', {
    id: 'marketing',
    kind: 'function',
    name: '市场',
    description: '职能',
  })
  return home
}

const validate = async (home: string, staleDays?: number) => {
  const r = await validateBrain(
    home,
    staleDays === undefined ? { today: TODAY } : { today: TODAY, staleDays },
  )
  if (!r.ok) throw new Error(r.error.message)
  expect(kbValidateOutput.safeParse(r.data).success).toBe(true)
  return r.data
}
const kinds = (r: {
  issues: readonly { kind: string; id: string; target?: string | undefined }[]
}) => r.issues.map((i) => [i.kind, i.id, i.target ?? null])

test('检查有没有未提交的改动时，不刷新 git 的索引文件', async () => {
  const home = await fixture()
  const brain = join(home, 'brain')
  await writeFile(join(brain, 'note.md'), '一\n')
  expect((await git(brain, ['add', 'note.md'])).code).toBe(0)
  // 内容没变、时间变了：普通的 git status 会顺手把新时间写进索引。
  await utimes(join(brain, 'note.md'), new Date(1_000_000), new Date(1_000_000))
  const index = () => readFile(join(brain, '.git', 'index'))
  const before = await index()
  expect(await hasUncommitted(brain)).toBe(true)
  expect((await index()).equals(before)).toBe(true)
  await git(brain, ['status', '--porcelain'])
  expect((await index()).equals(before)).toBe(false)
})

describe('kb validate 换成巡检', () => {
  test('命令行巡检：一条断链和一条格式错误都列出；修好格式错误后只剩断链', async () => {
    const home = await fixture()
    writeKbFile(
      home,
      'internal/plan-a.md',
      internalHeaderOf('plan', { verified_on: '2026-10-01' }),
      '见 [[internal/nope]]\n',
    )
    writeKbFile(home, 'internal/bad.md', internalHeaderOf('plan', { summary: undefined }))
    const r = await validate(home)
    expect(kinds(r)).toContainEqual(['invalid', 'internal/bad', null])
    expect(kinds(r)).toContainEqual(['broken_link', 'internal/plan-a', 'internal/nope'])
    expect(r.counts.invalid).toBe(1)
    writeKbFile(home, 'internal/bad.md', internalHeaderOf('note'))
    const fixed = await validate(home)
    expect(fixed.counts.invalid).toBe(0)
    expect(kinds(fixed)).toContainEqual(['broken_link', 'internal/plan-a', 'internal/nope'])
  })

  test('项目引用：没定义的项目、资源归到职能 workspace，都算格式错误', async () => {
    const home = await fixture()
    writeKbFile(home, 'internal/a.md', internalHeaderOf('plan', { workspace: 'ws/nope' }))
    writeKbFile(home, 'internal/b.md', internalHeaderOf('resource', { workspace: 'ws/marketing' }))
    writeKbFile(home, 'internal/c.md', internalHeaderOf('resource', { workspace: 'ws/global' }))
    const r = await validate(home)
    const invalid = r.issues.filter((i) => i.kind === 'invalid').map((i) => i.id)
    expect(invalid).toEqual(['internal/a', 'internal/b'])
  })

  test('过期：很久没核实的计划与资源列为 stale，天数可配置；笔记不算', async () => {
    const home = await fixture()
    writeKbFile(
      home,
      'internal/old.md',
      internalHeaderOf('resource', { verified_on: '2026-06-01' }),
    )
    writeKbFile(home, 'internal/never.md', internalHeaderOf('plan', { verified_on: null }))
    writeKbFile(home, 'internal/idea.md', internalHeaderOf('note'))
    const r = await validate(home)
    const stale = r.issues.filter((i) => i.kind === 'stale').map((i) => i.id)
    expect(stale).toEqual(['internal/never', 'internal/old'])
    const longer = await validate(home, 365)
    expect(longer.issues.filter((i) => i.kind === 'stale').map((i) => i.id)).toEqual([
      'internal/never',
    ])
  })

  test('旧格式文件记为 legacy；外部调研只出现标识，不出现标题与正文', async () => {
    const home = await fixture()
    writeText(join(home, 'brain/resources/domains/example.com.md'), '---\ntype: domain\n---\n')
    writeText(
      join(home, 'brain/research/xuanxue-saas/r-0123456789ab.md'),
      '---\ntitle: 外部标记串\nexpires_on: 2026-01-01\n---\n外部正文标记串\n',
    )
    const r = await validate(home)
    expect(kinds(r)).toContainEqual(['legacy', 'resources/domains/example.com.md', null])
    expect(kinds(r)).toContainEqual([
      'research_expired',
      'research/xuanxue-saas/r-0123456789ab',
      null,
    ])
    const text = JSON.stringify(r) + formatValidationReport(r)
    expect(text.includes('外部标记串') || text.includes('外部正文标记串')).toBe(false)
  })

  test('另报有未提交的改动：手放的文件让 uncommitted 为真，经写入口提交后为假', async () => {
    const home = await fixture()
    const clean = await validate(home)
    expect(clean.uncommitted).toBe(false)
    writeKbFile(home, 'norms/commit-checks.md', normHeaderOf())
    const dirty = await validate(home)
    expect(dirty.uncommitted).toBe(true)
    expect(formatValidationReport(dirty)).toContain('有未提交的改动')
    await git(join(home, 'brain'), ['add', '-A'])
    // 云端没有全局的 git 身份：提交时临时给一个。
    const commit = await git(join(home, 'brain'), [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'x',
    ])
    expect(commit.code).toBe(0)
    expect((await validate(home)).uncommitted).toBe(false)
    const w = await writeEntry(
      home,
      { id: 'internal/idea', frontmatter: internalHeaderOf('note') },
      { actor: 'user' },
    )
    expect(w.ok).toBe(true)
    expect((await validate(home)).uncommitted).toBe(false)
  })

  test('brain 不存在时返回 not_initialized', async () => {
    const r = await validateBrain(tempHome())
    expect(!r.ok && r.error.code).toBe('not_initialized')
  })
})
