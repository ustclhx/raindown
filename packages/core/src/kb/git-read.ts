import { createHash } from 'node:crypto'
import { researchHead } from '../entries.ts'
import { git, headState, isRepoRoot } from '../git.ts'
import { fail, ok, type Result } from '../result.ts'
import {
  classifyBrainPath,
  inBotArchive,
  isCanonicalDir,
  skillRootOf,
  TIER_DIRS,
  treeEntryAllowed,
} from './paths.ts'

/**
 * 知识模块唯一能启动子进程的地方（add-reviewed-knowledge design D9）：只读的窄函数，参数固定、
 * 路径先经 `paths.ts` 校验，经现有 `core/src/git.ts` 调用 git。`core/test/kb-no-process.test.ts` 守着：
 * 知识模块、检索、写入口与中枢的知识路由不得另外启动进程。
 *
 * 出错说明不带 git 的原始输出（里面可能有路径或文件内容），只给错误码和固定的话。
 */

/** 只传给 git 的环境与可执行文件；不收别的参数。 */
export interface GitReadOptions {
  bin?: string
  env?: Record<string, string | undefined>
}

/** 提交号或对象号：40 位（SHA-1 仓库）或 64 位（SHA-256 仓库）小写十六进制。 */
export const OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** 树里的一项（`git ls-tree` 的一行）。`allowed` 是 `treeEntryAllowed` 的结果：符号链接、子模块等为假。 */
export interface TreeEntry {
  path: string
  mode: string
  type: string
  oid: string
  allowed: boolean
}

const gitFailed = (what: string): Result<never> =>
  fail('failure', 'git_failed', `读不到知识库的${what}（git 没有成功）`)

/** 解析 `ls-tree -z` 的输出：`<mode> <type> <oid>\t<path>\0`。 */
function parseTree(stdout: string): TreeEntry[] {
  const out: TreeEntry[] = []
  for (const line of stdout.split('\0')) {
    if (line === '') continue
    const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(line)
    if (!m) continue
    const [, mode, type, oid, path] = m as unknown as [string, string, string, string, string]
    out.push({ path, mode, type, oid, allowed: treeEntryAllowed(mode, type) })
  }
  return out
}

/** git 给 blob 算的对象号：`<算法>("blob <字节数>\0" + 内容)`，算法看对象号长度。 */
export function blobObjectId(bytes: Uint8Array, like: string): string {
  const hash = createHash(like.length === 64 ? 'sha256' : 'sha1')
  hash.update(`blob ${bytes.byteLength}\0`)
  hash.update(bytes)
  return hash.digest('hex')
}

/** 读当前提交号。仓库还没有任何提交时为 null；不是仓库、git 不能用等返回 `git_failed`。 */
export async function readHeadCommit(
  brainDir: string,
  opts: GitReadOptions = {},
): Promise<Result<string | null>> {
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const r = await git(brainDir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], opts)
  const sha = r.stdout.trim()
  if (r.code === 0 && OBJECT_ID_RE.test(sha)) return ok(sha)
  return (await headState(brainDir, opts)) === 'unborn' ? ok(null) : gitFailed('当前提交')
}

/** 在某个提交（或树）里找一项。路径不在树里（含父目录是符号链接或子模块）时为 null。 */
async function entryAt(
  brainDir: string,
  treeish: string,
  path: string,
  opts: GitReadOptions,
): Promise<Result<TreeEntry | null>> {
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const r = await git(brainDir, ['ls-tree', '-z', '--full-tree', treeish, '--', path], opts)
  if (r.code !== 0) return gitFailed('文件列表')
  return ok(parseTree(r.stdout).find((e) => e.path === path) ?? null)
}

/**
 * 从哪里读：某个提交，或任务固定的某个技能的树（`tree` 是 `root`（`skills/<名>`）在固定时的树编号，D9）。
 * 按技能树读时路径必须落在这个技能根之下，不会读到别的技能或当前版本。
 */
