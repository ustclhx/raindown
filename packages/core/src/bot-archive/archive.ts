import { join } from 'node:path'
import type { ReadProgressOptions } from '../bot-progress/types.ts'
import type { GitOptions } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { blobObjectId, readHeadCommit } from '../kb/git-read.ts'
import { fail, ok, type Result } from '../result.ts'
import { archiveProblem, commitBotArchive } from '../write/bot-archive.ts'
import { withWriteLock } from '../write/lock.ts'
import { scanEachForSecrets } from '../write/secrets.ts'
import { alertsFailed, botAlerts } from './alerts.ts'
import {
  BOT_FILES_MAX,
  BOT_TOTAL_MAX,
  type Collected,
  cmp,
  collectFolder,
  MANIFEST_NAME,
  SkipTally,
} from './collect.ts'
import { exportTree } from './export.ts'
import { isPlainDirectory, overlaps } from './locate.ts'
import {
  addBot,
  botNotFound,
  editBot,
  invalidBotFile,
  pathForScan,
  type RegistryOptions,
  readBot,
  readBots,
  removeBot,
} from './registry.ts'
import {
  botChanged,
  chosen,
  describe,
  type Look,
  leftoverIn,
  look,
  putBack,
  type ScanContents,
} from './restore.ts'
import { botId } from './schema.ts'
import { BotStatusStore, NEVER_SYNCED, RESTORED_KEPT, type StoredStatus } from './status.ts'
import { botFailureText } from './text.ts'
import type {
  BotAlert,
  BotArchive,
  BotArchivedFile,
  BotDetail,
  BotManifest,
  BotOverview,
  BotRegistration,
  BotRestoreChoice,
  BotRestored,
  BotRestorePlan,
  BotSkip,
  BotSyncFailure,
  BotSyncOutcome,
  InvalidBot,
} from './types.ts'
import {
  type ArchiveTree,
  archivedFile,
  BotVersions,
  isCommitId,
  type LoggedVersion,
  originLine,
  publicVersion,
  versionNotFound,
} from './versions.ts'

/** bot 存档（add-bot-archive）：把 bot 文件夹里的文字按版本存进知识库的 Git 仓库。只有本人发起的退回会写 bot 的文件夹。 */

export interface BotArchiveOptions {
  home: string
  now?: () => Date
  gitleaksBin?: string
  git?: GitOptions
  /** 两次列清单之间隔多久，缺省 2 秒。 */
  settleMs?: number
  /** 登记和修改时试读进度用的选项。 */
  progress?: ReadProgressOptions
}

const SETTLE_MS = 2000
const HISTORY_LIMIT = 30

export const createBotArchive = (o: BotArchiveOptions): BotArchive => new Archive(o)

const syncFailed = (reason: BotSyncFailure): Result<never> =>
  fail(reason === 'unstable' ? 'retryable' : 'failure', reason, botFailureText(reason))

/** 登记里没有文件夹，不存档。 */
const notArchived = (id: string): Result<never> =>
  fail('failure', 'bot_not_archived', `bot ${id} 只看平台进度，没有登记文件夹，不存档`)

/** 上一版：所在的提交、目录的树和清单。 */
interface Previous {
  head: string | null
  tree: ArchiveTree | null
  manifest: BotManifest | null
}

/** 清单里除了"某个目录里有几个隐藏文件、几个不收的文件"之外的部分。 */
const withoutCounts = (m: BotManifest) =>
  JSON.stringify({
    files: m.files,
    skipped: m.skipped.map((s) =>
      s.reason === 'hidden' || s.reason === 'not_text' ? { ...s, count: 0 } : s,
    ),
  })

class Archive implements BotArchive {
  private readonly home: string
  private readonly brain: string
  private readonly now: () => Date
  private readonly status: BotStatusStore
  private readonly versions: BotVersions
  private readonly registry: RegistryOptions

  constructor(private readonly o: BotArchiveOptions) {
    this.home = o.home
    this.brain = raindownPaths(o.home).brain
    this.now = o.now ?? (() => new Date())
    this.status = new BotStatusStore(o.home)
    this.versions = new BotVersions(this.brain, o.git)
    this.registry = {
      home: o.home,
      ...(o.gitleaksBin === undefined ? {} : { gitleaksBin: o.gitleaksBin }),
      ...(o.git === undefined ? {} : { git: o.git }),
      ...(o.progress === undefined ? {} : { progress: o.progress }),
    }
  }

