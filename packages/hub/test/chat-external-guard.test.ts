import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHAT_PAGES, chatWorld } from './chat-pages.tsx'

/**
 * 对话页面上的外部内容只有一个出口（add-conversation D15）：`showChat` 先清洗、再遮蔽，画的时候折起来。
 *
 * 把 bot 写的每一处（回的话、没做成的原因、任务的标题和要求、提问、点头、结果）都换成同一段外面来的字，
 * 再走一遍 `CHAT_PAGES` 里“对话”的每一页和自动刷新取的那一段：新加的页面自动算在内。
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
  for (const p of CHAT_PAGES.filter((x) => x.section === '对话')) {
    const w = await chatWorld()
    w.taint.text = TEXT
    const { html } = await p.open(w)
    const live = p.name.startsWith('chat-')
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

test('只有 showChat 清洗和放行', () => {
  const files = readdirSync(UI).filter((f) => /^(chat|entry)-/.test(f) && f !== 'chat-shown.ts')
  expect(files.length).toBeGreaterThan(2)
  expect(
    files.filter((f) =>
      /sanitizeExternal|as (ShownChat|Shown<)/.test(readFileSync(join(UI, f), 'utf8')),
    ),
  ).toEqual([])
})
