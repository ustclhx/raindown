import { createHash } from 'node:crypto'
import { type ExecResult, type GitOptions, git } from '../git.ts'
import { OBJECT_ID_RE, readBlobs } from '../kb/git-read.ts'
import { BOT_ARCHIVE_DIR } from '../kb/paths.ts'
import { fail, ok, type Result } from '../result.ts'
import { MANIFEST_NAME } from './collect.ts'
import { listDiffs } from './list-changes.ts'
import { botManifest } from './schema.ts'
import type {
  BotArchivedFile,
  BotDiffLine,
  BotFileDiff,
  BotListDiff,
  BotManifest,
  BotRestoredFrom,
  BotVersion,
  BotVersionFile,
} from './types.ts'

/**
 * 从 Git 对象读存档的版本（add-bot-archive D9）：清单、历史、逐行差异。不读工作区；使用者的 git 设置
 * （外部差异工具、改名识别、属性里的转换）不影响结果。一版就是第一父链上动过 `bots/<标识>/` 的一次提交。
 */

export const archiveDir = (id: string): string => `${BOT_ARCHIVE_DIR}/${id}`

const readFailed = (): Result<never> =>
  fail('failure', 'git_failed', '读不到存档的历史，请运行 raindown doctor 检查知识库')

export const versionNotFound = (): Result<never> =>
  fail('failure', 'bot_version_not_found', '这个 bot 没有这一版存档')

export interface TreeFile {
  oid: string
  mode: string
  bytes: number
}

/** 某个提交里一个 bot 的存档。`files` 含 `archive.json`，路径相对这个 bot 的目录。 */
export interface ArchiveTree {
  /** 这个目录的树编号。 */
  oid: string
  files: Map<string, TreeFile>
}

function parseManifest(bytes: Buffer): BotManifest | null {
  try {
    const parsed = botManifest.safeParse(JSON.parse(bytes.toString('utf8')))
    return parsed.success ? (parsed.data as BotManifest) : null
  } catch {
    return null
  }
}
/** 清单里的平台清单；没有 `lists` 的不用逐个文件解析。读不懂为 null。 */
const listsIn = (bytes: Buffer) =>
  bytes.includes('"lists"') ? (parseManifest(bytes)?.lists ?? null) : []
/** 没有内容的一侧（新增之前、删掉之后）。 */
const NO_OBJECT_RE = /^0+$/

export class BotVersions {
  constructor(
    private readonly brain: string,
    private readonly opts: GitOptions = {},
  ) {}

  private run(args: string[], stdoutChunks?: Buffer[]): Promise<ExecResult> {
    return git(this.brain, ['--literal-pathspecs', ...args], {
      ...this.opts,
      ...(stdoutChunks ? { stdoutChunks } : {}),
    })
  }

  /** 这个目录在某个提交里的样子；没有时为 null。混进了链接、子仓库这类不是普通文件的东西时读取失败。 */
  async tree(commit: string, id: string): Promise<Result<ArchiveTree | null>> {
    const dir = archiveDir(id)
    const r = await this.run(['ls-tree', '-r', '-t', '-l', '-z', '--full-tree', commit, '--', dir])
    if (r.code !== 0) return readFailed()
    const files = new Map<string, TreeFile>()
    let oid: string | null = null
    for (const line of r.stdout.split('\0')) {
      if (line === '') continue
      const m = /^(\d{6}) (\w+) ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(line)
      if (!m) return readFailed()
      const [, mode, type, object, size, path] = m as unknown as string[] as [
        string,
        string,
        string,
        string,
        string,
        string,
      ]
      if (type === 'tree') {
        if (path === dir) oid = object
        continue
      }
      if (type !== 'blob' || !mode.startsWith('100') || !path.startsWith(`${dir}/`))
        return readFailed()
      files.set(path.slice(dir.length + 1), { oid: object, mode, bytes: Number(size) })
    }
    return ok(oid === null ? null : { oid, files })
  }