  // ---------- 登记 ----------

  add(input: BotRegistration) {
    return addBot(this.registry, input, (id) => this.versions.commits(id))
  }

  edit(id: string, edit: Parameters<BotArchive['edit']>[1]) {
    return editBot(this.registry, id, edit)
  }

  async remove(id: string) {
    const removed = await removeBot(this.registry, id)
    // 状态可丢：清不掉也不影响移除。
    if (removed.ok) await this.status.update(id, () => null).catch(() => {})
    return removed
  }

  // ---------- 看 ----------

  async list(): Promise<Result<{ bots: BotOverview[]; invalid: InvalidBot[] }>> {
    const all = readBots(this.home)
    if (!all.ok) return all
    const statuses = await this.statuses()
    const bots: BotOverview[] = []
    for (const bot of all.data.bots) {
      const detail = await this.detail(bot, statuses[bot.id] ?? NEVER_SYNCED)
      if (!detail.ok) return detail
      const { files: _, ...overview } = detail.data
      bots.push(overview)
    }
    return ok({ bots, invalid: all.data.invalid })
  }

  async show(id: string): Promise<Result<BotDetail>> {
    const bot = this.registered(id)
    if (!bot.ok) return bot
    return this.detail(bot.data, (await this.statuses())[id] ?? NEVER_SYNCED)
  }

  /** 状态整份可丢：读不到就当还没核对过，不挡着看存档。 */
  private statuses(): Promise<Record<string, StoredStatus>> {
    return this.status.all().catch(() => ({}))
  }

  private registered(id: string): Result<BotRegistration> {
    const read = readBot(this.home, id)
    if (read.state === 'absent') return botNotFound(id)
    return read.state === 'invalid' ? invalidBotFile(id, read.message) : ok(read.bot)
  }

  private async detail(
    bot: BotRegistration,
    { restored: _, ...status }: StoredStatus,
  ): Promise<Result<BotDetail>> {
    const last = await this.versions.commits(bot.id, 1)
    if (!last.ok) return last
    const version = last.data[0]
    const none = { bot, status, head: null, skipped: [], files: [] }
    if (version === undefined) return ok(none)
    const tree = await this.versions.tree(version.commit, bot.id)
    if (!tree.ok) return tree
    if (tree.data === null) return ok(none)
    const manifest = await this.versions.manifest(tree.data)
    if (!manifest.ok) return manifest
    const files = await this.versions.files(tree.data, manifest.data)
    if (!files.ok) return files
    return ok({
      bot,
      status,
      head: {
        ...version,
        files: files.data.length,
        bytes: files.data.reduce((n, f) => n + f.bytes, 0),
      },
      skipped: manifest.data?.skipped ?? [],
      files: files.data,
    })
  }

  /** 历史、差异与取出只看 Git：移除了登记的 bot，存档照样能看、能取。 */
  private async commitsOf(id: string): Promise<Result<{ commit: string; at: string }[]>> {
    if (!botId.safeParse(id).success) return botNotFound(id)
    const commits = await this.versions.commits(id)
    if (commits.ok && commits.data.length === 0 && readBot(this.home, id).state === 'absent')
      return botNotFound(id)
    return commits
  }

  /** 找到一版；`commit` 必须是动过这个 bot 目录的提交，缺省是最近一版。 */
  private async versionOf(id: string, commit: string | undefined): Promise<Result<string>> {
    const commits = await this.commitsOf(id)
    if (!commits.ok) return commits
    if (commit !== undefined && !isCommitId(commit)) return versionNotFound()
    const found =
      commit === undefined ? commits.data[0] : commits.data.find((v) => v.commit === commit)
    return found ? ok(found.commit) : versionNotFound()
  }

