import {
  answersDigest,
  answersState,
  type BotAnswersConfig,
  type PlatformSignOffStatus,
  type ReadBudget,
  type ReadRecords,
  readBots,
  readStateFile,
  recordsBudget,
  recordsReadable,
  type SignOffQuestion,
  writeStateFile,
} from '@raindown/core'
import type { HeldBot, HeldItem } from '../bot-progress/held.ts'
import type { DeliveryService } from '../delivery/service.ts'
import { createRounds } from '../scheduler/rounds.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { readForward } from './records.ts'
import {
  type BotReadings,
  newReading,
  newTrack,
  type Reading,
  signOffFile,
  type Track,
  takeRecord,
} from './state.ts'

/**
 * 从平台读本人的签收（add-platform-signoff D5）：每轮平台进度读完之后，给启用了的 bot 找签收题、盯着等答复，
 * 读到了就交给交付服务写账本。读不成只影响这一处，写在任务页上；日志只记标识和原因码。
 */

/** 同时最多读几个 bot。 */
const READ_AT_ONCE = 3
/** 平台的更新时间可能只写到分：差在这以内的，当作还可能有没看到的变化。 */
const TIME_GRAIN_MS = 60_000

/** 一个启用了的 bot。 */
interface EnabledBot {
  id: string
  platform: string
  roles: readonly string[]
  answers: BotAnswersConfig
  /** 哪一份登记、哪一次确认的。 */
  enabled: string
  since: number
}

/** 现读登记：本人确认过、之后没改过的。登记目录读不了时一个也没有。 */
function enabledBots(home: string): EnabledBot[] {
  const all = readBots(home)
  if (!all.ok) return []
  return all.data.bots.flatMap((bot) => {
    const { progress } = bot
    const confirmed = progress?.answers?.confirmed
    if (!progress?.answers || !confirmed || answersState(bot, all.data.bots) !== 'on') return []
    return [
      {
        id: bot.id,
        platform: progress.platform,
        roles: bot.roles,
        answers: progress.answers,
        enabled: `${answersDigest(bot)} ${confirmed.at}`,
        since: Date.parse(confirmed.at),
      },
    ]
  })
}
/** 归不归这个 bot 读；只认启用之后交的（D7）。 */
const accepts = (bot: EnabledBot, q: SignOffQuestion): boolean =>
  bot.roles.includes(q.role) && Date.parse(q.submitted_at) > bot.since
/** 这个角色交的结果单，此刻能不能在平台上签收。 */
export const enabledForRole = (home: string, role: string): boolean =>
  enabledBots(home).some((bot) => bot.roles.includes(role))

export interface PlatformSignOffDeps {
  home: string
  delivery: Pick<DeliveryService, 'signOffQuestion' | 'signOffQuestions' | 'applyPlatformSignOff'>
  /** 中枢手里某个 bot 的平台进度。 */
  held: (id: string) => Promise<HeldBot | undefined>
  read: ReadRecords
  statePath: string
  now: () => number
  logger: Pick<HubLogger, 'info' | 'warn'>
}

export interface HubPlatformSignOff {
  /** 读一轮；上一轮还没做完时等它。 */
  readAll(): Promise<void>
  /** 这张任务在平台上到哪一步了；没启用、还没轮到、不在等签收的为 null。 */
  status(taskId: string): PlatformSignOffStatus | null
  /** 中止在途的命令，等它们结束。可重复调用。 */
  stop(): Promise<void>
}

/** 一张待签收的结果单，和它读到了哪里。 */
interface Pending {
  question: SignOffQuestion
  reading: Reading
}
/** 要读的一处；`since` 是从什么时候等到现在。 */
interface Turn extends Pending {
  track: Track
  updated_at: string | null
  since: number
}

