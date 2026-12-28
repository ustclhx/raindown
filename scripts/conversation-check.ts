/**
 * 拿真的 bot 量对话（add-conversation 7.4、7.5）：像使用者那样在网页上说话，等 bot 自己来取、来回，再从账本的事件算对错和用时。
 *
 *   RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts entry --project ws/demo-app --entry demo-bot
 *   RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts bot   --project ws/demo-app --to aa
 *   RAINDOWN_HOME=<数据目录> bun scripts/conversation-check.ts relay --project ws/demo-app --to aa --next bb
 *
 * `entry`：20 句给总入口，判答、单派、拆、并、停，另量话派到第二个 bot 手上的用时。
 * `bot`：10 句动手、10 句提问给一个普通的 bot，另量 20 次回话的用时。换平台就换一个 `--to` 再跑一遍。
 * `relay`：两个 bot 在同一个对话里各回一次、转一次，各做一张任务，做的时候补一句，看交得成交不成。
 * `--only a1,s2` 只跑几句；`--wait 15` 一句最多等几分钟。
 *
 * 中枢要在运行，bot 要接好、设了通知。会在这个项目里真的开对话、起任务，话会发给真的 bot、花它的额度。
 * 起的任务有人领走、量完就取消；对话留着给人看。只跑一份，跑的时候不要在同一个项目里说别的话。
 * 退出码：0 达标，1 没达标或跑不下去，2 用法不对。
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
}

/** 总入口处理得对不对；对的返回 null。`own` 是前一句派出去的那张。 */
export function wrongRoute(kind: EntryKind, o: Outcome, own?: string): string | null {
  if (o.how !== 'routed') return `没有去向（${o.how}）`
  const of = (op: ChatDone['op']) => o.done.filter((d) => d.op === op)
  const did = o.done.map((d) => d.op).join('、')
  const sent = of('dispatch').length
  const touched = of('attach').length + of('stop').length
  const right = {
    answer: of('reply').length > 0 && sent + touched === 0,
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
  /** 等到有一条对得上的；到时间没有是 null。 */
  const until = async (match: (e: Seen) => boolean): Promise<Seen | null> => {
    const end = Date.now() + o.waitMs
    for (;;) {
      const hit = events.find(match)
      if (hit === undefined && broken !== null) throw new Error(broken)
      if (hit !== undefined || Date.now() > end) return hit ?? null
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  /** 从 `since` 以后说的那一轮，等它收尾；没人回的写成 `none`。 */
  const ended = async (chat_id: string, since: number) => {
    const sent = await until(
      (e) => e.type === 'chat.sent' && e.payload.chat_id === chat_id && e.seq > since,
    )
    if (sent === null) throw new Error('说的话没有记进账本')
    const end = await until(
      (e) => e.type === 'chat.ended' && e.payload.turn_id === sent.payload.turn_id,
    )
    const out: Outcome = { how: end?.payload.how ?? 'none', done: end?.payload.done ?? [] }
    return { sent, ms: end === null ? null : after(sent, end), out }
  }
  return {
    until,
    close: () => stop.abort(),
    /** 已经取来的里面有没有。 */
    seen: (match: (e: Seen) => boolean) => events.some(match),
    async say(to: string, text: string, chat?: string) {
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
      await web.get(`/ui/chats/${chat_id}`)
      const r = await web.post(`/ui/chats/${chat_id}/cards/${task}/notes`, { _text: text })
      return r.status === 303 ? null : said(r.html)
    },
    /** 量完就取消；已经做完的不用管。 */
    async cancel(task: string) {
      const res = await fetch(`${url}/v1/tasks/${task}/cancel`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: '{}',
      })
      await res.body?.cancel()
    },
  }
}
type Talk = Awaited<ReturnType<typeof talk>>

const tasksOf = (o: Outcome, op: ChatDone['op']) =>
  o.done.flatMap((d) => (d.op === op && d.task !== undefined ? [d.task] : []))
const claimed = (task: string) => (e: Seen) => e.type === 'task.claimed' && e.task_id === task

export interface EntryRun {
  wrong: string[]
  stops: number
  lost: number
  redo: string[]
  hops: number[]
}

const OVER = new Set(['task.submitted', 'task.failed', 'task.cancelled'])

/** 20 句给总入口。两跳：从说完，到派出去的那张被领走。 */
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
      if (r.out.how !== 'routed') run.lost++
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
        if (!stopped.has(task)) {
          const got = await t.until(claimed(task))
          if (got !== null) run.hops.push(after(r.sent, got))
        }
        await t.cancel(task)
      }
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
    for (const task of tasksOf(r.out, 'start')) await t.cancel(task)
  }
  return run
}

/** 各回一次、转一次，各做一张任务，做的时候补一句。返回没做到的。 */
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
    if (end === null) await t.cancel(task)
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
  const pick = <Q extends { id: string }>(all: readonly Q[]) =>
    only === undefined ? all : all.filter((q) => only.includes(q.id))

  const config = await loadHubConfig(home)
  if (!config.ok) return usage(config.error.message)
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const t = await talk(resolveHubUrl(config.data), token, {
    project: v.project,
    waitMs: minutes * 60_000,
  })
  const print = (line: string) => console.log(line)

  if (mode === 'entry' && v.entry) {
    const r = await runEntry(t, v.entry, pick(ENTRY_QUESTIONS), print)
    print(`\n判错 ${r.wrong.length}（最多 2）：${r.wrong.join('、') || '没有'}`)
    print(`误停 ${r.stops}（要 0）；没有去向 ${r.lost}（要 0）`)
    print(`从说完到第二个 bot 领走：${spread(r.hops)}`)
    if (r.redo.length > 0) print(`这几句要重来：--only ${r.redo.join(',')}`)
    return r.wrong.length <= 2 && r.stops === 0 && r.lost === 0 && r.redo.length === 0 ? 0 : 1
  }
  if (mode === 'bot' && v.to) {
    const r = await runBot(t, v.to, pick(BOT_QUESTIONS), print)
    print(
      `\n起错任务 ${r.wrong.length}（最多 2）：${r.wrong.join('、') || '没有'}；没回成 ${r.lost}`,
    )
    print(`从说完到回话：${spread(r.took)}`)
    return r.wrong.length <= 2 && r.lost === 0 ? 0 : 1
  }
  if (mode === 'relay' && v.to && v.next) {
    const bad = await runRelay(t, [v.to, v.next], print)
    return bad.length === 0 ? 0 : 1
  }
  return usage('写明要量哪一种，以及对应的 bot')
}

if (import.meta.main) process.exit(await main())
