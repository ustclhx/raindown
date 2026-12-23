import {
  type BotArchive,
  type BotArchiveService,
  type BotSyncOutcome,
  fail,
  type Result,
} from '@raindown/core'
import type { InternalRule } from '../scheduler/index.ts'
import type { HubLogger } from '../server/maintenance.ts'

/**
 * bot 存档在中枢里的一层（add-bot-archive D5）：每 15 分钟一轮、同一个 bot 不重叠、停机时收尾。
 * 登记、收集、提交与读取都在 core 的 `BotArchive`。日志只记标识、结果和个数，不记出错的原文。
 */

export interface HubBotArchive extends BotArchiveService {
  /** 登记到调度器 `bots:` 下的规则。 */
  rules: readonly InternalRule[]
  /** 不再开始新的核对，等正在做的那一轮结束。可重复调用。 */
  stop(): Promise<void>
}

export interface BotArchiveServiceDeps {
  archive: BotArchive
  logger: Pick<HubLogger, 'info' | 'warn'>
}

interface Round {
  acceptEmpty: boolean
  done: Promise<Result<BotSyncOutcome>>
}

export function createBotArchiveService({ archive, logger }: BotArchiveServiceDeps): HubBotArchive {
  const rounds = new Map<string, Round>()
  let all: Promise<void> | undefined
  let stopping = false

  const stopped = () => fail('retryable', 'hub_busy', '中枢正在停止，这次没有核对，请稍后再试')

  async function round(id: string, acceptEmpty: boolean): Promise<Result<BotSyncOutcome>> {
    let result: Result<BotSyncOutcome>
    try {
      result = await archive.sync(id, { acceptEmpty })
    } catch {
      // 出错原文可能带着 bot 文件的内容，不写进日志和返回。
      result = fail('failure', 'internal_error', '核对时中枢内部出错，这次没有存')
    }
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
    const acceptEmpty = o.acceptEmpty === true
    const current = rounds.get(id)
    if (current) {
      const result = await current.done
      // 正在做的那一轮不知道本人已确认清空：只有它因此没存时，才带着确认再来一次。
      if (!acceptEmpty || current.acceptEmpty || result.ok || result.error.code !== 'emptied') {
        return result
      }
      return sync(id, o)
    }
    if (stopping) return stopped()
    const done = round(id, acceptEmpty).finally(() => rounds.delete(id))
    rounds.set(id, { acceptEmpty, done })
    return done
  }

  async function each(): Promise<void> {
    try {
      const listed = await archive.list()
      if (!listed.ok) {
        logger.warn('bot 存档读不出登记，这一轮没有核对', { reason: listed.error.code })
        return
      }
      for (const { id } of listed.data.invalid) {
        logger.warn('bot 存档的登记文件有问题，没有核对', { bot: id })
      }
      for (const { bot } of listed.data.bots) {
        if (stopping) return
        await sync(bot.id)
      }
    } catch {
      logger.warn('bot 存档读不出登记，这一轮没有核对', { reason: 'internal_error' })
    }
  }

  /** 上一轮还没做完时不另起一轮。 */
  function syncAll(): Promise<void> {
    if (stopping) return Promise.resolve()
    all ??= each().finally(() => {
      all = undefined
    })
    return all
  }

  return {
    list: () => archive.list(),
    show: (id) => archive.show(id),
    add: (input) => archive.add(input),
    edit: (id, edit) => archive.edit(id, edit),
    remove: (id) => archive.remove(id),
    history: (id, o) => archive.history(id, o),
    diff: (id, commit) => archive.diff(id, commit),
    export: (id, to, commit) => archive.export(id, to, commit),
    alerts: (o) => archive.alerts(o),
    sync,
    syncAll,
    rules: [{ id: 'bots:sync', cron: '*/15 * * * *', onFire: syncAll }],
    async stop() {
      stopping = true
      await Promise.all([all, ...[...rounds.values()].map((r) => r.done)])
    },
  }
}