  async history(id: string, o: { limit?: number; before?: string } = {}) {
    const commits = await this.commitsOf(id)
    if (!commits.ok) return commits
    const limit = o.limit ?? HISTORY_LIMIT
    if (!Number.isInteger(limit) || limit < 1)
      return fail('usage', 'invalid_arguments', '一次看几版要是大于 0 的整数')
    let from = 0
    if (o.before !== undefined) {
      const at = commits.data.findIndex((v) => v.commit === o.before)
      if (at < 0) return versionNotFound()
      from = at + 1
    }
    const first = commits.data[from]
    if (first === undefined) return ok({ versions: [], more: false })
    const logged = await this.versions.log(id, first.commit, limit)
    if (!logged.ok) return logged
    return ok({
      versions: logged.data.map((v) => publicVersion(v, commits.data)),
      more: commits.data.length > from + limit,
    })
  }

  async diff(id: string, commit?: string) {
    const found = await this.versionOf(id, commit)
    if (!found.ok) return found
    const logged = await this.versions.log(id, found.data, 1)
    if (!logged.ok) return logged
    const version = logged.data[0] as LoggedVersion
    const files = await this.versions.diff(id, version)
    if (!files.ok) return files
    const commits = await this.versions.commits(id)
    if (!commits.ok) return commits
    return ok({ version: publicVersion(version, commits.data), files: files.data })
  }

  async export(id: string, to: string, commit?: string) {
    const found = await this.versionOf(id, commit)
    if (!found.ok) return found
    const tree = await this.versions.tree(found.data, id)
    if (!tree.ok) return tree
    // 这次提交把整个目录删掉了：这一版没有东西可取。
    if (tree.data === null) return versionNotFound()
    const done = await exportTree(this.home, this.versions, tree.data, to)
    return done.ok ? ok({ commit: found.data, ...done.data }) : done
  }

  async alerts(o: { from: number; to: number; now: number }): Promise<Result<BotAlert[]>> {
    const all = readBots(this.home)
    if (!all.ok) return all
    // 有一份登记看不出是哪个文件夹，它就没在核对，也看不出有没有异常。
    if (all.data.unreadable.length > 0) return alertsFailed()
    try {
      const statuses = await this.status.all()
      const out: BotAlert[] = []
      for (const bot of all.data.bots) {
        if (bot.root === undefined) continue
        const status = statuses[bot.id] ?? NEVER_SYNCED
        const found = await botAlerts(this.versions, bot, status, o)
        if (!found.ok) return found
        out.push(...found.data)
      }
      return ok(out)
    } catch {
      return alertsFailed()
    }
  }

  // ---------- 核对 ----------

  sync(id: string, o: { acceptEmpty?: boolean } = {}): Promise<Result<BotSyncOutcome>> {
    return this.syncAs(id, o.acceptEmpty === true)
  }

  /** `restoredFrom` 是刚退回到的那一版，写进提交说明。 */
  private async syncAs(
    id: string,
    acceptEmpty: boolean,
    restoredFrom?: string,
  ): Promise<Result<BotSyncOutcome>> {
    const bot = this.registered(id)
    if (!bot.ok) return bot
    const { root } = bot.data
    // 只看进度的：没有东西要核对，也不记状态。
    if (root === undefined) return notArchived(id)
    let result: Result<BotSyncOutcome>
    try {
      result = await this.syncOnce({ ...bot.data, root }, acceptEmpty, restoredFrom)
    } catch {
      result = syncFailed('write_failed')
    }
    // 核对期间登记被移除：不再给它记状态。
    if (readBot(this.home, id).state === 'absent') return botNotFound(id)
    const at = this.now().toISOString()
    // 状态记不下不改变这一轮的结果：存没存下以 Git 为准。
    await this.status
      .update(id, (old) => ({
        restored: old.restored,
        first_attempt_at: old.first_attempt_at ?? at,
        last_attempt_at: at,
        ...(result.ok
          ? { last_success_at: at, failure: null, consecutive_failures: 0 }
          : {
              last_success_at: old.last_success_at,
              // 没恢复干净的目录，下一轮看着就像有人改过：原因还是上次那个，怎么处理也还是那样。
              failure:
                old.failure === 'restore_failed' && result.error.code === 'archive_modified'
                  ? old.failure
                  : (result.error.code as BotSyncFailure),
              consecutive_failures: old.consecutive_failures + 1,
            }),
      }))
      .catch(() => {})
    return result
  }