  /** 按对象号读内容；路径 → 字节。 */
  async contents(
    files: ReadonlyMap<string, TreeFile>,
    paths: Iterable<string>,
  ): Promise<Result<Map<string, Buffer>>> {
    const want = [...paths].flatMap((path) => {
      const file = files.get(path)
      return file ? [[path, file.oid] as const] : []
    })
    const blobs = await readBlobs(this.brain, [...new Set(want.map(([, oid]) => oid))], {
      ...(this.opts.bin ? { bin: this.opts.bin } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
    })
    if (!blobs.ok) return readFailed()
    return ok(new Map(want.map(([path, oid]) => [path, blobs.data.get(oid) as Buffer])))
  }

  /** 清单；没有或读不懂时为 null：这个目录认不出是 Raindown 存的（有什么文件一律以树为准，不靠它）。 */
  async manifest(tree: ArchiveTree): Promise<Result<BotManifest | null>> {
    const read = await this.contents(tree.files, [MANIFEST_NAME])
    if (!read.ok) return read
    const bytes = read.data.get(MANIFEST_NAME)
    if (bytes === undefined) return ok(null)
    return ok(parseManifest(bytes))
  }

  /** 这一版里有哪些文件。清单和树对得上就用清单里的摘要，对不上就按树里的内容重算。 */
  async files(tree: ArchiveTree, manifest: BotManifest | null): Promise<Result<BotArchivedFile[]>> {
    const paths = [...tree.files.keys()].filter((p) => p !== MANIFEST_NAME)
    if (
      manifest?.files.length === paths.length &&
      manifest.files.every((f) => tree.files.get(f.path)?.bytes === f.bytes)
    )
      return ok(manifest.files)
    const read = await this.contents(tree.files, paths)
    if (!read.ok) return read
    return ok([...read.data].map(([path, bytes]) => archivedFile(path, bytes)))
  }

  /** 全部版本的提交，新的在前。 */
  async commits(id: string, limit?: number): Promise<Result<{ commit: string; at: string }[]>> {
    // 还没有任何提交的仓库：没有版本，不是读取失败。
    const head = await this.run(['rev-parse', '--verify', '-q', 'HEAD^{commit}'])
    if (head.code === 1) return ok([])
    if (head.code !== 0) return readFailed()
    const r = await this.run([
      'log',
      '--first-parent',
      ...(limit === undefined ? [] : [`--max-count=${limit}`]),
      '--format=%H %ct',
      head.stdout.trim(),
      '--',
      archiveDir(id),
    ])
    if (r.code !== 0) return readFailed()
    return ok(
      r.stdout
        .split('\n')
        .filter((l) => l !== '')
        .map((line) => {
          const [commit, at] = line.split(' ') as [string, string]
          return { commit, at: isoOf(at) }
        }),
    )
  }

  /** 从 `from`（含）往回数最多 `limit` 版，每版改了哪些文件；`oids` 是改之前的内容。 */
  async log(id: string, from: string, limit: number): Promise<Result<LoggedVersion[]>> {
    const dir = archiveDir(id)
    const r = await this.run([
      ...DIFF_CONFIG,
      'log',
      `--max-count=${limit}`,
      ...DIFF_ARGS,
      '--raw',
      '--no-abbrev',
      '--numstat',
      '-z',
      `--format=%x01%H %ct %(trailers:key=${ORIGIN},valueonly,separator=%x2C)`,
      from,
      '--',
      dir,
    ])
    if (r.code !== 0) return readFailed()
    const out: LoggedVersion[] = []
    for (const record of r.stdout.split('\x01').slice(1)) {
      const tokens = record.split('\0')
      const [commit, at, ...origin] = (tokens[0] as string).split(' ') as [string, string]
      const files = new Map<string, LoggedVersion['files'][number]>()
      for (let i = 1; i < tokens.length; i++) {
        const token = (tokens[i] as string).replace(/^\n+/, '')
        const raw = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) (\w)/.exec(token)
        if (raw) {
          const path = (tokens[++i] as string).slice(dir.length + 1)
          const change = raw[3] === 'A' ? 'added' : raw[3] === 'D' ? 'deleted' : 'changed'
          files.set(path, {
            path,
            change,
            added_lines: 0,
            deleted_lines: 0,
            before: raw[1] as string,
            after: raw[2] as string,
          })
          continue
        }
        const stat = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(token)
        const file = stat && files.get((stat[3] as string).slice(dir.length + 1))
        if (!file) continue
        file.added_lines = Number(stat[1])
        file.deleted_lines = Number(stat[2])
      }
      out.push({ commit, at: isoOf(at), files: [...files.values()], origin: origin.join(' ') })
    }
    return ok(out)
  }

  /** 每一版里平台清单变了什么（相对它的上一版）；清单读不懂的说不清，当作没变。 */
  async listDiffs(logged: readonly LoggedVersion[]): Promise<Result<BotListDiff[][]>> {
    const pairs = logged.map((v) => v.files.find((f) => f.path === MANIFEST_NAME))
    const oids = new Set(pairs.flatMap((p) => (p ? [p.before, p.after] : [])))
    const read = await this.contents(
      new Map(
        [...oids]
          .filter((o) => !NO_OBJECT_RE.test(o))
          .map((o) => [o, { oid: o, mode: '', bytes: 0 }]),
      ),
      oids,
    )
    if (!read.ok) return read
    const lists = new Map([...read.data].map(([oid, bytes]) => [oid, listsIn(bytes)]))
    const of = (oid: string) => (NO_OBJECT_RE.test(oid) ? [] : (lists.get(oid) ?? null))
    return ok(
      pairs.map((p) => {
        const [before, after] = p ? [of(p.before), of(p.after)] : [null, null]
        return before && after ? listDiffs(before, after) : []
      }),
    )
  }