export type ReadAt = { commit: string } | { tree: string; root: string }

/**
 * 读一个文件（条目文件、技能里的文件，或 `index.md`、`log.md` 这类保留文件）。`path` 是相对 `brain/` 的路径。
 * 只读普通文件：符号链接、子模块、目录都按不存在（`not_found`）。读回的文字重新编码后必须与对象号一致，
 * 不一致说明原文不是 UTF-8（git.ts 会把非法字节换成替换字符），返回 `not_text`，不把替换后的文字当原文。
 */
export async function readFileAt(
  brainDir: string,
  at: ReadAt,
  path: string,
  opts: GitReadOptions = {},
): Promise<Result<{ text: string; oid: string; mode: string; bytes: number }>> {
  const p = classifyBrainPath(path)
  if (p.kind === 'legacy') return fail('failure', 'invalid_path', '这个路径不是知识库里的文件')
  // bot 的存档：与不存在完全相同的说法。
  if (p.kind === 'bot_archive') return fail('failure', 'not_found', '这里没有这个文件')
  let treeish: string
  let inner: string
  if ('commit' in at) {
    if (!OBJECT_ID_RE.test(at.commit)) return fail('usage', 'invalid_arguments', '提交号的写法不对')
    treeish = at.commit
    inner = path
  } else {
    if (!OBJECT_ID_RE.test(at.tree)) return fail('usage', 'invalid_arguments', '树编号的写法不对')
    if (skillRootOf(path) !== at.root) return fail('failure', 'not_found', '这个文件不在这个技能里')
    treeish = at.tree
    inner = path.slice(at.root.length + 1)
  }
  const found = await entryAt(brainDir, treeish, inner, opts)
  if (!found.ok) return found
  const entry = found.data
  if (entry === null || entry.type !== 'blob' || !entry.allowed) {
    return fail('failure', 'not_found', '这里没有这个文件')
  }
  const r = await git(brainDir, ['cat-file', 'blob', entry.oid], opts)
  if (r.code !== 0) return gitFailed('文件内容')
  const bytes = Buffer.from(r.stdout, 'utf8')
  if (blobObjectId(bytes, entry.oid) !== entry.oid) {
    return fail('failure', 'not_text', '这个文件不是 UTF-8 文本')
  }
  return ok({ text: r.stdout, oid: entry.oid, mode: entry.mode, bytes: bytes.byteLength })
}

/**
 * 列出某个提交里一个目录下的全部项（递归，含子目录本身）。`dir` 为空串表示整个 `brain/`。
 * 只剪掉 bot 的存档（不是知识，下游谁都不该看到它的名字）；其余不过滤：每项带 `allowed`，调用方再按 `classifyBrainPath` 判级。
 */
export async function listTreeAtCommit(
  brainDir: string,
  commit: string,
  dir: string,
  opts: GitReadOptions = {},
): Promise<Result<TreeEntry[]>> {
  if (!OBJECT_ID_RE.test(commit)) return fail('usage', 'invalid_arguments', '提交号的写法不对')
  if (!isCanonicalDir(dir)) return fail('failure', 'invalid_path', '这个路径不是知识库里的目录')
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const args = ['ls-tree', '-r', '-t', '-z', '--full-tree', commit]
  if (dir !== '') args.push('--', dir)
  const r = await git(brainDir, args, opts)
  if (r.code !== 0) return gitFailed('文件列表')
  // `-t` 也会列出路径上的上级目录：只留这个目录本身和它下面的。
  const entries = parseTree(r.stdout).filter((e) => !inBotArchive(e.path))
  return ok(
    dir === '' ? entries : entries.filter((e) => e.path === dir || e.path.startsWith(`${dir}/`)),
  )
}

