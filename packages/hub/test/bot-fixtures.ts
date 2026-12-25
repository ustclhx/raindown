import {
  type BotAlert,
  type BotArchiveService,
  type BotDetail,
  type BotFileDiff,
  type BotListDiff,
  type BotRestoreChoice,
  type BotRestored,
  type BotRestorePlan,
  type BotSyncFailure,
  type BotVersion,
  fail,
  type InvalidBot,
  ok,
  type Result,
} from '@raindown/core'

/** 网页与日报测试用的 bot 存档假件（add-bot-archive 第 2 节）：全在内存里，形状只认 `types.ts`。 */

export const NOW = Date.parse('2026-12-23T04:00:00.000Z')
export const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
export const commitOf = (n: number) => n.toString(16).padStart(40, '0')

export function botDetail(
  id: string,
  o: Omit<Partial<BotDetail>, 'bot' | 'status'> & {
    bot?: Partial<BotDetail['bot']>
    status?: Partial<BotDetail['status']>
  } = {},
): BotDetail {
  return {
    head: { commit: commitOf(1), at: ago(180), files: 1, bytes: 2048 },
    files: [{ path: 'MEMORY.md', sha256: 'a'.repeat(64), bytes: 2048 }],
    skipped: [],
    lists: [],
    ...o,
    bot: {
      id,
      name: `示例 ${id}`,
      root: `/tmp/bots/${id}`,
      exclude: [],
      append_only: [],
      lists: [],
      roles: [],
      ...o.bot,
    },
    status: {
      first_attempt_at: ago(600),
      last_attempt_at: ago(3),
      last_success_at: ago(3),
      failure: null,
      consecutive_failures: 0,
      lists: [],
      ...o.status,
    },
  }
}

export const version = (n: number, files: BotVersion['files'], minutes = n): BotVersion => ({
  commit: commitOf(n),
  at: ago(minutes),
  files,
  lists: [],
  restored_from: null,
})
export const changed = (path: string, added_lines = 1, deleted_lines = 1) => ({
  path,
  change: 'changed' as const,
  added_lines,
  deleted_lines,
})

export interface FakeBots {
  service: BotArchiveService
  bots: Map<string, BotDetail>
  invalid: InvalidBot[]
  /** 新的在前。 */
  versions: Map<string, BotVersion[]>
  diffs: Map<string, BotFileDiff[]>
  listDiffs: Map<string, BotListDiff[]>
  /** 日报取到的异常；函数返回错误就是读不出来。 */
  alerts: (o: { from: number; to: number; now: number }) => Result<BotAlert[]>
  /** 下一次核对的结果：失败原因，或存成的提交（null 为没有变化）。 */
  next: { failure: BotSyncFailure } | { commit: string | null }
  syncs: { id: string; acceptEmpty: boolean }[]
  /** 能恢复什么：`path` 是只要这一个文件；没有就是什么都不用退回。 */
  plan: (path?: string) => BotRestorePlan
  /** 退回的结果；缺省是都放回了、存成新的一版。 */
  restored: (files: BotRestoreChoice[]) => Result<BotRestored>
  restores: { id: string; commit: string; base: string; files: BotRestoreChoice[] }[]
}

export function fakeBots(list: BotDetail[] = []): FakeBots {
  const missing = () => fail('failure', 'not_found', '没有这个 bot')
  const unused = async () => fail('failure', 'internal_error', '假件没有实现')
  const f: FakeBots = {
    bots: new Map(list.map((b) => [b.bot.id, b])),
    invalid: [],
    versions: new Map(),
    diffs: new Map(),
    listDiffs: new Map(),
    alerts: () => ok([]),
    next: { commit: null },
    syncs: [],
    plan: () => ({
      id: 'demo-bot',
      commit: commitOf(5),
      base: 'base-1',
      files: [],
      lists: [],
      leftover: null,
    }),
    restored: (files) =>
      ok({
        files: files.map((x) => x.path),
        not_executable: [],
        saved: 'new',
        commit: commitOf(6),
        originals: null,
      }),
    restores: [],
    service: {
      list: async () =>
        ok({
          bots: [...f.bots.values()].map(({ files: _files, lists: _lists, ...o }) => o),
          invalid: f.invalid,
        }),
      show: async (id) => {
        const b = f.bots.get(id)
        return b ? ok(b) : missing()
      },
      add: unused,
      edit: unused,
      remove: unused,
      export: unused,
      tryLists: async () => ok([]),
      syncAll: async () => {},
      alerts: async (o) => f.alerts(o),
      restorePlan: async (id, _commit, o) => (f.bots.has(id) ? ok(f.plan(o?.path)) : missing()),
      restore: async (id, o) => {
        f.restores.push({ id, ...o })
        return f.restored(o.files)
      },
      sync: async (id, o) => {
        const b = f.bots.get(id)
        if (!b) return missing()
        f.syncs.push({ id, acceptEmpty: o?.acceptEmpty === true })
        if ('failure' in f.next) {
          b.status.failure = f.next.failure
          return fail('failure', f.next.failure, '存档没成功')
        }
        b.status = { ...b.status, failure: null, last_success_at: ago(0) }
        return ok({ id, commit: f.next.commit, changed: 0, added: 0, deleted: 0 })
      },
      history: async (id, o) => {
        const all = f.versions.get(id) ?? []
        const at = o?.before === undefined ? 0 : all.findIndex((v) => v.commit === o.before) + 1
        if (o?.before !== undefined && at === 0) return missing()
        const limit = o?.limit ?? 30
        return ok({ versions: all.slice(at, at + limit), more: all.length > at + limit })
      },
      diff: async (id, commit) => {
        const v = (f.versions.get(id) ?? []).find((x) => x.commit === commit)
        return v
          ? ok({
              version: v,
              files: f.diffs.get(v.commit) ?? [],
              lists: f.listDiffs.get(v.commit) ?? [],
            })
          : missing()
      },
    },
  }
  return f
}
