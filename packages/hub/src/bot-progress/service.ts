import {
  type BotProgressConfig,
  type ProgressAlert,
  type ProgressProblem,
  type ProgressSnapshot,
  type ProgressView,
  type ReadProgress,
  readBots,
  readStateFile,
  writeStateFile,
} from '@raindown/core'
import type { InternalRule } from '../scheduler/index.ts'
import { createRounds } from '../scheduler/rounds.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { type HeldBot, heldFile, takeProblem, takeSnapshot } from './held.ts'
import { progressAlerts, progressView, type ShownBot } from './view.ts'

/**
 * 平台进度在中枢里的一层（add-platform-progress D2–D5、D7）：每分钟读一轮、收、存、给本人看。
 * 运行命令和对照在 core 的 `readProgress`；日志只记标识和原因码。
 */

/** 同时最多读几个 bot。 */
const READ_AT_ONCE = 3

export interface ProgressSource {
  id: string
  name: string
  config: BotProgressConfig
}

export interface ProgressSources {
  /** 登记了平台进度的 bot，按标识排。 */
  bots: ProgressSource[]
  /** 登记文件坏了：手里有一份的先留着。 */
  broken: (id: string) => boolean
  /** 其中看得出写了 `progress` 的：从来没读过也算来源，只存档的不在里面。 */
  brokenProgress: string[]
  /** 整个登记目录读不了。 */
  unreadable: boolean
}

/** 现读 `config/bots/`。目录读不了时，每一份都算坏了。 */
export function progressSources(home: string): ProgressSources {
  const all = readBots(home)
  if (!all.ok) return { bots: [], broken: () => true, brokenProgress: [], unreadable: true }
  const broken = new Set(all.data.invalid.map((b) => b.id))
  return {
    bots: all.data.bots.flatMap((bot) =>
      bot.progress === undefined ? [] : [{ id: bot.id, name: bot.name, config: bot.progress }],
    ),
    broken: (id) => broken.has(id),
    brokenProgress: all.data.invalid.flatMap((b) => (b.progress === undefined ? [] : [b.id])),
    unreadable: false,
  }
}

export interface BotProgressDeps {
  sources: () => ProgressSources
  read: ReadProgress
  statePath: string
  /** 这个编号是不是一张存在的非试单任务。 */
  linkable: (taskId: string) => boolean
  now: () => number
  logger: Pick<HubLogger, 'info' | 'warn'>
  /** 一轮读完、存好之后调用，不等它（平台签收接着读，add-platform-signoff D5）。 */
  afterRound?: () => void
}

export interface HubBotProgress {
  /** 登记到调度器 `progress:` 下的规则。 */
  rules: readonly InternalRule[]
  /** 读一轮；上一轮还没做完时等它。 */
  readAll(): Promise<void>
  /** 收一份读完整的快照，不管它从哪来。 */
  applyProgress(bot: { id: string; name: string }, snapshot: ProgressSnapshot): Promise<void>
  /** 手里某个 bot 的一份；还没读过为 undefined。 */
  held(id: string): Promise<HeldBot | undefined>
  /** 给本人看的一份；`task` 只要关联这张任务的。 */
  view(o?: { task?: string }): Promise<ProgressView>
  /** 日报用的：[from, to) 里有过的、或此刻还没好的，连续半小时以上没读成。 */
  alerts(o: { from: number; to: number; now: number }): Promise<ProgressAlert[]>
  /** 中止在途的命令，等它们结束。可重复调用。 */
  stop(): Promise<void>
}

