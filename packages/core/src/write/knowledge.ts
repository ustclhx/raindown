import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parse } from 'yaml'
import { builtinDeliverable, isBuiltinDeliverable } from '../deliverables/builtin.ts'
import {
  hasRegisteredSecret,
  NO_REGISTERED_SECRETS,
  type RegisteredSecrets,
} from '../deliverables/secrets.ts'
import { type TrustedEntry, trustedEntryOf } from '../entries.ts'
import { parseFrontmatter } from '../frontmatter.ts'
import { type GitOptions, git, gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { type KbReader, researchVisible } from '../kb/access.ts'
import { kbDiffWorkspace, kbFilePath, skillEntryPathOf } from '../kb/diff.ts'
import {
  blobObjectId,
  findCommitsMentioning,
  type GitReadOptions,
  readCommitsOf,
  readFileAt,
  readHeadCommit,
  readIndexEntries,
  readIndexLog,
  readLastCommitOf,
  readPatrolTree,
  readTreeId,
  type TreeEntry,
} from '../kb/git-read.ts'
import { rewriteHeader, splitKbText } from '../kb/header-edit.ts'
import { impactLines, type PlaybookImpact } from '../kb/impact.ts'
import { readPlaybookImpact } from '../kb/impact-read.ts'
import { normBudgetCheck } from '../kb/knowledge.ts'
import { bodyLinks, sourceLinks, sourcePointsAt } from '../kb/links.ts'
import {
  missingNormFields,
  NORM_REVIEWS_MAX,
  type NormRecord,
  type NormWork,
  normCheck,
  normCovers,
  requiredFieldsOf,
  reviewOverflow,
  uncheckedFields,
} from '../kb/norms.ts'
import { classifyBrainPath, classifyEntryId, entryIdToPath, skillRootOf } from '../kb/paths.ts'
import {
  type PlaybookPageFact,
  parsePlaybook,
  playbookIssues,
  playbookProblemText,
  playbookRefProblems,
  playbookWorkKinds,
} from '../kb/playbook.ts'
import { checkSkillFolderSize, isCurrent, validateKbFile } from '../kb/schema.ts'
import { entryVisible, supersededById, supersededProblem } from '../kb/superseded.ts'
import { clipText } from '../ledger/redact.ts'
import { measureSourceReader } from '../outcomes/source-check.ts'
import { fail, ok, type Result } from '../result.ts'
import { getResearch } from '../search/research.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { SecretRedactor } from '../secret-redactor.ts'
import { loadSecrets } from '../secrets.ts'
import { probeableSource, readSource } from '../sources/load.ts'
import { type KbDiffContent, suggestionFingerprint } from '../suggestions/schema.ts'
import { localDate } from '../validate.ts'
import { loadWorkspaces, unusableWorkspaceText } from '../workspaces.ts'
import {
  canonicalOnDisk,
  checkRepoReady,
  describeEntryIssues,
  type EntryCheckContext,
  trustedChangeIssues,
} from './commit.ts'
import { hideWriteDiagnostics } from './diagnostics.ts'
import { type WriteLock, withWriteLock } from './lock.ts'
import { KB_AUTO_ACTOR, KB_MARKS, type KbAct, kbMark, parseKbMark } from './marks.ts'
import { formatLogLine, renderIndex } from './render.ts'
import { scanForSecrets } from './secrets.ts'

/**
 * 可信三级的两条写入路（add-reviewed-knowledge design D3、D5）：让一份知识差异生效（`applyKbDiff`）与本人直接写
 * （`writeKnowledge`）。前者由本人批准触发，或在本人开启自动生效后由中枢触发（add-knowledge-evolution D6），走同一段。
 * 两条路都在统一写锁里（调用方持锁或这里加锁），写的都是"当前提交 + 这一处变更"：
 *
 *   三处一致（目标文件、`index.md`、`log.md` 在当前提交、暂存区、工作区）→ 基线 → 校验（模式、项目没变、
 *   规范版本、引用、预算、密钥）→ 写目标、按当前提交重生成 `index.md`、追加 `log.md` 一行 → 只暂存、提交这三个路径
 *
 * 生效多两件事：提交说明最后一行是标记（`marks.ts`）；锁内第一步先按标记找已经完成的提交（`findKbMark`），找到并核对
 * 一致就直接用那次提交，不再写第二遍。中途停机留下的半写状态由本人批准时"三处一致"的续做例外接住：暂存区与工作区
 * 各自只能等于当前提交或这次的完整预期值。自动写入没有这个例外，三处必须都等于当前提交。
 *
 * 提交、钩子、扫描器的原始诊断不出现在返回的错误里（`hideWriteDiagnostics`）。
 */

/** 写入过程中可以注入停机的点（测试替身用，按顺序；批准与自动写入相同）。 */
export const KB_APPROVE_POINTS = [
  'checked',
  'target',
  'index',
  'log',
  'staged',
  'committed',
  'readback',
] as const
export type KbApprovePoint = (typeof KB_APPROVE_POINTS)[number]

/** 两条写入路共用的说法。 */
export const UNCOMMITTED_TEXT = '有未提交的改动，先提交或还原'
export const HISTORY_MISMATCH_TEXT = '知识库历史与这条批准记录对不上，请人工核对'
export const AUTO_PENDING_TEXT =
  '这份修改已经自动写进知识库，只差补上记录，现在不能批准、驳回或取代'
export const KB_BASE_CHANGED_TEXT =
  '这条知识在角色提出修改之后又被改过，不能再直接批准；请驳回，或让角色按现在的内容重新提一份'
export const REFS_MISSING_TEXT = 'sources 里引用的条目不存在，或者你看不到它'
export const REFS_MISSING_USER_TEXT = 'sources 里引用的条目不存在，请检查有没有写错'
const SAVE_SUBJECT = { scan: '知识修改', save: '知识修改' }

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text: string) => Buffer.from(text, 'utf8')
const gitRead = (o?: GitOptions): GitReadOptions => ({
  ...(o?.bin ? { bin: o.bin } : {}),
  ...(o?.env ? { env: o.env } : {}),
})

// ---------- 事实：某个提交里这份文件、项目、技能根 ----------

/** 一份差异的目标在某个提交里的样子（D5 指纹与基线用）。 */
export interface KbFacts {
  /** 读的哪个提交；仓库还没有提交时为 null。 */
  commit: string | null
  /** 这份文件的全文；不在这个提交里为 null。 */
  current: string | null
  /** 文件模式（`100644`、`100755`）；不在为 null。 */
  mode: string | null
  /** 全文的 sha256（基线）；不在为 null。 */
  base: string | null
  /** 推导出的项目（D5）：全局是 `ws/global`；已有的头部读不出为 null，对角色一律按看不见处理。 */
  workspace: string | null
  /** 技能根的树编号（技能入口与技能里的文件）；不是技能或技能根不在为 null。 */
  skillRoot: string | null
}

async function textAt(
  brain: string,
  commit: string,
  path: string,
  opts: GitReadOptions,
): Promise<Result<{ text: string; mode: string } | null>> {
  const r = await readFileAt(brain, { commit }, path, opts)
  if (r.ok) return ok({ text: r.data.text, mode: r.data.mode })
  return r.error.code === 'not_found' ? ok(null) : r
}

/**
 * 读一份差异的目标在某个提交（缺省当前提交）里的事实。`after` 只用于新建时推导项目。
 * git 读不出返回 `git_failed`；文件不是 UTF-8 文本返回 `not_text`。
 */
export async function readKbFacts(
  home: string,
  id: string,
  after: string | null,
  opts: { git?: GitOptions; commit?: string | null } = {},
): Promise<Result<KbFacts>> {
  const brain = raindownPaths(home).brain
  const o = gitRead(opts.git)
  let commit: string | null
  if (opts.commit !== undefined) commit = opts.commit
  else {
    const head = await readHeadCommit(brain, o)
    if (!head.ok) return head
    commit = head.data
  }
  const path = kbFilePath(id)
  if (commit === null) {
    return ok({
      commit,
      current: null,
      mode: null,
      base: null,
      workspace: kbDiffWorkspace(id, after, null, null),
      skillRoot: null,
    })
  }
  const cur = await textAt(brain, commit, path, o)
  if (!cur.ok) return cur
  const root = skillRootOf(id)
  let rootText: string | null = null
  let skillRoot: string | null = null
  if (root !== null) {
    const entry = skillEntryPathOf(id) as string
    if (entry !== path) {
      const r = await textAt(brain, commit, entry, o)
      if (!r.ok) return r
      rootText = r.data?.text ?? null
    }
    const tree = await readTreeId(brain, commit, root, o)
    if (tree.ok) skillRoot = tree.data
    else if (tree.error.code !== 'not_found') return tree
  }
  const current = cur.data?.text ?? null
  return ok({
    commit,
    current,
    mode: cur.data?.mode ?? null,
    base: current === null ? null : sha256(utf8(current)),
    workspace: kbDiffWorkspace(id, after, current, rootText),
    skillRoot,
  })
}

/** 一条知识差异建议里算指纹要用的部分。 */
export interface KbDiffRecord {
  id: string
  /** 建议的摘要（`suggestionDigest`）。 */
  digest: string
  kb_diff: KbDiffContent
  /** 这条建议有没有可能是中枢自动写进去的（开启之后提出、按规则可以）；没有可能的，自动的标记不认。 */
  auto: boolean
}

