import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { raindownPaths } from '../packages/core/src/home.ts'
import { type Bot, type ChatHub, chatHub, WS } from '../packages/hub/test/chat-hub-rig.ts'
import { LOGIN_FAILED, sayTo, setEntryOn } from '../packages/hub/test/hub-browser.ts'
import { cleanRoots } from '../packages/hub/test/roles-fixtures.ts'
import type { Json } from '../packages/hub/test/wake-hub-fixtures.ts'
import {
  runBot,
  runEntry,
  runRelay,
  short,
  spread,
  talk,
  wrongRoute,
  wrongStop,
} from './conversation-check.ts'
import { BOT_QUESTIONS, ENTRY_QUESTIONS, RELAY } from './conversation-questions.ts'

/**
 * 拿真 bot 量对话的脚本自己对不对（add-conversation 7.4、7.5），用不开模型的 bot 走一遍；
 * 以及不用真 bot 就量得准的 7.6：补话、提问、同意、交结果各 20 次，总入口一次通知也没有。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const open: (() => unknown)[] = []
let c: ChatHub
beforeAll(async () => {
  c = await chatHub(roots)
  await setEntryOn(c.web, WS, 'demo-bot')
})
afterAll(async () => {
  for (const close of open) await close()
  await c?.stop()
  cleanRoots(roots)
})

test('题目：总入口答 5、单派 5、拆 4、并 3、停 3、转交 2、先问 2；普通 bot 动手 10、提问 10；题号不重', () => {
  const count = (all: readonly { kind: string }[]) => {
    const n: Record<string, number> = {}
    for (const q of all) n[q.kind] = (n[q.kind] ?? 0) + 1
    return n
  }
  expect(count(ENTRY_QUESTIONS)).toEqual({
    answer: 5,
    one: 5,
    split: 4,
    attach: 3,
    stop: 3,
    hand: 2,
    nod: 2,
  })
  expect(count(BOT_QUESTIONS)).toEqual({ do: 10, ask: 10 })
  const ids = [...ENTRY_QUESTIONS, ...BOT_QUESTIONS].map((q) => q.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const q of ENTRY_QUESTIONS)
    if (q.kind === 'attach' || q.kind === 'stop') expect(q.before).toBeDefined()
    else if (q.kind === 'hand') expect(q.text).toContain('先别真的动手，只说明会交给谁')
})

test('判对错：补错、停错、多派、没去向都认得出来', () => {
  const o = (...done: Json[]) => ({ how: 'routed', done })
  const reply = { op: 'reply', msgs: [1], reply: 2 }
  const on = (op: string, task: string) => ({ op, msgs: [1], task })
  expect(wrongRoute('answer', o(reply))).toBeNull()
  expect(wrongRoute('answer', o(reply, on('dispatch', 't-1')))).toContain('dispatch')
  expect(wrongRoute('one', o(on('dispatch', 't-1'), on('dispatch', 't-2')))).not.toBeNull()
  expect(wrongRoute('split', o(on('dispatch', 't-1'), on('dispatch', 't-2')))).toBeNull()
  expect(wrongRoute('attach', o(on('attach', 't-1')), 't-1')).toBeNull()
  expect(wrongRoute('attach', o(on('attach', 't-2')), 't-1')).not.toBeNull()
  expect(wrongRoute('stop', o(on('stop', 't-1')), 't-1')).toBeNull()
  expect(wrongRoute('one', { how: 'none', done: [] })).toContain('没有去向')
  // 只是答一句的，普通的 reply 和 route 里只有 reply 都对：使用者看到的一样。
  const replied = { how: 'replied', done: [] }
  for (const kind of ['answer', 'hand'] as const) expect(wrongRoute(kind, replied)).toBeNull()
  // 要动手的直接答出成品算错；给谁都行，给它自己也对。
  for (const kind of ['one', 'split', 'attach', 'stop', 'nod'] as const)
    expect(wrongRoute(kind, replied, 't-1')).not.toBeNull()
  expect(wrongRoute('one', o(reply))).not.toBeNull()
  // 题里让它先别动手、只说明给谁：该回话，起了任务算错。
  expect(wrongRoute('hand', o(reply))).toBeNull()
  // 要点头的用 ask 问：用 reply 问的，他答应以后任务要求里只剩一句“可以”。
  expect(wrongRoute('nod', o({ op: 'ask', msgs: [1], reply: 2 }))).toBeNull()
  expect(wrongRoute('nod', o(reply))).toContain('应该先问你')
  expect(wrongRoute('nod', o(on('dispatch', 't-1')))).not.toBeNull()
  // 总入口不用 start 起任务：哪一类都算错。
  const started = { how: 'started', done: [on('start', 't-1')] } as never
  for (const kind of ['answer', 'one', 'split', 'attach', 'stop', 'hand', 'nod'] as const)
    expect(wrongRoute(kind, started, 't-1')).toContain('没用 route')
  expect(wrongRoute('hand', o(on('dispatch', 't-1')))).toContain('应该说明转交给谁')
  expect(wrongStop('stop', o(on('stop', 't-1')), 't-1')).toBe(false)
  expect(wrongStop('stop', o(on('stop', 't-2')), 't-1')).toBe(true)
  expect(wrongStop('one', o(on('stop', 't-1')))).toBe(true)
  expect(short([])).toContain('还差 20 次')
  expect(short(Array(17).fill(1))).toContain('还差 3 次')
  expect(short(Array(20).fill(1))).toBeNull()
  expect(spread([3000, 1000, 2000, 8000])).toBe('4 次，中位 2.5 秒，最慢 8.0 秒')
})

/** 不开模型的 bot：来领就照题目写的回，直到停下。 */
function robot(who: Bot, answer: (d: Json) => object | null) {
  let on = true
  const loop = (async () => {
    while (on) {
      const d = await c.next(who)
      const body = d.kind === 'none' ? null : answer(d)
      if (body !== null) await c.report(who, d, body)
      await new Promise((r) => setTimeout(r, 100))
    }
  })()
  return async () => {
    on = false
    await loop
  }
}
const last = (d: Json): [number, string] => d.owner.at(-1)
const talkTo = async () => {
  const t = await talk(c.h.hub.url, c.h.userToken, { project: WS, waitMs: 20_000 })
  open.push(t.finish)
  return t
}
const lines: string[] = []
const print = (line: string) => void lines.push(line)