export function createBotProgressService(deps: BotProgressDeps): HubBotProgress {
  const { sources, read, statePath, now, logger } = deps
  let loading: Promise<Map<string, HeldBot>> | undefined
  /** 手里的各份，第一次用到时从状态文件读；读不了就当没有，下一轮重建。 */
  const load = () => {
    loading ??= readStateFile(statePath, heldFile).then(
      (file) => new Map(Object.entries(file?.bots ?? {})),
      () => new Map(),
    )
    return loading
  }
  /** 写状态文件的队尾。 */
  let writing: Promise<void> = Promise.resolve()
  const save = (held: Map<string, HeldBot>) => {
    writing = writing
      .then(() => writeStateFile(statePath, { version: 1, bots: Object.fromEntries(held) }))
      .catch(() => logger.warn('平台进度没能写进状态文件，这次只留在内存里'))
    return writing
  }

  async function applyProgress(bot: { id: string; name: string }, snapshot: ProgressSnapshot) {
    const held = await load()
    const old = held.get(bot.id)
    held.set(bot.id, takeSnapshot(old, bot.name, snapshot, now()))
    if (old?.problem) logger.info('bot 的平台进度又读到了', { bot: bot.id })
    await save(held)
  }

  async function failed(
    bot: { id: string; name: string; platform: string | null },
    problem: ProgressProblem,
  ) {
    const held = await load()
    const old = held.get(bot.id)
    held.set(bot.id, takeProblem(old, bot, problem, now()))
    // 每分钟一轮：同一个原因只记第一次。
    if (old?.problem?.reason !== problem.reason) {
      logger.warn('bot 的平台进度没读成', { bot: bot.id, reason: problem.reason })
    }
    await save(held)
  }

  const stopped = new AbortController()

  async function readOne({ id, name, config }: ProgressSource): Promise<void> {
    const reading = await read(config, { signal: stopped.signal, now: () => new Date(now()) })
    if (stopped.signal.aborted) return
    // 读的这段时间里登记改了或移除了：这一份是按旧登记读的，不收。
    const current = sources().bots.find((b) => b.id === id)
    if (JSON.stringify(current?.config) !== JSON.stringify(config)) return
    const bot = { id, name: current?.name ?? name }
    if (reading.ok) await applyProgress(bot, reading.snapshot)
    else await failed({ ...bot, platform: config.platform }, reading.failure)
  }

  const rounds = createRounds(async () => {
    const { bots, broken, brokenProgress } = sources()
    const held = await load()
    const registered = new Set(bots.map((b) => b.id))
    for (const [id, old] of [...held]) {
      if (registered.has(id)) continue
      if (broken(id)) await failed({ id, ...old }, { reason: 'registration_invalid' })
      else {
        held.delete(id)
        await save(held)
      }
    }
    for (const id of brokenProgress) {
      if (!held.has(id)) {
        await failed({ id, name: id, platform: null }, { reason: 'registration_invalid' })
      }
    }
    const waiting = [...bots]
    const reader = async () => {
      for (let bot = waiting.shift(); bot !== undefined; bot = waiting.shift()) {
        if (stopped.signal.aborted) return
        try {
          await readOne(bot)
        } catch {
          logger.warn('读 bot 的平台进度时出错，跳过这一轮', { bot: bot.id })
        }
      }
    }
    await Promise.all(Array.from({ length: READ_AT_ONCE }, reader))
    if (!stopped.signal.aborted) deps.afterRound?.()
  })

  /** 现在登记着的，加上登记文件坏了的：手里有一份，或看得出写了 `progress`。 */
  async function shown(): Promise<{ bots: ShownBot[]; unreadable: boolean }> {
    const held = await load()
    const { bots, broken, brokenProgress, unreadable } = sources()
    const statusOf = (
      id: string,
      name: string,
      platform: string | null,
      problem: ProgressProblem | null,
    ): ShownBot => {
      const h = held.get(id)
      return {
        status: {
          id,
          name,
          platform,
          last_success_at: h?.last_success_at ?? null,
          problem,
          failing_since: h?.failing_since ?? null,
        },
        held: h,
      }
    }
    const registered = new Set(bots.map((b) => b.id))
    const invalid = new Set([...[...held.keys()].filter(broken), ...brokenProgress])
    return {
      bots: [
        ...bots.map(({ id, name, config }) =>
          statusOf(id, name, config.platform, held.get(id)?.problem ?? null),
        ),
        ...[...invalid].flatMap((id) => {
          const h = held.get(id)
          return registered.has(id)
            ? []
            : [statusOf(id, h?.name ?? id, h?.platform ?? null, { reason: 'registration_invalid' })]
        }),
      ].sort((a, b) => (a.status.id < b.status.id ? -1 : 1)),
      unreadable,
    }
  }

  return {
    rules: [{ id: 'progress:read', cron: '* * * * *', onFire: rounds.start }],
    readAll: rounds.start,
    applyProgress,
    held: async (id) => (await load()).get(id),
    view: async (o = {}) => {
      const { bots, unreadable } = await shown()
      return progressView(bots, { ...o, linkable: deps.linkable, now: now(), unreadable })
    },
    alerts: async (o) => progressAlerts((await shown()).bots, o),
    async stop() {
      stopped.abort()
      await rounds.stop()
      await writing
    },
  }
}
