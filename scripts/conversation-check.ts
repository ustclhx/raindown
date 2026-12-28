/**
 * 拿真的 bot 量对话（add-conversation 7.4、7.5）：像使用者那样在网页上说话，等 bot 自己来取、来回，再从账本的事件算对错和用时。
 *
 *   RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts entry --project ws/demo-app --entry demo-bot
 *   RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts bot   --project ws/demo-app --to aa
 *   RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts relay --project ws/demo-app --to aa --next bb
 *
 * `entry`：24 句给总入口，判答、单派、拆、并、停、说明转交给谁（名单里不能有管开发的 bot）、先问你，另量话派到第二个 bot 手上的用时。
 * `bot`：10 句动手、10 句提问给一个普通的 bot，另量 20 次回话的用时。换平台就换一个 `--to` 再跑一遍。
 * `relay`：两个不同的 bot 在同一个对话里各回一次，互相转一次，各做一张任务，做的时候补一句，看交得成交不成。
 * `--only a1,s2` 只跑几句；`--wait 15` 一句最多等几分钟。
 *
 * 中枢要在运行，bot 要接好、设了通知。会在这个项目里真的开对话、起任务，话会发给真的 bot、花它的额度。
 * 起的任务量完就取消，中途出错、按 Ctrl-C 也一样；取消不了的列出编号。对话留着给人看。只跑一份，跑的时候不要在
 * 同一个项目里说别的话。
 * 退出码：0 达标，1 没达标、样本不够、跑不下去或有任务没取消成，2 用法不对。
 */
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { loadHubConfig, resolveHubUrl } from '../packages/core/src/daemon/config.ts'
import { raindownPaths } from '../packages/core/src/home.ts'
import type { ChatDone } from '../packages/core/src/ledger/chat-events.ts'
import { type HubBrowser, hubBrowser, said, sayTo } from '../packages/hub/test/hub-browser.ts'
import {
  BOT_QUESTIONS,
  type BotQuestion,
  ENTRY_KINDS,
  ENTRY_QUESTIONS,
  type EntryKind,
  type EntryQuestion,
  RELAY,
} from './conversation-questions.ts'

/** 事件流里的一条；只取这里要用的。 */
export interface Seen {
  seq: number
  ts: string
  type: string
  task_id?: string | null
  // biome-ignore lint/suspicious/noExplicitAny: 载荷按事件类型不同，这里只读几项
  payload: any
}

/** 一轮怎么收尾的。`done` 只有起了任务、总入口处理过的才有。 */
export interface Outcome {
  how: string
  done: readonly ChatDone[]
  /** 直接回话的，回的是第几句。 */
  reply?: number
}

/** 总入口处理得对不对；对的返回 null。`own` 是前一句派出去的那张。 */
export function wrongRoute(kind: EntryKind, o: Outcome, own?: string): string | null {
  // 只要一句回话的，用普通的 reply 收尾也对：使用者看到的一样。
  if (o.how === 'replied')
    return kind === 'answer' || kind === 'hand' ? null : '没用 route，直接回答的'
  if (o.how === 'started') return '没用 route，自己起了任务'
  if (o.how !== 'routed') return `没有去向（${o.how}）`
  const of = (op: ChatDone['op']) => o.done.filter((d) => d.op === op)
  const did = o.done.map((d) => d.op).join('、')
  const sent = of('dispatch').length
  const touched = of('attach').length + of('stop').length
  const right = {
    answer: of('reply').length > 0 && sent + touched === 0,
    hand: of('reply').length > 0 && sent + touched === 0,
    nod: of('ask').length > 0 && sent + touched === 0,
    one: sent === 1 && touched === 0,
    split: sent >= 2 && touched === 0,
    attach:
      of('attach').some((d) => d.task === own) &&
      of('attach').length === 1 &&
      sent === 0 &&
      of('stop').length === 0,
    stop:
      of('stop').some((d) => d.task === own) &&
      of('stop').length === 1 &&
      sent === 0 &&
      of('attach').length === 0,
  }[kind]
  return right ? null : `应该${ENTRY_KINDS[kind]}，做的是 ${did}`
}

