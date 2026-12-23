import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { raindownPaths } from '../home.ts'
import { botStatusFile } from './schema.ts'
import type { BotSyncStatus } from './types.ts'

/** 核对状态 `state/bot-archive.json`（add-bot-archive D6）。整份可丢：丢了或读不懂就当还没核对过，下一轮重建。 */

export const NEVER_SYNCED: BotSyncStatus = {
  first_attempt_at: null,
  last_attempt_at: null,
  last_success_at: null,
  failure: null,
  consecutive_failures: 0,
}

type Statuses = Record<string, BotSyncStatus>

export class BotStatusStore {
  private readonly path: string
  /** 改写排成一队，两个 bot 同时核对完也不会互相盖掉。 */
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly home: string) {
    this.path = join(raindownPaths(home).state, 'bot-archive.json')
  }

  async all(): Promise<Statuses> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw err
    }
    try {
      const parsed = botStatusFile.safeParse(JSON.parse(text))
      return parsed.success ? parsed.data : {}
    } catch {
      return {}
    }
  }

  /** 改一项；`change` 返回 null 是删掉这一项。 */
  update(id: string, change: (old: BotSyncStatus) => BotSyncStatus | null): Promise<void> {
    const run = async () => {
      const { [id]: old, ...rest } = await this.all()
      const next = change(old ?? NEVER_SYNCED)
      if (next === null && old === undefined) return
      await mkdir(raindownPaths(this.home).state, { recursive: true })
      const tmp = `${this.path}.${randomUUID()}.tmp`
      try {
        await writeFile(tmp, `${JSON.stringify(next === null ? rest : { ...rest, [id]: next })}\n`)
        await rename(tmp, this.path)
      } finally {
        await rm(tmp, { force: true })
      }
    }
    const done = this.queue.then(run)
    this.queue = done.catch(() => {})
    return done
  }
}
