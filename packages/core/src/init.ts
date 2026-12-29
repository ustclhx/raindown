import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import {
  GENERAL_DELIVERABLE_YAML,
  REVIEW_DELIVERABLE_YAML,
  TRIAGE_DELIVERABLE_YAML,
} from './deliverables/builtin.ts'
import { inspectDeliverablesDir } from './deliverables/load.ts'
import {
  type GitOptions,
  git,
  gitCommit,
  gitInit,
  hasCommits,
  isRepoRoot,
  raindownAuthor,
} from './git.ts'
import { GIT_REPOS, type RepoName, raindownPaths } from './home.ts'
import { checkWritableHome } from './ledger/compat.ts'
import { fail, ok, type Result } from './result.ts'
import {
  BRAIN_INDEX_MD,
  BRAIN_LOG_MD,
  brainAgentsMd,
  CONFIG_GITLEAKS_TOML,
  GITLEAKS_TOML,
  PRE_COMMIT_HOOK,
} from './templates.ts'

export interface InitReport {
  home: string
  /** 本次补齐的目录与文件（相对 raindown-home，目录以 `/` 结尾）。 */
  created: string[]
  /** 本次产生了提交的仓库。 */
  committed: RepoName[]
  /** 没有任何缺失项（被拒绝补写的项不算补齐，见 `skipped`）。 */
  complete: boolean
  /** 因目录不安全而拒绝补写的项，写明路径与原因；保留原状，不在链接目标里创建或改动任何文件。 */
  skipped: { path: string; reason: string }[]
}

interface RepoFile {
  /** 相对仓库根的路径。 */
  path: string
  content: () => string
}

const REPO_FILES: Record<RepoName, RepoFile[]> = {
  config: [
    { path: '.gitleaks.toml', content: () => CONFIG_GITLEAKS_TOML },
    { path: 'deliverables/general.yaml', content: () => GENERAL_DELIVERABLE_YAML },
    { path: 'deliverables/triage.yaml', content: () => TRIAGE_DELIVERABLE_YAML },
    { path: 'deliverables/review.yaml', content: () => REVIEW_DELIVERABLE_YAML },
  ],
  brain: [
    { path: '.gitleaks.toml', content: () => GITLEAKS_TOML },
    { path: 'AGENTS.md', content: brainAgentsMd },
    { path: 'index.md', content: () => BRAIN_INDEX_MD },
    { path: 'log.md', content: () => BRAIN_LOG_MD },
  ],
  raw: [{ path: '.gitleaks.toml', content: () => GITLEAKS_TOML }],
}

const toPosix = (p: string) => p.split(sep).join('/')

/** 仅在文件不存在时创建（`wx`，即使并发也绝不覆盖）。返回是否创建。 */
async function createIfMissing(path: string, content: string, mode?: number): Promise<boolean> {
  if (existsSync(path)) return false
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(path, content, { flag: 'wx', ...(mode === undefined ? {} : { mode }) })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
  if (mode !== undefined) await chmod(path, mode)
  return true
}

async function ensureDir(path: string): Promise<boolean> {
  if (existsSync(path)) return false
  await mkdir(path, { recursive: true })
  return true
}

/**
 * 初始化 raindown-home（raindown-home spec）。幂等：已有文件绝不覆盖或删除，只补齐缺失项并报告。
 * - 创建 config/、brain/、raw/、state/；前三者各自 `git init`，state/ 不进 git。
 * - 写入各仓库的 `.gitleaks.toml` 与提交前钩子，以及 brain 的 AGENTS.md、index.md、log.md。
 * - 把本次新建的被跟踪文件提交一次，作者 `Raindown (init)`。
 */
