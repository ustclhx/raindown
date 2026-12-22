import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git } from '../src/git.ts'
import { initRaindownHome } from '../src/init.ts'
import { patrolHeadCommit, validateBrain } from '../src/validate.ts'
import {
  internalHeaderOf,
  normHeaderOf,
  skillHeaderOf,
  tempHome,
  writeKbFile,
  writeText,
  writeWorkspace,
} from './helpers.ts'

/**
 * 日报用的巡检（add-reviewed-knowledge 8A，design D12）：对 `brain` 当前提交跑第 3 节的巡检。
 * 与 `kb validate`（工作区）同一个巡检、同一套取舍，只是快照取自提交：工作区干净时两边逐条相同；
 * 没提交的改动不算；读不到的几种情形各给原因。
 */

const TODAY = '2026-12-23'
const RESEARCH = 'research/xuanxue-saas/r-0123456789ab.md'

async function fixture(): Promise<string> {
  const home = tempHome('raindown-patrol-head-')
  const r = await initRaindownHome(home)
  if (!r.ok) throw new Error(r.error.message)
  writeWorkspace(home, 'xuanxue-saas', {
    id: 'xuanxue-saas',
    kind: 'product',
    name: 'Xuanxue SaaS',
    description: '东方玄学站',
    repos: ['~/workspace/xuanxue-saas'],
  })
  return home
}

/** 提交 brain 里的全部改动（云端没有全局 git 身份，临时给一个）。 */
async function commitAll(home: string, message = 'x'): Promise<void> {
  const dir = join(home, 'brain')
  expect((await git(dir, ['add', '-A'])).code).toBe(0)
  const c = await git(dir, [
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    message,
  ])
  expect(c.code).toBe(0)
}

/** 运行时拼出的标记串，外部调研的四处各放一个。 */
const marker = (n: number) => ['RD', 'RESEARCH', 'MARK', String(n)].join('-')

function writeResearch(home: string, expiresOn: string): void {
  writeKbFile(
    home,
    RESEARCH,
    {
      title: `标题 ${marker(1)}`,
      summary: `摘要 ${marker(2)}`,
      workspace: 'ws/xuanxue-saas',
      sources: [`https://example.com/${marker(4)}`],
      written_by: 'user',
      written_at: '2026-12-01T00:00:00Z',
      expires_on: expiresOn,
    },
    `正文 ${marker(3)}\n`,
  )
}

/** 一个各类问题都有、也有各种不该读的东西的知识库。 */
async function busyBrain(home: string): Promise<void> {
  const b = (p: string) => join(home, 'brain', p)
  writeKbFile(
    home,
    'internal/project-a.md',
    internalHeaderOf('project', { verified_on: '2026-12-01' }),
    '见 [[internal/plan-a]]、[[internal/res-old]]、[[internal/res-ext]]、[[internal/nope]]\n',
  )
  writeKbFile(home, 'internal/plan-a.md', internalHeaderOf('plan', { verified_on: '2026-12-01' }))
  writeKbFile(home, 'internal/plan-orphan.md', internalHeaderOf('plan'))
  writeKbFile(
    home,
    'internal/res-old.md',
    internalHeaderOf('resource', { verified_on: '2026-01-01' }),
  )
  writeKbFile(
    home,
    'internal/res-ext.md',
    internalHeaderOf('resource', { sources: [RESEARCH.replace(/\.md$/, '')] }),
  )
  writeKbFile(home, 'internal/bad.md', internalHeaderOf('plan', { summary: undefined }))
  writeKbFile(home, 'internal/ws-missing.md', internalHeaderOf('note', { workspace: 'ws/nope' }))
  writeKbFile(home, 'norms/commit-checks.md', normHeaderOf({ deliverables: ['nope'] }))
  writeKbFile(home, 'skills/deploy/SKILL.md', skillHeaderOf('deploy'))
  writeText(b('skills/deploy/run.sh'), '#!/bin/sh\necho hi\n')
  chmodSync(b('skills/deploy/run.sh'), 0o755)
  writeText(b('skills/orphan-dir/notes.md'), '没有 SKILL.md 的附件\n')
  // 旧格式文件、级目录里不合规的名字与符号链接、保留名、隐藏项、根上的非 Markdown。
  writeText(b('resources/domains/example.com.md'), '---\ntype: domain\n---\n')
  writeText(b('norms/Bad Name.md'), '---\ntitle: x\n---\n')
  symlinkSync('plan-a.md', b('internal/link.md'))
  writeText(b('journal/2026-12-01.md'), '日志\n')
  writeText(b('.hidden/x.md'), '隐藏\n')
  writeText(b('notes.txt'), '不是 Markdown\n')
  writeText(b('misc/.dot/x.md'), '隐藏路径\n')
  writeResearch(home, '2026-01-01')
  // 不是 UTF-8 的条目：格式错误。
  writeFileSync(
    b('internal/latin.md'),
    Buffer.concat([
      Buffer.from('---\ntype: note\ntitle: x\nsummary: y\n---\n'),
      Buffer.from([0xff]),
    ]),
  )
  // 级目录里的嵌套仓库（提交里是子模块）。
  mkdirSync(b('internal/sub'), { recursive: true })
  writeText(b('internal/sub/a.md'), '嵌套仓库\n')
  const sub = b('internal/sub')
  expect((await git(sub, ['init', '-q'])).code).toBe(0)
  expect((await git(sub, ['add', '-A'])).code).toBe(0)
  expect(
    (
      await git(sub, [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-qm',
        'sub',
      ])
    ).code,
  ).toBe(0)
  await commitAll(home)
}