/** 知识差异的指纹（D5）：编号、级、路径、按这个提交推导的项目、这个提交里的基线、全文摘要、技能根版本。 */
export const kbDiffFingerprint = (
  s: KbDiffRecord,
  facts: Pick<KbFacts, 'workspace' | 'base' | 'skillRoot'>,
): string =>
  suggestionFingerprint({
    kind: 'kb_diff',
    id: s.id,
    digest: s.digest,
    tier: s.kb_diff.tier,
    path: s.kb_diff.path,
    // 以前读不出的按全局算过指纹，历史提交里的标记要对得上。
    workspace: facts.workspace ?? GLOBAL_WORKSPACE_REF,
    base: facts.base,
    after_digest: s.kb_diff.after_digest,
    skill_root: facts.skillRoot,
  })

// ---------- 第 1 步：按标记找已经完成的提交 ----------

/** 一条建议在知识库历史里走到了哪一步。`act` 是谁让它生效的，`reverted` 是退回它的那次提交。 */
export type KbMarkLookup =
  | { state: 'none' }
  | {
      state: 'found'
      act: Exclude<KbAct, 'revert'>
      commit: string
      fingerprint: string
      /** 那次之前这份文件的全文；是它新建的为 null。 */
      before: string | null
      reverted: string | null
    }
  | { state: 'mismatch' }

/**
 * 从当前提交往回找这条建议的标记（批准、自动、退回三种共用这一个核验）。重复标记拒绝补账。生效的那次要核对：只有一个
 * 父提交；那次提交里目标文件的摘要等于 `after_digest`；父提交里的摘要等于 `base`；按父提交重算的指纹（含技能根版本）
 * 等于标记里的指纹；提交的作者、标题和 `log.md` 新增的那一行都是标记写的那个动作。退回的那次要核对：只有一个父提交；标记里写的就是生效的那次；作者、标题、日志同上；文件从生效后的样子变回 `restoredKbText`。
 * 都对上是 `found`；对不上是 `mismatch`（"请人工核对"，不猜测成功）；没有标记是 `none`。
 * 只读，不写任何东西；读历史失败返回 `git_failed`（暂停，提示重试）。
 */
export async function findKbMark(
  home: string,
  s: KbDiffRecord,
  opts: { git?: GitOptions } = {},
): Promise<Result<KbMarkLookup>> {
  const brain = raindownPaths(home).brain
  const o = gitRead(opts.git)
  const mentioned = await findCommitsMentioning(brain, `: ${s.id} `, o)
  if (!mentioned.ok) return historyFailed(mentioned)
  const marked = mentioned.data.flatMap((c) => {
    const mark = parseKbMark(c.message)
    return mark?.id === s.id ? [{ ...c, mark }] : []
  })
  const reverts = marked.filter((c) => c.mark.act === 'revert')
  const applied = marked.filter((c) => c.mark.act !== 'revert')
  const [c] = applied
  if (c === undefined) return reverts.length === 0 ? ok({ state: 'none' }) : mismatch()
  if (applied.length > 1 || reverts.length > 1 || c.parents.length !== 1) return mismatch()
  if (c.mark.act === 'auto' && !s.auto) return mismatch()
  const path = kbFilePath(s.kb_diff.path)
  const unreadable = (r: { error: { code: string } }) =>
    r.error.code === 'git_failed' ? historyFailed() : mismatch()
  /** 作者、标题和新增的日志行，是不是都是标记写的那个动作：标记单独改得掉，指纹不分动作。 */
  const consistent = async (x: (typeof marked)[number]): Promise<Result<boolean>> => {
    const { actor, op, title } = commitWords(x.mark.act, s)
    if (x.author !== raindownAuthor(actor).name || x.message.split('\n')[0] !== title)
      return ok(false)
    const old = await textAt(brain, x.parents[0] as string, 'log.md', o)
    if (!old.ok) return old
    const now = await textAt(brain, x.commit, 'log.md', o)
    if (!now.ok) return now
    return ok(addsLogLine(old.data?.text ?? '', now.data?.text ?? '', op, actor, summaryOf(s)))
  }
  const same = await consistent(c)
  if (!same.ok) return unreadable(same)
  if (!same.data) return mismatch()
  const written = await textAt(brain, c.commit, path, o)
  if (!written.ok) return unreadable(written)
  if (written.data === null || sha256(utf8(written.data.text)) !== s.kb_diff.after_digest)
    return mismatch()
  const before = await readKbFacts(home, s.kb_diff.path, s.kb_diff.after, {
    ...(opts.git ? { git: opts.git } : {}),
    commit: c.parents[0] as string,
  })
  if (!before.ok) return unreadable(before)
  if (before.data.base !== s.kb_diff.base) return mismatch()
  if (kbDiffFingerprint(s, before.data) !== c.mark.ref) return mismatch()

  const [r] = reverts
  if (r !== undefined) {
    if (r.parents.length !== 1 || r.mark.ref !== c.commit) return mismatch()
    const fits = await consistent(r)
    if (!fits.ok) return unreadable(fits)
    if (!fits.data) return mismatch()
    const was = await textAt(brain, r.parents[0] as string, path, o)
    if (!was.ok) return unreadable(was)
    const now = await textAt(brain, r.commit, path, o)
    if (!now.ok) return unreadable(now)
    if (
      was.data?.text !== s.kb_diff.after ||
      (now.data?.text ?? null) !==
        restoredKbText(s.kb_diff.path, before.data.current, s.kb_diff.after)
    )
      return mismatch()
  }
  return ok({
    state: 'found',
    act: c.mark.act === 'auto' ? 'auto' : 'approve',
    commit: c.commit,
    fingerprint: c.mark.ref,
    before: before.data.current,
    reverted: r?.commit ?? null,
  })
}

/** 日志里一条建议的简述；三种动作相同。 */
const summaryOf = (s: KbDiffRecord) => `${s.id} ${s.kb_diff.path}`

/** 一种动作的提交作者（也是 `log.md` 的操作者）、日志操作与提交标题：写的时候和核对标记时用同一份。 */
function commitWords(act: KbAct, s: KbDiffRecord) {
  const summary = summaryOf(s)
  if (act === 'auto')
    return { actor: KB_AUTO_ACTOR, op: 'approve', title: `auto: ${summary}` } as const
  if (act === 'revert')
    return { actor: 'user', op: 'revert', title: `revert(user): ${summary}` } as const
  return { actor: 'user', op: 'approve', title: `approve(user): ${summary}` } as const
}

/** `after` 恰好是 `before` 加上一行这样的日志。 */
function addsLogLine(
  before: string,
  after: string,
  op: string,
  actor: string,
  summary: string,
): boolean {
  const prefix = withNewline(before)
  if (!after.startsWith(prefix) || !after.endsWith('\n')) return false
  const added = after.slice(prefix.length, -1)
  return !added.includes('\n') && logLineRe(op, actor, summary).test(added)
}

const mismatch = (): Result<KbMarkLookup> => ok({ state: 'mismatch' })
const historyFailed = (why?: Result<never>): Result<never> =>
  why?.ok === false && (why.error.details as { reason?: string } | undefined)?.reason === 'shallow'
    ? fail(
        'retryable',
        'git_failed',
        '知识库的历史不完整，只有最近的一部分，没法确认哪些修改已经写进去了。请先补全历史再试',
        { reason: 'shallow' },
      )
    : fail('retryable', 'git_failed', '现在读不到知识库的历史，请稍后重试')

/** 往回看谁写的，一批读几次。 */
const WRITER_COMMITS_BATCH = 20

/**
 * 某个提交里这个条目现在的内容是不是自动写进来的（add-knowledge-evolution D9"条目页"）：是就给那条建议，和它是不是
 * 新写了这一条（写之前没有这个文件）；本人写过、批过之后是 null。退回不算本人写过：退回和它退掉的那次成对跳过，
 * 一直看到真正写下现在这份内容的那一次。
 */
export async function lastAutoApplied(
  home: string,
  id: string,
  commit: string,
  opts: { git?: GitOptions } = {},
): Promise<Result<{ suggestion: string; created: boolean } | null>> {
  const brain = raindownPaths(home).brain
  const [path, o] = [kbFilePath(id), gitRead(opts.git)]
  let undone: string | null = null
  for (let seen = 0; ; seen += WRITER_COMMITS_BATCH) {
    const batch = await readCommitsOf(brain, commit, path, WRITER_COMMITS_BATCH, o, seen)
    if (!batch.ok) return batch
    for (const c of batch.data) {
      if (undone !== null) {
        if (c.commit === undone) undone = null
        continue
      }
      const mark = parseKbMark(c.message)
      if (mark?.act === 'revert') {
        undone = mark.ref
        continue
      }
      if (mark?.act !== 'auto') return ok(null)
      const before = c.parent === null ? ok(null) : await textAt(brain, c.parent, path, o)
      return before.ok ? ok({ suggestion: mark.id, created: before.data === null }) : before
    }
    if (batch.data.length < WRITER_COMMITS_BATCH) return ok(null)
  }
}