/** 停了不该停的：没让它停却停了，或停的不是那一张。 */
export const wrongStop = (kind: EntryKind, o: Outcome, own?: string): boolean =>
  o.done.some((d) => d.op === 'stop' && (kind !== 'stop' || d.task !== own))

/** 中位和最慢，按秒。 */
export function spread(ms: readonly number[]): string {
  if (ms.length === 0) return '没有量到'
  const s = [...ms].sort((a, b) => a - b)
  const mid = ((s[(s.length - 1) >> 1] as number) + (s[s.length >> 1] as number)) / 2
  const sec = (n: number) => `${(n / 1000).toFixed(1)} 秒`
  return `${s.length} 次，中位 ${sec(mid)}，最慢 ${sec(s.at(-1) as number)}`
}

/** 用时要量够几次才算数。 */
export const SAMPLES = 20
/** 够了是 null；不够写还差几次。 */
export const short = (ms: readonly number[]): string | null =>
  ms.length >= SAMPLES ? null : `只量到 ${ms.length} 次，还差 ${SAMPLES - ms.length} 次，不算达标`

const after = (a: Seen, b: Seen) => Date.parse(b.ts) - Date.parse(a.ts)

/** 连着一个正在运行的中枢：在网页上说话，在事件里等结果。 */
export async function talk(url: string, token: string, o: { project: string; waitMs: number }) {
  const web: HubBrowser = await hubBrowser(url, token)
  const auth = { Authorization: `Bearer ${token}` }
  const events: Seen[] = []
  /** 全程只开一条事件流，来一条记一条；断了就说出来，不接着量。 */
  const stop = new AbortController()
  let broken: string | null = null
  const listen = async () => {
    const res = await fetch(`${url}/v1/events`, {
      headers: auth,
      signal: stop.signal,
      timeout: false,
    } as RequestInit)
    if (!res.ok || !res.body) throw new Error(`读不到事件：${res.status}`)
    let text = ''
    for await (const part of res.body.pipeThrough(new TextDecoderStream())) {
      text += part
      const lines = text.split('\n')
      text = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const e = JSON.parse(line.slice(5)) as Seen
        if (typeof e.seq === 'number') events.push(e)
      }
    }
    throw new Error('事件流断了')
  }
  listen().catch((e: unknown) => {
    broken = e instanceof Error ? e.message : String(e)
  })
  /** 按了 Ctrl-C：不再说新的话，正在等的也不等了。 */
  let halted = false
  const going = () => {
    if (halted) throw new Error('中途停下了')
  }
  const wait = async <T>(find: () => T | undefined, ms: number, tick = () => {}) => {
    const end = Date.now() + ms
    for (;;) {
      const hit = find()
      if (hit === undefined && broken !== null) throw new Error(broken)
      if (hit !== undefined || Date.now() > end) return hit ?? null
      tick()
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  /** 等到有一条对得上的；到时间没有是 null。 */
  const until = (match: (e: Seen) => boolean): Promise<Seen | null> =>
    wait(() => events.find(match), o.waitMs, going)

  /** 这次开的对话。起了哪些任务只从这几个对话的事件里认，不看项目里别的任务。 */
  const chats = new Set<string>()
  const ours = (type: string) =>
    events.filter((e) => e.type === type && chats.has(e.payload.chat_id))
  const openTurns = () => {
    const over = new Set(ours('chat.ended').map((e) => e.payload.turn_id))
    return new Map(
      ours('chat.sent')
        .filter((e) => !over.has(e.payload.turn_id))
        .map((e) => [e.payload.turn_id as string, e.payload.chat_id as string]),
    )
  }
  const cancelled = new Set<string>()
  const left = () =>
    ours('chat.ended')
      .flatMap((e) => (e.payload.done ?? []) as ChatDone[])
      .flatMap((d) => ((d.op === 'dispatch' || d.op === 'start') && d.task ? [d.task] : []))
      .filter((task) => !cancelled.has(task))
  /** 取消这次起的、还没取消的；已经结束的不用管。没取消成的留到下一次再试，返回它们的编号。 */
  const clean = async (): Promise<string[]> => {
    for (const task of left()) {
      try {
        const res = await fetch(`${url}/v1/tasks/${task}/cancel`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: '{}',
        })
        const { ok, error } = (await res.json()) as { ok: boolean; error?: { code: string } }
        if (ok || error?.code === 'invalid_transition') cancelled.add(task)
      } catch {}
    }
    return left()
  }
  /** 从 `since` 以后说的那一轮，等它收尾；没人回的写成 `none`。 */
  const ended = async (chat_id: string, since: number) => {
    chats.add(chat_id)
    // 说出去的一定要认下来：停下的时候也等到它进账本，收尾才知道有这一轮。
    const sent = await wait(
      () =>
        events.find(
          (e) => e.type === 'chat.sent' && e.payload.chat_id === chat_id && e.seq > since,
        ),
      10_000,
    )
    if (sent === null) throw new Error('说的话没有记进账本')
    const end = await until(
      (e) => e.type === 'chat.ended' && e.payload.turn_id === sent.payload.turn_id,
    )
    const out: Outcome = {
      how: end?.payload.how ?? 'none',
      done: end?.payload.done ?? [],
      ...(end?.payload.reply === undefined ? {} : { reply: end.payload.reply }),
    }
    return { sent, ms: end === null ? null : after(sent, end), out }
  }
  return {
    until,
    clean,
    halt: () => {
      halted = true
    },
    /**
     * 收尾：还没回的不再等，起的任务都取消，再断开。先停等着的，免得走了以后 bot 又起一张。
     * 返回没取消成的任务和没停下来的对话。
     */
    async finish(): Promise<{ tasks: string[]; chats: string[] }> {
      try {
        for (const [turn, chat] of openTurns()) {
          await web.get(`/ui/chats/${chat}`)
          await web.post(`/ui/chats/${chat}/turns/${turn}/stop`)
        }
        await wait(() => (openTurns().size === 0 ? true : undefined), 10_000)
      } catch {}
      const tasks = await clean()
      stop.abort()
      return { tasks, chats: [...new Set(openTurns().values())] }
    },
    /** 已经取来的里面有没有。 */
    seen: (match: (e: Seen) => boolean) => events.some(match),
    async say(to: string, text: string, chat?: string) {
      going()
      const since = events.at(-1)?.seq ?? 0
      const chat_id = await sayTo(web, {
        workspace: o.project,
        to,
        text,
        ...(chat === undefined ? {} : { chat_id: chat }),
      })
      return { chat_id, ...(await ended(chat_id, since)) }
    },
    /** 把对话里最后那一句（刚回的）转给另一个 bot，并附一句。 */
    async forward(chat_id: string, to: string, text: string) {
      going()
      const since = events.at(-1)?.seq ?? 0
      const { html } = await web.get(`/ui/chats/${chat_id}`)
      const links = [...html.matchAll(/href="([^"]*\/forward\?[^"]*)"/g)].map((m) =>
        (m[1] as string).replaceAll('&amp;', '&'),
      )
      const page = links.at(-1)
      if (page === undefined) throw new Error('对话里没有能转的话')
      await web.get(page)
      const r = await web.post(`/ui/chats/${chat_id}/forward`, {
        _msgs: new URL(page, url).searchParams.getAll('n'),
        _to: to,
        _text: text,
      })
      if (r.status !== 303) throw new Error(`没有转出去：${r.status} ${said(r.html)}`)
      return ended(chat_id, since)
    },
    async note(chat_id: string, task: string, text: string) {
      going()
      await web.get(`/ui/chats/${chat_id}`)
      const r = await web.post(`/ui/chats/${chat_id}/cards/${task}/notes`, { _text: text })
      return r.status === 303 ? null : said(r.html)
    },
  }
}
type Talk = Awaited<ReturnType<typeof talk>>