  private async previous(id: string): Promise<Result<Previous>> {
    const head = await readHeadCommit(this.brain, this.o.git ?? {})
    if (!head.ok) return head
    if (head.data === null) return ok({ head: null, tree: null, manifest: null })
    const tree = await this.versions.tree(head.data, id)
    if (!tree.ok) return tree
    if (tree.data === null) return ok({ head: head.data, tree: null, manifest: null })
    const manifest = await this.versions.manifest(tree.data)
    if (!manifest.ok) return manifest
    return ok({ head: head.data, tree: tree.data, manifest: manifest.data })
  }

  private async syncOnce(
    bot: BotRegistration & { root: string },
    acceptEmpty: boolean,
    restoredFrom: string | undefined,
  ): Promise<Result<BotSyncOutcome>> {
    // 登记之后上级目录可能被换成链接，每轮都按真实位置再核对一次。
    if (!isPlainDirectory(bot.root) || overlaps(bot.root, this.home))
      return syncFailed('root_unavailable')
    const collected = await collectFolder(bot.root, bot.exclude, this.o.settleMs ?? SETTLE_MS)
    if (!collected.ok) return syncFailed(collected.reason)
    const prev = await this.previous(bot.id)
    if (!prev.ok) return syncFailed('write_failed')
    const before = prev.data.tree?.files ?? new Map<string, never>()
    // 有内容却没有能用的清单：认不出是 Raindown 存的，不能当成上一版去改。
    if (prev.data.tree !== null && prev.data.manifest === null)
      return syncFailed('archive_modified')
    // 没有变化的那一轮也要核对：目录里有别的改动时不能说"已存好"。
    const problem = await archiveProblem(this.home, {
      id: bot.id,
      head: prev.data.head,
      before,
      ...(this.o.git ? { git: this.o.git } : {}),
    })
    if (problem !== null) return syncFailed(problem)

    const next = await this.nextVersion(collected.data, prev.data)
    if (!next.ok) return next
    const { files, puts, skipped } = next.data
    const deletes = [...before.keys()].filter((p) => p !== MANIFEST_NAME && !files.has(p))
    const hadFiles = [...before.keys()].some((p) => p !== MANIFEST_NAME)
    if (files.size === 0 && hadFiles && !acceptEmpty) return syncFailed('emptied')
    if (
      files.size > BOT_FILES_MAX ||
      [...files.values()].reduce((n, f) => n + f.bytes, 0) > BOT_TOTAL_MAX
    )
      return syncFailed('archive_too_large')

    const manifest: BotManifest = {
      version: 1,
      files: [...files.values()].sort((a, b) => cmp(a.path, b.path)),
      skipped,
    }
    const added = [...puts.keys()].filter((p) => !before.has(p)).length
    const outcome = {
      id: bot.id,
      changed: puts.size - added,
      added,
      deleted: deletes.length,
    }
    // 只有隐藏的、不是文字的文件多几个少几个（日志、图片天天在变）不算有变化，不为它存一版。
    if (
      puts.size === 0 &&
      deletes.length === 0 &&
      prev.data.manifest !== null &&
      withoutCounts(prev.data.manifest) === withoutCounts(manifest)
    )
      return ok({ ...outcome, commit: null })

    const stored = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
    const all = new Map(puts)
    if (before.get(MANIFEST_NAME)?.oid !== blobObjectId(stored, prev.data.head ?? ''))
      all.set(MANIFEST_NAME, stored)
    const committed = await withWriteLock(this.home, async (): Promise<Result<string>> => {
      const now = readBot(this.home, bot.id)
      if (
        now.state !== 'ok' ||
        now.bot.root !== bot.root ||
        now.bot.exclude.join('\0') !== bot.exclude.join('\0')
      )
        return syncFailed('unstable')
      // 知识库里别的写入会往前推进提交；只要这个 bot 的目录没变，就接在最新的提交后面。
      const latest = await this.previous(bot.id)
      if (!latest.ok) return syncFailed('write_failed')
      if (latest.data.tree?.oid !== prev.data.tree?.oid) return syncFailed('unstable')
      const r = await commitBotArchive(this.home, {
        id: bot.id,
        head: latest.data.head,
        before,
        puts: all,
        deletes,
        message: `archive(system): ${bot.id} 改 ${outcome.changed} 增 ${added} 删 ${deletes.length}${
          restoredFrom === undefined ? '' : `\n\n${originLine(restoredFrom)}`
        }`,
        now: this.now(),
        ...(this.o.git ? { git: this.o.git } : {}),
      })
      return r.ok ? ok(r.sha) : syncFailed(r.reason)
    })
    if (committed.ok) return ok({ ...outcome, commit: committed.data })
    // 等不到写锁：这一轮没存成，下一轮再来。
    return committed.error.code.startsWith('lock_') ? syncFailed('write_failed') : committed
  }