  /** 一版的逐行差异（相对它的上一版）。 */
  async diff(id: string, version: LoggedVersion): Promise<Result<BotFileDiff[]>> {
    const chunks: Buffer[] = []
    const r = await this.run(
      [
        ...DIFF_CONFIG,
        'log',
        '--max-count=1',
        ...DIFF_ARGS,
        '--patch',
        '--unified=3',
        '--format=',
        version.commit,
        '--',
        archiveDir(id),
      ],
      chunks,
    )
    if (r.code !== 0) return readFailed()
    // 正文的每一行都以空格、加号、减号或反斜杠开头，所以行首的 "diff --git " 只会是文件之间的分界；次序与 --raw 相同。
    // 只认换行符：正则的行首还会认正文里单独的回车等字符。
    const patches = `\n${Buffer.concat(chunks).toString('utf8')}`.split('\ndiff --git ').slice(1)
    if (patches.length !== version.files.length) return readFailed()
    let budget = { lines: DIFF_TOTAL_LINES, chars: DIFF_TOTAL_CHARS }
    const out: BotFileDiff[] = []
    for (const [i, file] of version.files.entries()) {
      if (file.path === MANIFEST_NAME) continue
      const cut = cutPatch(patches[i] as string, {
        lines: Math.min(budget.lines, DIFF_FILE_LINES),
        chars: Math.min(budget.chars, DIFF_FILE_CHARS),
      })
      budget = { lines: budget.lines - cut.lines, chars: budget.chars - cut.chars }
      out.push({ ...publicFile(file), hunks: cut.hunks, truncated: cut.truncated })
    }
    return ok(out)
  }
}

/** 提交说明里写明退回到哪一版的那一行（add-bot-restore D5）；只用来显示。 */
const ORIGIN = 'Raindown-Origin'
export const originLine = (commit: string): string => `${ORIGIN}: restore ${commit}`

/** 一份差异最多给多少：单个文件与整版各有上限，超过的写明只给了前面一部分。 */
export const DIFF_FILE_LINES = 2000
export const DIFF_FILE_CHARS = 200_000
export const DIFF_TOTAL_LINES = 20_000
export const DIFF_TOTAL_CHARS = 2_000_000

const DIFF_CONFIG = [
  '-c',
  'diff.suppressBlankEmpty=false',
  '-c',
  'diff.interHunkContext=0',
  '-c',
  'log.showRoot=true',
  '-c',
  'log.showSignature=false',
]
const DIFF_ARGS = [
  '--first-parent',
  '--diff-merges=first-parent',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--text',
]

export interface LoggedVersion {
  commit: string
  at: string
  /** 含 `archive.json`；`before`、`after` 是改之前、之后内容的对象号（没有的一侧是全零）。 */
  files: (BotVersionFile & { before: string; after: string })[]
  /** 提交说明里 `Raindown-Origin` 那一行的内容；没有为空串。 */
  origin: string
}

/** 退回到哪一版：指的必须是这个 bot 更早的一版，否则当作没写。 */
function restoredFrom(
  v: LoggedVersion,
  commits: readonly { commit: string; at: string }[],
): BotRestoredFrom | null {
  const from = /^restore (\S+)$/.exec(v.origin.trim())?.[1]
  const at = commits.findIndex((c) => c.commit === v.commit)
  return commits.slice(at + 1).find((c) => c.commit === from) ?? null
}

const publicFile = ({
  before: _,
  after: _after,
  ...file
}: LoggedVersion['files'][number]): BotVersionFile => file

/** `commits` 是这个 bot 的全部版本，新的在前。 */
export const publicVersion = (
  v: LoggedVersion,
  commits: readonly { commit: string; at: string }[],
  lists: readonly BotListDiff[],
): BotVersion => ({
  commit: v.commit,
  at: v.at,
  files: v.files.filter((f) => f.path !== MANIFEST_NAME).map(publicFile),
  lists: lists.map(({ items: _, ...change }) => change),
  restored_from: restoredFrom(v, commits),
})

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

export const archivedFile = (path: string, bytes: Uint8Array): BotArchivedFile => ({
  path,
  sha256: sha256(bytes),
  bytes: bytes.byteLength,
})

export const isCommitId = (v: string): boolean => OBJECT_ID_RE.test(v)

const isoOf = (seconds: string): string => new Date(Number(seconds) * 1000).toISOString()

/** 把一个文件的补丁切成几段，到上限为止。 */
export function cutPatch(patch: string, max: { lines: number; chars: number }) {
  const hunks: BotDiffLine[][] = []
  let lines = 0
  let chars = 0
  let truncated = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@ ')) {
      hunks.push([])
      continue
    }
    const hunk = hunks.at(-1)
    const kind =
      line[0] === '+' ? 'added' : line[0] === '-' ? 'deleted' : line[0] === ' ' ? 'same' : null
    // 第一段之前是文件头；`\` 开头的是"末尾没有换行"的说明。
    if (hunk === undefined || kind === null) continue
    if (lines + 1 > max.lines || chars + line.length > max.chars) {
      truncated = true
      break
    }
    lines++
    chars += line.length
    hunk.push({ kind, text: line.slice(1) })
  }
  return { hunks: hunks.filter((h) => h.length > 0), lines, chars, truncated }
}
