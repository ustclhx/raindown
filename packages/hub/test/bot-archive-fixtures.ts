import {
  type BotAdded,
  type BotArchive,
  type BotFileDiff,
  type BotListDiff,
  type BotListStatus,
  type BotRegistration,
  type BotRestoreChoice,
  type BotRestored,
  type BotRestoreList,
  type BotRestorePlan,
  type BotStoredList,
  type BotSyncOutcome,
  type BotVersion,
  fail,
  type InvalidBot,
  ok,
  type Result,
} from '@raindown/core'

/** 内存里的 bot 存档（add-bot-archive）：记下调用，核对的结果由测试按 bot 指定。 */

export const demoBot = (id = 'demo-bot', over: Partial<BotRegistration> = {}): BotRegistration => ({
  id,
  name: '示例 bot',
  root: `/tmp/raindown-demo/${id}`,
  exclude: [],
  append_only: [],
  lists: [],
  roles: [],
  ...over,
})
export const unchanged = (id: string): Result<BotSyncOutcome> =>
  ok({ id, commit: null, changed: 0, added: 0, deleted: 0 })

export const V2 = 'b'.repeat(40)
export const V1 = 'a'.repeat(40)
/** 差异里的一行正文：除了看差异，任何响应和日志里都不该有它。 */
export const BODY_MARK = '人设正文标记'

const files: BotFileDiff[] = [
  {
    path: '记忆/每日 笔记.md',
    change: 'changed',
    added_lines: 1,
    deleted_lines: 1,
    hunks: [
      [
        { kind: 'same', text: '第一行' },
        { kind: 'deleted', text: '旧的一行' },
        { kind: 'added', text: `${BODY_MARK}\u001b[31m` },
      ],
    ],
    truncated: false,
  },
]
const versions: BotVersion[] = [
  {
    commit: V2,
    at: '2026-12-23T04:15:00.000Z',
    files: files.map(({ path, change, added_lines, deleted_lines }) => ({
      path,
      change,
      added_lines,
      deleted_lines,
    })),
    lists: [],
    restored_from: null,
  },
  {
    commit: V1,
    at: '2026-12-22T04:15:00.000Z',
    files: [{ path: 'MEMORY.md', change: 'added', added_lines: 3, deleted_lines: 0 }],
    lists: [],
    restored_from: null,
  },
]

/** 能退回什么：一个能补行的、一个太长没给全的、一个没有了的脚本、一个不能选的。 */
export const PLAN: BotRestorePlan = {
  id: 'demo-bot',
  commit: V1,
  base: 'base-1',
  files: [
    {
      path: 'MEMORY.md',
      state: 'differs',
      blocked: null,
      whole: false,
      lines: [
        { line: 3, text: '香蕉\u001b[31m', after: 2 },
        { line: 4, text: '樱桃', after: null },
      ],
      hunks: [
        [
          { kind: 'same', text: '苹果' },
          { kind: 'added', text: '香蕉' },
        ],
      ],
      truncated: false,
    },
    {
      path: 'long.md',
      state: 'differs',
      blocked: null,
      whole: true,
      lines: [],
      hunks: [[{ kind: 'deleted', text: '现在的一行' }]],
      truncated: true,
    },
    {
      path: 'skills/run.sh',
      state: 'missing',
      blocked: null,
      whole: true,
      lines: [],
      hunks: [[{ kind: 'added', text: 'echo hi' }]],
      truncated: false,
    },
    {
      path: 'key.md',
      state: 'differs',
      blocked: 'secret',
      whole: false,
      lines: [],
      hunks: [],
      truncated: false,
    },
    // 名字像是有密钥的合成一条，不写名字。
    {
      path: '',
      state: 'differs',
      blocked: 'secret',
      whole: false,
      lines: [],
      hunks: [],
      truncated: false,
    },
  ],
  lists: [],
  leftover: null,
}

export type SyncBehavior = (o: {
  acceptEmpty: boolean
}) => Result<BotSyncOutcome> | Promise<Result<BotSyncOutcome>>

export interface FakeBots extends BotArchive {
  bots: Map<string, BotRegistration>
  invalid: InvalidBot[]
  /** 登记时报告以前存过的。 */
  earlier: BotAdded['earlier']
  behave: Map<string, SyncBehavior>
  /** 平台上的清单：查看、最近一版的差异和退回时各给什么；缺省都没有。 */
  lists: {
    stored: BotStoredList[]
    status: BotListStatus[]
    diffs: BotListDiff[]
    gone: BotRestoreList[]
  }
  /** 调用过的方法，按先后；核对写成 `sync:<标识>`。 */
  calls: string[]
  restores: { commit: string; base: string; files: BotRestoreChoice[] }[]
  /** 退回的结果；缺省是都放回了、存成新的一版。 */
  restored: Result<BotRestored> | null
  /** 同时在核对的最多几个。 */
  peak: number
}