/** 日报和建单只读同一棵提交树内合规的普通文件。按对象号分批，既不依赖工作区，也不运行检出过滤器。 */
export async function readPatrolTree(
  brainDir: string,
  commit: string,
  opts: GitReadOptions,
  scope: 'patrol' | 'knowledge' = 'patrol',
): Promise<Result<{ tree: TreeEntry[]; blobs: Map<string, Buffer> }>> {
  const tree = await listTreeAtCommit(brainDir, commit, '', opts)
  if (!tree.ok) return tree
  const ids = new Map<string, 'all' | 'head'>()
  for (const e of tree.data) {
    if (e.type !== 'blob' || e.mode === '120000') continue
    const kind = classifyBrainPath(e.path).kind
    if (scope === 'knowledge' && kind === 'research') continue
    if (kind === 'legacy' || kind === 'reserved' || kind === 'bot_archive') continue
    // 同一对象可能也被可信条目引用。只用于调研时不保留头部以后的字节。
    if (kind !== 'research') ids.set(e.oid, 'all')
    else if (!ids.has(e.oid)) ids.set(e.oid, 'head')
  }
  const read = await readBlobs(brainDir, [...ids.keys()], opts)
  if (!read.ok) return read
  const blobs = new Map<string, Buffer>()
  for (const [id, content] of read.data)
    blobs.set(id, Buffer.from(ids.get(id) === 'head' ? researchHead(content) : content))
  return ok({ tree: tree.data, blobs })
}

/** 按对象号成批读出原字节，不读工作区、不经过任何过滤器；有一个读不出来就整批失败。 */
export async function readBlobs(
  brainDir: string,
  all: readonly string[],
  opts: GitReadOptions = {},
): Promise<Result<Map<string, Buffer>>> {
  const blobs = new Map<string, Buffer>()
  for (let i = 0; i < all.length; i += 64) {
    const part = all.slice(i, i + 64)
    const chunks: Buffer[] = []
    const r = await git(brainDir, ['cat-file', '--batch'], {
      ...opts,
      input: `${part.join('\n')}\n`,
      stdoutChunks: chunks,
    })
    if (r.code !== 0) return gitFailed('文件内容')
    const data = Buffer.concat(chunks)
    let offset = 0
    for (const id of part) {
      const newline = data.indexOf(10, offset)
      if (newline < 0) return gitFailed('文件内容')
      const [oid, type, size] = data.toString('ascii', offset, newline).split(' ')
      const end = newline + 1 + Number(size)
      if (oid !== id || type !== 'blob' || data[end] !== 10) return gitFailed('文件内容')
      const content = data.subarray(newline + 1, end)
      blobs.set(id, content)
      offset = end + 1
    }
  }
  return ok(blobs)
}

/** 这些对象里仓库已经没有的几个；git 没有成功时是失败，不当成没有。 */
export async function missingObjects(
  brainDir: string,
  ids: readonly string[],
  opts: GitReadOptions = {},
): Promise<Result<string[]>> {
  if (ids.length === 0) return ok([])
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const r = await git(brainDir, ['cat-file', '--batch-check'], {
    ...opts,
    input: `${ids.join('\n')}\n`,
  })
  const lines = r.stdout.trim().split('\n')
  if (r.code !== 0 || lines.length !== ids.length) return gitFailed('文件内容')
  return ok(ids.filter((_, i) => lines[i]?.endsWith(' missing')))
}

/** 这个文件最近一次从没有到有，是什么时候提交的（毫秒）；删了又建的按最近那次。没有这样的提交为 null。 */
export const readAddedAt = (
  brainDir: string,
  commit: string,
  path: string,
  opts: GitReadOptions = {},
): Promise<Result<number | null>> =>
  lastCommitAt(brainDir, commit, path, ['--diff-filter=A', '--no-renames'], opts)

/** 这个文件最近一次改动是什么时候提交的（毫秒）；没有这样的提交为 null。 */
export const readChangedAt = (
  brainDir: string,
  commit: string,
  path: string,
  opts: GitReadOptions = {},
): Promise<Result<number | null>> => lastCommitAt(brainDir, commit, path, [], opts)

