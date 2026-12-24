import {
  type BotArchive,
  type BotArchiveService,
  type BotSyncOutcome,
  KB_NAME_RE,
  type Result,
} from '@raindown/core'
import type { InternalRule } from '../scheduler/index.ts'
import { createRounds } from '../scheduler/rounds.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { botNotFound, hubStopping, safely, safelyRestore } from './errors.ts'

/**
 * bot 存档在中枢里的一层（add-bot-archive D5）：每 15 分钟一轮、所有核对排成一队、停机时收尾。
 * 登记、收集、提交与读取都在 core 的 `BotArchive`。日志只记标识、结果和个数；
 * 出错的原文不进日志，也不进返回（`errors.ts`）。
 */

export interface HubBotArchive extends BotArchiveService {
  /** 登记到调度器 `bots:` 下的规则。 */
  rules: readonly InternalRule[]
  /** 做一件不排队的事；停机开始后不再接，已经开始的由 `stop` 等它做完。 */
  track<T>(run: () => Promise<Result<T>>): Promise<Result<T>>
  /** 不再开始新的核对、登记改动和取出，等已经开始的做完。可重复调用。 */
  stop(): Promise<void>
}

export interface BotArchiveServiceDeps {
  archive: BotArchive
  logger: Pick<HubLogger, 'info' | 'warn'>
  /** 停机时中止正在进行的各种试读，不等它读完。 */
  abortTrials?: () => void
}

interface Round {
  acceptEmpty: boolean
  done: Promise<Result<BotSyncOutcome>>
}

