import {
  answersDigest,
  answersState,
  type BotAnswersConfig,
  type PlatformSignOffProblem,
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
  loadedBot,
  newReading,
  newTrack,
  type Reading,
  signOffFile,
  storedBot,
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
/** 平台的更新时间不一定跟着记录变：读到过末尾、时间没变的，也只跳过这么久。 */
const RECHECK_MS = 10 * 60_000
/** 上次没读成的，当作晚这么久才开始等：不挡别的，等久了也轮得到。 */
const FAILED_WAIT_MS = 10 * 60_000
/** 写着这张任务编号的，当作早这么久就在等：先找，但不会一直排在别的前面。 */
const NAMED_LEAD_MS = 10 * 60_000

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
type Submitted = Pick<SignOffQuestion, 'role' | 'submitted_at'>
/** 归不归这个 bot 读；只认启用之后交的（D7）。 */
const accepts = (bot: EnabledBot, q: Submitted): boolean =>
  bot.roles.includes(q.role) && Date.parse(q.submitted_at) > bot.since
/** 这份结果单能不能在平台上签收；回执给不给题面和每轮读不读，是同一个判断。 */
export const enabledFor = (home: string, q: Submitted): boolean =>
  enabledBots(home).some((bot) => accepts(bot, q))

export interface PlatformSignOffDeps {
  home: string
  delivery: Pick<
    DeliveryService,
    'signOffQuestion' | 'signOffQuestions' | 'signOffEvidence' | 'applyPlatformSignOff'
  >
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
  const content = () => ({
    version: 1 as const,
    bots: Object.fromEntries([...bots].map(([id, bot]) => [id, storedBot(bot)])),
  })
  const load = () => {
    loading ??= readStateFile(deps.statePath, signOffFile)
      .catch(() => null)
      .then((file) => {
        bots = new Map(Object.entries(file?.bots ?? {}).map(([id, bot]) => [id, loadedBot(bot)]))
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

  /** 刚读到过末尾，更新时间也没再变。 */
  const justRead = (track: Track | undefined, updated_at: string) =>
    track?.seen === updated_at &&
    track.tried_at !== null &&
    now() - Date.parse(track.tried_at) < RECHECK_MS

  /** 此刻要读的，按次序：从上次尝试（没试过就从第一次看到）算起，谁等得久谁先；提前和推后都有限，都轮得到。 */
  function turnsOf(pending: readonly Pending[], items: readonly HeldItem[]): Turn[] {
    const turns = pending.flatMap(({ question, reading }): Turn[] => {
      const turn = (item: string, updated_at: string | null, named: boolean): Turn => {
        let track = reading.tracks.find((t) => t.item === item)
        if (track === undefined) {
          track = newTrack(item, iso())
          reading.tracks.push(track)
        }
        const late = track.problem === null ? 0 : FAILED_WAIT_MS
        const lead = named ? NAMED_LEAD_MS : 0
        const since = Date.parse(track.tried_at ?? track.found_at) + late - lead
        return { question, reading, track, updated_at, since }
      }
      // 找到了题就只读那一处，和它还在不在列表、关没关无关。
      if (reading.asked !== null) return [turn(reading.asked.item, null, false)]
      const submitted = Date.parse(question.submitted_at)
      return items
        .filter(
          (item) =>
            recordsReadable(item.id) &&
            Date.parse(item.updated_at) >= submitted - TIME_GRAIN_MS &&
            !justRead(
              reading.tracks.find((t) => t.item === item.id),
              item.updated_at,
            ),
        )
        .map((item) => turn(item.id, item.updated_at, item.task_ids.includes(question.task_id)))
    })
    // 同一毫秒的，还没试过的先读。
    const tried = (t: Turn) => Number(t.track.tried_at !== null)
    return turns.sort((a, b) => a.since - b.since || tried(a) - tried(b))
  }

  /**
   * 从上次读到的地方读到末尾。`end`：读完了；`more`：这一轮的额度用完了，下一轮接着；
   * `ahead`：后面的记录还没到时间；`gone`：登记变了或中枢在停，读到的不要。
   */
  async function readOn(
    bot: EnabledBot,
    t: Turn,
    budget: ReadBudget,
    full: boolean,
  ): Promise<'end' | 'more' | 'ahead' | 'failed' | 'gone'> {
    const { track } = t
    track.tried_at = iso()
    track.seen = null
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
    // 没读到末尾就停下的，只有时间没到这一种。
    if (got.ok) return got.end ? 'end' : 'ahead'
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
      reading.agreed = true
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
    /** 这一轮没读完的结果单和原因；没读成的记在各处的 `track` 上。 */
    const unfinished = new Map<string, PlatformSignOffProblem | null>()
    /** 这一轮真的把记录读到了末尾的。 */
    const finished = new Set<string>()
    let full = true
    for (const t of turns) {
      const { reading, track } = t
      // 同一轮里已经在别的事项找到题了。
      if (reading.asked !== null && reading.asked.item !== track.item) continue
      const key = t.question.submission_id
      if (spent(budget)) {
        unfinished.set(key, unfinished.get(key) ?? 'too_many_pages')
        continue
      }
      const got = await readOn(bot, t, budget, full)
      full = false
      if (got === 'gone') return
      // 在这里找到了题：之前别处没读完的，不用再管。
      if (reading.asked !== null) unfinished.delete(key)
      if (got !== 'end') {
        const why = got === 'ahead' ? 'clock_ahead' : got === 'more' ? 'too_many_pages' : null
        unfinished.set(key, unfinished.get(key) ?? why)
        continue
      }
      finished.add(key)
      if (t.updated_at !== null && now() - Date.parse(t.updated_at) > TIME_GRAIN_MS) {
        track.seen = t.updated_at
      }
      if (reading.asked === null) continue
      if (settle(bot, t) === 'done') delete submissions[key]
    }
    for (const { question, reading } of pending) {
      const { asked } = reading
      const key = question.submission_id
      const listing =
        progress?.problem && progress.problem.reason !== 'registration_invalid'
          ? progress.problem.reason
          : null
      const failing = turns.find(
        (t) =>
          t.reading === reading &&
          t.track.problem !== null &&
          (asked === null || t.track.item === asked.item),
      )
      reading.problem =
        (asked === null ? listing : null) ?? failing?.track.problem ?? unfinished.get(key) ?? null
      if (finished.has(key) && !unfinished.has(key) && reading.problem === null) {
        reading.last_read_at = iso()
      }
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

  /** 到哪一步了；同意了之后按中枢此刻查的结论写。 */
  function stateOf(q: SignOffQuestion, asked: Reading['asked'], agreed: boolean) {
    if (asked === null) return 'looking'
    if (!agreed) return 'asked'
    const evidence = delivery.signOffEvidence(q)
    return evidence === 'pass' ? 'confirming' : evidence
  }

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
      const { asked, agreed, last_read_at, problem } =
        (held?.enabled === bot.enabled ? held.submissions[q.submission_id] : undefined) ??
        newReading()
      return { platform: bot.platform, last_read_at, problem, state: stateOf(q, asked, agreed) }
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
