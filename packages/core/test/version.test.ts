import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git } from '../src/git.ts'
import { CODE_ROOT, checkoutCommit, VERSION } from '../src/version.ts'
import { tempHome } from './helpers.ts'

test('提交编号：普通检出、打包过的分支、游离状态、工作树都和 git 自己说的一致；不往上层仓库找', async () => {
  const repo = tempHome('raindown-version-')
  mkdirSync(repo, { recursive: true })
  const run = async (cwd: string, ...args: string[]) => {
    const r = await git(cwd, [
      '-c',
      'user.name=测试',
      '-c',
      'user.email=test@example.invalid',
      ...args,
    ])
    if (r.code !== 0) throw new Error(r.stderr)
    return r.stdout.trim()
  }
  await run(repo, 'init', '-q', '-b', 'main')
  expect(checkoutCommit(repo)).toBeNull()
  await run(repo, 'commit', '-q', '--allow-empty', '-m', '一')
  const first = (await run(repo, 'rev-parse', 'HEAD')).slice(0, 8)
  expect(checkoutCommit(repo)).toBe(first)
  await run(repo, 'pack-refs', '--all')
  expect(checkoutCommit(repo)).toBe(first)

  const tree = join(repo, 'tree')
  await run(repo, 'worktree', 'add', '-q', '-b', 'feature/x', tree)
  await run(tree, 'commit', '-q', '--allow-empty', '-m', '二')
  const second = (await run(tree, 'rev-parse', 'HEAD')).slice(0, 8)
  expect(checkoutCommit(tree)).toBe(second)
  expect(checkoutCommit(repo)).toBe(first)
  await run(repo, 'checkout', '-q', '--detach', second)
  expect(checkoutCommit(repo)).toBe(second)

  const nested = join(repo, 'node_modules', 'raindown')
  mkdirSync(nested, { recursive: true })
  expect(checkoutCommit(nested)).toBeNull()
  writeFileSync(join(nested, '.git'), '不是工作树')
  expect(checkoutCommit(nested)).toBeNull()
  rmSync(repo, { recursive: true, force: true })
})

test('版本号带的是这份代码的提交编号', () => {
  const commit = checkoutCommit(CODE_ROOT)
  expect(VERSION).toMatch(
    commit ? new RegExp(`^\\d+\\.\\d+\\.\\d+\\+${commit}$`) : /^\d+\.\d+\.\d+$/,
  )
})
