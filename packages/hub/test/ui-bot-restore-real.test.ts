import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { createBotArchive } from '@raindown/core'
import { cleanup, data, registered } from '../../core/test/bot-archive-helpers.ts'
import { createBotArchiveService } from '../src/bot-archive/service.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 退回页写的和实际发生的一致：用真的存档和文件夹走一遍网页，再看磁盘和历史（add-bot-restore D4、D6）。
 * 页面的样子和选择的细节在 `ui-bot-restore.test.ts`。
 */

setDefaultTimeout(60_000)
const envs: UiEnv[] = []
/** 页面上看得到的字；文件名和路径也算（`visibleText` 会略去 code 里的）。 */
const shownText = (html: string) =>
  visibleText(html.replace(/<\/?code[^>]*>/g, '')).replace(/\s+/g, ' ')
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
  cleanup()
})

async function setup() {
  const w = await registered()
  /** 放回之后、存版读文件夹之前插手做一件事。 */
  let after: { path: string; content: string; run: () => void } | null = null
  const text = (path: string) => readFileSync(join(w.bot, path), 'utf8')
  const archive = createBotArchive({
    home: w.home,
    now: () => w.clock.now,
    get settleMs() {
      if (after && existsSync(join(w.bot, after.path)) && text(after.path) === after.content) {
        const { run } = after
        after = null
        run()
      }
      return 5
    },
  })
  const bots = createBotArchiveService({ archive, logger: { info() {}, warn() {} } })
  const e = await uiEnv({ roles: true, ui: () => ({ bots }) })
  envs.push(e)
  const tick = () => {
    w.clock.now = new Date(w.clock.now.getTime() + 3_600_000)
  }
  const save = async () => {
    tick()
    const { commit } = data(await archive.sync('demo-bot'))
    if (commit === null) throw new Error('应当有新的一版')
    return commit
  }
  const seen = (r: { status: number; html: string }) => {
    expect(webWordingProblems(r.html)).toEqual([])
    return { ...r, text: shownText(r.html) }
  }
  const url = (commit: string) => `/ui/bots/demo-bot/versions/${commit}/restore`
  const open = async (commit: string) => seen(await e.get(url(commit)))
  /** 一个文件在页面上的那一块。 */
  const card = (html: string, path: string) =>
    [...html.matchAll(/<article id="f-(\d+)"[\s\S]*?<\/article>/g)]
      .map((m) => ({ index: Number(m[1]), text: shownText(m[0]) }))
      .find((c) => c.text.includes(path)) as { index: number; text: string }
  /** 从选择页选好，走到确认页；`write` 照确认页的表单提交。`lines` 是那一版里的行号。 */
  const choose = async (commit: string, picks: Record<string, 'whole' | number[]>) => {
    const { html } = await open(commit)
    const base = /name="base" value="([^"]+)"/.exec(html)?.[1] as string
    const fields: Record<string, string | string[]> = { base }
    const line: string[] = []
    for (const [path, how] of Object.entries(picks)) {
      const { index } = card(html, path)
      // 只能补行的没有“怎么处理”这一项，勾了行就算选了。
      if (html.includes(`name="mode.${index}"`))
        fields[`mode.${index}`] = how === 'whole' ? 'whole' : 'lines'
      if (how !== 'whole') line.push(...how.map((n) => `${index}:${n}`))
    }
    const confirm = seen(await e.post(url(commit), { ...fields, line, do: 'review' }))
    expect([confirm.status, confirm.text.includes('确认恢复')]).toEqual([200, true])
    const undo = /<div data-undo=""[^>]*>([\s\S]*?)<\/div>/.exec(confirm.html)?.[1] ?? ''
    const write = async () => {
      tick()
      return seen(await e.post(url(commit), { ...fields, line, do: 'write' }))
    }
    return { undo: shownText(undo).trim(), write }
  }
  return {
    ...{
      w,
      archive,
      text,
      save,
      open,
      card,
      choose,
      get: async (p: string) => seen(await e.get(p)),
    },
    leftovers: () => readdirSync(w.bot).filter((n) => n.startsWith('.raindown-restore-')),
    afterRestored: (path: string, content: string, run: () => void) => {
      after = { path, content, run }
    },
  }
}

const BACK = '改掉的内容在历史版本里都有，能再恢复回来。'
const MOVE = '恢复回来的文件 Raindown 不会删，不要了请自己从 bot 的文件夹里移走。'