  // ---------- 退回（add-bot-restore D2–D5） ----------

  /** 扫描的写法和存版时一样：说明文档只看内容，技能里的文件另按文件名看一遍。 */
  private scan(items: Parameters<ScanContents>[0], names: readonly string[] = []) {
    return scanEachForSecrets(
      raindownPaths(this.home).state,
      [
        ...items.map(([path, content]) => {
          const name = path.slice(path.lastIndexOf('/') + 1)
          return /\.md$/i.test(name) ? { content } : { content, name }
        }),
        ...names.map((path) => ({ content: pathForScan(path) })),
      ],
      {
        configPath: join(this.brain, '.gitleaks.toml'),
        ...(this.o.gitleaksBin === undefined ? {} : { gitleaksBin: this.o.gitleaksBin }),
      },
    )
  }

  private readonly scanContents: ScanContents = async (items, names) => {
    const scanned = await this.scan(items, names)
    return scanned.ok ? scanned : syncFailed('secret_scan_unavailable')
  }

  /** 读一遍现在的文件夹，和那一版比。 */
  private async compare(id: string, commit: string) {
    const registered = this.registered(id)
    if (!registered.ok) return registered
    const { root } = registered.data
    if (root === undefined) return notArchived(id)
    const bot = { ...registered.data, root }
    const found = await this.versionOf(id, commit)
    if (!found.ok) return found
    const tree = await this.versions.tree(commit, id)
    if (!tree.ok) return tree
    if (tree.data === null) return versionNotFound()
    const paths = [...tree.data.files.keys()].filter((p) => p !== MANIFEST_NAME)
    const old = await this.versions.contents(tree.data.files, paths)
    if (!old.ok) return old
    if (!isPlainDirectory(root) || overlaps(root, this.home)) return syncFailed('root_unavailable')
    const now = await collectFolder(root, bot.exclude, this.o.settleMs ?? SETTLE_MS)
    if (!now.ok) return syncFailed(now.reason)
    let looked: Result<Look>
    try {
      looked = await look(bot, commit, old.data, now.data, this.scanContents)
    } catch {
      return syncFailed('unreadable')
    }
    return looked.ok ? ok({ bot, now: now.data.files, look: looked.data }) : looked
  }

  async restorePlan(
    id: string,
    commit: string,
    o: { path?: string } = {},
  ): Promise<Result<BotRestorePlan>> {
    const compared = await this.compare(id, commit)
    if (!compared.ok) return compared
    const { bot, look } = compared.data
    const wanted = o.path === undefined ? look.files : look.files.filter((f) => f.path === o.path)
    const files = await describe(bot, wanted, o.path !== undefined, {
      state: raindownPaths(this.home).state,
      ...(this.o.git ? { git: this.o.git } : {}),
    })
    if (!files.ok) return files
    const leftover = await leftoverIn(bot.root)
    return ok({ id, commit, base: look.base, files: files.data, leftover })
  }

