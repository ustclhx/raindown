import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { git } from '../src/git.ts'
import {
  blobObjectId,
  listTreeAtCommit,
  readAddedAt,
  readChangedAt,
  readFileAt,
  readHeadCommit,
  readPathChanges,
  readTreeId,
} from '../src/kb/git-read.ts'

/** 临时仓库：不读任何全局配置，身份用命令行参数给。 */
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@localhost',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@localhost',
}
const opts = { env: ENV }

const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'raindown-kb-git-'))
  roots.push(d)
  return d
}

function put(dir: string, path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}

async function run(dir: string, args: string[]): Promise<string> {
  const r = await git(dir, args, opts)
  if (r.code !== 0) throw new Error(`git ${args[0]} 失败`)
  return r.stdout.trim()
}

async function commitAll(dir: string): Promise<string> {
  await run(dir, ['add', '-A'])
  await run(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x'])
  return run(dir, ['rev-parse', 'HEAD'])
}

const SKILL = '---\nname: hello\ndescription: 打招呼\nmetadata:\n  version: "3"\n---\n用法\n'

let brain = ''
let outside = ''
let c1 = ''

beforeAll(async () => {
  brain = tempDir()
  outside = tempDir()
  put(outside, 'secret.md', '外面的文件\n')
  await run(brain, ['init', '-q', '-b', 'main'])
  put(brain, 'norms/x.md', '---\ntitle: x\n---\n正文\n')
  put(brain, 'skills/hello/SKILL.md', SKILL)
  put(brain, 'skills/hello/scripts/hello.sh', '#!/bin/sh\necho hi\n')
  chmodSync(join(brain, 'skills/hello/scripts/hello.sh'), 0o755)
  put(brain, 'skills/hello/readme.md', '说明\n')
  put(brain, 'skills/hello/bad.txt', new Uint8Array([0x61, 0xff, 0x62, 0x0a]))
  put(brain, 'skills/hello/fffd.txt', '合法的替换字符 \uFFFD\n')
  mkdirSync(join(brain, 'internal'), { recursive: true })
  symlinkSync(join(outside, 'secret.md'), join(brain, 'internal/link.md'))
  mkdirSync(join(brain, 'raw'), { recursive: true })
  put(brain, 'raw/r.md', '原件\n')
  mkdirSync(join(brain, 'skills/x'), { recursive: true })
  symlinkSync('../../raw/r.md', join(brain, 'skills/x/ref.md'))
  c1 = await commitAll(brain)
})

describe('读提交号', () => {
  test('与 git rev-parse HEAD 一致', async () => {
    const r = await readHeadCommit(brain, opts)
    expect(r.ok && r.data).toBe(c1)
  })
  test('还没有提交时为 null；不是仓库时 git_failed', async () => {
    const empty = tempDir()
    await run(empty, ['init', '-q', '-b', 'main'])
    const r = await readHeadCommit(empty, opts)
    expect(r.ok && r.data).toBeNull()
    const none = await readHeadCommit(tempDir(), opts)
    expect(!none.ok && none.error.code).toBe('git_failed')
  })
})

describe('按提交读文件', () => {
  test('读到内容与对象号', async () => {
    const r = await readFileAt(brain, { commit: c1 }, 'skills/hello/SKILL.md', opts)
    expect(r.ok && r.data.text).toBe(SKILL)
    expect(r.ok && r.data.oid).toBe(await run(brain, ['rev-parse', `${c1}:skills/hello/SKILL.md`]))
    const sh = await readFileAt(brain, { commit: c1 }, 'skills/hello/scripts/hello.sh', opts)
    expect(sh.ok && sh.data.mode).toBe('100755')
  })
  test('符号链接不跟随：指向 brain/ 之外的文件、指向 raw/ 的都按不存在', async () => {
    for (const p of ['internal/link.md', 'skills/x/ref.md']) {
      const r = await readFileAt(brain, { commit: c1 }, p, opts)
      expect(!r.ok && r.error.code).toBe('not_found')
    }
  })
  test('非法 UTF-8 返回 not_text，合法的替换字符照常读', async () => {
    const bad = await readFileAt(brain, { commit: c1 }, 'skills/hello/bad.txt', opts)
    expect(!bad.ok && bad.error.code).toBe('not_text')
    const good = await readFileAt(brain, { commit: c1 }, 'skills/hello/fffd.txt', opts)
    expect(good.ok && good.data.text).toBe('合法的替换字符 \uFFFD\n')
  })
  test('路径先校验：不规范的路径、目录、不存在的文件', async () => {
    for (const p of ['Norms/x.md', '../x.md', 'norms//x.md', 'raw/r.md']) {
      const r = await readFileAt(brain, { commit: c1 }, p, opts)
      expect(!r.ok && r.error.code).toBe('invalid_path')
    }
    const dir = await readFileAt(brain, { commit: c1 }, 'skills/hello/scripts', opts)
    expect(!dir.ok && dir.error.code).toBe('not_found')
    const missing = await readFileAt(brain, { commit: c1 }, 'norms/nope.md', opts)
    expect(!missing.ok && missing.error.code).toBe('not_found')
  })
  test('提交号只收 40/64 位十六进制（不收引用名与选项）', async () => {
    for (const c of ['HEAD', '--output=x', c1.slice(0, 12), `${c1}^`]) {
      const r = await readFileAt(brain, { commit: c }, 'norms/x.md', opts)
      expect(!r.ok && r.error.code).toBe('invalid_arguments')
    }
  })
  test('出错说明里没有 git 的原始输出', async () => {
    const r = await readFileAt(tempDir(), { commit: c1 }, 'norms/x.md', opts)
    expect(!r.ok && r.error.code).toBe('git_failed')
    expect(!r.ok && /fatal|not a git/i.test(r.error.message)).toBe(false)
  })
  test('对象号算法与 git 一致', async () => {
    const bytes = new TextEncoder().encode(SKILL)
    const oid = await run(brain, ['rev-parse', `${c1}:skills/hello/SKILL.md`])
    expect(blobObjectId(bytes, oid)).toBe(oid)
  })
})

describe('列树与树编号', () => {
  test('树编号与 git rev-parse <提交>:<路径> 一致；只改附件时变', async () => {
    const t1 = await readTreeId(brain, c1, 'skills/hello', opts)
    expect(t1.ok && t1.data).toBe(await run(brain, ['rev-parse', `${c1}:skills/hello`]))
    put(brain, 'skills/hello/scripts/hello.sh', '#!/bin/sh\necho bye\n')
    const c2 = await commitAll(brain)
    const t2 = await readTreeId(brain, c2, 'skills/hello', opts)
    expect(t2.ok && t2.data).toBe(await run(brain, ['rev-parse', `${c2}:skills/hello`]))
    expect(t1.ok && t2.ok && t1.data !== t2.data).toBe(true)
    // 按固定的旧树读，读到的是旧内容；HEAD 已经是新内容。
    if (!t1.ok) return
    const old = await readFileAt(
      brain,
      { tree: t1.data, root: 'skills/hello' },
      'skills/hello/scripts/hello.sh',
      opts,
    )
    expect(old.ok && old.data.text).toBe('#!/bin/sh\necho hi\n')
    const entry = await readFileAt(
      brain,
      { tree: t1.data, root: 'skills/hello' },
      'skills/hello/SKILL.md',
      opts,
    )
    expect(entry.ok && entry.data.text).toBe(SKILL)
    // 借这棵树读别的技能、别的级：不在这个技能里。
    const other = await readFileAt(
      brain,
      { tree: t1.data, root: 'skills/hello' },
      'skills/x/ref.md',
      opts,
    )
    expect(!other.ok && other.error.code).toBe('not_found')
    const norm = await readFileAt(
      brain,
      { tree: t1.data, root: 'skills/hello' },
      'norms/x.md',
      opts,
    )
    expect(!norm.ok && norm.error.code).toBe('not_found')
  })
  test('不是目录、不规范、不存在', async () => {
    for (const d of ['', 'Skills/hello', 'skills/hello/', '../x']) {
      const r = await readTreeId(brain, c1, d, opts)
      expect(!r.ok && r.error.code).toBe('invalid_path')
    }
    const missing = await readTreeId(brain, c1, 'skills/nope', opts)
    expect(!missing.ok && missing.error.code).toBe('not_found')
  })
  test('列树带模式；符号链接与嵌套仓库标为不可读', async () => {
    const nested = join(brain, 'internal/sub')
    mkdirSync(nested, { recursive: true })
    await run(nested, ['init', '-q', '-b', 'main'])
    put(nested, 'x.md', 'x\n')
    await commitAll(nested)
    const head = await commitAll(brain)
    const r = await listTreeAtCommit(brain, head, '', opts)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const by = new Map(r.data.map((e) => [e.path, e]))
    expect(by.get('skills/hello/scripts/hello.sh')).toMatchObject({ mode: '100755', allowed: true })
    expect(by.get('skills/hello')).toMatchObject({ type: 'tree', allowed: true })
    expect(by.get('internal/link.md')).toMatchObject({ mode: '120000', allowed: false })
    expect(by.get('internal/sub')).toMatchObject({ mode: '160000', allowed: false })
    const sub = await readTreeId(brain, head, 'internal/sub', opts)
    expect(!sub.ok && sub.error.code).toBe('not_found')
    const part = await listTreeAtCommit(brain, head, 'skills/hello', opts)
    expect(part.ok && part.data.every((e) => e.path.startsWith('skills/hello'))).toBe(true)
    const bad = await listTreeAtCommit(brain, head, 'journal', opts)
    expect(!bad.ok && bad.error.code).toBe('invalid_path')
  })
})

test('brain 不是仓库时不读上级仓库的 HEAD 和树', async () => {
  const nested = join(brain, 'internal')
  for (const result of await Promise.all([
    readHeadCommit(nested, opts),
    readFileAt(nested, { commit: c1 }, 'norms/x.md', opts),
    listTreeAtCommit(nested, c1, '', opts),
    readTreeId(nested, c1, 'skills/hello', opts),
  ]))
    expect(!result.ok && result.error.code).toBe('git_failed')
})

describe('一个文件最近一次从没有到有、最近一次改动', () => {
  test('改过不算，删了又用同名重建的算重建那次；没有过的是空的', async () => {
    const dir = tempDir()
    await run(dir, ['init', '-q', '-b', 'main'])
    const path = 'skills/daily/SKILL.md'
    const dayOf = (at: number | null) =>
      at === null ? null : new Date(at).toISOString().slice(0, 10)
    const changes: (string | null)[] = []
    const on = async (day: string, change: () => void) => {
      change()
      await run(dir, ['add', '-A'])
      const env = { ...ENV, GIT_COMMITTER_DATE: `${day}T12:00:00Z` }
      const r = await git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x'], { env })
      if (r.code !== 0) throw new Error(r.stderr)
      const at = await readAddedAt(dir, await run(dir, ['rev-parse', 'HEAD']), path, opts)
      if (!at.ok) throw new Error(at.error.message)
      const changed = await readChangedAt(dir, await run(dir, ['rev-parse', 'HEAD']), path, opts)
      changes.push(changed.ok ? dayOf(changed.data) : changed.error.code)
      return dayOf(at.data)
    }
    expect(await on('2026-12-01', () => put(dir, 'norms/a.md', '甲\n'))).toBeNull()
    expect(await on('2026-12-02', () => put(dir, path, '第一版\n'))).toBe('2026-12-02')
    expect(await on('2026-12-03', () => put(dir, path, '第二版\n'))).toBe('2026-12-02')
    await on('2026-12-04', () => rmSync(join(dir, path)))
    expect(await on('2026-12-05', () => put(dir, path, '第二版\n'))).toBe('2026-12-05')
    await on('2026-12-06', () => put(dir, 'norms/a.md', '乙\n'))
    expect(changes).toEqual([
      ...[null, '2026-12-02', '2026-12-03', '2026-12-04'],
      ...['2026-12-05', '2026-12-05'],
    ])
  })
})

describe('知识文件最近被哪几次提交改过', () => {
  test('带空格和中文的文件名、改名、合并进来的都认得；知识以外的文件和起始日期之前的不算', async () => {
    const dir = tempDir()
    await run(dir, ['init', '-q', '-b', 'main'])
    const on = async (
      day: string,
      args: string[] = ['commit', '-q', '-m', 'x\n\ninternal/假的.md'],
    ) => {
      const at = String(new Date(`${day}T12:00:00`).getTime() / 1000)
      const env = { ...ENV, GIT_COMMITTER_DATE: `${at} +0000`, GIT_AUTHOR_DATE: `${at} +0000` }
      await run(dir, ['add', '-A'])
      const r = await git(dir, ['-c', 'commit.gpgsign=false', ...args], { env })
      if (r.code !== 0) throw new Error(r.stderr)
      return { commit: await run(dir, ['rev-parse', 'HEAD']), at: Number(at) * 1000 }
    }
    put(dir, 'internal/old.md', '旧\n')
    await on('2026-01-01')
    put(dir, 'internal/带 空格.md', '一\n')
    put(dir, 'norms/n.md', '一\n')
    put(dir, 'log.md', '一\n')
    const both = await on('2026-02-01')
    put(dir, 'log.md', '二\n')
    await on('2026-02-02')
    await run(dir, ['checkout', '-q', '-b', 'side'])
    put(dir, 'skills/s/SKILL.md', '技能\n')
    await on('2026-02-03')
    await run(dir, ['checkout', '-q', 'main'])
    put(dir, 'log.md', '三\n')
    await on('2026-02-04')
    const merged = await on('2026-02-05', ['merge', '-q', '--no-ff', '-m', 'm', 'side'])
    await run(dir, ['mv', 'internal/old.md', 'internal/new.md'])
    const moved = await on('2026-02-06')
    const read = await readPathChanges(dir, moved.commit, '2026-02-01', opts)
    if (!read.ok) throw new Error(read.error.message)
    expect(read.data.map((c) => ({ ...c, paths: c.paths.sort() }))).toEqual([
      { ...moved, paths: ['internal/new.md', 'internal/old.md'] },
      { ...merged, paths: ['skills/s/SKILL.md'] },
      { ...both, paths: ['internal/带 空格.md', 'norms/n.md'] },
    ])
    expect(await readPathChanges(dir, moved.commit, '2026-02-07', opts)).toMatchObject({ data: [] })
  })

  test('提交号、日期写错，不是仓库：失败，不当成没有改动', async () => {
    const none = tempDir()
    for (const [dir, commit, since] of [
      [brain, 'HEAD', '2026-01-01'],
      [brain, c1, '昨天'],
      [none, c1, '2026-01-01'],
    ] as const)
      expect((await readPathChanges(dir, commit, since, opts)).ok).toBe(false)
  })
})