export function createBotArchiveService({
  archive,
  logger,
  abortTrials,
}: BotArchiveServiceDeps): HubBotArchive {
  /** 排着队的和正在做的核对，按 bot；后来的请求共用同一个结果。中间排了登记改动或退回就不再共用。 */
  const rounds = new Map<string, Round>()
  /** 队尾：定时的和本人要求的核对、退回、登记的改动都排这一队，一次只做一个（D5；add-bot-restore D4）。 */
  let tail: Promise<unknown> = Promise.resolve()
  /** 已经开始的取出、清单试读和平台签收试读。 */
  const writes = new Set<Promise<unknown>>()
  /** 定时的一轮；停机的标记也在它那里。 */
  const all = createRounds(each)

  async function round(id: string, acceptEmpty: boolean): Promise<Result<BotSyncOutcome>> {
    // 停机时还没轮到的不再开始。
    if (all.stopping()) return hubStopping()
    const result = await safely('sync', () => archive.sync(id, { acceptEmpty }))
    if (!result.ok) logger.warn('bot 存档没核对成功', { bot: id, reason: result.error.code })
    else if (result.data.commit !== null) {
      const { changed, added, deleted } = result.data
      logger.info('bot 存档存了一版', { bot: id, changed, added, deleted })
    }
    return result
  }

  async function sync(
    id: string,
    o: { acceptEmpty?: boolean } = {},
  ): Promise<Result<BotSyncOutcome>> {
    // 标识来自请求，可能是误贴的正文：不合规的不往下传，也不进日志。
    if (!KB_NAME_RE.test(id)) return botNotFound()
    const acceptEmpty = o.acceptEmpty === true
    const current = rounds.get(id)
    if (current && (!acceptEmpty || current.acceptEmpty)) return current.done
    if (all.stopping()) return hubStopping()
    const done = tail
      .then(async () => {
        // 前一轮不知道本人已确认清空：现在就排上，只有它因此没存时才真的再做，不会落到之后重新登记的那个上。
        const before = await current?.done
        if (before && (before.ok || before.error.code !== 'emptied')) return before
        return round(id, acceptEmpty)
      })
      .finally(() => {
        // 可能已经是后来的一轮了，只清自己那条。
        if (rounds.get(id)?.done === done) rounds.delete(id)
      })
    tail = done
    rounds.set(id, { acceptEmpty, done })
    return done
  }

  async function track<T>(run: () => Promise<Result<T>>): Promise<Result<T>> {
    if (all.stopping()) return hubStopping()
    const done = run()
    writes.add(done)
    try {
      return await done
    } finally {
      writes.delete(done)
    }
  }
  const write = <T>(run: () => Promise<Result<T>>) => track(() => safely('other', run))
  /** 排进核对那一队做；接下了就会做完，`stop` 等它。之后要求的核对另起一轮，不用在它之前开始的结果。 */
  async function queued<T>(id: string, run: () => Promise<Result<T>>) {
    if (all.stopping()) return hubStopping()
    rounds.delete(id)
    // `run` 自己把失败和异常换成对外的说明，不会抛出。
    const done = tail.then(run)
    tail = done
    return done
  }

  /** 登记的改动。 */
  const change = <T>(id: string, run: () => Promise<Result<T>>) =>
    queued(id, () => safely('other', run))

  async function restore(id: string, o: Parameters<BotArchive['restore']>[1]) {
    return queued(id, async () => {
      // 要好几步才做完，停机时还没轮到的不再开始。
      if (all.stopping()) return hubStopping()
      const result = await safelyRestore(
        o.files.map((f) => f.path),
        () => archive.restore(id, o),
      )
      if (!result.ok) logger.warn('bot 的文件没退回成', { bot: id, reason: result.error.code })
      else {
        const { files, saved } = result.data
        logger.info('bot 的文件退回好了', { bot: id, files: files.length, saved })
      }
      return result
    })
  }
  const read = <T>(run: () => Promise<Result<T>>) => safely('other', run)
  /** 标识不合规的当作没有这个 bot，不往下传。 */
  const named = async <T>(id: string, then: () => Promise<Result<T>>): Promise<Result<T>> =>
    KB_NAME_RE.test(id) ? then() : botNotFound()

  async function each(): Promise<void> {
    const listed = await read(() => archive.list())
    if (!listed.ok) {
      logger.warn('bot 存档读不出登记，这一轮没有核对', { reason: listed.error.code })
      return
    }
    const named = listed.data.invalid.filter((b) => KB_NAME_RE.test(b.id))
    for (const { id } of named) {
      logger.warn('bot 存档的登记文件有问题，没有核对', { bot: id })
    }
    const unnamed = listed.data.invalid.length - named.length
    if (unnamed > 0) logger.warn('有登记文件的名字不合规，没有核对', { count: unnamed })
    for (const { bot } of listed.data.bots) {
      if (all.stopping()) return
      // 只看平台进度的没有文件夹可核对。
      if (bot.root !== undefined) await sync(bot.id)
    }
  }

  return {
    list: () => read(() => archive.list()),
    show: (id) => named(id, () => read(() => archive.show(id))),
    add: (input) => change(input.id, () => archive.add(input)),
    edit: (id, edit) => named(id, () => change(id, () => archive.edit(id, edit))),
    remove: (id) => named(id, () => change(id, () => archive.remove(id))),
    restorePlan: (id, commit, o) =>
      named(id, () => safely('restore-plan', () => archive.restorePlan(id, commit, o))),
    restore: (id, o) => named(id, () => restore(id, o)),
    tryLists: (lists) => write(() => archive.tryLists(lists)),
    history: (id, o) => named(id, () => read(() => archive.history(id, o))),
    diff: (id, commit) => named(id, () => read(() => archive.diff(id, commit))),
    export: (id, to, commit) => named(id, () => write(() => archive.export(id, to, commit))),
    alerts: (o) => read(() => archive.alerts(o)),
    sync,
    track,
    syncAll: all.start,
    rules: [{ id: 'bots:sync', cron: '*/15 * * * *', onFire: all.start }],
    async stop() {
      const round = all.stop()
      abortTrials?.()
      await Promise.all([round, tail, ...writes])
    },
  }
}