async function lastCommitAt(
  brainDir: string,
  commit: string,
  path: string,
  filter: readonly string[],
  opts: GitReadOptions,
): Promise<Result<number | null>> {
  if (!OBJECT_ID_RE.test(commit)) return fail('usage', 'invalid_arguments', '提交号的写法不对')
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const args = ['log', '-1', ...filter, '--format=%ct', commit, '--', path]
  const r = await git(brainDir, ['--literal-pathspecs', ...args], opts)
  if (r.code !== 0) return gitFailed('历史')
  const at = r.stdout.trim()
  return ok(at === '' ? null : Number(at) * 1000)
}

/**
 * 读某个提交里一个目录的树编号（等于 `git rev-parse <提交>:<目录>`）。技能的内容版本就是 `skills/<名>` 的树编号（D2）。
 * 目录不在这个提交里，或那一项不是普通目录，返回 `not_found`。
 */
export async function readTreeId(
  brainDir: string,
  commit: string,
  dir: string,
  opts: GitReadOptions = {},
): Promise<Result<string>> {
  if (!OBJECT_ID_RE.test(commit)) return fail('usage', 'invalid_arguments', '提交号的写法不对')
  if (dir === '' || !isCanonicalDir(dir))
    return fail('failure', 'invalid_path', '这个路径不是知识库里的目录')
  const found = await entryAt(brainDir, commit, dir, opts)
  if (!found.ok) return found
  const entry = found.data
  if (entry === null || entry.type !== 'tree' || !entry.allowed) {
    return fail('failure', 'not_found', '这个提交里没有这个目录')
  }
  return ok(entry.oid)
}

/** 暂存区里的一项（`git ls-files -s` 的一行）。`stage` 不为 0 表示有未解决的合并冲突。 */
export interface IndexEntry {
  path: string
  mode: string
  oid: string
  stage: number
}

/**
 * 读暂存区里这些路径的项（add-reviewed-knowledge D5"三处一致"）。路径只能是知识库里的文件（条目文件、技能文件或
 * `index.md`、`log.md`），按字面匹配，不展开通配。不在暂存区里的路径不出现在结果里。
 */