  async restore(
    id: string,
    o: { commit: string; base: string; files: BotRestoreChoice[] },
  ): Promise<Result<BotRestored>> {
    // 先把现在的样子存成一版；文件夹被清空时没有东西可留底，不挡着找回。
    const saved = await this.syncAs(id, false)
    if (!saved.ok && saved.error.code !== 'emptied') return saved
    const compared = await this.compare(id, o.commit)
    if (!compared.ok) return compared
    const { bot, now, look } = compared.data
    if (look.base !== o.base) return botChanged()
    const picked = await chosen(bot, look, o.files, now, this.scanContents)
    if (!picked.ok) return picked
    const writes = picked.data
    // 要换掉的，必须就是刚存下的那一份。
    const last = await this.previous(id)
    if (!last.ok) return last
    const like = last.data.head ?? ''
    for (const { path, current } of writes) {
      if (current !== null && last.data.tree?.files.get(path)?.oid !== blobObjectId(current, like))
        return botChanged()
    }

    const put = await putBack(bot.root, writes)
    if (!put.ok) return put
    const result = {
      files: writes.map((w) => w.path),
      not_executable: writes
        .filter((w) => w.current === null && !/\.md$/i.test(w.path))
        .map((w) => w.path),
    }
    const after = await this.syncAs(id, false, o.commit)
    if (!after.ok)
      return ok({
        ...result,
        saved: 'failed',
        commit: null,
        originals: await put.data.locate(),
      })
    const { commit } = after.data
    if (commit !== null) await this.rememberRestored(id, commit, writes)
    // 换的时候 bot 又往旧文件里写了内容，原件就还留着，由本人看。
    const originals = await put.data.clean()
    return ok({ ...result, saved: commit === null ? 'same' : 'new', commit, originals })
  }

  /** 记下这一版里内容和放回的完全相同的文件，日报不为它们提醒。记不下最多多提醒一次，不改变退回的结果。 */
  private async rememberRestored(
    id: string,
    commit: string,
    writes: readonly { path: string; bytes: Buffer }[],
  ): Promise<void> {
    const tree = await this.versions.tree(commit, id)
    if (!tree.ok) return
    const paths = writes
      .filter((w) => tree.data?.files.get(w.path)?.oid === blobObjectId(w.bytes, commit))
      .map((w) => w.path)
    await this.status
      .update(id, (old) => ({
        ...old,
        restored: [...old.restored, { commit, paths }].slice(-RESTORED_KEPT),
      }))
      .catch(() => {})
  }

  /** 过一遍密钥扫描，定下这一版有哪些文件、要写哪些、没收哪些。 */
  private async nextVersion(
    { files, skips }: Collected,
    prev: Previous,
  ): Promise<
    Result<{ files: Map<string, BotArchivedFile>; puts: Map<string, Buffer>; skipped: BotSkip[] }>
  > {
    const before = prev.tree?.files ?? new Map<string, never>()
    const like = prev.head ?? ''
    const changed = [...files].filter(([path, bytes]) => {
      const old = before.get(path)
      return old === undefined || old.mode !== '100644' || old.oid !== blobObjectId(bytes, like)
    })
    // 上一版已经写着的名字扫过了；新出现的名字（含没收的）单独扫，像密钥的不能写进清单。
    const known = new Set([
      ...before.keys(),
      ...(prev.manifest?.skipped ?? []).map((s) => s.path),
      '',
    ])
    const names = [...new Set([...files.keys(), ...skips.list().map((s) => s.path)])].filter(
      (p) => !known.has(p),
    )
    const scanned = await this.scan(changed, names)
    if (!scanned.ok) return syncFailed('secret_scan_unavailable')
    const secretNames = new Map(
      names.flatMap((path, i) => {
        const rules = scanned.data.get(changed.length + i)
        return rules ? [[path, rules] as const] : []
      }),
    )

    const skipped = new SkipTally()
    for (const s of skips.list())
      skipped.add(secretNames.has(s.path) ? '' : s.path, s.reason, s.count, s.rules)
    const out = new Map<string, BotArchivedFile>()
    const puts = new Map<string, Buffer>()
    const retained: string[] = []
    const changedAt = new Map(changed.map(([path], i) => [path, scanned.data.get(i)]))
    for (const [path, bytes] of files) {
      const nameRules = secretNames.get(path)
      if (nameRules !== undefined) {
        skipped.add('', 'secret', 1, nameRules)
        continue
      }
      const rules = changedAt.get(path)
      if (rules !== undefined) {
        // 新内容不收；上一版有的留着旧内容。
        skipped.add(path, 'secret', 1, rules)
        if (before.has(path)) retained.push(path)
        continue
      }
      out.set(path, archivedFile(path, bytes))
      if (changedAt.has(path)) puts.set(path, bytes)
    }
    const old = await this.versions.contents(before, retained)
    if (!old.ok) return syncFailed('write_failed')
    for (const [path, bytes] of old.data) out.set(path, archivedFile(path, bytes))
    return ok({ files: out, puts, skipped: skipped.list() })
  }
}
