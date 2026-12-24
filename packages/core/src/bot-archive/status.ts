import { join } from 'node:path'
import { raindownPaths } from '../home.ts'
import { readStateFile, writeStateFile } from '../state-file.ts'
import { botStatusFile } from './schema.ts'
import type { BotSyncStatus } from './types.ts'

/** 核对状态 `state/bot-archive.json`（add-bot-archive D6）。整份可丢：丢了或读不懂就当还没核对过，下一轮重建。 */

/** 存着的一项。`restored` 是最近几次退回存下的版本，和其中内容与放回的完全相同的文件：日报不为它们提醒（add-bot-restore D5）。 */
export interface StoredStatus extends BotSyncStatus {
  restored: { commit: string; paths: string[] }[]
}

/** 丢了最多多提醒一次，不用留全。 */
export const RESTORED_KEPT = 20

export const NEVER_SYNCED: StoredStatus = {
  first_attempt_at: null,
  last_attempt_at: null,
  last_success_at: null,
  failure: null,
  consecutive_failures: 0,
  lists: [],
  restored: [],
}

type Statuses = Record<string, StoredStatus>

export class BotStatusStore {
  private readonly path: string
  /** 改写排成一队，两个 bot 同时核对完也不会互相盖掉。 */
  private queue: Promise<void> = Promise.resolve()

  constructor(home: string) {
    this.path = join(raindownPaths(home).state, 'bot-archive.json')
  }

  async all(): Promise<Statuses> {
    return (await readStateFile(this.path, botStatusFile)) ?? {}
  }

  /** 改一项；`change` 返回 null 是删掉这一项。 */
  update(id: string, change: (old: StoredStatus) => StoredStatus | null): Promise<void> {
    const run = async () => {
      const { [id]: old, ...rest } = await this.all()
      const next = change(old ?? NEVER_SYNCED)
      if (next === null && old === undefined) return
      await writeStateFile(this.path, next === null ? rest : { ...rest, [id]: next })
    }
    const done = this.queue.then(run)
    this.queue = done.catch(() => {})
    return done
  }
}