describe('退错了怎么办，只写选了的那种，照着做真的行', () => {
  test('换掉的：换之前的内容在历史里，能再恢复回来', async () => {
    const e = await setup()
    e.w.put('a.md', '旧\n')
    const first = await e.save()
    e.w.put('a.md', '还没存过的新内容\n')
    const { undo, write } = await e.choose(first, { 'a.md': 'whole' })
    expect(undo).toBe(BACK)
    expect((await write()).text).toContain('已恢复 1 个文件')
    expect(e.text('a.md')).toBe('旧\n')
    const before = data(await e.archive.history('demo-bot')).versions[1]?.commit as string
    await (await e.choose(before, { 'a.md': 'whole' })).write()
    expect(e.text('a.md')).toBe('还没存过的新内容\n')
  })

  test('放回来的：再恢复到没有它的那一版也不会删，不承诺能恢复回来', async () => {
    const e = await setup()
    e.w.put('keep.md', '在\n')
    e.w.put('gone.md', '丢了的\n')
    const first = await e.save()
    unlinkSync(join(e.w.bot, 'gone.md'))
    const without = await e.save()
    const { undo, write } = await e.choose(first, { 'gone.md': 'whole' })
    expect(undo).toBe(MOVE)
    await write()
    expect((await e.open(without)).text).toContain('没有要恢复的')
    expect(e.text('gone.md')).toBe('丢了的\n')
  })

  test('只能补行的：补上以后恢复到补之前也去不掉，写明到平台上删', async () => {
    const e = await setup()
    data(await e.archive.edit('demo-bot', { append_only: ['MEMORY.md'] }))
    e.w.put('MEMORY.md', '甲\n乙\n')
    const first = await e.save()
    e.w.put('MEMORY.md', '甲\n')
    const short = await e.save()
    const { undo, write } = await e.choose(first, { 'MEMORY.md': [2] })
    expect(undo).toBe('MEMORY.md 补上的行 Raindown 去不掉，要到平台上删。')
    await write()
    expect(e.text('MEMORY.md')).toBe('甲\n乙\n')
    const again = await e.open(short)
    expect(e.card(again.html, 'MEMORY.md').text).toContain('没有能补的行')
    expect(again.text).toContain('下面这些都不能恢复')
  })

  test('文件夹清空了：没有多存一版，也不说能恢复回来', async () => {
    const e = await setup()
    e.w.put('a.md', '甲\n')
    const first = await e.save()
    rmSync(join(e.w.bot, 'a.md'))
    const { undo, write } = await e.choose(first, { 'a.md': 'whole' })
    expect(undo).toBe(MOVE)
    expect((await write()).text).toContain('和最近存的一版一样，没有另存')
    expect(e.w.head()).toBe(first)
  })
})

describe('留下的原件', () => {
  test('没存成、bot 又写了旧文件：新的一版里没有那几句，提示先看原件；存好以后仍提示核对', async () => {
    const e = await setup()
    e.w.put('a.md', '旧\n')
    const first = await e.save()
    e.w.put('a.md', '新\n')
    const fd = openSync(join(e.w.bot, 'a.md'), 'a')
    const shut = join(e.w.bot, 'shut')
    const { write } = await e.choose(first, { 'a.md': 'whole' })
    e.afterRestored('a.md', '旧\n', () => {
      writeSync(fd, '后来写的\n')
      mkdirSync(shut, { mode: 0 })
    })
    const done = await write()
    closeSync(fd)
    const originals = join(e.w.bot, e.leftovers()[0] as string)
    expect(done.text).toContain('还没存成新的一版')
    expect(done.text).toContain(originals)
    expect(done.text).toContain('bot 可能还往里面写过内容，请先看看，有要留的另外存好')
    expect(done.text).toContain('等这个 bot 存档成功、恢复的文件也都存好了，再删掉')
    // 提示里说的两件事，在页面上都看得到：现在存档没成功，之后成功。
    expect((await e.get('/ui/bots/demo-bot')).text).toContain('存档没成功')
    chmodSync(shut, 0o755)
    await e.save()
    expect((await e.get('/ui/bots/demo-bot')).text).toContain('已存好')
    // 新的一版已经有了，后来写的那句却只在原件里：只等新版本就删会丢。
    expect(e.w.stored('a.md').toString()).toBe('旧\n')
    expect(readFileSync(join(originals, 'originals/a.md'), 'utf8')).toBe('新\n后来写的\n')
  })

  test('恢复和存版都成了、只是留着原件：再打开不说没做完，写明在哪、先核对', async () => {
    const e = await setup()
    e.w.put('a.md', '旧\n')
    const first = await e.save()
    e.w.put('a.md', '新\n')
    const fd = openSync(join(e.w.bot, 'a.md'), 'a')
    const { write } = await e.choose(first, { 'a.md': 'whole' })
    e.afterRestored('a.md', '旧\n', () => writeSync(fd, '后来写的\n'))
    expect((await write()).text).toContain('已经存成新的一版')
    closeSync(fd)
    const { text } = await e.open(first)
    expect(text).toContain('上次恢复留下了文件，请核对')
    expect(text).toContain(join(e.w.bot, e.leftovers()[0] as string))
    expect(text).not.toContain('没做完')
  })

  test('只放回了原来没有的、又没存成：没有原件，不提也不留空文件夹', async () => {
    const e = await setup()
    e.w.put('keep.md', '在\n')
    e.w.put('gone.md', '丢了的\n')
    const first = await e.save()
    unlinkSync(join(e.w.bot, 'gone.md'))
    const shut = join(e.w.bot, 'shut')
    const { write } = await e.choose(first, { 'gone.md': 'whole' })
    e.afterRestored('gone.md', '丢了的\n', () => mkdirSync(shut, { mode: 0 }))
    const { text } = await write()
    expect(text).toContain('还没存成新的一版')
    expect(text).not.toContain('原件')
    expect(e.leftovers()).toEqual([])
    expect(e.text('gone.md')).toBe('丢了的\n')
  })
})

test('不能选的只写原因：设置了不存但内容没变、被文件夹占着，都不说“不同”；开头写明也列了这些', async () => {
  const e = await setup()
  for (const p of ['same.md', 'dir.md', 'a.md']) e.w.put(p, '旧\n')
  const first = await e.save()
  data(await e.archive.edit('demo-bot', { exclude: ['same.md'] }))
  unlinkSync(join(e.w.bot, 'dir.md'))
  mkdirSync(join(e.w.bot, 'dir.md'))
  e.w.put('a.md', '新\n')
  const { html } = await e.open(first)
  for (const [path, why] of [
    ['same.md', '你设置了不存它'],
    ['dir.md', '这个位置被别的东西占着'],
  ] as const) {
    const { text: shown } = e.card(html, path)
    expect(shown).toMatch(new RegExp(`不能恢复： ?${why}`))
    expect(shown).not.toMatch(/和那一版不同|现在没有这个文件/)
  }
  expect(e.card(html, 'a.md').text).toContain('现在的内容和那一版不同')
})