export async function readIndexEntries(
  brainDir: string,
  paths: readonly string[],
  opts: GitReadOptions = {},
): Promise<Result<IndexEntry[]>> {
  for (const path of paths) {
    const { kind } = classifyBrainPath(path)
    if (kind === 'legacy' || kind === 'bot_archive')
      return fail('failure', 'invalid_path', '这个路径不是知识库里的文件')
  }
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const r = await git(
    brainDir,
    ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', ...paths],
    opts,
  )
  if (r.code !== 0) return gitFailed('暂存区')
  const out: IndexEntry[] = []
  for (const line of r.stdout.split('\0')) {
    if (line === '') continue
    const m = /^(\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(line)
    if (!m) return gitFailed('暂存区')
    const [, mode, oid, stage, path] = m as unknown as [string, string, string, string, string]
    if (paths.includes(path)) out.push({ path, mode, oid, stage: Number(stage) })
  }
  return ok(out)
}

/** 历史里一次提交：编号、父提交、完整说明。 */
export interface CommitInfo {
  commit: string
  parents: string[]
  /** 作者的名字。 */
  author: string
  message: string
}

/**
 * 从当前提交往回找说明里含 `needle`（按字面）的提交，新的在前（add-reviewed-knowledge D5"先找已完成的提交"）。
 * 只给出候选：标记是否在说明最后一行、格式对不对由调用方判断。仓库还没有提交时为空。
 * 历史只取了一部分（浅库）时，找不到不能说明没有，边界上的提交也看不到父提交：一律算读不到。
 */
export async function findCommitsMentioning(
  brainDir: string,
  needle: string,
  opts: GitReadOptions = {},
): Promise<Result<CommitInfo[]>> {
  if (needle === '' || /[\r\n]/.test(needle))
    return fail('usage', 'invalid_arguments', '要找的文字不能为空或跨行')
  const head = await readHeadCommit(brainDir, opts)
  if (!head.ok) return head
  if (head.data === null) return ok([])
  const shallow = await git(brainDir, ['rev-parse', '--is-shallow-repository'], opts)
  if (shallow.code !== 0) return gitFailed('历史')
  if (shallow.stdout.trim() !== 'false')
    return fail('failure', 'git_failed', '知识库的历史不完整，只有最近的一部分', {
      reason: 'shallow',
    })
  const r = await git(
    brainDir,
    ['log', '-F', `--grep=${needle}`, '--format=%H%x00%P%x00%an%x00%B%x1e', head.data, '--'],
    opts,
  )
  if (r.code !== 0) return gitFailed('历史')
  const out: CommitInfo[] = []
  for (const record of r.stdout.split('\x1e')) {
    const trimmed = record.replace(/^\n+/, '')
    if (trimmed === '') continue
    const [commit, parents, author, ...rest] = trimmed.split('\0')
    if (
      commit === undefined ||
      parents === undefined ||
      author === undefined ||
      !OBJECT_ID_RE.test(commit)
    )
      return gitFailed('历史')
    out.push({
      commit,
      parents: parents === '' ? [] : parents.split(' '),
      author,
      message: rest.join('\0'),
    })
  }
  return ok(out)
}

/** 一次提交改了哪些知识文件。 */
export interface PathChange {
  commit: string
  /** 提交时间（毫秒）。 */
  at: number
  paths: string[]
}

/**
 * 从 `commit` 往回，`since`（`YYYY-MM-DD`，本地日期）当天及以后改过可信条目的提交，新的在前
 * （add-knowledge-evolution D2"出处变了"）。只沿第一父提交走：合并进来的算合并的那一次。
 */
export async function readPathChanges(
  brainDir: string,
  commit: string,
  since: string,
  opts: GitReadOptions = {},
): Promise<Result<PathChange[]>> {
  if (!OBJECT_ID_RE.test(commit)) return fail('usage', 'invalid_arguments', '提交号的写法不对')
  const from = new Date(`${since}T00:00:00`).getTime() / 1000
  if (!Number.isInteger(from)) return fail('usage', 'invalid_arguments', '日期的写法不对')
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const format = '--format=%x1e%H%x00%ct'
  const dirs = [TIER_DIRS.norm, TIER_DIRS.internal, TIER_DIRS.skill]
  const args = ['log', '--first-parent', '-m', '--name-only', '--no-renames', '-z', format]
  const r = await git(brainDir, [...args, `--since=${from}`, commit, '--', ...dirs], opts)
  if (r.code !== 0) return gitFailed('历史')
  const out: PathChange[] = []
  for (const record of r.stdout.split('\x1e').slice(1)) {
    const [id, seconds, ...paths] = record.split('\0')
    if (id === undefined || !OBJECT_ID_RE.test(id) || !/^\d+$/.test(seconds ?? ''))
      return gitFailed('历史')
    out.push({
      commit: id,
      at: Number(seconds) * 1000,
      paths: paths.map((p) => p.replace(/^\n/, '')).filter((p) => p !== ''),
    })
  }
  return ok(out)
}

/**
 * 从 `commit` 往回，每次提交改过哪些知识文件（add-playbook-pages P3）：一次取全库，给"第几版"用。合并只算它自己改出来的，
 * 不重复算两边已有的提交。只取了一部分的历史数不准，为 null。
 */
export async function readTouchedPaths(
  brainDir: string,
  commit: string,
  opts: GitReadOptions = {},
): Promise<Result<string[][] | null>> {
  if (!OBJECT_ID_RE.test(commit)) return fail('usage', 'invalid_arguments', '提交号的写法不对')
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const shallow = await git(brainDir, ['rev-parse', '--is-shallow-repository'], opts)
  if (shallow.code !== 0) return gitFailed('历史')
  if (shallow.stdout.trim() !== 'false') return ok(null)
  const dirs = [TIER_DIRS.internal, TIER_DIRS.skill, TIER_DIRS.research]
  const args = ['--cc', '--name-only', '--no-renames', '-z', '--format=%x1e%H']
  const r = await git(
    brainDir,
    ['-c', 'log.showRoot=true', 'log', ...args, commit, '--', ...dirs],
    opts,
  )
  if (r.code !== 0) return gitFailed('历史')
  return ok(
    r.stdout
      .split('\x1e')
      .slice(1)
      .map((record) =>
        record
          .split('\0')
          .slice(1)
          .map((p) => p.replace(/^\n/, ''))
          .filter((p) => p !== ''),
      ),
  )
}

/**
 * 这一页（笔记的文件，或技能的整个文件夹）在工作区里和当前提交一样，没有没提交的改动；给了 `file` 时
 * 再核刚读到的这份字节就是当前提交里的。
 */
export async function pageCommitted(
  brainDir: string,
  commit: string,
  page: string,
  file: { path: string; bytes: Uint8Array } | null,
  opts: GitReadOptions = {},
): Promise<boolean> {
  if (file !== null) {
    const at = await entryAt(brainDir, commit, file.path, opts)
    if (!at.ok || at.data === null || blobObjectId(file.bytes, at.data.oid) !== at.data.oid)
      return false
  }
  const r = await git(
    brainDir,
    [
      '--no-optional-locks',
      '--literal-pathspecs',
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      page,
    ],
    opts,
  )
  return r.code === 0 && r.stdout === ''
}

/**
 * 某个提交里这个文件最近一次是哪次提交改的（add-knowledge-evolution D4：这一版是谁写的）。没有这个文件的历史时为 null。
 */
export async function readLastCommitOf(
  brainDir: string,
  commit: string,
  path: string,
  opts: GitReadOptions = {},
): Promise<Result<{ commit: string; author: string; message: string } | null>> {
  const r = await readCommitsOf(brainDir, commit, path, 1, opts)
  return r.ok ? ok(r.data[0] ?? null) : r
}

/** 某个提交里这个文件是哪些提交改的，新的在前；`skip` 跳过最近几次，用来分批往前读。 */
export async function readCommitsOf(
  brainDir: string,
  commit: string,
  path: string,
  limit: number,
  opts: GitReadOptions = {},
  skip = 0,
): Promise<Result<{ commit: string; parent: string | null; author: string; message: string }[]>> {
  if (!OBJECT_ID_RE.test(commit)) return fail('usage', 'invalid_arguments', '提交号的写法不对')
  const { kind } = classifyBrainPath(path)
  if (kind === 'legacy' || kind === 'bot_archive')
    return fail('failure', 'invalid_path', '这个路径不是知识库里的文件')
  if (!isRepoRoot(brainDir)) return gitFailed('仓库')
  const r = await git(
    brainDir,
    [
      '--literal-pathspecs',
      'log',
      `-${limit}`,
      `--skip=${skip}`,
      '--format=%H%x00%P%x00%an%x00%B%x00',
      commit,
      '--',
      path,
    ],
    opts,
  )
  if (r.code !== 0) return gitFailed('历史')
  const out: { commit: string; parent: string | null; author: string; message: string }[] = []
  // 提交说明里不会有 NUL；每条四段，后面跟一个换行。
  const parts = r.stdout.split('\0')
  for (let i = 0; i + 3 < parts.length; i += 4) {
    const [sha = '', parents = '', author = '', message = ''] = parts.slice(i, i + 4)
    out.push({
      commit: sha.trim(),
      parent: parents.split(' ')[0] || null,
      author,
      message: message.trimEnd(),
    })
  }
  return ok(out)
}

/** 只用于跨日恢复已暂存的批准日志。调用方仍要核对字节、模式、基线和唯一新行。 */
export async function readIndexLog(brain: string, opts: GitReadOptions): Promise<Result<string>> {
  const r = await git(brain, ['show', ':log.md'], opts)
  return r.code === 0 ? ok(r.stdout) : gitFailed('暂存的知识日志')
}