test('给总入口的几句：答、拆、停各走一遍，第二个 bot 领走的用时也量得到', async () => {
  let sent = ''
  const stops = [
    robot('demo-bot', (d) => {
      const [n, text] = last(d)
      const dispatch = (to: string) => ({ op: 'dispatch', msgs: [n], to, title: '写一段' })
      const actions = /停掉/.test(text)
        ? [{ op: 'stop', msgs: [n], task: sent }]
        : /800 字/.test(text)
          ? [dispatch('aa')]
          : /分头做/.test(text)
            ? [dispatch('aa'), dispatch('bb')]
            : [{ op: 'reply', msgs: [n], text: '能派给两个人' }]
      return { status: 'route', summary: '看过了', actions }
    }),
    robot('aa', () => null),
    robot('bb', () => null),
  ]
  // 停的那一句要写任务编号：它从自己那一包里看得到，这里直接从账本取。
  const watch = setInterval(async () => {
    sent = (await c.created()).at(-1) ?? ''
  }, 100)
  try {
    const pick = ENTRY_QUESTIONS.filter((q) => ['a1', 's1', 't1'].includes(q.id))
    const r = await runEntry(await talkTo(), 'demo-bot', pick, print)
    const { hops, ...judged } = r
    expect(judged).toEqual({ wrong: [], stops: 0, lost: 0, redo: [] })
    // 停掉的那张领没领过都行，领过的也算一次。
    expect(hops.length).toBeGreaterThanOrEqual(2)
  } finally {
    clearInterval(watch)
    await Promise.all(stops.map((stop) => stop()))
  }
})