export function createPlatformSignOffService(deps: PlatformSignOffDeps): HubPlatformSignOff {
  const { home, delivery, now, logger } = deps
  const iso = () => new Date(now()).toISOString()
  const stopped = new AbortController()
  let bots = new Map<string, BotReadings>()
  let loading: Promise<void> | undefined
  /** 状态文件里现在是什么；没有变化就不写。 */
  let saved = ''
  const content = () => ({ version: 1 as const, bots: Object.fromEntries(bots) })
  const load = () => {
    loading ??= readStateFile(deps.statePath, signOffFile)
      .catch(() => null)
      .then((file) => {
        bots = new Map(Object.entries(file?.bots ?? {}))
        saved = JSON.stringify(content())
      })
    return loading
  }
  let writing: Promise<void> = Promise.resolve()
  const save = () => {
    writing = writing.then(async () => {
      const file = content()
      const text = JSON.stringify(file)
      if (text === saved) return
      try {
        await writeStateFile(deps.statePath, file)
        saved = text
      } catch {
        logger.warn('平台签收读到哪里没能写进状态文件，这次只留在内存里')
      }
    })
    return writing
  }

  /** 登记还是读之前的那一份；改了、移除了就立刻停。 */
  const unchanged = (bot: EnabledBot) =>
    !stopped.signal.aborted &&
    enabledBots(home).some((b) => b.id === bot.id && b.enabled === bot.enabled)

  /** 此刻要读的，按次序：失败过的在最后，写着这张任务编号的先找，其余谁等得久谁先。 */
  function turnsOf(pending: readonly Pending[], items: readonly HeldItem[]): Turn[] {
    const turns = pending.flatMap(({ question, reading }): Turn[] => {
      const turn = (item: string, updated_at: string | null, since: number): Turn => {
        let track = reading.tracks.find((t) => t.item === item)
        if (track === undefined) {
          track = newTrack(item)
          reading.tracks.push(track)
        }
        const tried = track.tried_at === null ? since : Date.parse(track.tried_at)
        return { question, reading, track, updated_at, since: tried }
      }
      // 找到了题就只读那一处，和它还在不在列表、关没关无关。
      if (reading.asked !== null) return [turn(reading.asked.item, null, 0)]
      const submitted = Date.parse(question.submitted_at)
      return items
        .filter(
          (item) =>
            recordsReadable(item.id) &&
            Date.parse(item.updated_at) >= submitted - TIME_GRAIN_MS &&
            reading.tracks.find((t) => t.item === item.id)?.seen !== item.updated_at,
        )
        .map((item) =>
          turn(
            item.id,
            item.updated_at,
            item.task_ids.includes(question.task_id) ? 0 : Date.parse(item.updated_at),
          ),
        )
    })
    const failed = (t: Turn) => Number(t.track.problem !== null)
    return turns.sort((a, b) => failed(a) - failed(b) || a.since - b.since)
  }

  /**
   * 从上次读到的地方读到末尾。`end`：读完了；`more`：这一轮的额度用完了，或后面的记录还没到时间，下一轮接着；
   * `gone`：登记变了或中枢在停，读到的不要。
   */
  async function readOn(
    bot: EnabledBot,
    t: Turn,
    budget: ReadBudget,
    full: boolean,
  ): Promise<'end' | 'more' | 'failed' | 'gone'> {
    const { track } = t
    track.tried_at = iso()
    const before = track.problem
    let pages = 0
    let gone = false
    const got = await readForward({
      read: deps.read,
      config: bot.answers,
      item: track.item,
      after: track.after,
      budget,
      take(records) {
        gone = !unchanged(bot)
        if (gone) return false
        pages++
        track.problem = null
        for (const record of records) {
          // 平台的钟比这里快：现在收下会当成"以后的"而不采用，留到下一轮。
          if (Date.parse(record.at) > now()) return false
          takeRecord(t.reading, t.question, track.item, record, now())
          track.after = record.id
        }
        return true
      },
    })
    if (gone || !unchanged(bot)) return 'gone'
    if (got.ok) return got.end ? 'end' : 'more'
    // 额度是前面的用掉的，不算它失败；一开始就轮到它、一页还没读到就不够，才是它自己的事。
    if (spent(budget) && !(full && pages === 0)) return 'more'
    if (before !== got.reason) {
      logger.warn('平台上的签收没读成', { bot: bot.id, reason: got.reason })
    }
    track.problem = got.reason
    return 'failed'
  }

  /** 读到末尾、本人答过了：写账本。有了结论的不再读。 */
  function settle(bot: EnabledBot, { question, reading }: Pending): 'done' | 'waiting' {
    const { asked } = reading
    if (asked?.answer == null) return 'waiting'
    const { id, at, decision } = asked.answer
    const r = delivery.applyPlatformSignOff(question, decision, {
      bot: bot.id,
      platform: bot.platform,
      item: asked.item,
      ask: asked.id,
      answer: id,
      asked_at: asked.at,
      answered_at: at,
    })
    if (!r.ok) {
      logger.warn('平台上的签收没能写进账本，下一轮再试', { bot: bot.id, code: r.error.code })
      return 'waiting'
    }
    if (r.data === 'waiting_evidence' || r.data === 'evidence_failed') {
      reading.state = r.data
      return 'waiting'
    }
    if (r.data === 'applied') {
      logger.info('按本人在平台上的答复处理了结果单', { bot: bot.id, task: question.task_id })
    }
    return 'done'
  }

  async function readBot(bot: EnabledBot, questions: readonly SignOffQuestion[]): Promise<void> {
    const old = bots.get(bot.id)
    const kept = old?.enabled === bot.enabled ? old.submissions : {}
    const pending = questions.map((question) => ({
      question,
      reading: kept[question.submission_id] ?? newReading(),
    }))
    const submissions = Object.fromEntries(
      pending.map((p) => [p.question.submission_id, p.reading]),
    )
    bots.set(bot.id, { enabled: bot.enabled, submissions })
    const progress = await deps.held(bot.id)
    const budget = recordsBudget(stopped.signal)
    const turns = turnsOf(pending, progress?.items ?? [])
    /** 这一轮没读完的结果单。 */
    const unfinished = new Set<string>()
    let full = true
    for (const t of turns) {
      const { reading, track } = t
      // 同一轮里已经在别的事项找到题了。
      if (reading.asked !== null && reading.asked.item !== track.item) continue
      const key = t.question.submission_id
      if (spent(budget)) {
        unfinished.add(key)
        continue
      }
      const got = await readOn(bot, t, budget, full)
      full = false
      if (got === 'gone') return
      if (got !== 'end') {
        unfinished.add(key)
        continue
      }
      if (t.updated_at !== null && now() - Date.parse(t.updated_at) > TIME_GRAIN_MS) {
        track.seen = t.updated_at
      }
      if (reading.asked === null) continue
      // 找到题之前别处没读完的，不用再管。
      unfinished.delete(key)
      if (settle(bot, t) === 'done') delete submissions[key]
    }
    for (const { question, reading } of pending) {
      const { asked } = reading
      const listing =
        progress?.problem && progress.problem.reason !== 'registration_invalid'
          ? progress.problem.reason
          : null
      const failing = turns.find((t) => t.reading === reading && t.track.problem !== null)
      reading.problem = (asked === null ? listing : null) ?? failing?.track.problem ?? null
      const read = !unfinished.has(question.submission_id) && reading.problem === null
      // 还在找的时候，事项列表也要真的读到过。
      if (read && (asked !== null || progress?.last_success_at)) reading.last_read_at = iso()
    }
  }

  const rounds = createRounds(async () => {
    const enabled = enabledBots(home)
    await load()
    for (const id of [...bots.keys()]) {
      if (!enabled.some((b) => b.id === id)) bots.delete(id)
    }
    const questions = enabled.length === 0 ? [] : delivery.signOffQuestions()
    const waiting = enabled.flatMap((bot) => {
      const mine = questions.filter((q) => accepts(bot, q))
      if (mine.length > 0) return [{ bot, mine }]
      bots.delete(bot.id)
      return []
    })
    const reader = async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
        if (stopped.signal.aborted) return
        try {
          await readBot(next.bot, next.mine)
        } catch {
          logger.warn('读平台上的签收时出错，跳过这一轮', { bot: next.bot.id })
        }
        if (!stopped.signal.aborted) await save()
      }
    }
    await Promise.all(Array.from({ length: READ_AT_ONCE }, reader))
    await save()
  })

  return {
    readAll: rounds.start,
    status(taskId) {
      const enabled = enabledBots(home)
      if (enabled.length === 0) return null
      const q = delivery.signOffQuestion(taskId)
      if (typeof q === 'string') return null
      const bot = enabled.find((b) => accepts(b, q))
      if (bot === undefined) return null
      const held = bots.get(bot.id)
      const { state, last_read_at, problem } =
        (held?.enabled === bot.enabled ? held.submissions[q.submission_id] : undefined) ??
        newReading()
      return { platform: bot.platform, last_read_at, problem, state }
    },
    async stop() {
      stopped.abort()
      await rounds.stop()
      await writing
    },
  }
}

const spent = (b: ReadBudget): boolean =>
  b.commands <= 0 || b.bytes <= 0 || Date.now() >= b.deadline