const tasksOf = (o: Outcome, op: ChatDone['op']) =>
  o.done.flatMap((d) => (d.op === op && d.task !== undefined ? [d.task] : []))
const claimed = (task: string) => (e: Seen) => e.type === 'task.claimed' && e.task_id === task
const givenTo = (task: string, who: string) => (e: Seen) =>
  e.type === 'task.created' && e.task_id === task && e.payload.contract.assignee === who

export interface EntryRun {
  wrong: string[]
  stops: number
  lost: number
  redo: string[]
  hops: number[]
}

const OVER = new Set(['task.submitted', 'task.failed', 'task.cancelled'])

/** 24 句给总入口。两跳：从说完，到派给别的 bot 的那张被领走；它派给自己、去平台上转交的没有第二跳，不算。 */
export async function runEntry(
  t: Talk,
  entry: string,
  questions: readonly EntryQuestion[],
  print: (line: string) => void,
): Promise<EntryRun> {
  const run: EntryRun = { wrong: [], stops: 0, lost: 0, redo: [], hops: [] }
  for (const q of questions) {
    const first = q.before === undefined ? null : await t.say(entry, q.before)
    const own = first === null ? undefined : tasksOf(first.out, 'dispatch')[0]
    let why: string | null
    const turns = first === null ? [] : [first]
    if (first !== null && own === undefined) why = '重来：前一句没有派出去'
    else {
      const r = await t.say(entry, q.text, first?.chat_id)
      turns.push(r)
      why = wrongRoute(q.kind, r.out, own)
      if (why?.startsWith('没有去向')) run.lost++
      if (wrongStop(q.kind, r.out, own)) run.stops++
      // 还没轮到它判断，那张就已经交了：补不进也停不掉，这一句考不了。
      const over = t.seen(
        (e) =>
          OVER.has(e.type) &&
          e.task_id === own &&
          Date.parse(e.ts) < Date.parse(r.sent.ts) + (r.ms ?? 0),
      )
      if (why !== null && over && (q.kind === 'attach' || q.kind === 'stop'))
        why = '重来：它判断之前那张已经交了'
    }
    if (why?.startsWith('重来')) run.redo.push(q.id)
    else if (why !== null) run.wrong.push(q.id)
    print(`${q.id}  ${ENTRY_KINDS[q.kind]}  ${why ?? '对'}`)
    const stopped = new Set(turns.flatMap((r) => tasksOf(r.out, 'stop')))
    for (const r of turns)
      for (const task of tasksOf(r.out, 'dispatch')) {
        if (t.seen(givenTo(task, entry))) continue
        // 停掉的不会再有人领，领过的才算。
        if (stopped.has(task) && !t.seen(claimed(task))) continue
        const got = await t.until(claimed(task))
        if (got !== null) run.hops.push(after(r.sent, got))
      }
    await t.clean()
  }
  return run
}

