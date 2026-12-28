import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { type Bot, type ChatHub, chatHub, WS } from '../packages/hub/test/chat-hub-rig.ts'
import { sayTo, setEntryOn } from '../packages/hub/test/hub-browser.ts'
import { cleanRoots } from '../packages/hub/test/roles-fixtures.ts'
import type { Json } from '../packages/hub/test/wake-hub-fixtures.ts'
import {
  runBot,
  runEntry,
  runRelay,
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
const open: (() => void)[] = []
let c: ChatHub
beforeAll(async () => {
  c = await chatHub(roots)
  await setEntryOn(c.web, WS, 'demo-bot')
})
afterAll(async () => {
  for (const close of open) close()
  await c?.stop()
  cleanRoots(roots)
})

test('题目：总入口答 5、单派 5、拆 4、并 3、停 3；普通 bot 动手 10、提问 10；题号不重', () => {
  const count = (all: readonly { kind: string }[]) => {
    const n: Record<string, number> = {}
    for (const q of all) n[q.kind] = (n[q.kind] ?? 0) + 1
    return n
  }
  expect(count(ENTRY_QUESTIONS)).toEqual({ answer: 5, one: 5, split: 4, attach: 3, stop: 3 })
  expect(count(BOT_QUESTIONS)).toEqual({ do: 10, ask: 10 })
  const ids = [...ENTRY_QUESTIONS, ...BOT_QUESTIONS].map((q) => q.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const q of ENTRY_QUESTIONS)
    if (q.kind === 'attach' || q.kind === 'stop') expect(q.before).toBeDefined()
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
  expect(wrongStop('stop', o(on('stop', 't-1')), 't-1')).toBe(false)
  expect(wrongStop('stop', o(on('stop', 't-2')), 't-1')).toBe(true)
  expect(wrongStop('one', o(on('stop', 't-1')))).toBe(true)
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
  open.push(t.close)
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
    expect({ ...r, hops: r.hops.length }).toEqual({
      wrong: [],
      stops: 0,
      lost: 0,
      redo: [],
      hops: 2,
    })
  } finally {
    clearInterval(watch)
    await Promise.all(stops.map((stop) => stop()))
  }
})

test('普通 bot：该起任务的起了、该回答的回答了；转一次、补一句再交', async () => {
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
    expect([...seen.values()].every((n) => n !== undefined)).toBe(true)
  } finally {
    await Promise.all(stops.map((stop) => stop()))
  }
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