export async function initRaindownHome(
  home: string,
  opts: GitOptions = {},
): Promise<Result<InitReport>> {
  const writable = await checkWritableHome(home)
  if (!writable.ok) return writable
  const paths = raindownPaths(home)
  const created: string[] = []
  const committed: RepoName[] = []
  const skipped: InitReport['skipped'] = []
  const rel = (p: string) => toPosix(relative(home, p))

  // config 本身是链接（指向外部目录、悬空、自环都算）时，在创建任何东西之前整体拒绝：
  // 否则后面的建目录、git init、写模板都会沿链接写到数据目录之外。
  try {
    if ((await lstat(paths.config)).isSymbolicLink()) {
      return fail(
        'failure',
        'config_is_symlink',
        `${paths.config} 是一个符号链接，没有做任何初始化。config 必须是数据目录里的普通文件夹；这个链接和它指向的地方都没有被改动。请把它换成普通文件夹后再运行 raindown init。`,
        { path: paths.config },
      )
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return fail('failure', 'init_failed', `初始化失败：${(err as Error).message}`)
    }
  }

  try {
    await mkdir(home, { recursive: true })
    for (const dir of [paths.config, paths.brain, paths.raw, paths.state, paths.workspaces]) {
      if (await ensureDir(dir)) created.push(`${rel(dir)}/`)
    }

    for (const repo of GIT_REPOS) {
      const dir = paths[repo]
      if (!isRepoRoot(dir)) {
        const r = await gitInit(dir, opts)
        if (!r.ok) return r
        created.push(`${repo}/.git/`)
      }

      const newFiles: string[] = []
      for (const f of REPO_FILES[repo]) {
        // 约定目录是链接或越出数据目录时拒绝补写：不创建、不改动链接目标里的任何东西。
        if (repo === 'config' && f.path.startsWith('deliverables/')) {
          const state = inspectDeliverablesDir(home)
          if (state.state === 'unsafe') {
            if (!skipped.some((s) => s.path === state.path)) {
              skipped.push({ path: state.path, reason: state.reason })
            }
            continue
          }
        }
        if (await createIfMissing(join(dir, f.path), f.content())) newFiles.push(f.path)
      }
      created.push(...newFiles.map((f) => `${repo}/${f}`))

      const fresh = !(await hasCommits(dir, opts))
      // 重建的文件可能与已提交版本完全相同（例如误删后补回），这些不需要提交。
      const toCommit: string[] = []
      for (const f of newFiles) {
        if (fresh || (await git(dir, ['status', '--porcelain', '--', f], opts)).stdout !== '') {
          toCommit.push(f)
        }
      }
      if (toCommit.length > 0 || fresh) {
        // 只提交本次由模板生成的文件；内容不含密钥，因此跳过钩子（此时 gitleaks 可能尚未安装）。
        const c = await gitCommit(dir, {
          ...opts,
          message: fresh ? 'init: 初始化 raindown-home 仓库' : `init: 补齐 ${toCommit.join(', ')}`,
          author: raindownAuthor('init'),
          paths: toCommit,
          allowEmpty: toCommit.length === 0,
          noVerify: true,
        })
        if (!c.ok) return c
        committed.push(repo)
      }

      // 钩子不被 git 跟踪，放在提交之后安装。用户已有的钩子不覆盖，由 raindown doctor 检查。
      const hook = join(dir, '.git', 'hooks', 'pre-commit')
      if (await createIfMissing(hook, PRE_COMMIT_HOOK, 0o755)) created.push(rel(hook))
    }
  } catch (err) {
    return fail('failure', 'init_failed', `初始化失败：${(err as Error).message}`)
  }

  return ok({
    home,
    created,
    committed,
    complete: created.length === 0 && skipped.length === 0,
    skipped,
  })
}

export function formatInitReport(r: InitReport): string {
  if (r.complete) return `raindown-home：${r.home}\n无缺失项`
  const lines = [`raindown-home：${r.home}`]
  if (r.created.length > 0) lines.push('补齐了以下项：', ...r.created.map((c) => `  + ${c}`))
  if (r.skipped.length > 0) {
    lines.push(
      '没有补写以下项（为了不碰数据目录以外的东西，已原样保留）：',
      ...r.skipped.map(
        (s) => `  ! ${s.path}：${s.reason}。请先处理这个目录，再重新运行 raindown init`,
      ),
    )
  }
  return lines.join('\n')
}
