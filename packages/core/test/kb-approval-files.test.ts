import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '../src/git.ts'
import {
  applyKbDiff,
  findKbMark,
  type KbApprovePoint,
  type KbDiffRecord,
  kbDiffFingerprint,
  writeKnowledge,
} from '../src/write/knowledge.ts'
import { withWriteLock } from '../src/write/lock.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const id = 'norms/check-ready'
const after =
  '---\ntitle: 发布规则\nsummary: 发布前确认测试\nowner: user\nversion: 1\neffective_on: 2026-11-01\ncheck: remind\n---\n运行测试'
const suggestion: KbDiffRecord = {
  id: 'sg-123456789abc',
  digest: '0'.repeat(64),
  kb_diff: {
    path: id,
    tier: 'norm',
    base: null,
    after,
    after_digest: createHash('sha256').update(after).digest('hex'),
  },
  auto: false,
}
const fp = kbDiffFingerprint(suggestion, { workspace: 'ws/global', base: null, skillRoot: null })
async function setup(empty = false) {
  const home = mkdtempSync(join(tmpdir(), 'kb-approval-'))
  dirs.push(home)
  const b = join(home, 'brain')
  mkdirSync(b)
  const run = async (...args: string[]) => {
    const r = await git(b, args)
    if (r.code !== 0) throw Error(args[0])
    return r.stdout
  }
  await run('init', '-q')
  await run('config', 'user.name', 'review')
  await run('config', 'user.email', 'review@localhost')
  if (!empty) await run('commit', '--allow-empty', '-qm', 'start')
  const approve = (
    interrupt?: (p: KbApprovePoint) => Promise<void>,
    now = new Date(2026, 11, 1, 12),
  ) =>
    withWriteLock(home, (lock) =>
      applyKbDiff(
        home,
        suggestion,
        { act: 'approve', fingerprint: fp },
        { lock, now, ...(interrupt ? { interrupt } : {}) },
      ),
    )
  return { home, b, run, approve, log: join(b, 'log.md'), target: join(b, `${id}.md`) }
}

test('扫描后只改暂存区也应停止，保留本人暂存的草稿', async () => {
  const { approve, log, run, target } = await setup()
  const r = await approve(async (p) => {
    if (p === 'checked') {
      writeFileSync(log, '草稿')
      await run('add', 'log.md')
      unlinkSync(log)
    }
  })
  expect(r.ok).toBe(false)
  expect(await run('show', ':log.md')).toBe('草稿')
  expect(existsSync(target)).toBe(false)
})
test('暂存后本人写的正文不进提交也不被还原', async () => {
  const { approve, run, target } = await setup()
  const r = await approve(async (p) => {
    if (p === 'staged') writeFileSync(target, '草稿')
  })
  expect(r.ok).toBe(false)
  expect(readFileSync(target, 'utf8')).toBe('草稿')
  expect(await run('rev-list', '--count', 'HEAD')).toBe('1\n')
  expect(await run('ls-files')).toBe('')
})
test('提交被拒时保留本人后来写的日志，其他文件复原', async () => {
  const { approve, b, run, log, target } = await setup()
  writeFileSync(join(b, '.git/hooks/pre-commit'), '#!/bin/sh\necho draft >log.md\nexit 1\n', {
    mode: 0o755,
  })
  const r = await approve()
  expect(r.ok).toBe(false)
  expect(readFileSync(log, 'utf8')).toBe('draft\n')
  expect(await run('ls-files')).toBe('')
  expect(existsSync(target)).toBe(false)
})
test('空仓库不产生无法补记的根提交', async () => {
  const { approve, run } = await setup(true)
  expect((await approve()).ok).toBe(false)
  expect(await run('status', '--porcelain')).toBe('')
  expect(await run('rev-list', '--count', '--all')).toBe('0\n')
})
test('次日工作区日志已还原，仍采用暂存区里昨天的唯一记录，历史重复不能猜测', async () => {
  const { approve, run, log, home } = await setup()
  await expect(
    approve(async (p) => {
      if (p === 'staged') throw Error('stop')
    }),
  ).rejects.toThrow('stop')
  const line = readFileSync(log, 'utf8')
  unlinkSync(log)
  const r = await approve(undefined, new Date(2026, 11, 2, 12))
  if (!r.ok) throw Error(r.error.code)
  expect(readFileSync(log, 'utf8')).toBe(line)
  await run('revert', '--no-edit', 'HEAD')
  expect(await approve()).toMatchObject({
    ok: true,
    data: { commit: r.data.commit, recovered: true },
  })
  await run('cherry-pick', r.data.commit)
  expect(await findKbMark(home, suggestion)).toEqual({ ok: true, data: { state: 'mismatch' } })
})
test('替换已有的技能脚本时新文件按普通文本写入', async () => {
  const { home, b, run } = await setup()
  const dir = join(b, 'skills/ready/scripts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(b, 'skills/ready/SKILL.md'),
    '---\nname: ready\ndescription: 发布前检查\n---\n说明\n',
  )
  const file = join(dir, 'ready.sh')
  writeFileSync(file, 'echo old\n', { mode: 0o755 })
  await run('add', 'skills')
  await run('commit', '-qm', 'skill')
  const r = await writeKnowledge(
    home,
    { id: 'skills/ready/scripts/ready.sh', content: 'echo new\n' },
    { actor: 'user' },
  )
  expect(r).toMatchObject({ ok: true })
  expect(statSync(file).mode & 0o777).toBe(0o644)
})

test('暂存失败不重置其他路径，保留 CRLF 和末尾无换行的日志', async () => {
  const { approve, b, log, run, target } = await setup()
  const content = '段落一\r\n段落二'
  writeFileSync(log, content)
  await run('add', 'log.md')
  await run('commit', '-qm', 'log')
  writeFileSync(join(b, 'draft.md'), 'mine')
  await run('add', 'draft.md')
  writeFileSync(join(b, '.git/index.lock'), '')
  const r = await approve()
  expect(r.ok).toBe(false)
  expect(readFileSync(log, 'utf8')).toBe(content)
  expect(existsSync(target)).toBe(false)
  expect(await run('show', ':draft.md')).toBe('mine')
  unlinkSync(join(b, '.git/index.lock'))
  expect((await approve()).ok).toBe(true)
  expect(readFileSync(log, 'utf8').startsWith(`${content}\n2026-12-01 approve user `)).toBe(true)
  expect(readFileSync(target, 'utf8')).toBe(after)
})

test('不把进行中的合并当成一次普通批准', async () => {
  const { approve, b, run } = await setup()
  const head = await run('rev-parse', 'HEAD')
  writeFileSync(join(b, '.git/MERGE_HEAD'), head)
  expect((await approve()).ok).toBe(false)
  expect(await run('rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(join(b, '.git/MERGE_HEAD'), 'utf8')).toBe(head)
})