export function fakeBots(...bots: BotRegistration[]): FakeBots {
  const missing = (id: string) => fail('failure', 'bot_not_found', `没有登记过 bot ${id}`)
  const now = () => new Date().toISOString()
  let active = 0
  const withLists = (v: BotVersion): BotVersion =>
    v.commit === V2 ? { ...v, lists: fake.lists.diffs.map(({ items: _, ...c }) => c) } : v
  const overview = (bot: BotRegistration) => ({
    bot,
    status: {
      first_attempt_at: now(),
      last_attempt_at: now(),
      last_success_at: now(),
      failure: null,
      consecutive_failures: 0,
      lists: fake.lists.status,
    },
    head: { commit: V2, at: now(), files: 1, bytes: 2048 },
    skipped: [
      { path: 'assets', reason: 'not_text' as const, count: 3 },
      { path: 'NOTES.md', reason: 'secret' as const, count: 1, rules: ['demo-rule'] },
    ],
  })
  /** 登记过才往下做。 */
  const known = <T>(id: string, then: (bot: BotRegistration) => Result<T>): Result<T> => {
    const bot = fake.bots.get(id)
    return bot ? then(bot) : missing(id)
  }
  const fake: FakeBots = {
    bots: new Map(bots.map((b) => [b.id, b])),
    invalid: [],
    earlier: null,
    behave: new Map(),
    calls: [],
    restores: [],
    restored: null,
    peak: 0,
    lists: { stored: [], status: [], diffs: [], gone: [] },
    async list() {
      fake.calls.push('list')
      return ok({ bots: [...fake.bots.values()].map(overview), invalid: fake.invalid })
    },
    async show(id) {
      fake.calls.push('show')
      return known(id, (bot) =>
        ok({
          ...overview(bot),
          files: [{ path: '记忆/每日 笔记.md', sha256: 'c'.repeat(64), bytes: 2048 }],
          lists: fake.lists.stored,
        }),
      )
    },
    async add(input) {
      fake.calls.push('add')
      if (fake.bots.has(input.id)) return fail('failure', 'bot_exists', `已经有 bot ${input.id} 了`)
      fake.bots.set(input.id, input)
      return ok({
        bot: input,
        earlier: fake.earlier,
        progress: input.progress === undefined ? null : { open: 2, closed: 1 },
      })
    },
    async edit(id, edit) {
      fake.calls.push('edit')
      return known(id, (bot) => {
        const { progress = bot.progress, ...rest } = edit
        const { progress: _, ...old } = bot
        const next = { ...old, ...rest, ...(progress ? { progress } : {}) }
        fake.bots.set(id, next)
        return ok(next)
      })
    },
    async remove(id) {
      fake.calls.push('remove')
      return known(id, () => {
        fake.bots.delete(id)
        return ok({ id })
      })
    },
    async sync(id, o) {
      fake.calls.push(`sync:${id}`)
      if (!fake.bots.has(id)) return missing(id)
      active++
      fake.peak = Math.max(fake.peak, active)
      try {
        const behave = fake.behave.get(id)
        return behave ? await behave({ acceptEmpty: o?.acceptEmpty === true }) : unchanged(id)
      } finally {
        active--
      }
    },
    async history(id, o = {}) {
      fake.calls.push('history')
      // 一次只给一版，命令行要自己往后翻。
      const from = o.before ? versions.findIndex((v) => v.commit === o.before) + 1 : 0
      return known(id, () =>
        ok({
          versions: versions.slice(from, from + 1).map(withLists),
          more: from + 1 < versions.length,
        }),
      )
    },
    async diff(id, commit) {
      fake.calls.push('diff')
      return known(id, () => {
        const version = versions.find((v) => v.commit === (commit ?? V2))
        return version
          ? ok({
              version: withLists(version),
              files,
              lists: version.commit === V2 ? fake.lists.diffs : [],
            })
          : fail('failure', 'bot_version_not_found', '没有这一版')
      })
    },
    async export(id, to, commit) {
      fake.calls.push(`export:${to}`)
      return known(id, () => ok({ commit: commit ?? V2, files: 1, bytes: 2048 }))
    },
    async tryLists(lists) {
      fake.calls.push('try-lists')
      return ok(lists.map(({ title }) => ({ title, items: [{ 名字: '早上好' }] })))
    },
    async restorePlan(id, commit, o) {
      fake.calls.push('restore-plan')
      return known(id, () =>
        versions.some((v) => v.commit === commit)
          ? ok({
              ...PLAN,
              lists: fake.lists.gone,
              files:
                o?.path === undefined ? PLAN.files : PLAN.files.filter((f) => f.path === o.path),
            })
          : fail('failure', 'bot_version_not_found', '没有这一版'),
      )
    },
    async restore(id, o) {
      fake.calls.push(`restore:${id}`)
      return known(id, () => {
        fake.restores.push(o)
        return (
          fake.restored ??
          ok({
            files: o.files.map((f) => f.path),
            not_executable: [],
            saved: 'new',
            commit: V2,
            originals: null,
          })
        )
      })
    },
    async alerts() {
      return ok([])
    },
  }
  return fake
}

/** 一道门：`open` 之前等在 `passed` 上。 */
export function gate(): { passed: Promise<void>; open: () => void } {
  let open = () => {}
  const passed = new Promise<void>((r) => {
    open = r
  })
  return { passed, open }
}