test('普通 bot：该起任务的起了、该回答的回答了；互相转一次、补一句再交', async () => {
  const seen = new Map<string, string | undefined>()
  const act = (who: Bot) => {
    const queue: Json[] = []
    let on = true
    const loop = (async () => {
      while (on) {
        const d = queue.shift() ?? (await c.next(who))
        if (d.kind === 'chat') {
          const [, text] = last(d)
          const work = /写|整理|想 20/.test(text) && !/一两句/.test(text)
          const r = await c.report(
            who,
            d,
            work ? { status: 'start', summary: '写一段' } : { status: 'reply', summary: '就这样' },
          )
          const started = r.body.data
          if (started?.claim_id !== undefined && text === RELAY.work)
            queue.push({ kind: 'mine', id: started.task_id, claim_id: started.claim_id })
        } else if (d.kind === 'mine') {
          // 等使用者补过话再交：第一次被挡回来，照返回的编号带上再交。
          const noted = async () =>
            (await c.h.events()).some((e) => e.type === 'task.noted' && e.task_id === d.id)
          while (on && !(await noted())) await new Promise((r) => setTimeout(r, 100))
          const ready = { status: 'ready', summary: '写好了', fields: { output: '见正文' } }
          const no = await c.report(who, d, ready)
          expect(no.body.error.code).toBe('notes_unread')
          const seen_note = no.body.error.details.seen_note
          seen.set(who, seen_note)
          c.ok(await c.report(who, d, { ...ready, seen_note }))
        }
        await new Promise((r) => setTimeout(r, 100))
      }
    })()
    return async () => {
      on = false
      await loop
    }
  }
  const stops = [act('aa'), act('bb')]
  try {
    const pick = BOT_QUESTIONS.filter((q) => ['d1', 'q1'].includes(q.id))
    const r = await runBot(await talkTo(), 'aa', pick, print)
    expect({ ...r, took: r.took.length }).toEqual({ wrong: [], lost: 0, took: 2 })
    expect(await runRelay(await talkTo(), ['aa', 'bb'], print)).toEqual([])
    expect(lines).toContain('转回给 aa，aa 收到了 bb 的话  做到了')
    expect([...seen.values()].every((n) => n !== undefined)).toBe(true)
  } finally {
    await Promise.all(stops.map((stop) => stop()))
  }
})

