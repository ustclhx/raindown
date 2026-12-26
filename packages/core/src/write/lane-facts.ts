import type { TrustedEntry } from '../entries.ts'
import type { GitOptions } from '../git.ts'
import { raindownPaths } from '../home.ts'
import type { KbReader } from '../kb/access.ts'
import { kbFilePath } from '../kb/diff.ts'
import { readLastCommitOf } from '../kb/git-read.ts'
import { classifyEntryId } from '../kb/paths.ts'
import { aliasesOf, isCurrent } from '../kb/schema.ts'
import { entryVisible } from '../kb/superseded.ts'
import { ok, type Result } from '../result.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { APPROVAL_MARKER_PREFIX, readKbFacts, readTrustedEntriesAt } from './knowledge.ts'
import { type LaneEntry, type LaneInput, type LanePeer, laneRefsOf } from './lane.ts'

/** 判定要用的知识库事实（add-knowledge-evolution design D4），全部取自同一个提交。判定本身在 `lane.ts`。 */
export interface LaneKnowledge {
  before: string | null
  entries: readonly TrustedEntry[]
  /** 引用到的条目：归哪条条目管（技能里的文件归技能），这个文件最近一次是哪次提交改的。 */
  refs: ReadonlyMap<string, { owner: TrustedEntry; last: LastCommit | null }>
}
export interface LastCommit {
  commit: string
  author: string
  message: string
}
/** 按建议编号取账本里本人批准写进去的路径与提交号；不是本人批的、已经退回的都没有。 */
export type ApprovedWrite = (suggestion: string) => { path: string; commit: string } | null

/**
 * 一次提交是不是本人写了或批了这个条目：批准按最后一行标记找到建议，账本里记的路径与提交号
 * 要就是这一次（改写过的提交号对不上）；直接写看固定的说明与作者。自动生效、退回、换项目和手工提交都不算。
 */
export function writtenByOwner(id: string, commit: LastCommit, approved: ApprovedWrite): boolean {
  if (commit.author !== 'Raindown (user)') return false
  if (commit.message === `write(user): ${id}`) return true
  const lines = commit.message.split('\n')
  const mark = lines.at(-1) ?? ''
  const suggestion = mark.startsWith(APPROVAL_MARKER_PREFIX)
    ? /^(sg-[0-9a-f]{12}) [0-9a-f]{64}$/.exec(mark.slice(APPROVAL_MARKER_PREFIX.length))?.[1]
    : undefined
  if (suggestion === undefined || lines[0] !== `approve(user): ${suggestion} ${id}`) return false
  const effect = approved(suggestion)
  return effect?.path === id && effect.commit === commit.commit
}

/** 读一份差异要用的知识库事实。`commit` 与算全文、记基线用的是同一个；仓库还没有提交时为 null，什么都没有。 */
export async function readLaneKnowledge(
  home: string,
  diff: { id: string; after: string; commit: string | null },
  opts: { git?: GitOptions } = {},
): Promise<Result<LaneKnowledge>> {
  const { commit } = diff
  if (commit === null) return ok({ before: null, entries: [], refs: new Map() })
  const facts = await readKbFacts(home, diff.id, diff.after, { ...opts, commit })
  if (!facts.ok) return facts
  const read = await readTrustedEntriesAt(home, commit, opts)
  if (!read.ok) return read
  const { entries, paths } = read.data
  const git = {
    ...(opts.git?.bin ? { bin: opts.git.bin } : {}),
    ...(opts.git?.env ? { env: opts.git.env } : {}),
  }
  const refs = new Map<string, { owner: TrustedEntry; last: LastCommit | null }>()
  for (const id of laneRefsOf(diff.id, diff.after).entries) {
    const p = classifyEntryId(id)
    const owner = entries.find((e) => e.id === (p?.kind === 'skill_file' ? p.root : id))
    if (owner === undefined || !paths.has(kbFilePath(id))) continue
    const last = await readLastCommitOf(raindownPaths(home).brain, commit, kbFilePath(id), git)
    if (!last.ok) return last
    refs.set(id, { owner, last: last.data })
  }
  return ok({ before: facts.data.current, entries, refs })
}

/** 按提议者此刻读得到的范围取出判定要用的部分；读不到的在这里就去掉，影响不了结果。 */
export function laneKnowledgeFor(
  k: LaneKnowledge,
  reader: KbReader,
  workspace: string,
  approved: ApprovedWrite,
): Pick<LaneInput, 'before' | 'entries' | 'peers'> {
  const home = (e: TrustedEntry) => e.workspaces[0] ?? GLOBAL_WORKSPACE_REF
  const entries = new Map<string, LaneEntry>()
  for (const [id, { owner, last }] of k.refs) {
    if (!entryVisible(owner, reader)) continue
    const written_by_owner = last !== null && writtenByOwner(id, last, approved)
    entries.set(id, { workspace: home(owner), written_by_owner })
  }
  const peers = k.entries
    .filter(
      (e) =>
        isCurrent(e) &&
        entryVisible(e, reader) &&
        (home(e) === workspace || home(e) === GLOBAL_WORKSPACE_REF),
    )
    .map((e): LanePeer => ({ id: e.id, names: namesOf(e) }))
  return { before: k.before, entries, peers }
}

/** 标题与常见问法。技能的问法是一整段文字，按空白与顿号、逗号分开。 */
function namesOf(e: TrustedEntry): string[] {
  if (e.tier !== 'skill') return [e.header.title, ...aliasesOf(e)]
  return [
    e.header.name,
    ...aliasesOf(e)
      .flatMap((a) => a.split(/[\s、,，]+/))
      .filter(Boolean),
  ]
}