/** 历史里有自动写入标记的建议编号；对不对再由 `findKbMark` 逐个核。 */
export async function autoMarkedSuggestions(
  home: string,
  opts: { git?: GitOptions } = {},
): Promise<Result<ReadonlySet<string>>> {
  const found = await findCommitsMentioning(
    raindownPaths(home).brain,
    KB_MARKS.auto,
    gitRead(opts.git),
  )
  if (!found.ok) return historyFailed(found)
  return ok(
    new Set(
      found.data.flatMap((c) => {
        const mark = parseKbMark(c.message)
        return mark?.act === 'auto' ? [mark.id] : []
      }),
    ),
  )
}

/**
 * 退回以后这个文件该是什么样（add-knowledge-evolution D7）：那次之前的全文，新建的是 null（删掉）；
 * 规范改了内容必须加版本，所以写成当前版本加 1，其余不动。
 */
export function restoredKbText(id: string, before: string | null, applied: string): string | null {
  if (before === null || classifyBrainPath(kbFilePath(id)).kind !== 'norm') return before
  const [old, now] = [splitKbText(before), splitKbText(applied)]
  if (old === null || now === null) return before
  const header = parse(old.yaml) as Record<string, unknown>
  const { version } = parse(now.yaml) as { version: number }
  return `${old.open}${rewriteHeader(old.yaml, header, { ...header, version: version + 1 })}${old.close}${old.body}`
}

// ---------- 当前提交的全貌：索引与预算用 ----------

interface HeadView {
  commit: string | null
  tree: TreeEntry[]
  blobs: Map<string, Buffer>
}

async function headView(
  brain: string,
  o: GitReadOptions,
  commit?: string | null,
): Promise<Result<HeadView>> {
  const head = commit === undefined ? await readHeadCommit(brain, o) : ok(commit)
  if (!head.ok) return head
  if (head.data === null) return ok({ commit: null, tree: [], blobs: new Map() })
  const read = await readPatrolTree(brain, head.data, o)
  if (!read.ok) return read
  return ok({ commit: head.data, tree: read.data.tree, blobs: read.data.blobs })
}

/** 某个提交里全部合法的可信条目，和全部文件路径。 */
export async function readTrustedEntriesAt(
  home: string,
  commit: string,
  opts: { git?: GitOptions } = {},
): Promise<Result<{ entries: TrustedEntry[]; paths: ReadonlySet<string> }>> {
  const view = await headView(raindownPaths(home).brain, gitRead(opts.git), commit)
  if (!view.ok) return view
  const paths = new Set(
    view.data.tree.filter((e) => e.type === 'blob' && e.allowed).map((e) => e.path),
  )
  return ok({ entries: entriesAfter(view.data, null, null), paths })
}

/** 提交里这个技能的文件数没有超限；超限的技能整个读不到。 */
export const skillFolderFits = (tree: readonly TreeEntry[], root: string): boolean =>
  checkSkillFolderSize(skillCount(tree, root)).ok

/** 技能文件夹里的文件数（提交里，含名字不合规的文件，与工作区枚举一致）。 */
const skillCount = (tree: readonly TreeEntry[], root: string) =>
  tree.filter((e) => e.type !== 'tree' && e.path.startsWith(`${root}/`)).length

