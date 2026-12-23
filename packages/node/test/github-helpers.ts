import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ok } from '@raindown/core'
import type { GhPrView, GitHubCli, RepoRef } from '../src/index.ts'

/**
 * 审查准备测试用：本地临时仓库（绝不访问真实远端）与注入的假 gh（绝不调用真实 gh）。
 *
 * 仓库布局：`origin.git`（裸仓库，带 `refs/pull/7/head`）、`repo`（登记仓库）。`remote.origin.url` 配成
 * `https://github.com/acme/demo.git`（执行器据此识别仓库），再用仓库本地的 `url.<裸仓库>.insteadOf`
 * 让 fetch 实际取自本地裸仓库。
 */

export const PR_URL = 'https://github.com/acme/demo/pull/7'
export const ORIGIN_URL = 'https://github.com/acme/demo.git'
export const REPO: RepoRef = { host: 'github.com', owner: 'acme', repo: 'demo' }

export const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Raindown Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Raindown Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
}

export const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

export interface TempRepo {
  root: string
  home: string
  repo: string
  bare: string
  /** refs/pull/7/head 指向的提交。 */
  head: string
  /** main 的提交。 */
  base: string
  /** 在 PR 上再推一个提交，返回新的 head。 */
  pushToPr(): string
}

/**
 * 仓库样板：建一次要起十几个 git 进程，机器忙时光这一步就能用掉几秒；同一进程里只建一次，读进内存，
 * 之后每个测试写出一份自己的。除了 `url.<裸仓库>.insteadOf`（`tempRepo` 写出后再配）里面没有绝对路径。
 */
interface RepoTemplate {
  dirs: string[]
  files: { path: string; mode: number; bytes: Buffer }[]
  head: string
  base: string
}
let template: RepoTemplate | undefined
function repoTemplate(): RepoTemplate {
  if (template) return template
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raindown-gh-template-')))
  try {
    const repo = join(dir, 'repo')
    const bare = join(dir, 'origin.git')
    mkdirSync(repo)
    // --template= 为空：不带 git 自带的示例钩子，少写十几个用不到的文件。
    sh(dir, 'init', '-q', '--bare', '-b', 'main', '--template=', bare)
    sh(repo, 'init', '-q', '-b', 'main', '--template=')
    writeFileSync(join(repo, 'README.md'), '主干\n')
    sh(repo, 'add', '.')
    sh(repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base')
    const base = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'push', '-q', bare, 'main')
    // PR 分支：一个改动加上 .github 下的 CI 配置，推到 refs/pull/7/head；登记仓库的工作区留在 main。
    sh(repo, 'checkout', '-q', '-b', 'feature')
    mkdirSync(join(repo, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(repo, '.github', 'workflows', 'ci.yml'), 'on: push\n')
    writeFileSync(join(repo, 'feature.ts'), 'export const x = 1\n')
    sh(repo, 'add', '.')
    sh(repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feature')
    const head = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'push', '-q', bare, 'HEAD:refs/pull/7/head')
    sh(repo, 'checkout', '-q', 'main')
    const entries = readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()
    const isDir = (p: string) => statSync(join(dir, p)).isDirectory()
    template = {
      dirs: entries.filter(isDir),
      files: entries
        .filter((p) => !isDir(p))
        .map((path) => ({
          path,
          mode: statSync(join(dir, path)).mode & 0o777,
          bytes: readFileSync(join(dir, path)),
        })),
      head,
      base,
    }
    return template
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 临时 raindown-home（workspace ws/demo 登记 repo）与本地仓库。 */
export function tempRepo(workspaceExtra = ''): TempRepo {
  const { dirs, files, head, base } = repoTemplate()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'raindown-gh-')))
  const home = join(root, 'home')
  const repo = join(root, 'repo')
  const bare = join(root, 'origin.git')
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  mkdirSync(join(home, 'state'), { recursive: true })
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    `id: demo\nname: Demo\ndescription: 测试\nkind: product\nrepos:\n  - ${repo}\n${workspaceExtra}`,
  )
  for (const d of dirs) mkdirSync(join(root, d), { recursive: true })
  for (const f of files) writeFileSync(join(root, f.path), f.bytes, { mode: f.mode })
  sh(repo, 'remote', 'add', 'origin', ORIGIN_URL)
  sh(repo, 'config', `url.${bare}.insteadOf`, ORIGIN_URL)
  // 写出来的文件时间与 inode 都变了：刷新索引，和刚检出的一样干净。
  sh(repo, 'update-index', '-q', '--refresh')
  const pushToPr = () => {
    sh(repo, 'checkout', '-q', 'feature')
    writeFileSync(join(repo, 'feature.ts'), 'export const x = 2\n')
    sh(repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-am', 'more')
    const next = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'push', '-q', '-f', 'origin', 'HEAD:refs/pull/7/head')
    sh(repo, 'checkout', '-q', 'main')
    return next
  }
  return { root, home, repo, bare, head, base, pushToPr }
}

export interface FakeGhState {
  pr: GhPrView
  diff: string
  calls: string[]
}

/** 开出 PR 的任务分支（fake PR 的 head 分支）。 */
const TASK_BRANCH = 'raindown/t-dev'

export function fakeGh(over: Partial<FakeGhState> = {}): { gh: GitHubCli; state: FakeGhState } {
  const state: FakeGhState = {
    pr: {
      number: 7,
      url: PR_URL,
      state: 'OPEN',
      isDraft: false,
      baseRefName: 'main',
      headRefOid: 'a'.repeat(40),
      mergeable: 'MERGEABLE',
      isCrossRepository: false,
      headRefName: TASK_BRANCH,
    },
    diff: 'diff --git a/feature.ts b/feature.ts\n+export const x = 1\n',
    calls: [],
    ...over,
  }
  const gh: GitHubCli = {
    async prView(pr) {
      state.calls.push(`pr view ${pr}`)
      return ok(state.pr)
    },
    async prDiff(pr) {
      state.calls.push(`pr diff ${pr}`)
      return ok(state.diff)
    },
  }
  return { gh, state }
}