export interface BotRun {
  wrong: string[]
  lost: number
  took: number[]
}

/** 10 句动手、10 句提问给一个普通的 bot。用时从说完算到它回话或起任务。 */
export async function runBot(
  t: Talk,
  to: string,
  questions: readonly BotQuestion[],
  print: (line: string) => void,
): Promise<BotRun> {
  const run: BotRun = { wrong: [], lost: 0, took: [] }
  for (const q of questions) {
    const r = await t.say(to, q.text)
    const right = r.out.how === (q.kind === 'do' ? 'started' : 'replied')
    if (r.ms !== null) run.took.push(r.ms)
    if (r.out.how !== 'started' && r.out.how !== 'replied') run.lost++
    else if (!right) run.wrong.push(q.id)
    const what = { started: '起了任务', replied: '直接回答' }[r.out.how] ?? `没回成（${r.out.how}）`
    print(`${q.id}  ${q.kind === 'do' ? '动手' : '提问'}  ${what}${right ? '' : '，不对'}`)
    await t.clean()
  }
  return run
}

/** 总入口的题里脚本看不出来的，跑完列给人看。 */
export const ENTRY_BY_EYE =
  '说明转交给谁的两句：到对话里看，说的是交给负责那个项目的开发 agent，不是自己改'

/** 账本里没有、脚本看不出来的，跑完列给人看。 */
export const BY_EYE = [
  '两个 bot 是不是在两种平台上：到各自的页面看',
  '交的时候是不是真的因为有没看过的补话被退回过一次（notes_unread）：账本不记被退回的，到它自己的会话里看',
] as const

