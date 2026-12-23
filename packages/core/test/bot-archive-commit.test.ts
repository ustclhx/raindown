import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '../src/index.ts'
import { cleanup, codeOf, data, registered, type World } from './bot-archive-helpers.ts'
import { treeContents, writeText } from './helpers.ts'

/** 存档的提交与恢复（add-bot-archive D4 第 5–7 步）：不动使用者自己的改动，失败恢复原样。 */

setDefaultTimeout(60_000)
afterEach(cleanup)

const sync = (w: World) => w.archive.sync('demo-bot')
const state = (w: World) => ({
  head: w.head(),
  tree: treeContents(w.brain),
  status: w.status(),
  index: w.git('ls-files', '-s'),
})
/** 数据目录里没有留下这一轮的临时文件。 */
const leftovers = (w: World) =>
  readdirSync(raindownPaths(w.home).state).filter((n) => /^(scan-|bot-archive-)/.test(n))

async function stored(): Promise<World> {
  const w = await registered()
  w.put('a.md', '甲 第一版')
  w.put('b/b.md', '乙 第一版')
  w.put('c/c.md', '丙 第一版')
  data(await sync(w))
  return w
}

describe('不动使用者自己的改动', () => {
  test('知识库里别处的暂存、未暂存、未跟踪都不带走、不改变', async () => {
    const w = await registered()
    writeText(join(w.brain, 'internal/mine.md'), '第一版\n')
    writeText(join(w.brain, 'internal/both.md'), '第一版\n')
    w.git('add', '.')
    w.git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qnm', 'x')
    writeText(join(w.brain, 'internal/mine.md'), '暂存的\n')
    w.git('add', 'internal/mine.md')
    writeText(join(w.brain, 'internal/both.md'), '暂存的\n')
    w.git('add', 'internal/both.md')
    writeText(join(w.brain, 'internal/both.md'), '又改了\n')
    writeText(join(w.brain, 'internal/new.md'), '没跟踪\n')
    const status = w.status()
    const staged = w.git('diff', '--cached')
    w.put('MEMORY.md', '记忆')
    data(await sync(w))
    expect(w.git('show', '--name-only', '--format=', 'HEAD').split('\n')).toEqual([
      'bots/demo-bot/MEMORY.md',
      'bots/demo-bot/archive.json',
    ])
    expect(w.status()).toBe(status)
    expect(w.git('diff', '--cached')).toBe(staged)
    expect(readFileSync(join(w.brain, 'internal/both.md'), 'utf8')).toBe('又改了\n')
  })

  const dir = (w: World) => join(w.brain, 'bots/demo-bot')
  const foreign: [string, (w: World) => void][] = [
    ['没暂存的改动', (w) => writeFileSync(join(dir(w), 'b/b.md'), '手改')],
    [
      '暂存了又改回来',
      (w) => {
        writeFileSync(join(dir(w), 'b/b.md'), '手改')
        w.git('add', 'bots')
        writeFileSync(join(dir(w), 'b/b.md'), '乙 第一版')
      },
    ],
    ['没跟踪的文件', (w) => writeFileSync(join(dir(w), 'mine.txt'), '我的')],
    [
      '被忽略的文件',
      (w) => {
        writeFileSync(join(w.brain, '.git/info/exclude'), '*.txt\n')
        writeFileSync(join(dir(w), 'mine.txt'), '我的')
      },
    ],
    ['手动删掉的文件', (w) => unlinkSync(join(dir(w), 'c/c.md'))],
    [
      '文件换成链接',
      (w) => {
        unlinkSync(join(dir(w), 'c/c.md'))
        symlinkSync(join(w.bot, 'c/c.md'), join(dir(w), 'c/c.md'))
      },
    ],
    [
      '目录换成链接',
      (w) => {
        renameSync(dir(w), join(w.root, 'moved'))
        symlinkSync(join(w.root, 'moved'), dir(w))
      },
    ],
    [
      '上级换成链接',
      (w) => {
        renameSync(join(w.brain, 'bots'), join(w.root, 'moved'))
        symlinkSync(join(w.root, 'moved'), join(w.brain, 'bots'))
      },
    ],
  ]
  test.each(foreign)('存档目录里有%s：停下，不覆盖也不带走', async (_, change) => {
    const w = await stored()
    w.put('a.md', '甲 第二版')
    change(w)
    const before = state(w)
    expect(codeOf(await sync(w))).toBe('archive_modified')
    expect(state(w)).toEqual(before)
  })

  test('第一次存之前就有同名目录：不当成自己的；提交过但没有清单的也一样', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    writeText(join(w.brain, 'bots/demo-bot/old.md'), '以前的\n')
    expect(codeOf(await sync(w))).toBe('archive_modified')
    w.git('add', '.')
    w.git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qnm', 'x')
    const before = state(w)
    expect(codeOf(await sync(w))).toBe('archive_modified')
    expect(state(w)).toEqual(before)
  })

  test('上次写到一半被中断留下的、和这一轮要写的一样：接着存；访达留下的文件不挡路', async () => {
    const w = await stored()
    w.put('a.md', '甲 第二版')
    unlinkSync(join(w.bot, 'c/c.md'))
    writeFileSync(join(w.brain, 'bots/demo-bot/a.md'), '甲 第二版')
    rmSync(join(w.brain, 'bots/demo-bot/c'), { recursive: true })
    w.git('add', 'bots/demo-bot/a.md')
    writeFileSync(join(w.brain, 'bots/demo-bot/.DS_Store'), 'x')
    expect(data(await sync(w))).toMatchObject({ changed: 1, deleted: 1 })
    expect(w.stored('a.md').toString()).toBe('甲 第二版')
    expect(w.status()).toBe('?? bots/demo-bot/.DS_Store\0')
  })

  test('上一版以 Git 为准：清单被改坏了照样认得出删了什么，并重写清单', async () => {
    const w = await stored()
    writeFileSync(join(w.brain, 'bots/demo-bot/archive.json'), '{"version":1,"files":[]}')
    w.git('add', '.')
    w.git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qnm', 'x')
    expect(data(await w.archive.show('demo-bot')).files.map((f) => f.path)).toEqual([
      'a.md',
      'b/b.md',
      'c/c.md',
    ])
    unlinkSync(join(w.bot, 'c/c.md'))
    expect(data(await sync(w))).toMatchObject({ changed: 0, added: 0, deleted: 1 })
    expect(w.manifest().files.map((f) => f.path)).toEqual(['a.md', 'b/b.md'])
  })
})