/** 照人那样在终端里跑：退出码、两个输出都看。 */
function script(home: string, args: string[], preload?: string) {
  const p = Bun.spawn(
    [
      process.execPath,
      ...(preload === undefined ? [] : ['--preload', preload]),
      join(import.meta.dir, 'conversation-check.ts'),
      ...args,
    ],
    { env: { ...process.env, RAINDOWN_HOME: home }, stdout: 'pipe', stderr: 'pipe' },
  )
  const done = Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]).then(([code, out, err]) => ({ code, out, err }))
  return { done, stop: () => p.kill('SIGINT') }
}
/** 让脚本找得到正在运行的那个中枢：它按数据目录里写的端口去连。 */
const running = () => {
  writeFileSync(raindownPaths(c.h.home).hubConfig, `port: ${new URL(c.h.hub.url).port}\n`)
  return c.h.home
}
const until = async (what: () => Promise<boolean>) => {
  for (let i = 0; i < 150; i++) {
    if (await what()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('等了 15 秒还没有')
}
const statusOf = async (id: string) => (await c.show(id)).task.status as string

describe('在终端里跑', () => {
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'raindown-check-'))
    roots.push(dir)
    return dir
  }

  test('登录那一步断线、超时、返回不对：两个输出里都没有登录码，只有固定的一句', async () => {
    const mark = ['fake', 'login', 'mark'].join('-')
    const cases = {
      断线: (s: { stop: (now: boolean) => unknown }) => void s.stop(true),
      超时: () => new Promise<Response>(() => {}),
      返回不对: () => new Response(`打不开 /ui/login?code=${mark}`, { status: 500 }),
    }
    const all = await Promise.all(
      Object.entries(cases).map(async ([what, second]) => {
        const server = Bun.serve({
          port: 0,
          hostname: '127.0.0.1',
          idleTimeout: 60,
          fetch: (req, s) =>
            new URL(req.url).pathname === '/v1/ui/login-code'
              ? Response.json({ ok: true, data: { login_path: `/ui/login?code=${mark}` } })
              : ((second(s) as Promise<Response> | undefined) ?? new Response()),
        })
        const home = temp()
        const paths = raindownPaths(home)
        for (const file of [paths.hubConfig, paths.hubToken])
          mkdirSync(join(file, '..'), { recursive: true })
        writeFileSync(paths.hubConfig, `port: ${server.port}\n`)
        writeFileSync(paths.hubToken, 'x')
        const r = await script(home, ['bot', '--project', WS, '--to', 'aa']).done
        server.stop(true)
        return { what, ...r }
      }),
    )
    for (const r of all) {
      expect(`${r.out}${r.err}`).not.toContain(mark)
      expect([r.what, r.code, r.out, r.err.trim()]).toEqual([r.what, 1, '', LOGIN_FAILED])
    }
  })

  test('没有选中题目、两个 bot 是同一个：报用法不对，一句话也不发', async () => {
    const home = running()
    const at = ['--project', WS]
    const said = async () => (await c.h.events()).filter((e) => e.type === 'chat.sent').length
    const before = await said()
    const all = await Promise.all([
      script(home, ['entry', ...at, '--entry', 'demo-bot', '--only', 'zz9']).done,
      script(home, ['bot', ...at, '--to', 'aa', '--only', 'd1,d99']).done,
      script(home, ['bot', ...at, '--to', 'aa', '--only', '']).done,
      script(home, ['relay', ...at, '--to', 'aa', '--next', 'aa']).done,
    ])
    expect(all.map((r) => r.code)).toEqual([2, 2, 2, 2])
    expect(await said()).toBe(before)
  })

  test('总入口该答的却接成任务、普通 bot 第一句就起了任务：判错，任务照样取消；次数不够写还差几次', async () => {
    const home = running()
    const before = (await c.created()).length
    const start = () => ({ status: 'start', summary: '写一段' })
    const own = (d: Json) => ({
      status: 'route',
      summary: '接下了',
      actions: [{ op: 'dispatch', msgs: [last(d)[0]], to: 'demo-bot', title: '写一段' }],
    })
    const stops = [robot('demo-bot', own), robot('aa', start)]
    try {
      const at = ['--project', WS]
      const [entry, relay] = await Promise.all([
        script(home, ['entry', ...at, '--entry', 'demo-bot', '--only', 'a1']).done,
        script(home, ['relay', ...at, '--to', 'aa', '--next', 'bb']).done,
      ])
      expect([entry.code, relay.code]).toEqual([1, 1])
      expect(entry.out).toContain('dispatch')
      expect(entry.out).toContain('没有去向 0')
      expect(entry.out).toContain('还差 20 次')
      expect(relay.out).toContain('还要人看')
    } finally {
      await Promise.all(stops.map((stop) => stop()))
    }
    const made = (await c.created()).slice(before)
    expect(made).toHaveLength(2)
    for (const id of made) expect(await statusOf(id)).toBe('cancelled')
  })

  test('取消没成：列出编号，退出码不是 0；别人的任务不碰', async () => {
    const home = running()
    // 同一个项目、同一个 bot，在别的对话里起的。
    await sayTo(c.web, { workspace: WS, to: 'aa', text: '写一段' })
    const own = await c.next('aa')
    const other = c.ok(await c.report('aa', own, { status: 'start', summary: '写一段' })).task_id
    const before = (await c.created()).length
    const broken = join(temp(), 'no-cancel.ts')
    writeFileSync(
      broken,
      `const real = globalThis.fetch
globalThis.fetch = ((at, o) => String(at).endsWith('/cancel')
  ? Promise.resolve(Response.json({ ok: false, error: { code: 'hub_busy' } }, { status: 503 }))
  : real(at, o)) as typeof fetch\n`,
    )
    const stop = robot('aa', () => ({ status: 'start', summary: '写一段' }))
    try {
      const args = ['bot', '--project', WS, '--to', 'aa', '--only', 'd1']
      const r = await script(home, args, broken).done
      const [made] = (await c.created()).slice(before)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`没取消成，请自己取消：${made}`)
      expect(r.out).not.toContain(other)
    } finally {
      await stop()
    }
    expect(await statusOf(other)).toBe('running')
  })

  test('按 Ctrl-C：派出去还没人领的取消掉；还没回的不再等，之后也不会又起一张', async () => {
    const home = running()
    const args = ['entry', '--project', WS, '--entry', 'demo-bot', '--only', 'o1']
    const before = (await c.created()).length
    const first = script(home, args)
    const pack = async () => {
      let d = await c.next('demo-bot')
      while (d.kind === 'none') {
        await new Promise((r) => setTimeout(r, 100))
        d = await c.next('demo-bot')
      }
      return d
    }
    const route = (d: Json) => ({
      status: 'route',
      summary: '派了',
      actions: [{ op: 'dispatch', msgs: [last(d)[0]], to: 'bb', title: '写一段' }],
    })
    const d = await pack()
    c.ok(await c.report('demo-bot', d, route(d)))
    await until(async () => (await c.created()).length === before + 1)
    first.stop()
    const a = await first.done
    expect([a.code, a.out.includes('正在停下')]).toEqual([1, true])
    const [made] = (await c.created()).slice(before)
    expect(await statusOf(made as string)).toBe('cancelled')

    const second = script(home, args)
    const held = await pack()
    second.stop()
    expect((await second.done).code).toBe(1)
    const late = await c.report('demo-bot', held, route(held))
    expect(late.status).toBeGreaterThanOrEqual(400)
    expect(await c.created()).toHaveLength(before + 1)
  })
})

