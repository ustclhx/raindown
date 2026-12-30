import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { z } from 'zod'
import type { LedgerStore } from '../ledger/store.ts'
import { newNotificationId } from './sender.ts'

/**
 * 通知的去重记录（add-bot-connect D16），`state/wake-state.json`。只存五样：叫过的轮次（那条事件的序号），
 * 每一轮已经累计等了多久，每个角色这次从什么时候起有空，工作流里轮到了的几份（add-flows D3），和停下过的运行。普通的任务和对话
 * 不存内容、次数、结果和编号；工作流的只认"轮到"那一份记录，不进前两样。
 *
 * 全部同步：核对该叫谁、记下叫过、发出之间不能有等待。写不进去只记日志，内存里的照用。
 */
/** 键是等人来的那条事件的序号。 */
const seqKey = z.string().regex(/^[1-9]\d*$/)

/** 工作流的一份轮到了一次。收回时整份删掉；再轮到是新的一份，编号和次数都从头来。 */
const flowTurn = z.strictObject({
  /** 什么时候轮到的。 */
  at: z.iso.datetime(),
  /** 轮到时账本写到第几条；之后写下的提醒才是为这一次写的。 */
  from: z.number().int().nonnegative(),
  /** 这一次通知的编号，首发和补发都用它。 */
  id: z.string().min(1),
  /** 真的发过几次。 */
  sent: z.number().int().nonnegative(),
  /** 叫过了：正在发、收到了、说不准收没收到，或者发满了；确定没收到、还要补的不算。 */
  called: z.boolean(),
})
export type FlowTurn = Readonly<z.infer<typeof flowTurn>>

const wakeStateFile = z.strictObject({
  version: z.literal(1),
  /** 叫过的轮；写入时去掉已经不在等的。 */
  sent: z.array(z.number().int().positive()),
  /** 每一轮在名额有空时累计等了多少毫秒，算到上次占满为止；没有就是 0。写入时去掉已经不在等的。 */
  waited: z.record(seqKey, z.number().int().positive()),
  /** 这次从满变成有空的时间；null 是此刻满着，没有这个角色就是没满过。 */
  open: z.record(z.string(), z.iso.datetime().nullable()),
  /** 工作流里轮到了的几份；一份都没有就不写这一项。写入时去掉已经不在等的。 */
  turns: z.record(seqKey, flowTurn).optional(),
  /** 停下过、已经告诉过总入口的运行（add-playbook-flows F7）；没有就不写。写入时去掉已经结束的。 */
  stopped: z.array(z.string()).optional(),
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
  /** 工作流的这一份轮到的记录；还没轮到是 undefined。 */
  turn(seq: number): FlowTurn | undefined
  /** 这几份轮到了：各开一份新记录。 */
  giveTurn(seqs: readonly number[], at: number): void
  /** 这几份又不算轮到了，记录整份作罢。 */
  takeTurn(seqs: readonly number[]): void
  /** 要发这一次了：次数加一，算叫过。记录已经不是这一份的不动。 */
  callTurn(seq: number, id: string): void
  /** 确定没收到、还要补：不算叫过，次数留着。 */
  missTurn(seq: number, id: string): void
  /** 这次运行第一次停下为真，并记下；之后都是假。 */
  firstStop(run_id: string): boolean
  /** 角色已删，不再记它。 */
  forget(role: string): void
  /** 记着名额的角色。 */
  roles(): string[]
}

export function createWakeState(o: {
  /** 状态文件的位置，见 `wakeStatePath`。 */
  path: string
  ledger: Pick<LedgerStore, 'listTasks' | 'taskRound' | 'eventsAfter' | 'chats' | 'seq' | 'flowRun'>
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
      for (const id of stopped) if (ledger.flowRun(id)?.state !== 'running') stopped.delete(id)
      const file: z.infer<typeof wakeStateFile> = {
        version: 1,
        sent: [...sent],
        waited: Object.fromEntries(waited),
        open: Object.fromEntries(open),
        ...(turns.size === 0 ? {} : { turns: Object.fromEntries(turns) }),
        ...(stopped.size === 0 ? {} : { stopped: [...stopped] }),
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
  const stopped = new Set<string>(stored?.stopped)
  const waited = new Map<number, number>(
    Object.entries(stored?.waited ?? {}).map(([seq, ms]) => [Number(seq), ms]),
  )
  const open = new Map<string, string | null>(Object.entries(stored?.open ?? {}))
  const turns = new Map<number, FlowTurn>(
    Object.entries(stored?.turns ?? {}).map(([seq, turn]) => [Number(seq), turn]),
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

  const setTurn = (seq: number, id: string, next: (t: FlowTurn) => Partial<FlowTurn>) => {
    const turn = turns.get(seq)
    if (turn?.id !== id) return
    turns.set(seq, { ...turn, ...next(turn) })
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
    turn: (seq) => turns.get(seq),
    giveTurn(seqs, at) {
      const from = ledger.seq()
      for (const seq of seqs)
        turns.set(seq, {
          at: new Date(at).toISOString(),
          from,
          id: newNotificationId(),
          sent: 0,
          called: false,
        })
      save()
    },
    takeTurn(seqs) {
      for (const seq of seqs) turns.delete(seq)
      save()
    },
    callTurn: (seq, id) => setTurn(seq, id, (t) => ({ sent: t.sent + 1, called: true })),
    missTurn: (seq, id) => setTurn(seq, id, () => ({ called: false })),
    firstStop(run_id) {
      if (stopped.has(run_id)) return false
      stopped.add(run_id)
      save()
      return true
    },
    forget(role) {
      if (open.delete(role)) save()
    },
    roles: () => [...open.keys()],
  }
}
