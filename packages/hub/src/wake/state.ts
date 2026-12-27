import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { z } from 'zod'
import type { LedgerStore } from '../ledger/store.ts'

/**
 * 通知的去重记录（add-bot-connect D16），`state/wake-state.json`。只存两样：叫过的轮次（那条事件的序号），
 * 每个角色的名额从满变成有空的时间。任务、次数、结果和编号都不存。
 *
 * 全部同步：核对该叫谁、记下叫过、发出之间不能有等待。写不进去只记日志，内存里的照用。
 */
const wakeStateFile = z.strictObject({
  version: z.literal(1),
  /** 叫过的轮；写入时去掉已经不在等的。 */
  sent: z.array(z.number().int().positive()),
  /** 名额从满变成有空的时间；null 是此刻满着，没有这个角色就是没满过。 */
  open: z.record(z.string(), z.iso.datetime().nullable()),
})

export const wakeStatePath = (home: string) => join(raindownPaths(home).state, 'wake-state.json')

export interface WakeState {
  /** 这一轮叫过没有。 */
  called(seq: number): boolean
  /** 发之前记下这几轮叫过了。 */
  mark(seqs: readonly number[]): void
  /** 确定没收到、还要补的，取出来。 */
  unmark(seqs: readonly number[]): void
  /** 名额空出的时间（毫秒）；null 是此刻满着，undefined 是没满过。 */
  openedAt(role: string): number | null | undefined
  setOpen(role: string, at: number | null): void
  /** 记着名额的角色。 */
  roles(): string[]
}

export function createWakeState(o: {
  /** 状态文件的位置，见 `wakeStatePath`。 */
  path: string
  ledger: Pick<LedgerStore, 'listTasks' | 'taskRound' | 'eventsAfter'>
  logger?: { warn(message: string, detail?: unknown): void } | undefined
}): WakeState {
  const { path, ledger, logger } = o

  const load = () => {
    try {
      return wakeStateFile.safeParse(JSON.parse(readFileSync(path, 'utf8'))).data ?? null
    } catch {
      return null
    }
  }

  /** 这条事件是不是某张任务此刻在等的那一轮。 */
  const waiting = (seq: number): boolean => {
    const event = ledger.eventsAfter(seq - 1, {}, 1)[0]
    return (
      event?.seq === seq &&
      event.task_id !== undefined &&
      ledger.taskRound(event.task_id)?.seq === seq
    )
  }

  const save = () => {
    for (const seq of sent) if (!waiting(seq)) sent.delete(seq)
    const tmp = `${path}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(
        tmp,
        `${JSON.stringify({ version: 1, sent: [...sent], open: Object.fromEntries(open) })}\n`,
        { mode: 0o600 },
      )
      renameSync(tmp, path)
    } catch (err) {
      rmSync(tmp, { force: true })
      logger?.warn('通知的去重记录没能写进状态文件，重启后可能多叫一次', {
        code: (err as NodeJS.ErrnoException).code,
      })
    }
  }

  const stored = load()
  const sent = new Set<number>(stored?.sent)
  const open = new Map<string, string | null>(Object.entries(stored?.open ?? {}))
  if (stored === null) {
    // 刚升级、文件被删或坏了：此刻在等的都当成叫过，不把旧任务全叫一遍。
    for (const task of ledger.listTasks({ open_only: true, limit: -1 })) {
      const round = ledger.taskRound(task.id)
      if (round !== null) sent.add(round.seq)
    }
    save()
  }

  return {
    called: (seq) => sent.has(seq),
    mark(seqs) {
      for (const seq of seqs) sent.add(seq)
      save()
    },
    unmark(seqs) {
      for (const seq of seqs) sent.delete(seq)
      save()
    },
    openedAt(role) {
      const at = open.get(role)
      return typeof at === 'string' ? Date.parse(at) : at
    },
    setOpen(role, at) {
      open.set(role, at === null ? null : new Date(at).toISOString())
      save()
    },
    roles: () => [...open.keys()],
  }
}