test('补话、提问、同意、交结果各 20 次，总入口收到通知 0 次（7.6）', async () => {
  for (let round = 0; round < 4; round++) {
    // 总入口派一次五张，每张各走一遍补话、提问、点头、交结果。
    const chat = await sayTo(c.web, { workspace: WS, to: 'demo-bot', text: '五件事分头做' })
    const pack = await c.next('demo-bot')
    const made = (await c.created()).length
    c.ok(
      await c.report('demo-bot', pack, {
        status: 'route',
        summary: '派了五张',
        actions: Array.from({ length: 5 }, (_, i) => ({
          op: 'dispatch',
          msgs: [1],
          to: 'aa',
          title: `第 ${i + 1} 件`,
        })),
      }),
    )
    const tasks = (await c.created()).slice(made)
    expect(tasks).toHaveLength(5)
    await c.h.clock.advance(60_000)
    const quiet = c.rx.count('demo-bot')
    const at = `/ui/chats/${chat}`
    for (const id of tasks) {
      const card = `${at}/cards/${id}`
      await c.press(at, `${card}/notes`, { _text: '写短一点' })
      const a = await c.take('aa', id)
      c.ok(
        await c.report('aa', a, {
          status: 'question',
          summary: '要先定一件',
          question: '用哪一种？',
          options: [
            { label: 'A', description: '第一种' },
            { label: 'B', description: '第二种' },
          ],
          recommended: 'A',
        }),
      )
      await c.press(at, `${card}/reply`, { _option: '1' })
      const b = await c.take('aa', id)
      const did = [{ action: 'publish', target: 'demo-app', detail: '构建 a82f' }]
      const { approval_id } = c.ok(
        await c.report('aa', b, { status: 'approval', summary: '要发布了', did }),
      )
      await c.press(at, `${card}/approval`, { _decision: 'agreed' })
      const d = await c.take('aa', id)
      c.ok(
        await c.report('aa', d, {
          status: 'ready',
          summary: '做好了',
          fields: { output: '见记录' },
          did: [{ approval_id }],
          seen_note: d.brief.notes.seen_note,
        }),
      )
    }
    await c.h.clock.advance(60_000)
    expect(c.rx.count('demo-bot')).toBe(quiet)
  }
  const events = await c.h.events()
  const n = (type: string, match: (p: Json) => boolean = () => true) =>
    events.filter((e) => e.type === type && match(e.payload)).length
  expect(n('task.noted')).toBeGreaterThanOrEqual(20)
  expect(n('task.blocked', (p) => p.reason === 'question')).toBe(20)
  expect(n('task.unblocked', (p) => p.approval?.decision === 'agreed')).toBe(20)
  expect(n('task.submitted')).toBeGreaterThanOrEqual(20)
})