const head = async (home: string) => {
  const r = await patrolHeadCommit(home, { today: TODAY })
  if (!r.ok) throw new Error(`读不到：${r.reason}`)
  return r
}
const validate = async (home: string) => {
  const r = await validateBrain(home, { today: TODAY })
  if (!r.ok) throw new Error(r.error.message)
  return r.data
}

describe('对当前提交跑巡检（日报的知识一节）', () => {
  test('工作区干净时与 kb validate 逐条相同（八类里七类都有，含旧格式、符号链接、嵌套仓库、外部调研）', async () => {
    const home = await fixture()
    await busyBrain(home)
    const fromHead = await head(home)
    const fromWorktree = await validate(home)
    expect(fromWorktree.uncommitted).toBe(false)
    expect<unknown>(fromHead.issues).toEqual(fromWorktree.issues)
    const kinds = new Set(fromHead.issues.map((i) => i.kind))
    expect<string[]>([...kinds].sort()).toEqual(
      [
        'broken_link',
        'invalid',
        'legacy',
        'no_source',
        'orphan',
        'research_expired',
        'stale',
      ].sort(),
    )
    // 不该进来的：保留名、隐藏项、根上的非 Markdown；该按旧格式算的：符号链接、嵌套仓库、不合规的名字。
    const ids = fromHead.issues.map((i) => i.id)
    expect(
      ['journal/2026-12-01.md', '.hidden/x.md', 'notes.txt', 'misc/.dot/x.md'].some((p) =>
        ids.includes(p),
      ),
    ).toBe(false)
    expect(fromHead.issues.some((i) => i.kind === 'invalid' && i.id === 'internal/latin')).toBe(
      true,
    )
    expect(
      ['internal/link.md', 'internal/sub', 'norms/Bad Name.md', 'skills/orphan-dir/notes.md'].every(
        (p) => fromHead.issues.some((i) => i.kind === 'legacy' && i.id === p),
      ),
    ).toBe(true)
  })

  test('只看提交：工作区里没提交的改动（改坏、新增、删掉）都不算，提交后才算', async () => {
    const home = await fixture()
    await busyBrain(home)
    const before = await head(home)
    // 改坏一条已提交的、新增一条断链、删掉一条格式错误的。
    writeKbFile(home, 'internal/plan-a.md', internalHeaderOf('plan', { summary: undefined }))
    writeKbFile(home, 'internal/new.md', internalHeaderOf('note'), '见 [[internal/gone]]\n')
    rmSync(join(home, 'brain/internal/bad.md'))
    // 不是 UTF-8 的那条在工作区里改了：读提交里的那一份，仍按格式错误报。
    writeFileSync(join(home, 'brain/internal/latin.md'), Buffer.from([0xfe, 0xff]))
    expect((await head(home)).issues).toEqual(before.issues)
    const worktree = await validate(home)
    expect(worktree.issues).not.toEqual(before.issues)
    await commitAll(home)
    const after = await head(home)
    expect<unknown>(after.issues).toEqual(worktree.issues)
    expect(after.commit).not.toBe(before.commit)
  })

  test('外部调研只给计数用的标识：结果里没有它的标题、摘要、正文与出处', async () => {
    const home = await fixture()
    writeResearch(home, '2026-01-01')
    await commitAll(home)
    const r = await head(home)
    expect(r.issues.map((i) => [i.kind, i.id])).toEqual([
      ['research_expired', 'research/xuanxue-saas/r-0123456789ab'],
    ])
    const text = JSON.stringify(r)
    expect([1, 2, 3, 4].some((n) => text.includes(marker(n)))).toBe(false)
  })

  test('提交树批量读取不混入暂存区，调研正文的非法字节不改变头部日期', async () => {
    const home = await fixture()
    const dir = join(home, 'brain')
    mkdirSync(join(dir, 'research/red'), { recursive: true })
    const file = join(dir, 'research/red/r-123456789abc.md')
    writeFileSync(
      file,
      Buffer.concat([Buffer.from('---\nexpires_on: 2001-01-01\n---\n'), Buffer.from([255])]),
    )
    await commitAll(home)
    writeFileSync(file, '改动')
    expect((await git(dir, ['add', '-A'])).code).toBe(0)
    expect((await head(home)).issues.some((i) => i.kind === 'research_expired')).toBe(true)
  })

  test('出处很长、到期日排在 4096 字节之后：工作区与提交都照样算过期', async () => {
    const home = await fixture()
    const file = join(home, 'brain/research/red/r-123456789abc.md')
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(
      file,
      `---\nsources: ["${'甲'.repeat(3000)}"]\nexpires_on: 2001-01-01\n---\n正文\n`,
    )
    await commitAll(home)
    const expired = (r: { issues: { kind: string; id: string }[] }) =>
      r.issues.filter((i) => i.kind === 'research_expired').map((i) => i.id)
    expect(expired(await head(home))).toEqual(['research/red/r-123456789abc'])
    expect(expired(await validate(home))).toEqual(['research/red/r-123456789abc'])
  })

  test('读不到：没有 brain 目录、不是仓库、还没有提交，各给原因', async () => {
    const none = tempHome('raindown-patrol-head-none-')
    expect(await patrolHeadCommit(none, { today: TODAY })).toEqual({
      ok: false,
      reason: 'not_initialized',
    })
    mkdirSync(join(none, 'brain'), { recursive: true })
    expect(await patrolHeadCommit(none, { today: TODAY })).toEqual({
      ok: false,
      reason: 'not_repository',
    })
    expect((await git(join(none, 'brain'), ['init', '-q'])).code).toBe(0)
    expect(await patrolHeadCommit(none, { today: TODAY })).toEqual({
      ok: false,
      reason: 'no_commit',
    })
  })
})