/** "当前提交 + 这一处变更"里的全部可信条目（索引与预算用）；`path` 为 null 表示没有变更。 */
function entriesAfter(view: HeadView, path: string | null, after: string | null): TrustedEntry[] {
  const out: TrustedEntry[] = []
  const created = after !== null && !view.tree.some((e) => e.path === path)
  const removed = path !== null && after === null
  const changedRoot = skillRootOf(path)
  const count = (root: string) =>
    skillCount(view.tree, root) + (root === changedRoot ? (created ? 1 : 0) - (removed ? 1 : 0) : 0)
  const consider = (p: string, bytes: Uint8Array) => {
    const r = trustedEntryOf(p, bytes)
    if (!r.ok) return
    if (r.entry.tier === 'skill' && !checkSkillFolderSize(count(r.entry.id)).ok) return
    out.push(r.entry)
  }
  for (const e of view.tree) {
    if (e.type !== 'blob' || !e.allowed || e.path === path) continue
    const kind = classifyBrainPath(e.path).kind
    if (kind !== 'norm' && kind !== 'internal' && kind !== 'skill') continue
    const bytes = view.blobs.get(e.oid)
    if (bytes) consider(e.path, new Uint8Array(bytes))
  }
  if (path !== null && after !== null) {
    const kind = classifyBrainPath(path).kind
    if (kind === 'norm' || kind === 'internal' || kind === 'skill') consider(path, utf8(after))
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

const normsOf = (entries: readonly TrustedEntry[]): NormRecord[] =>
  entries.flatMap((e) =>
    e.tier === 'norm'
      ? [{ id: e.id, header: e.header, text: e.body.trim(), digest: e.digest }]
      : [],
  )

/** 库里能用来开单的做法，各是哪类活、必填什么。 */
const playbookWorks = (entries: readonly TrustedEntry[]): NormWork[] =>
  entries.flatMap((e) => {
    if (e.tier !== 'skill') return []
    const { text, body, header } = e
    const book = parsePlaybook({ text, body, header })
    return book === null
      ? []
      : playbookWorkKinds(book).map(({ step, kind, spec }) => ({
          label: `做法 ${header.name}${step === null ? '' : ` 的 ${step.id} 这一步`}`,
          kind,
          workspace: e.workspaces[0],
          required: requiredFieldsOf(spec),
        }))
  })

/**
 * 写下 `id` 以后，由程序核、由角色核的规范核不核得了（add-playbook-pages P6）。`entries` 是写后的全部条目。
 * 写规范时核它管的每份约定和做法、由角色核的条数；写做法时核管着它的规范。
 */
function normWorkProblem(entries: readonly TrustedEntry[], id: string): Result<null> {
  const self = entries.find((e) => e.id === id)
  const issues: { field: string; code: string; message: string }[] = []
  const add = (field: string, code: string, message: string) =>
    issues.push({ field, code, message })
  if (self?.tier === 'skill') {
    for (const work of playbookWorks([self]))
      for (const text of missingNormFields(normsOf(entries), work)) add('body', 'norm_fields', text)
  } else if (self?.tier === 'norm') {
    const { header } = self
    if (normCheck(header).kind === 'fields') {
      if (header.deliverables === undefined)
        add('deliverables', 'missing_field', '由程序核的规范要写 deliverables，写明管哪几类活')
      const books = playbookWorks(entries)
      for (const kind of header.deliverables ?? []) {
        const works: NormWork[] = [
          ...(isBuiltinDeliverable(kind)
            ? [
                {
                  label: `交付约定 ${kind}`,
                  kind,
                  required: requiredFieldsOf(builtinDeliverable(kind).spec),
                },
              ]
            : []),
          ...books.filter((b) => b.kind === kind && normCovers(header, b)),
        ]
        if (works.length === 0)
          add('deliverables', 'norm_fields', `没有哪份交付约定或做法叫 ${kind}，核不了`)
        for (const work of works) {
          const loose = uncheckedFields(header, work.required)
          if (loose.length > 0)
            add('check', 'norm_fields', `请先在${work.label}里加上必填的 ${loose.join('、')}`)
        }
      }
    }
    const over = reviewOverflow(normsOf(entries), id)
    if (over !== null)
      add(
        'check',
        'norm_reviews',
        `${over.label} 由角色核的规范有 ${over.count} 条，最多 ${NORM_REVIEWS_MAX} 条；请合并几条，或改成提醒`,
      )
  }
  return issues.length === 0
    ? ok(null)
    : fail('failure', 'validation_failed', issues.map((i) => i.message).join('；'), { issues })
}

// ---------- 引用 ----------

/**
 * `sources` 里引用的条目对这位读者存在（D5"先判范围再判存在"）：外部调研先按项目与身份判可见（`researchVisible`，
 * 经 `getResearch`），再看文件在不在；可信条目要在当前提交里，且对角色而言属于它范围里的项目或是全局。
 * 看不见与不存在同一个回复，不带标识。`superseded_by`（add-knowledge-finding D1）和技能正文里的"怎么跑"（add-playbook-pages P1）也在这里核，没有 `sources` 也核。
 * `commit` 是按哪个提交核，缺省当前提交。
 */
export async function kbRefsProblem(
  home: string,
  id: string,
  after: string,
  reader: KbReader,
  opts: { git?: GitOptions; now?: Date; commit?: string | null } = {},
): Promise<Result<null>> {
  const superseded = await supersededRefProblem(home, id, after, reader, opts)
  if (!superseded.ok) return superseded
  const playbook = await playbookProblem(home, id, after, reader, opts)
  if (!playbook.ok) return playbook
  const parsed = validateKbFile(kbFilePath(id), after)
  if (!parsed.ok || parsed.data.tier === 'skill_file') return ok(null)
  const sources = (parsed.data.header as { sources?: unknown }).sources
  if (!Array.isArray(sources)) return ok(null)
  // 本人看得到全部，只会是写错了；对角色看不见与不存在同一句。
  const text = reader.kind === 'user' ? REFS_MISSING_USER_TEXT : REFS_MISSING_TEXT
  const missing = (): Result<never> =>
    fail('failure', 'validation_failed', text, {
      issues: [{ field: 'sources', code: 'missing_ref', message: text }],
    })
  const brain = raindownPaths(home).brain
  const o = gitRead(opts.git)
  let head: string | null | undefined = opts.commit
  for (const link of sourceLinks(sources)) {
    const entry = link.entry
    if (entry === null) continue
    if (entry.kind === 'research') {
      const r = await getResearch(home, entry.id, reader, opts.now ?? new Date())
      if (!r.ok) return missing()
      continue
    }
    if (head === undefined) {
      const h = await readHeadCommit(brain, o)
      if (!h.ok) return h
      head = h.data
    }
    if (head === null) return missing()
    const facts = await readKbFacts(home, entry.id, null, {
      ...(opts.git ? { git: opts.git } : {}),
      commit: head,
    })
    if (!facts.ok) {
      if (facts.error.code === 'git_failed') return facts
      return missing()
    }
    if (facts.data.current === null && entry.kind !== 'skill_file') return missing()
    if (entry.kind === 'skill_file') {
      const at = await textAt(brain, head, entryIdToPath(entry.id) as string, o)
      if (!at.ok) return at.error.code === 'git_failed' ? at : missing()
      if (at.data === null) return missing()
    }
    if (reader.kind !== 'user') {
      const ws = facts.data.workspace
      const scope = reader.kind === 'role' ? reader.principal.workspaces : []
      if (ws === null || !scope.includes(ws)) return missing()
    }
  }
  return ok(null)
}

/** 按某个提交（缺省当前提交）取可信条目；不存在、格式不对都是 null，git 读不出时抛错。 */
async function entryFinder(
  home: string,
  opts: { git?: GitOptions; commit?: string | null },
): Promise<Result<(id: string) => Promise<TrustedEntry | null>>> {
  const brain = raindownPaths(home).brain
  const o = gitRead(opts.git)
  let commit = opts.commit
  if (commit === undefined) {
    const head = await readHeadCommit(brain, o)
    if (!head.ok) return head
    commit = head.data
  }
  return ok(async (id) => {
    if (commit === null || commit === undefined) return null
    const path = kbFilePath(id)
    const r = await textAt(brain, commit, path, o)
    if (!r.ok && r.error.code === 'git_failed') throw new Error(r.error.code)
    if (!r.ok || r.data === null) return null
    const read = trustedEntryOf(path, utf8(r.data.text))
    return read.ok ? read.entry : null
  })
}

const PROBE_SOURCE_TEXT =
  '这个数据源不能用来取证：要和这页在同一个项目、是内部的、设了探测；检查标识有没有写错'

/** "怎么跑"写得对不对：写法和必读页的问题一次列全。没有这个代码块的技能不核。 */
async function playbookProblem(
  home: string,
  id: string,
  after: string,
  reader: KbReader,
  opts: { git?: GitOptions; commit?: string | null },
): Promise<Result<null>> {
  const self = trustedEntryOf(kbFilePath(id), utf8(after))
  if (!self.ok || self.entry.tier !== 'skill') return ok(null)
  const { header, body } = self.entry
  const book = parsePlaybook({ text: after, body, header })
  if (book === null) return ok(null)
  const find = await entryFinder(home, opts)
  if (!find.ok) return find
  const pages = new Map<string, PlaybookPageFact>()
  try {
    for (const { id: page } of book.reads) {
      const entry = await find.data(page)
      if (entry !== null && entryVisible(entry, reader))
        pages.set(page, {
          workspace: entry.workspaces[0] ?? GLOBAL_WORKSPACE_REF,
          current: isCurrent(entry),
        })
    }
  } catch {
    return fail('retryable', 'git_failed', '现在读不到知识库，请稍后重试')
  }
  const workspace = self.entry.workspaces[0] ?? GLOBAL_WORKSPACE_REF
  const { probe } = book
  // 角色也是这一句：没有这个数据源和在别的项目，不分开说。
  const probeWrong =
    probe !== null && probeableSource(await readSource(home, probe.id), workspace) === null
      ? [{ line: probe.line, found: probe.found, message: PROBE_SOURCE_TEXT }]
      : []
  const issues = playbookIssues(book, [
    ...playbookRefProblems(
      { id, workspace },
      book.reads,
      (page) => pages.get(page) ?? null,
      reader.kind === 'user',
    ),
    ...probeWrong,
  ]).map((p) => ({ field: `第 ${p.line} 行`, code: 'playbook', message: playbookProblemText(p) }))
  return issues.length === 0
    ? ok(null)
    : fail(
        'failure',
        'validation_failed',
        `“怎么跑”有 ${issues.length} 处要改：\n${issues.map((i) => i.message).join('\n')}`,
        { issues },
      )
}

/** `superseded_by` 指得对不对（`supersededProblem`），按某个提交核。 */
async function supersededRefProblem(
  home: string,
  id: string,
  after: string,
  reader: KbReader,
  opts: { git?: GitOptions; commit?: string | null },
): Promise<Result<null>> {
  const self = trustedEntryOf(kbFilePath(id), utf8(after))
  if (!self.ok || supersededById(self.entry) === null) return ok(null)
  const find = await entryFinder(home, opts)
  if (!find.ok) return find
  let text: string | null
  try {
    text = await supersededProblem(self.entry, find.data, reader)
  } catch {
    return fail('retryable', 'git_failed', '现在读不到知识库，请稍后重试')
  }
  return text === null
    ? ok(null)
    : fail('failure', 'validation_failed', text, {
        issues: [{ field: 'superseded_by', code: 'superseded_by', message: text }],
      })
}

/**
 * 这份全文引用的可信条目（`superseded_by` 与 `sources`）里，有没有这位读者现在看不到的：不存在、换了项目、
 * 读不出都算。角色看自己提过的差异时用它决定要不要遮住全文；外部调研另按 `researchRefVisible` 判。
 */
export async function trustedRefsHidden(
  home: string,
  id: string,
  after: string,
  reader: KbReader,
  opts: { git?: GitOptions } = {},
): Promise<boolean> {
  const self = trustedEntryOf(kbFilePath(id), utf8(after))
  if (!self.ok) return false
  const by = supersededById(self.entry)
  const { sources } = self.entry.header as { sources?: unknown }
  const refs = new Set(by === null ? [] : [by])
  for (const l of sourceLinks(Array.isArray(sources) ? sources : [])) {
    if (l.entry !== null && l.entry.kind !== 'research') refs.add(l.entry.id)
  }
  if (refs.size === 0) return false
  const brain = raindownPaths(home).brain
  const o = gitRead(opts.git)
  const head = await readHeadCommit(brain, o)
  if (!head.ok || head.data === null) return true
  const find = await entryFinder(home, { ...opts, commit: head.data })
  if (!find.ok) return true
  try {
    for (const ref of refs) {
      // 技能里的文件归技能根的项目，文件自己也要还在。
      const p = classifyEntryId(ref)
      const entry = await find.data(p?.kind === 'skill_file' ? p.root : ref)
      if (entry === null || !entryVisible(entry, reader)) return true
      if (p?.kind === 'skill_file') {
        const file = await textAt(brain, head.data, kbFilePath(ref), o)
        if (!file.ok || file.data === null) return true
      }
    }
    return false
  } catch {
    return true
  }
}

/** 引用的外部调研（结构化地列在 `sources` 里的，去重、按出现顺序）。来源标记与审阅页的来源提示用。 */
export function researchRefsOf(id: string, after: string): string[] {
  const parsed = validateKbFile(kbFilePath(id), after)
  if (!parsed.ok || parsed.data.tier === 'skill_file') return []
  const sources = (parsed.data.header as { sources?: unknown }).sources
  if (!Array.isArray(sources)) return []
  const out: string[] = []
  for (const l of sourceLinks(sources)) {
    if (l.entry?.kind === 'research' && !out.includes(l.entry.id)) out.push(l.entry.id)
  }
  return out
}

/** 外部调研对这位读者可见（D7），与 `kbRefsProblem` 同一个判定。 */
export const researchRefVisible = (reader: KbReader, rid: string): boolean => {
  const p = classifyEntryId(rid)
  return p?.kind === 'research' && researchVisible(reader, p.workspace)
}

// ---------- 三处一致 ----------

type Side = { kind: 'missing' } | { kind: 'file'; bytes: Buffer; mode: string } | { kind: 'other' }
/** 期望的样子：`bytes` 为 null 表示不存在。 */
interface Want {
  bytes: Buffer | null
  mode: string
}

const sameSide = (side: Side, want: Want) =>
  want.bytes === null
    ? side.kind === 'missing'
    : side.kind === 'file' && side.mode === want.mode && side.bytes.equals(want.bytes)

async function worktreeSide(brain: string, path: string): Promise<Side> {
  if (!(await canonicalOnDisk(brain, path))) return { kind: 'other' }
  const abs = join(brain, path)
  try {
    const st = await lstat(abs)
    if (!st.isFile()) return { kind: 'other' }
    return {
      kind: 'file',
      bytes: await readFile(abs),
      mode: (st.mode & 0o111) !== 0 ? '100755' : '100644',
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
    throw err
  }
}

interface IndexSide {
  entry: { mode: string; oid: string; stage: number } | null
}

const sameIndex = (side: IndexSide, want: Want) => {
  if (want.bytes === null) return side.entry === null
  const e = side.entry
  return (
    e !== null && e.stage === 0 && e.mode === want.mode && e.oid === blobObjectId(want.bytes, e.oid)
  )
}

/** 一个路径的三处：当前提交（期望之一）、这次的完整预期值、暂存区、工作区。 */
interface Slot {
  path: string
  head: Want
  want: Want
  index: IndexSide
  work: Side
  /** 暂存区、工作区此刻各是哪一种认得的样子；都不是为 undefined。 */
  indexIs: Want | undefined
  workIs: Want | undefined
}

/**
 * 暂存区与工作区各自只能等于当前提交，续做时还可以等于这次的预期值（D5 续做例外）或 `also` 里的一种
 * （自动写入停在半路时留下的日志行）；`strict` 时只能等于当前提交。
 */
function slotOf(
  s: Omit<Slot, 'indexIs' | 'workIs'>,
  strict: boolean,
  also: readonly Want[] = [],
): Slot {
  const known = strict ? [s.head] : [s.head, s.want, ...also]
  return {
    ...s,
    indexIs: known.find((w) => sameIndex(s.index, w)),
    workIs: known.find((w) => sameSide(s.work, w)),
  }
}

const uncommitted = (): Result<never> =>
  fail('failure', 'conflict', UNCOMMITTED_TEXT, { reason: 'uncommitted_changes' })

// ---------- 条目校验（按当前提交） ----------

/** 按"当前提交"校验这一处变更：与统一写入同一套规则（`trustedChangeIssues`），失败为 `validation_failed`。 */
async function changeIssues(
  home: string,
  view: HeadView,
  filePath: string,
  current: string | null,
  after: string | null,
  o: GitReadOptions,
  /** `owner`：批准与本人直接写再查决策度量的数据源（只给本人，D1），角色提差异不查。 */
  {
    owner = false,
    restoring = false,
    fixWorkspace = false,
  }: { owner?: boolean; restoring?: boolean; fixWorkspace?: boolean } = {},
): Promise<Result<null>> {
  const brain = raindownPaths(home).brain
  const ws = await loadWorkspaces(home)
  if (!ws.ok) return ws
  const treePaths = new Set(view.tree.map((e) => e.path))
  const head = view.commit
  const workspaces = new Map(ws.data.workspaces.map((w) => [w.ref, w]))
  const ctx: EntryCheckContext = {
    workspaces,
    ...(owner
      ? {
          measureSource: measureSourceReader(home, workspaces),
          workspaceText: (ref: string) => unusableWorkspaceText(home, [ref]),
        }
      : {}),
    ownerChange: false,
    restoring,
    fixWorkspace,
    head: async (path) => {
      if (head === null) return null
      const r = await textAt(brain, head, path, o)
      if (!r.ok) throw new Error(r.error.code)
      return r.data?.text ?? null
    },
    exists: async (path) => treePaths.has(path),
    skillFileCount: async (root) => skillCount(view.tree, root),
  }
  let issues: Awaited<ReturnType<typeof trustedChangeIssues>>
  try {
    issues = await trustedChangeIssues(filePath, current, after, ctx)
  } catch {
    return fail('retryable', 'git_failed', '现在读不到知识库，请稍后重试')
  }
  if (issues.length > 0) {
    return fail('failure', 'validation_failed', `条目校验未通过：${describeEntryIssues(issues)}`, {
      issues,
    })
  }
  return ok(null)
}

/**
 * 提一份知识差异时按当前提交核这份全文（D5"提"）：读目标的事实（项目、基线），全文与当前相同时拒绝，
 * 再按统一写入的规则校验（按级的模式、已有条目不能改项目、改规范要加版本、技能附件要有技能根）。
 * 成功返回事实，供中枢判范围与记基线。`commit` 是按哪个提交核，缺省当前提交。
 */
export async function checkKbProposal(
  home: string,
  id: string,
  after: string,
  opts: { git?: GitOptions; commit?: string | null } = {},
): Promise<Result<KbFacts>> {
  const brain = raindownPaths(home).brain
  const o = gitRead(opts.git)
  const view = await headView(brain, o, opts.commit)
  if (!view.ok) return view
  const facts = await readKbFacts(home, id, after, {
    ...(opts.git ? { git: opts.git } : {}),
    commit: view.data.commit,
  })
  if (!facts.ok) return facts
  if (facts.data.current === after) {
    const message = '改完的全文和当前知识库里的一样，没有要改的'
    return fail('failure', 'validation_failed', message, {
      issues: [{ file: `brain/${kbFilePath(id)}`, field: '', code: 'unchanged', message }],
    })
  }
  const checked = await changeIssues(home, view.data, kbFilePath(id), facts.data.current, after, o)
  return checked.ok ? ok(facts.data) : checked
}

// ---------- 写一处变更（两条路共用） ----------

interface ChangePlan {
  /** 条目标识。 */
  id: string
  /** 写后的全文；删除为 null。 */
  after: string | null
  /** 日志操作与简述。 */
  op: 'approve' | 'write' | 'remove' | 'revert'
  summary: string
  /** 提交说明（批准时最后一行是标记）。 */
  message: string
  /** 提交作者与 `log.md` 的操作者。 */
  actor: 'user' | typeof KB_AUTO_ACTOR
  /** 本人批准、接着恢复：允许续做（暂存区、工作区可以是预期值）。 */
  resume: boolean
  /** 只核对，不写：过得了全部检查就返回当前提交。 */
  dry?: boolean
  /** 第 3 步：当前提交里这个文件应有的摘要（批准、退回用；本人写为 undefined 不判）。 */
  base?: string | null
  /** 第 4 步：重算指纹并比较（批准用）。 */
  fingerprint?: (facts: KbFacts) => Result<null>
  /**
   * 本人看到的是哪一版影响（`PlaybookImpact.seen`，没看到为 null）：和此刻算出来的不同就不写。自动写入不核，为 undefined。
   */
  impact?: string | null
  /** 引用按谁判存在。 */
  reader: KbReader
}

export interface KnowledgeWriteOptions {
  /** 调用方已持有的统一写锁；不给时这里加锁。 */
  lock?: WriteLock
  lockTimeoutMs?: number
  now?: Date
  git?: GitOptions
  gitleaksBin?: string
  /** 已登记的密钥值；中枢传它那份名单，不给就现读密钥库。 */
  registeredSecrets?: RegisteredSecrets
  /**
   * 全部耗时的检查都过了、紧接着就要落笔时调用一次（`commit` 是这次按哪个提交核的）：提的人的凭据与权限、任务的事实
   * 这些不归写锁管的，在这里最后核一遍。返回失败就停手，什么都没写。
   */
  confirm?: (commit: string) => Promise<Result<unknown>>
  /** 测试替身：在这些点抛错，模拟停机（不是请求开关，中枢不暴露）。 */
  interrupt?: (point: KbApprovePoint) => void | Promise<void>
}

const logLineRe = (op: string, actor: string, summary: string) =>
  new RegExp(
    `^\\d{4}-\\d{2}-\\d{2} ${op} ${actor} ${summary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
  )

const withNewline = (s: string) => (s === '' || s.endsWith('\n') ? s : `${s}\n`)

async function writeAtomic(abs: string, want: Want): Promise<void> {
  if (want.bytes === null) {
    await unlink(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
    })
    return
  }
  await mkdir(dirname(abs), { recursive: true })
  const mode = want.mode === '100755' ? 0o755 : 0o644
  const tmp = `${abs}.raindown-${process.pid}-${Date.now()}.tmp`
  try {
    await writeFile(tmp, want.bytes, { mode, flag: 'wx' })
    await chmod(tmp, mode)
    await rename(tmp, abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') await unlink(tmp).catch(() => {})
    throw err
  }
}

const REGISTERED_SECRET_TEXT =
  '内容里有已登记的密钥值，没有写入。请改用 secret://<路径> 引用，不要把密钥写进知识库'
const SECRETS_UNREAD_TEXT =
  '现在读不出已登记的密钥，没法检查内容里有没有它们，没有写入。请先运行 raindown doctor 检查密钥库'

/** 密钥库里登记的值；没建密钥库的为空名单，读不出为 null。 */
async function homeSecrets(home: string): Promise<RegisteredSecrets | null> {
  if (!existsSync(join(raindownPaths(home).config, 'secrets.sops.yaml')))
    return NO_REGISTERED_SECRETS
  const loaded = await loadSecrets(home)
  if (!loaded.ok) return null
  const redactor = new SecretRedactor()
  redactor.addAll(loaded.data)
  return redactor.redact
}

async function applyChange(
  home: string,
  plan: ChangePlan,
  opts: KnowledgeWriteOptions,
): Promise<Result<{ commit: string }>> {
  const paths = raindownPaths(home)
  const brain = paths.brain
  const o = gitRead(opts.git)
  const now = opts.now ?? new Date()
  const interrupt = async (p: KbApprovePoint) => {
    await opts.interrupt?.(p)
  }
  const filePath = kbFilePath(plan.id)

  // 最先查：后面的说明会照抄写错的地方。
  if (plan.after !== null) {
    const registered = opts.registeredSecrets ?? (await homeSecrets(home))
    if (registered === null) return fail('failure', 'secret_scan_failed', SECRETS_UNREAD_TEXT)
    if (hasRegisteredSecret(plan.after, registered))
      return fail('failure', 'secret_detected', REGISTERED_SECRET_TEXT)
  }
  const view = await headView(brain, o)
  if (!view.ok) return view
  const head = view.data.commit
  if (!head && plan.op === 'approve')
    return fail('failure', 'not_initialized', '知识库还没有初始提交，请先完成初始化再批准')
  const facts = await readKbFacts(home, plan.id, plan.after, {
    ...(opts.git ? { git: opts.git } : {}),
    commit: head,
  })
  if (!facts.ok) return facts

  // ② 三处一致。
  const headOf = async (path: string): Promise<Result<Want>> => {
    if (head === null) return ok({ bytes: null, mode: '100644' })
    const r = await textAt(brain, head, path, o)
    if (!r.ok) return r
    return ok(
      r.data === null
        ? { bytes: null, mode: '100644' }
        : { bytes: utf8(r.data.text), mode: r.data.mode },
    )
  }
  const targetHead = await headOf(filePath)
  if (!targetHead.ok) return targetHead
  const indexHead = await headOf('index.md')
  if (!indexHead.ok) return indexHead
  const logHead = await headOf('log.md')
  if (!logHead.ok) return logHead
  if (
    view.data.tree.some(
      (e) => [filePath, 'index.md', 'log.md'].includes(e.path) && (e.type !== 'blob' || !e.allowed),
    )
  )
    return uncommitted()
  const indexed = await readIndexEntries(brain, [filePath, 'index.md', 'log.md'], o)
  if (!indexed.ok) return indexed
  const indexOf = (path: string, rows = indexed.data): IndexSide => {
    const e = rows.filter((x) => x.path === path)
    if (e.length === 0) return { entry: null }
    if (e.length > 1) return { entry: { mode: '', oid: '', stage: 1 } }
    const one = e[0] as (typeof indexed.data)[number]
    return { entry: { mode: one.mode, oid: one.oid, stage: one.stage } }
  }
  const work = {
    target: await worktreeSide(brain, filePath),
    index: await worktreeSide(brain, 'index.md'),
    log: await worktreeSide(brain, 'log.md'),
  }
  const strict = !plan.resume
  const entries = entriesAfter(view.data, filePath, plan.after)
  const indexWant: Want = {
    bytes: utf8(renderIndex(entries)),
    mode: indexHead.data.bytes === null ? '100644' : indexHead.data.mode,
  }
  const logBefore = logHead.data.bytes ? logHead.data.bytes.toString('utf8') : ''
  // 日志：工作区已是"同一基线日志加一条本次的行"就沿用它（续做可能跨天），否则用今天的一行。
  const freshLine = formatLogLine(localDate(now), plan.op, plan.actor, plan.summary)
  let logText = `${withNewline(logBefore)}${freshLine}\n`
  // 自动写入停在半路时留下的日志行：本人批准时认得它，换成批准的一行（add-knowledge-evolution D6）。
  const autoLogs: Want[] = []
  if (!strict) {
    const texts = work.log.kind === 'file' ? [work.log.bytes.toString('utf8')] : []
    // 跨日重试时本人可能只还原了工作区。保留已经暂存的那一条原始日志。
    const stagedLog = indexOf('log.md')
    if (!sameIndex(stagedLog, logHead.data) && stagedLog.entry?.stage === 0) {
      const previous = await readIndexLog(brain, o)
      if (!previous.ok) return previous
      texts.push(previous.data)
    }
    const oursBy = (actor: string) => (text: string) =>
      addsLogLine(logBefore, text, plan.op, actor, plan.summary)
    logText = texts.find(oursBy(plan.actor)) ?? logText
    const mode = logHead.data.bytes === null ? '100644' : logHead.data.mode
    autoLogs.push(
      ...texts.filter(oursBy(KB_AUTO_ACTOR)).map((text) => ({ bytes: utf8(text), mode })),
    )
  }
  const slots: Slot[] = [
    slotOf(
      {
        path: filePath,
        head: targetHead.data,
        want: {
          bytes: plan.after === null ? null : utf8(plan.after),
          mode:
            targetHead.data.bytes === null || skillRootOf(plan.id) !== null
              ? '100644'
              : targetHead.data.mode,
        },
        index: indexOf(filePath),
        work: work.target,
      },
      strict,
    ),
    slotOf(
      {
        path: 'index.md',
        head: indexHead.data,
        want: indexWant,
        index: indexOf('index.md'),
        work: work.index,
      },
      strict,
    ),
    slotOf(
      {
        path: 'log.md',
        head: logHead.data,
        want: {
          bytes: utf8(logText),
          mode: logHead.data.bytes === null ? '100644' : logHead.data.mode,
        },
        index: indexOf('log.md'),
        work: work.log,
      },
      strict,
      autoLogs,
    ),
  ]
  if (slots.some((s) => s.indexIs === undefined || s.workIs === undefined)) return uncommitted()

  // ③ 基线。
  if (plan.base !== undefined && facts.data.base !== plan.base) {
    return fail('failure', 'kb_base_changed', KB_BASE_CHANGED_TEXT)
  }
  // ④ 指纹，再按当前文件校验一次。
  if (plan.fingerprint) {
    const same = plan.fingerprint(facts.data)
    if (!same.ok) return same
  }
  const checked = await changeIssues(home, view.data, filePath, facts.data.current, plan.after, o, {
    owner: true,
    restoring: plan.op === 'revert',
    fixWorkspace: plan.op === 'write',
  })
  if (!checked.ok) return checked
  if (plan.after !== null) {
    const refs = await kbRefsProblem(home, plan.id, plan.after, plan.reader, {
      ...(opts.git ? { git: opts.git } : {}),
      now,
      commit: head,
    })
    if (!refs.ok) return refs
  }
  const works = normWorkProblem(entries, plan.id)
  if (!works.ok) return works
  if (classifyBrainPath(filePath).kind === 'norm') {
    const budget = normBudgetCheck(normsOf(entries))
    if (!budget.ok) return budget
  }
  if (plan.after !== null) {
    const scanned = await scanForSecrets(withNewline(plan.after), {
      configPath: join(brain, '.gitleaks.toml'),
      ...(opts.gitleaksBin === undefined ? {} : { gitleaksBin: opts.gitleaksBin }),
    })
    if (!scanned.ok) return hideWriteDiagnostics(scanned, SAVE_SUBJECT)
    if (scanned.data.findings.length > 0) {
      return fail(
        'failure',
        'secret_detected',
        '检测到疑似密钥，没有写入。请改用 secret://<路径> 引用；确属误报可把规则加入知识库 .gitleaks.toml 的允许列表',
      )
    }
  }
  if (plan.impact !== undefined) {
    const now = await readPlaybookImpact(home, plan.id, plan.after, {
      ...(opts.git ? { git: opts.git } : {}),
      commit: head,
    })
    if (!now.ok) return now
    if ((now.data?.seen ?? null) !== plan.impact) return impactChanged(now.data)
  }
  if (plan.dry) return ok({ commit: head as string })
  const pathsToCommit = slots.map((s) => s.path)
  const headUnchanged = async () => {
    const current = await readHeadCommit(brain, o)
    return current.ok && current.data === head
  }
  const approvedEntries: { path: string; mode: string; oid: string | null }[] = []
  const unchanged = async (staged: boolean) => {
    const current = await readIndexEntries(brain, pathsToCommit, o)
    if (!current.ok || !(await headUnchanged())) return false
    for (const slot of slots) {
      const index = indexOf(slot.path, current.data)
      if (!sameIndex(index, staged ? slot.want : (slot.indexIs as Want))) return false
      if (staged)
        approvedEntries.push({
          path: slot.path,
          mode: slot.want.mode,
          oid: index.entry?.oid ?? null,
        })
      const work = await worktreeSide(brain, slot.path)
      if (!sameSide(work, staged || touched.includes(slot) ? slot.want : (slot.workIs as Want)))
        return false
    }
    return true
  }
  const touched: Slot[] = []
  // 只还原这次确实写成、目前仍等于预期的项。提交已改变时不再猜测。
  const restore = async (staged: boolean) => {
    if (!(await headUnchanged())) return
    for (const slot of touched.reverse()) {
      if (sameSide(await worktreeSide(brain, slot.path), slot.want))
        await writeAtomic(join(brain, slot.path), slot.workIs as Want)
    }
    if (!staged) return
    const current = await readIndexEntries(brain, pathsToCommit, o)
    if (!current.ok) return
    const reset = slots
      .filter(
        (s) => !sameIndex(s.index, s.want) && sameIndex(indexOf(s.path, current.data), s.want),
      )
      .map((s) => s.path)
    if (reset.length) await git(brain, ['reset', '-q', '--', ...reset], opts.git ?? {})
  }
  const failed = () =>
    fail('failure', 'write_failed', '未能保存知识修改，请检查磁盘、文件和暂存区后重试')
  await interrupt('checked')
  if (!(await unchanged(false))) return uncommitted()
  const points = ['target', 'index', 'log'] as const
  let confirmed = false
  const confirm = async (): Promise<Result<unknown>> => {
    if (confirmed) return ok(null)
    confirmed = true
    return (await opts.confirm?.(head as string)) ?? ok(null)
  }
  for (const [i, slot] of slots.entries()) {
    if (!sameSide(slot.work, slot.want)) {
      try {
        if (!sameSide(await worktreeSide(brain, slot.path), slot.workIs as Want)) {
          await restore(false)
          return uncommitted()
        }
        const go = await confirm()
        if (!go.ok) return go as Result<never>
        await writeAtomic(join(brain, slot.path), slot.want)
        touched.push(slot)
      } catch {
        await restore(false).catch(() => {})
        return failed()
      }
    }
    await interrupt(points[i] as KbApprovePoint)
  }
  if (!(await unchanged(false))) {
    await restore(false)
    return uncommitted()
  }
  const go = await confirm()
  if (!go.ok) return go as Result<never>
  // 停在暂存之后再续做删除时，暂存区里已经没有这个文件，再 add 会报找不到。
  const toStage = slots.filter((s) => !sameIndex(s.index, s.want)).map((s) => s.path)
  const add =
    toStage.length === 0 ? null : await git(brain, ['add', '-A', '--', ...toStage], opts.git ?? {})
  if (add !== null && add.code !== 0) {
    await restore(false)
    return hideWriteDiagnostics(
      { ok: false, error: { kind: 'failure', code: 'git_failed', message: 'add' } },
      SAVE_SUBJECT,
    )
  }
  await interrupt('staged')
  if (!(await unchanged(true))) {
    await restore(true)
    return uncommitted()
  }
  const c = await gitCommit(brain, {
    ...(opts.git ?? {}),
    message: plan.message,
    author: raindownAuthor(plan.actor),
    snapshot: { head, entries: approvedEntries },
  })
  if (!c.ok) {
    await restore(true)
    return hideWriteDiagnostics(c, SAVE_SUBJECT)
  }
  await interrupt('committed')
  return ok({ commit: c.data.sha })
}

const impactChanged = (impact: PlaybookImpact | null): Result<never> =>
  fail(
    'failure',
    'impact_changed',
    impact === null
      ? '这一页现在没有哪里在用了，和你看到的不一样，没有写进去；看过再存一次'
      : `这一页有地方在用，没有写进去，请先看改了会影响哪里：\n${impactLines(impact).join('\n')}`,
    { impact },
  )

// ---------- 让一份知识差异生效 ----------

/** 谁让它生效：本人批准，或中枢自动写入。 */
export type KbApplyAct = Exclude<KbAct, 'revert'>

interface KbApplyHow {
  act: KbApplyAct
  fingerprint: string
  at?: string
  impact?: string | undefined
}

const planOf = (s: KbDiffRecord, { act, fingerprint, at, impact }: KbApplyHow): ChangePlan => ({
  id: s.kb_diff.path,
  after: s.kb_diff.after,
  op: 'approve',
  actor: commitWords(act, s).actor,
  summary: summaryOf(s),
  message: `${commitWords(act, s).title}\n\n${kbMark({ act, id: s.id, ref: fingerprint })}`,
  resume: act === 'approve',
  base: s.kb_diff.base,
  fingerprint: (facts) =>
    kbDiffFingerprint(s, facts) === fingerprint && (at === undefined || facts.commit === at)
      ? ok(null)
      : changedFailure(),
  ...(act === 'approve' ? { impact: impact ?? null } : {}),
  reader: { kind: 'user' },
})

/** 只核对这份差异此刻能不能自动写进去（三处一致、基线、校验、引用、密钥），不写任何文件。 */
export async function checkKbApply(
  home: string,
  s: KbDiffRecord,
  fingerprint: string,
  opts: Omit<KnowledgeWriteOptions, 'lock' | 'interrupt'> = {},
): Promise<Result<{ commit: string }>> {
  const notReady = checkRepoReady(home, 'brain')
  if (notReady) return notReady
  return applyChange(home, { ...planOf(s, { act: 'auto', fingerprint }), dry: true }, opts)
}

/**
 * 让一份知识差异生效（D5 第 1–5 步；第 6 步记账由中枢在同一把锁里做）。调用方必须持统一写锁（`opts.lock`）。
 * 返回写进去（或早已写进去）的提交；`recovered` 为真表示这次没有写文件，是按标记找到的那次提交。
 *
 * - `act: 'approve'`：`fingerprint` 是本人看到的指纹，`impact` 是他看到的影响，允许续做。
 * - `act: 'auto'`（add-knowledge-evolution D6）：`at` 是判定时读的提交，写之前又有新提交就停；不续做，
 *   有任何没提交的改动都停。
 * - 引用一律按本人判存在。提交成功后读回失败（或停在读回）：不回滚，返回可重试的 `git_failed`；下次按标记补完。
 */
export async function applyKbDiff(
  home: string,
  s: KbDiffRecord,
  how: KbApplyHow,
  opts: KnowledgeWriteOptions & { lock: WriteLock },
): Promise<Result<{ commit: string; recovered: boolean }>> {
  const notReady = checkRepoReady(home, 'brain')
  if (notReady) return notReady
  // ① 先找已经完成的提交。
  const found = await findKbMark(home, s, opts.git ? { git: opts.git } : {})
  if (!found.ok) return found
  if (found.data.state === 'mismatch') {
    return fail('failure', 'conflict', HISTORY_MISMATCH_TEXT, { reason: 'history_mismatch' })
  }
  if (found.data.state === 'found') {
    if (found.data.act !== how.act) {
      return fail('failure', 'conflict', AUTO_PENDING_TEXT, { reason: 'auto_pending' })
    }
    if (found.data.fingerprint !== how.fingerprint) return changedFailure()
    return ok({ commit: found.data.commit, recovered: true })
  }
  const committed = await applyChange(home, planOf(s, how), opts)
  if (!committed.ok) return committed
  // 读回：核验实际提交对象、唯一父提交与末行标记，不把碰巧处于 HEAD 的另一提交当作效果。
  try {
    await opts.interrupt?.('readback')
    const back = await findKbMark(home, s, opts.git ? { git: opts.git } : {})
    if (
      back.ok &&
      back.data.state === 'found' &&
      back.data.act === how.act &&
      back.data.fingerprint === how.fingerprint
    ) {
      return ok({ commit: back.data.commit, recovered: false })
    }
  } catch {}
  return fail(
    'retryable',
    'git_failed',
    '已写进知识库，但没能读回这次提交；请再批准一次，会接着记账，不会再写一遍',
  )
}

const changedFailure = (): Result<never> =>
  fail(
    'failure',
    'suggestion_changed',
    '这条建议涉及的内容变了，请重新看一遍再批（重新取一次详情，用新的指纹批准）',
  )

// ---------- 退回一份已生效的知识差异 ----------

const REVERT_SELF_TEXT = '要改回去，请到知识页打开这一条自己修改'
const REVERT_HISTORY_TEXT =
  '知识库的历史和当时的记录对不上，所以文件没动。请找懂的人在知识库文件夹里核对'
/** 列出几条引用着它的条目、标题留几个字。 */
const REVERT_REFS_SHOWN = 3
const REVERT_TITLE_MAX = 40

/** 不能恢复：文件没动，`message` 说明原因与去哪里改，直接记进 `suggestion.restored`。 */
const cannotRestore = (reason: string, message: string): Result<never> =>
  fail('failure', 'kb_not_restorable', message, { reason })

/** 过不了核对的，说成"没恢复"；读不出、写不进这类以后可能会好的原样返回。 */
function restoreProblem(r: Result<never>): Result<never> {
  if (r.ok) return r
  switch (r.error.code) {
    case 'conflict':
      return cannotRestore(
        'uncommitted_changes',
        `知识库文件夹里有改动还没提交（还没记进历史），所以文件没动，那些改动也原样留着。请先存好或撤掉它们；${REVERT_SELF_TEXT}`,
      )
    case 'kb_base_changed':
      return cannotRestore('changed_since', `这条知识后来又改过，所以文件没动。${REVERT_SELF_TEXT}`)
    case 'validation_failed':
    case 'norm_budget_exceeded':
      return cannotRestore(
        'check_failed',
        `原来的内容过不了现在的检查，所以文件没动：${clipText(r.error.message, 600)}。${REVERT_SELF_TEXT}`,
      )
    case 'secret_detected':
      return cannotRestore(
        'check_failed',
        `原来的内容里疑似有密钥，所以文件没动。${REVERT_SELF_TEXT}`,
      )
    default:
      return r
  }
}

/**
 * 删掉 `id` 以后，还有哪些条目指着它（给本人看的写法）：可信条目的出处、被它取代、正文链接，和外部调研的出处。
 * 外部调研是外面来的文字，只写标识，不带标题。
 */
function pointingAt(view: HeadView, id: string): string[] {
  const cites = (header: object) => {
    const { sources } = header as { sources?: unknown }
    return (
      Array.isArray(sources) && sources.some((s) => typeof s === 'string' && sourcePointsAt(s, id))
    )
  }
  const trusted = entriesAfter(view, kbFilePath(id), null).filter(
    (e) =>
      supersededById(e) === id ||
      cites(e.header) ||
      bodyLinks(e.body, kbFilePath(e.id)).some((l) => sourcePointsAt(l.target, id)),
  )
  const research = view.tree.flatMap((e) => {
    const bytes = view.blobs.get(e.oid)
    if (e.type !== 'blob' || !e.allowed || classifyBrainPath(e.path).kind !== 'research' || !bytes)
      return []
    const r = validateKbFile(e.path, new Uint8Array(bytes))
    return r.ok && r.data.tier === 'research' && cites(r.data.header) ? [r.data.id] : []
  })
  return [
    ...trusted.map((e) => `“${clipText(titleOf(e), REVERT_TITLE_MAX)}”（${e.id}）`),
    ...research.map((r) => `外部调研 ${r}`),
  ]
}

/**
 * 退回要写的那一处变更（D7 第 1 步里读历史的部分）：这个文件最近一次提交就是当时生效的那次，恢复成它之前的样子。
 * 已经提交过退回的给 `done`。`impact` 是本人看到的影响。
 */
async function revertPlan(
  home: string,
  s: KbDiffRecord,
  commit: string,
  { resume = false, impact }: { resume?: boolean; impact?: string | undefined },
  opts: { git?: GitOptions },
): Promise<Result<{ done: string } | { plan: ChangePlan }>> {
  const notReady = checkRepoReady(home, 'brain')
  if (notReady) return notReady
  const brain = raindownPaths(home).brain
  const o = gitRead(opts.git)
  const git = opts.git ? { git: opts.git } : {}
  const found = await findKbMark(home, s, git)
  if (!found.ok) return found
  if (found.data.state !== 'found' || found.data.commit !== commit)
    return cannotRestore('history_mismatch', REVERT_HISTORY_TEXT)
  if (found.data.reverted !== null) return ok({ done: found.data.reverted })
  const head = await readHeadCommit(brain, o)
  if (!head.ok) return head
  const { path } = s.kb_diff
  const file = kbFilePath(path)
  const last = await readLastCommitOf(brain, head.data as string, file, o)
  if (!last.ok) return last
  if (last.data?.commit !== commit)
    return cannotRestore('changed_since', `这条知识后来又改过，所以文件没动。${REVERT_SELF_TEXT}`)
  const { before } = found.data
  // 头部读不了的旧内容算不出要恢复成什么样；解析器的说明会带原文，不写进原因。
  if (
    before !== null &&
    classifyEntryId(path)?.kind !== 'skill_file' &&
    !parseFrontmatter(before).ok
  )
    return cannotRestore(
      'check_failed',
      `原来的内容过不了现在的检查，所以文件没动：开头那一段的格式写坏了，读不出来。${REVERT_SELF_TEXT}`,
    )
  const after = restoredKbText(path, before, s.kb_diff.after)
  if (after === null) {
    const view = await headView(brain, o, head.data)
    if (!view.ok) return view
    const root = skillRootOf(path)
    if (
      root !== null &&
      file === `${root}/SKILL.md` &&
      view.data.tree.some(
        (e) => e.type !== 'tree' && e.path !== file && skillRootOf(e.path) === root,
      )
    )
      return cannotRestore(
        'referenced',
        '这个技能的文件夹里还有别的文件，所以没有删。要删掉它，请先删掉那些文件，再到知识页删这一条',
      )
    const refs = pointingAt(view.data, path)
    if (refs.length > 0) {
      const shown = refs.slice(0, REVERT_REFS_SHOWN)
      return cannotRestore(
        'referenced',
        `别的条目引用着它，所以没有删：${shown.join('、')}${refs.length > shown.length ? `等 ${refs.length} 条` : ''}。请先改掉这些引用，再到知识页删这一条`,
      )
    }
  }
  return ok({
    plan: {
      id: path,
      after,
      op: 'revert',
      actor: 'user',
      summary: summaryOf(s),
      message: `${commitWords('revert', s).title}\n\n${kbMark({ act: 'revert', id: s.id, ref: commit })}`,
      resume,
      base: s.kb_diff.after_digest,
      impact: impact ?? null,
      reader: { kind: 'user' },
    },
  })
}

const titleOf = (e: TrustedEntry) => (e.tier === 'skill' ? e.header.name : e.header.title)

/**
 * 退回之前的只读检查（add-knowledge-evolution D7 第 1 步）：能恢复返回成功；不能恢复是 `kb_not_restorable`，说明写原因
 * 与去哪里改；读不出、查不了是别的错误码，调用方不能据此下结论。不沿用续做例外：没提交的改动哪怕恰好相同也算不能。
 */
export async function checkKbRevert(
  home: string,
  s: KbDiffRecord,
  how: { commit: string; impact?: string | undefined },
  opts: Omit<KnowledgeWriteOptions, 'lock' | 'interrupt'> = {},
): Promise<Result<null>> {
  const p = await revertPlan(home, s, how.commit, { impact: how.impact }, opts)
  if (!p.ok) return p
  if ('done' in p.data) return ok(null)
  const r = await applyChange(home, { ...p.data.plan, dry: true }, opts)
  return r.ok ? ok(null) : restoreProblem(r)
}

/** 现在退回这一份会影响哪里（add-playbook-flows F3）：没有哪里在用、不能恢复、已经恢复的为 null。 */
export async function readRevertImpact(
  home: string,
  s: KbDiffRecord,
  commit: string,
  opts: { git?: GitOptions } = {},
): Promise<Result<PlaybookImpact | null>> {
  if (classifyEntryId(s.kb_diff.path)?.kind !== 'skill') return ok(null)
  const p = await revertPlan(home, s, commit, {}, opts)
  if (!p.ok) return p.error.code === 'kb_not_restorable' ? ok(null) : p
  if ('done' in p.data) return ok(null)
  return readPlaybookImpact(home, p.data.plan.id, p.data.plan.after, opts)
}

/**
 * 把一份已生效的知识差异恢复成它之前的样子（D7 第 3 步）：一次新提交，末行标记写当时生效的那次。调用方必须持统一写锁，
 * 并已经把判断记进账本。`commit` 是账本里记的生效提交；`resume` 是本人点"接着恢复"，这时才认得停在半路留下的文件。
 * 已经提交过的直接返回那次提交。
 */
export async function revertKbDiff(
  home: string,
  s: KbDiffRecord,
  how: { commit: string; resume: boolean; impact?: string | undefined },
  opts: KnowledgeWriteOptions & { lock: WriteLock },
): Promise<Result<{ commit: string }>> {
  const p = await revertPlan(home, s, how.commit, how, opts)
  if (!p.ok) return p
  if ('done' in p.data) return ok({ commit: p.data.done })
  const committed = await applyChange(home, p.data.plan, opts)
  if (!committed.ok) return restoreProblem(committed)
  await opts.interrupt?.('readback')
  const back = await findKbMark(home, s, opts.git ? { git: opts.git } : {})
  if (back.ok && back.data.state === 'found' && back.data.reverted !== null)
    return ok({ commit: back.data.reverted })
  return fail('retryable', 'git_failed', '文件已经恢复，但没能读回这次提交；请再点一次接着恢复')
}

// ---------- 本人直接写 ----------

export interface KnowledgeWriteReceipt {
  id: string
  op: 'write' | 'remove'
  sha: string
}

/**
 * 本人直接写或删一个可信条目（`raindown kb write|remove`，D3）：只有本人（`actor: 'user'`，其余 `ai_forbidden_file`）；
 * 与批准同一把锁、同一套三处一致（不接受续做状态）、版本与项目检查和规范预算。`content` 为 null 表示删除。
 */
export async function writeKnowledge(
  home: string,
  input: { id: string; content: string | null; impact?: string | undefined },
  opts: KnowledgeWriteOptions & { actor: string },
): Promise<Result<KnowledgeWriteReceipt>> {
  const p = classifyEntryId(input.id)
  if (p === null || p.kind === 'research') {
    return fail(
      'usage',
      'invalid_path',
      '这不是规范、内部知识或技能里一个文件的标识（外部调研请用 kb research）',
    )
  }
  if (opts.actor !== 'user') {
    return fail('failure', 'ai_forbidden_file', '规范、内部知识和技能只有本人能直接写')
  }
  const notReady = checkRepoReady(home, 'brain')
  if (notReady) return notReady
  const op = input.content === null ? 'remove' : 'write'
  const run = async (lock: WriteLock): Promise<Result<KnowledgeWriteReceipt>> => {
    const facts = await readKbFacts(
      home,
      input.id,
      input.content,
      opts.git ? { git: opts.git } : {},
    )
    if (!facts.ok) return facts
    if (input.content === null && facts.data.current === null)
      return fail('failure', 'not_found', `未找到条目：${input.id}`)
    if (input.content !== null && facts.data.current === input.content)
      return fail('failure', 'invalid_arguments', '内容和当前提交里的一样，没有要写的')
    const r = await applyChange(
      home,
      {
        id: input.id,
        after: input.content,
        op,
        summary: input.id,
        message: `${op}(user): ${input.id}`,
        actor: 'user',
        resume: false,
        impact: input.impact ?? null,
        reader: { kind: 'user' },
      },
      { ...opts, lock },
    )
    return r.ok ? ok({ id: input.id, op, sha: r.data.commit }) : r
  }
  if (opts.lock) return run(opts.lock)
  return withWriteLock(
    home,
    run,
    opts.lockTimeoutMs === undefined ? {} : { timeoutMs: opts.lockTimeoutMs },
  )
}