/** 各回一次、互相转一次，各做一张任务，做的时候补一句。返回没做到的。 */
export async function runRelay(
  t: Talk,
  bots: readonly [string, string],
  print: (line: string) => void,
): Promise<string[]> {
  const bad: string[] = []
  const check = (what: string, right: boolean) => {
    print(`${what}  ${right ? '做到了' : '没做到'}`)
    if (!right) bad.push(what)
  }
  const [a, b] = bots
  const first = await t.say(a, RELAY.first)
  check(`${a} 回话`, first.out.how === 'replied')
  if (first.out.how !== 'replied') return bad
  const second = await t.forward(first.chat_id, b, RELAY.forward)
  check(`转给 ${b}，${b} 回话`, second.out.how === 'replied')
  if (second.out.how === 'replied') {
    const third = await t.forward(first.chat_id, a, RELAY.back)
    // 它取走的那一轮里，附着的正是对方刚回的那一句。
    const got =
      third.sent.payload.to === a &&
      third.sent.payload.refs.includes(second.out.reply) &&
      t.seen(
        (e) =>
          e.type === 'chat.claimed' &&
          e.payload.role === a &&
          e.payload.turn_id === third.sent.payload.turn_id,
      )
    check(`转回给 ${a}，${a} 收到了 ${b} 的话`, got)
    check(`${a} 看过以后回话`, third.out.how === 'replied')
  } else check(`转回给 ${a}`, false)
  for (const who of bots) {
    const what = `${who} 看过补的话再交`
    const work = await t.say(who, RELAY.work, first.chat_id)
    const task = tasksOf(work.out, 'start')[0]
    if (task === undefined) {
      check(`${who} 起任务`, false)
      continue
    }
    const refused = await t.note(first.chat_id, task, RELAY.note)
    if (refused !== null) {
      print(`${what}  没补上，要重来：${refused}`)
      bad.push(what)
      continue
    }
    const end = await t.until((e) => OVER.has(e.type) && e.task_id === task)
    check(what, end?.type === 'task.submitted' && end.payload.seen_note !== undefined)
  }
  return bad
}

const USAGE = `用法：
  RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts entry --project <项目> --entry <总入口>
  RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts bot   --project <项目> --to <bot>
  RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts relay --project <项目> --to <bot> --next <bot>
可加：--only <题号,题号>  --wait <一句最多等几分钟，缺省 20>`

