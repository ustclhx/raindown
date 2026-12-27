import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EventInput } from '../src/index.ts'
import { EXTERNAL_TASK } from '../src/ui/chat-shown.ts'
import { CHAT_PAGES, chatWorld } from './chat-pages.tsx'
import { WS } from './delivery-fixtures.ts'
import { deliveryContractOf, must } from './ledger-helpers.ts'
import { uiEnv } from './ui-fixtures.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/**
 * 对话页面上的外部内容只有一个出口（add-conversation D15）：`showChat` 先清洗、再遮蔽，画的时候折起来。
 *
 * 把 bot 写的每一处（回的话、没做成的原因、任务的标题和要求、提问、点头、结果）都换成同一段外面来的字，
 * 再走一遍 `CHAT_PAGES` 里“对话”和任务页的每一页、自动刷新取的那一段：新加的页面自动算在内。看板、清单和真的
 * 任务页另用真账本查一遍。
 * 露在外面的：改成 `external(true, …)`，或在 `showChat` 里标出来。
 */

const UI = join(import.meta.dir, '..', 'src', 'ui')
const HIDDEN = '\u202e\u200b'
/** 被看不见的字拆开的密钥，清洗以后又连上了，所以要后遮蔽。 */
const KEY = ['sk', 'ant', 'api03', 'Ab1'.repeat(20)].join('-')
const TEXT = `外来的字${HIDDEN}${KEY.slice(0, 12)}\u200b${KEY.slice(12)}`

/** 去掉折起来的几块。 */
const outsideFolds = (html: string) =>
  new HTMLRewriter()
    .on('[data-external="true"]', { element: (e) => void e.remove() })
    .transform(html)

test('每一页：外面来的字都折着，看不见的控制字和密钥都不在', async () => {
  const bad: Record<string, string[]> = {}
  let folded = 0
  for (const p of CHAT_PAGES.filter((x) => x.section !== '项目')) {
    const w = await chatWorld()
    w.taint.text = TEXT
    const { html } = await p.open(w)
    const live =
      p.section === '对话' && p.name.startsWith('chat-')
        ? await Promise.all(w.chat.list().map((c) => w.get(`/ui/chats/${c.chat_id}/live`)))
        : []
    for (const part of [html, ...live.map((r) => r.html)]) {
      folded += part.split('外来的字').length - 1
      const why = [
        ...(outsideFolds(part).includes('外来的字') ? ['露在外面'] : []),
        ...([...HIDDEN].some((c) => part.includes(c)) ? ['没清洗'] : []),
        ...(part.includes(KEY) ? ['没遮蔽'] : []),
      ]
      if (why.length > 0) bad[p.name] = [...new Set([...(bad[p.name] ?? []), ...why])]
    }
  }
  expect(bad).toEqual({})
  // 真的有内容可查：不是整页都没画出来。
  expect(folded).toBeGreaterThan(100)
}, 60_000)

test('看板、清单、任务页：对话里起的外部任务，标题写固定说法，原来的折着；别的任务照原样写', async () => {
  // 标题最多 30 个字，放不下上面那种长的密钥，换一种短的，也用看不见的字拆开。
  const key = ['AKIA', '0123456789ABCDEF'].join('')
  const title = `外来的字${HIDDEN}${key.slice(0, 9)}\u200b${key.slice(9)}`
  const u = await uiEnv()
  try {
    const add = (id: string, more: { title: string; basis?: object; provenance?: object }) => {
      const { title, ...payload } = more
      const draft = createdDraft(id, { ws: WS })
      const made = {
        ...draft,
        payload: {
          ...(draft.payload as object),
          ...payload,
          ...(payload.provenance ? { readonly: true } : {}),
          contract: { ...deliveryContractOf({ workspace: WS, goal: '看看差评' }), title },
        },
      } as EventInput
      must(u.store.append(made, { actor: payload.provenance && !payload.basis ? 'hub' : 'user' }))
      return id
    }
    const basis = { kind: 'chat', chat_id: `h-${'0'.repeat(16)}`, msgs: [1], via: 'owner' }
    const provenance = { external: true, via: ['role:bb'] }
    const id = add('t-20261228-000000-000001', { title, basis, provenance })
    const plain = add('t-20261228-000000-000002', { title: '对话里起的普通任务', basis })
    const old = add('t-20261228-000000-000003', { title: '原来就有的外部任务', provenance })
    for (const path of [
      '/ui/board?layout=board',
      `/ui/board?layout=list&item=${id}`,
      `/ui/tasks/${id}`,
    ]) {
      const { status, html } = await u.get(path)
      expect(status).toBe(200)
      expect(html).toContain(EXTERNAL_TASK)
      expect(html).toContain('外来的字')
      expect(outsideFolds(html)).not.toContain('外来的字')
      expect([...HIDDEN].filter((c) => html.includes(c))).toEqual([])
      expect(html).not.toContain(key)
    }
    const own = (await u.get(`/ui/tasks/${id}`)).html
    expect(own).toContain(`<title>${EXTERNAL_TASK} · Raindown</title>`)
    expect(own).toMatch(new RegExp(`<h1[^>]*>${EXTERNAL_TASK}</h1>`))
    const board = outsideFolds((await u.get('/ui/board?layout=board')).html)
    for (const [other, title] of [
      [plain, '对话里起的普通任务'],
      [old, '原来就有的外部任务'],
    ] as const) {
      expect(board).toContain(title)
      expect((await u.get(`/ui/tasks/${other}`)).html).toContain(
        `<title>${title} · Raindown</title>`,
      )
    }
  } finally {
    await u.cleanup()
  }
}, 30_000)

test('只有 showChat 清洗和放行', () => {
  const files = readdirSync(UI).filter((f) => /^(chat|entry)-/.test(f) && f !== 'chat-shown.ts')
  expect(files.length).toBeGreaterThan(2)
  expect(
    files.filter((f) =>
      /sanitizeExternal|as (ShownChat|Shown<)/.test(readFileSync(join(UI, f), 'utf8')),
    ),
  ).toEqual([])
})
