import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { z } from 'zod'
import type { LedgerStore } from '../ledger/store.ts'

/**
 * 通知的去重记录（add-bot-connect D16），`state/wake-state.json`。只存四样：叫过的轮次（那条事件的序号），
 * 每一轮已经累计等了多久，每个角色这次从什么时候起有空，工作流的每一轮什么时候轮到（add-flows D3）。
 * 任务内容、次数、结果和编号都不存。
 *
 * 全部同步：核对该叫谁、记下叫过、发出之间不能有等待。写不进去只记日志，内存里的照用。
 */
const wakeStateFile = z.strictObject({
  version: z.literal(1),
  /** 叫过的轮；写入时去掉已经不在等的。 */
  sent: z.array(z.number().int().positive()),
  /** 每一轮在名额有空时累计等了多少毫秒，算到上次占满为止；没有就是 0。写入时去掉已经不在等的。 */
  waited: z.record(z.string().regex(/^[1-9]\d*$/), z.number().int().positive()),
  /** 这次从满变成有空的时间；null 是此刻满着，没有这个角色就是没满过。 */
  open: z.record(z.string(), z.iso.datetime().nullable()),
  /** 工作流里轮到了的几轮，各是什么时候轮到的；一轮都没有就不写这一项。写入时去掉已经不在等的。 */
  turns: z.record(z.string().regex(/^[1-9]\d*$/), z.iso.datetime()).optional(),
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
  /** 从满变成有空。 */
  setOpen(role: string, at: number): void
  /** 占满了：给在等的几轮各加上这次等了多少毫秒，停表。 */
  setFull(role: string, waited: ReadonlyMap<number, number>): void
  /** 这一轮算到上次占满为止累计等了多少毫秒。 */
  waited(seq: number): number
  /** 工作流的这一轮什么时候轮到的（毫秒）；还没轮到是 undefined。 */
  turnAt(seq: number): number | undefined
  /** 这几轮轮到了：从这一刻起算，还没叫过、还没等过。 */
  giveTurn(seqs: readonly number[], at: number): void
  /** 这几轮又不算轮到了；下次轮到再叫。 */
  takeTurn(seqs: readonly number[]): void
  /** 角色已删，不再记它。 */
  forget(role: string): void
  /** 记着名额的角色。 */
  roles(): string[]
}

export function createWakeState(o: {
  /** 状态文件的位置，见 `wakeStatePath`。 */
  path: string
  ledger: Pick<LedgerStore, 'listTasks' | 'taskRound' | 'eventsAfter' | 'chats'>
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

  /** 这条事件是不是某张任务此刻在等的那一轮，或对话里在等的那一轮的编号（add-conversation D14）。 */
  const waiting = (seq: number): boolean => {
    const event = ledger.eventsAfter(seq - 1, {}, 1)[0]
    if (event?.seq !== seq) return false
    return event.task_id === undefined
      ? ledger.chats.turns({ state: 'waiting' }).some((t) => t.wait_seq === seq)
      : ledger.taskRound(event.task_id)?.seq === seq
  }

  const save = () => {
    const tmp = `${path}.${randomUUID()}.tmp`
    try {
      for (const seq of sent) if (!waiting(seq)) sent.delete(seq)
      for (const seq of waited.keys()) if (!waiting(seq)) waited.delete(seq)
      for (const seq of turns.keys()) if (!waiting(seq)) turns.delete(seq)
      const file: z.infer<typeof wakeStateFile> = {
        version: 1,
        sent: [...sent],
        waited: Object.fromEntries(waited),
        open: Object.fromEntries(open),
        ...(turns.size === 0 ? {} : { turns: Object.fromEntries(turns) }),
      }
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(tmp, `${JSON.stringify(file)}\n`, { mode: 0o600 })
      renameSync(tmp, path)
    } catch (err) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // 目录本身就用不了：没有临时文件可清，要报的是上面那个错。
      }
      logger?.warn('通知的去重记录没能写进状态文件，重启后可能多叫一次', {
        code: (err as NodeJS.ErrnoException).code,
      })
    }
  }

  const stored = load()
  const sent = new Set<number>(stored?.sent)
  const waited = new Map<number, number>(
    Object.entries(stored?.waited ?? {}).map(([seq, ms]) => [Number(seq), ms]),
  )
  const open = new Map<string, string | null>(Object.entries(stored?.open ?? {}))
  const turns = new Map<number, string>(
    Object.entries(stored?.turns ?? {}).map(([seq, at]) => [Number(seq), at]),
  )
  if (stored === null) {
    // 刚升级、文件被删或坏了：此刻在等的都当成叫过，不把旧任务全叫一遍。
    for (const task of ledger.listTasks({ open_only: true, limit: -1 })) {
      const round = ledger.taskRound(task.id)
      if (round !== null) sent.add(round.seq)
    }
    for (const t of ledger.chats.turns({ state: 'waiting' })) sent.add(t.wait_seq)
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
      open.set(role, new Date(at).toISOString())
      save()
    },
    setFull(role, more) {
      open.set(role, null)
      for (const [seq, ms] of more) if (ms > 0) waited.set(seq, (waited.get(seq) ?? 0) + ms)
      save()
    },
    waited: (seq) => waited.get(seq) ?? 0,
    turnAt(seq) {
      const at = turns.get(seq)
      return at === undefined ? undefined : Date.parse(at)
    },
    giveTurn(seqs, at) {
      for (const seq of seqs) {
        turns.set(seq, new Date(at).toISOString())
        sent.delete(seq)
        waited.delete(seq)
      }
      save()
    },
    takeTurn(seqs) {
      for (const seq of seqs) {
        turns.delete(seq)
        sent.delete(seq)
        waited.delete(seq)
      }
      save()
    },
    forget(role) {
      if (open.delete(role)) save()
    },
    roles: () => [...open.keys()],
  }
}