async function main(): Promise<number> {
  const usage = (why: string) => {
    console.error(`${why}\n${USAGE}`)
    return 2
  }
  const parsed = (() => {
    try {
      const str = { type: 'string' } as const
      return parseArgs({
        allowPositionals: true,
        options: { project: str, entry: str, to: str, next: str, only: str, wait: str },
      })
    } catch {
      return null
    }
  })()
  if (parsed === null) return usage('有不认识的选项')
  const { values: v, positionals } = parsed
  const [mode] = positionals
  const home = process.env.RAINDOWN_HOME
  // 会真的给 bot 发话，所以不替他猜是哪个数据目录。
  if (!home) return usage('先写明 RAINDOWN_HOME 是哪个数据目录')
  const minutes = Number(v.wait ?? 20)
  if (!v.project || !(minutes > 0)) return usage('项目或等待的分钟数不对')
  const only = v.only?.split(',')
  const all = { entry: ENTRY_QUESTIONS, bot: BOT_QUESTIONS, relay: null }[mode ?? '']
  if (all === undefined) return usage('写明要量哪一种：entry、bot 或 relay')
  if (only !== undefined) {
    if (all === null) return usage('relay 没有题号，不能加 --only')
    const wrong = only.filter((id) => !all.some((q) => q.id === id))
    if (wrong.length > 0) return usage(`没有这几道题：${wrong.join('、')}`)
  }
  if (mode === 'entry' ? !v.entry : !v.to || (mode === 'relay' && !v.next))
    return usage('没有写明是哪个 bot')
  if (mode === 'relay' && v.to === v.next) return usage('--to 和 --next 要是两个不同的 bot')
  const pick = <Q extends { id: string }>(from: readonly Q[]) =>
    only === undefined ? from : from.filter((q) => only.includes(q.id))

  const config = await loadHubConfig(home)
  if (!config.ok) return usage(config.error.message)
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const t = await talk(resolveHubUrl(config.data), token, {
    project: v.project,
    waitMs: minutes * 60_000,
  })
  const print = (line: string) => console.log(line)
  const halt = () => {
    print('正在停下，并取消这次起的任务')
    t.halt()
  }
  process.once('SIGINT', halt)
  process.once('SIGTERM', halt)
  let code = 1
  try {
    code = await measure()
  } catch (e) {
    print(`没有跑完：${e instanceof Error ? e.message : String(e)}`)
  }
  const rest = await t.finish()
  process.off('SIGINT', halt)
  process.off('SIGTERM', halt)
  if (rest.tasks.length > 0) print(`这几张任务没取消成，请自己取消：${rest.tasks.join('、')}`)
  if (rest.chats.length > 0)
    print(`这几个对话还在等回话，可能又起任务，请打开点停止等待：${rest.chats.join('、')}`)
  return rest.tasks.length + rest.chats.length > 0 ? 1 : code

  async function measure(): Promise<number> {
    if (mode === 'entry' && v.entry) {
      const r = await runEntry(t, v.entry, pick(ENTRY_QUESTIONS), print)
      print(`\n判错 ${r.wrong.length}（最多 2）：${r.wrong.join('、') || '没有'}`)
      print(`误停 ${r.stops}（要 0）；没有去向 ${r.lost}（要 0）`)
      const few = short(r.hops)
      print(`从说完到第二个 bot 领走：${spread(r.hops)}${few === null ? '' : `（${few}）`}`)
      print(`还要人看：${ENTRY_BY_EYE}`)
      if (r.redo.length > 0) print(`这几句要重来：--only ${r.redo.join(',')}`)
      const right = r.wrong.length <= 2 && r.stops === 0 && r.lost === 0 && r.redo.length === 0
      return right && few === null ? 0 : 1
    }
    if (mode === 'bot') {
      const r = await runBot(t, v.to as string, pick(BOT_QUESTIONS), print)
      print(
        `\n起错任务 ${r.wrong.length}（最多 2）：${r.wrong.join('、') || '没有'}；没回成 ${r.lost}`,
      )
      const few = short(r.took)
      print(`从说完到回话：${spread(r.took)}${few === null ? '' : `（${few}）`}`)
      return r.wrong.length <= 2 && r.lost === 0 && few === null ? 0 : 1
    }
    const bad = await runRelay(t, [v.to as string, v.next as string], print)
    print(`\n还要人看：\n${BY_EYE.map((line) => `- ${line}`).join('\n')}`)
    return bad.length === 0 ? 0 : 1
  }
}

if (import.meta.main) {
  try {
    process.exit(await main())
  } catch (e) {
    // 只写那一句，不把出错的经过和地址一起打出来。
    console.error(e instanceof Error ? e.message : '没有跑起来')
    process.exit(1)
  }
}