describe('失败时恢复到这一轮之前', () => {
  async function failsAndRestores(w: World, repair: () => void) {
    // 另外暂存一份，核对它也没有被动过。
    writeText(join(w.brain, 'internal/mine.md'), '暂存的\n')
    w.git('add', 'internal/mine.md')
    const before = state(w)
    const r = await sync(w)
    expect(codeOf(r)).toBe('write_failed')
    expect(JSON.stringify(r)).not.toContain('内部输出')
    expect(state(w)).toEqual(before)
    expect(leftovers(w)).toEqual([])
    repair()
    data(await sync(w))
    expect(w.status()).toBe('A  internal/mine.md\0')
    expect(leftovers(w)).toEqual([])
  }

  test('写到一半写不进去', async () => {
    const w = await stored()
    const locked = join(w.brain, 'bots/demo-bot/b')
    w.put('a.md', '甲 第二版')
    w.put('b/b.md', '乙 第二版')
    w.put('a2/new.md', '新的')
    chmodSync(locked, 0o555)
    await failsAndRestores(w, () => chmodSync(locked, 0o755))
    expect(w.stored('b/b.md').toString()).toBe('乙 第二版')
  })

  test('删到一半删不掉', async () => {
    const w = await stored()
    const locked = join(w.brain, 'bots/demo-bot/c')
    unlinkSync(join(w.bot, 'b/b.md'))
    unlinkSync(join(w.bot, 'c/c.md'))
    chmodSync(locked, 0o555)
    await failsAndRestores(w, () => chmodSync(locked, 0o755))
    expect(existsSync(join(w.brain, 'bots/demo-bot/c'))).toBe(false)
  })

  test('提交不成', async () => {
    const w = await stored()
    const hook = join(w.brain, '.git/hooks/pre-commit')
    const original = readFileSync(hook, 'utf8')
    writeFileSync(hook, '#!/bin/sh\necho 钩子内部输出 >&2\nexit 1\n')
    w.put('a.md', '甲 第二版')
    w.put('d/new.md', '新的')
    unlinkSync(join(w.bot, 'c/c.md'))
    await failsAndRestores(w, () => writeFileSync(hook, original))
  })

  test('正在合并知识库时不提交，恢复原样', async () => {
    const w = await stored()
    w.put('a.md', '甲 第二版')
    const merging = join(w.brain, '.git/MERGE_HEAD')
    writeFileSync(merging, `${w.head()}\n`)
    await failsAndRestores(w, () => unlinkSync(merging))
  })

  test('核对期间登记被移除或改了不收名单：不落盘', async () => {
    const w = await registered({ settleMs: 400 })
    w.put('MEMORY.md', '记忆')
    const head = w.head()
    let running = sync(w)
    await Bun.sleep(20)
    data(await w.archive.edit('demo-bot', { exclude: ['MEMORY.md'] }))
    expect(codeOf(await running)).toBe('unstable')
    running = sync(w)
    await Bun.sleep(20)
    data(await w.archive.remove('demo-bot'))
    expect(codeOf(await running)).toBe('bot_not_found')
    expect(w.head()).toBe(head)
    expect(existsSync(join(w.brain, 'bots'))).toBe(false)
    expect(readFileSync(join(raindownPaths(w.home).state, 'bot-archive.json'), 'utf8')).toBe('{}\n')
  })

  test('目录里另有空文件夹也不影响', async () => {
    const w = await stored()
    mkdirSync(join(w.brain, 'bots/demo-bot/empty'))
    w.put('empty/x.md', 'x')
    data(await sync(w))
    expect(w.stored('empty/x.md').toString()).toBe('x')
  })
})
