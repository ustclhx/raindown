import { fail, ok, type Result } from '../result.ts'
import { MANIFEST_NAME } from './collect.ts'
import { listSource } from './lists.ts'
import type { StoredStatus } from './status.ts'
import type { BotAlert, BotManifest, BotRegistration } from './types.ts'
import { type BotVersions, type LoggedVersion, sha256 } from './versions.ts'

/** 日报用的异常（add-bot-archive D7）。只算出事实和去重用的 `key`，文案由显示的一方写。 */

const DELETED_SHARE = 0.3
const DELETED_LINES_MIN = 20
const DELETED_FILES_MIN = 3
const STALE_MS = 24 * 60 * 60 * 1000

export const alertsFailed = (): Result<never> =>
  fail('failure', 'git_failed', '读不出 bot 存档的异常，请运行 raindown doctor 检查知识库')

export async function botAlerts(
  versions: BotVersions,
  bot: BotRegistration,
  status: StoredStatus,
  o: { from: number; to: number; now: number },
): Promise<Result<BotAlert[]>> {
  const alerts = new Map<string, BotAlert>()
  /** `subject` 是认出"同一件事"的依据；路径只以摘要进 `key`。 */
  const add = (kind: BotAlert['kind'], subject: string, facts: Partial<BotAlert> = {}) => {
    const key = `${bot.id}:${kind}:${sha256(subject).slice(0, 16)}`
    alerts.set(key, { key, bot: bot.id, name: bot.name, kind, ...facts })
  }

  const commits = await versions.commits(bot.id)
  if (!commits.ok) return commits
  const all = commits.data
  const inWindow = all.filter(({ at }) => Date.parse(at) >= o.from && Date.parse(at) < o.to)
  /** 要看清单的提交：这期间的每一版，加上现在这一版。 */
  const manifestsAt = new Set(inWindow.map((v) => v.commit))
  if (all[0]) manifestsAt.add(all[0].commit)

  for (const { commit } of inWindow) {
    const logged = await versions.log(bot.id, commit, 1)
    const version = logged.ok ? logged.data[0] : undefined
    if (version === undefined) return alertsFailed()
    // 第一版没有"原来"，也不算新增脚本。
    if (commit === all.at(-1)?.commit) continue
    // 本人刚放回的文件，内容又和放回的一样：不是异常。只认存版时记下的，不看提交说明。
    const restored = new Set(status.restored.find((r) => r.commit === commit)?.paths)
    const r = await deletions(versions, bot.id, version, restored, add)
    if (!r.ok) return r
    for (const f of version.files) {
      if (restored.has(f.path)) continue
      if (f.change === 'added' && f.path.startsWith('skills/') && !/\.md$/i.test(f.path))
        add('new_script', `${commit}\0${f.path}`, { path: f.path })
    }
  }

  for (const commit of manifestsAt) {
    const manifest = await manifestAt(versions, commit, bot.id)
    if (!manifest.ok) return manifest
    for (const s of manifest.data) {
      if (s.reason === 'secret') add('secret', s.path, s.path === '' ? {} : { path: s.path })
    }
  }

  const since = status.last_success_at ?? status.first_attempt_at
  if (since !== null && o.now - Date.parse(since) > STALE_MS)
    add('stale', since, { last_success_at: status.last_success_at })
  // 登记里改掉、去掉的那份不再提。
  const registered = new Set(bot.lists.map(listSource))
  for (const l of status.lists) {
    if (l.failed_since === null || !registered.has(l.source)) continue
    const unread = l.last_success_at ?? l.failed_since
    if (o.now - Date.parse(unread) > STALE_MS)
      add('list_stale', `${l.source}\0${unread}`, {
        list: l.title,
        last_success_at: l.last_success_at,
      })
  }
  return ok([...alerts.values()])
}

async function manifestAt(
  versions: BotVersions,
  commit: string,
  id: string,
): Promise<Result<BotManifest['skipped']>> {
  const tree = await versions.tree(commit, id)
  if (!tree.ok) return tree
  if (tree.data === null) return ok([])
  const manifest = await versions.manifest(tree.data)
  if (!manifest.ok) return manifest
  // 清单坏了就看不出有没有疑似密钥，不能当成没有。
  return manifest.data === null ? alertsFailed() : ok(manifest.data.skipped)
}

/** 一版里的大段删除：单个文件删掉的行，或一次删掉许多文件。 */
async function deletions(
  versions: BotVersions,
  id: string,
  version: LoggedVersion,
  restored: ReadonlySet<string>,
  add: (kind: 'large_deletion', subject: string, facts: Partial<BotAlert>) => void,
): Promise<Result<void>> {
  const files = version.files.filter((f) => f.path !== MANIFEST_NAME)
  const gone = files.filter((f) => f.change === 'deleted').length
  let many = false
  if (gone >= DELETED_FILES_MIN) {
    const now = await versions.tree(version.commit, id)
    if (!now.ok) return now
    const left = [...(now.data?.files.keys() ?? [])].filter((p) => p !== MANIFEST_NAME).length
    const before = left - files.filter((f) => f.change === 'added').length + gone
    many = gone > before * DELETED_SHARE
    if (many) add('large_deletion', version.commit, { deleted_files: gone })
  }
  // 已经按"删了许多文件"提过的，不再逐个文件重复。
  const suspects = files.filter(
    (f) =>
      !restored.has(f.path) &&
      f.deleted_lines >= DELETED_LINES_MIN &&
      !(many && f.change === 'deleted'),
  )
  const old = await versions.contents(
    new Map(suspects.map((f) => [f.path, { oid: f.before, mode: '', bytes: 0 }])),
    suspects.map((f) => f.path),
  )
  if (!old.ok) return old
  for (const f of suspects) {
    const bytes = old.data.get(f.path) as Buffer
    let lines = bytes.length > 0 && bytes.at(-1) !== 10 ? 1 : 0
    for (const b of bytes) if (b === 10) lines++
    if (f.deleted_lines > lines * DELETED_SHARE)
      add('large_deletion', `${version.commit}\0${f.path}`, {
        path: f.path,
        deleted_lines: f.deleted_lines,
      })
  }
  return ok(undefined)
}
