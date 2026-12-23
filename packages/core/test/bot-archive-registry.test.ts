import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { type BotRegistration, createBotArchive } from '../src/index.ts'
import { cleanup, codeOf, data, registered, type World, world } from './bot-archive-helpers.ts'
import { fakeStripeKey } from './helpers.ts'

/** 登记 bot 的文件夹（add-bot-archive D2）。 */

setDefaultTimeout(60_000)
afterEach(cleanup)

const input = (w: World, over: Partial<BotRegistration> = {}): BotRegistration => ({
  id: 'demo-bot',
  name: '示例 bot',
  root: w.bot,
  exclude: [],
  roles: [],
  ...over,
})
const configGit = (w: World, ...args: string[]) =>
  execFileSync('git', ['-C', w.config, ...args], { encoding: 'utf8' }).trimEnd()

/** 被拒的那几项；同时核对没有留下文件和提交。 */
async function rejected(w: World, given: BotRegistration): Promise<string[]> {
  const head = configGit(w, 'rev-parse', 'HEAD')
  const dir = join(w.config, 'bots')
  const files = existsSync(dir) ? readdirSync(dir) : []
  const r = await w.archive.add(given)
  if (r.ok) throw new Error('应当被拒')
  expect(r.error.code).toBe('invalid_bot')
  expect(existsSync(dir) ? readdirSync(dir) : []).toEqual(files)
  expect(configGit(w, 'rev-parse', 'HEAD')).toBe(head)
  const { problems } = r.error.details as { problems: { path: string; message: string }[] }
  for (const p of problems) expect(p.message).toMatch(/[\u4e00-\u9fff]/)
  return problems.map((p) => p.path)
}

describe('登记 bot', () => {
  test('新建、修改、移除各只提交这一个文件，不带走别的暂存；移除不删存档，标识可以再用', async () => {
    const w = await world()
    writeFileSync(join(w.config, 'mine.txt'), 'x')
    configGit(w, 'add', 'mine.txt')
    const last = () => configGit(w, 'show', '--name-status', '--format=%s', 'HEAD').split(/\n+/)
    data(await w.archive.add(input(w, { exclude: ['AGENTS.md'], roles: ['demo-role'] })))
    expect(last()).toEqual(['bot: 登记 demo-bot', 'A\tbots/demo-bot.yaml'])
    w.put('MEMORY.md', '记忆')
    data(await w.archive.sync('demo-bot'))
    expect(data(await w.archive.edit('demo-bot', { name: '新名字', exclude: ['x/'] }))).toEqual(
      input(w, { name: '新名字', exclude: ['x/'], roles: ['demo-role'] }),
    )
    expect(last()).toEqual(['bot: 修改 demo-bot', 'M\tbots/demo-bot.yaml'])
    // 没有实际改动不留提交。
    const head = configGit(w, 'rev-parse', 'HEAD')
    data(await w.archive.edit('demo-bot', { name: '新名字' }))
    expect(configGit(w, 'rev-parse', 'HEAD')).toBe(head)
    data(await w.archive.remove('demo-bot'))
    expect(last()).toEqual(['bot: 移除 demo-bot', 'D\tbots/demo-bot.yaml'])
    expect(configGit(w, 'status', '--porcelain')).toBe('A  mine.txt')
    expect(codeOf(await w.archive.show('demo-bot'))).toBe('bot_not_found')
    expect(w.stored('MEMORY.md').toString()).toBe('记忆')
    expect(data(await w.archive.history('demo-bot')).versions).toHaveLength(1)
    data(await w.archive.add(input(w)))
    // 重新登记后接着原来的历史，状态从头算。
    const again = data(await w.archive.show('demo-bot'))
    expect(again.status.last_success_at).toBeNull()
    expect(again.head?.files).toBe(1)
  })

  test('格式不对的逐项说明', async () => {
    const w = await world()
    expect(
      await rejected(w, {
        id: 'Demo Bot',
        name: ' ',
        root: '~/demo',
        exclude: ['/abs', '../up', 'a//b'],
        roles: ['X'],
      }),
    ).toEqual(['id', 'name', 'root', 'exclude.0', 'exclude.1', 'exclude.2', 'roles.0'])
  })

  test('文件夹不存在、是文件、是链接、在数据目录里、包含数据目录、经链接指进数据目录', async () => {
    const w = await world()
    const file = join(w.root, 'file')
    writeFileSync(file, '')
    const link = join(w.root, 'link')
    symlinkSync(w.bot, link)
    const alias = join(w.root, 'alias')
    symlinkSync(w.home, alias)
    for (const root of [
      join(w.root, 'nope'),
      file,
      link,
      `${link}/`,
      w.home,
      w.brain,
      join(alias, 'brain'),
      w.root,
    ])
      expect(await rejected(w, input(w, { root }))).toEqual(['root'])
  })

  test('和另一份登记相同、互相包含（含经链接绕路、另一份写坏了）都拒绝', async () => {
    const w = await world()
    mkdirSync(join(w.bot, 'sub'))
    data(await w.archive.add(input(w)))
    const up = join(w.root, 'up')
    symlinkSync(w.root, up)
    for (const root of [w.bot, join(w.bot, 'sub'), join(up, 'demo'), join(up, 'demo/sub')])
      expect(await rejected(w, input(w, { id: 'two', root }))).toEqual(['root'])
    const parent = join(w.root, 'parent')
    mkdirSync(join(parent, 'child'), { recursive: true })
    data(await w.archive.add(input(w, { id: 'child', root: join(parent, 'child') })))
    expect(await rejected(w, input(w, { id: 'two', root: parent }))).toEqual(['root'])
    writeFileSync(join(w.config, 'bots/child.yaml'), `id: child\nroot: ${parent}/child\n`)
    expect(await rejected(w, input(w, { id: 'two', root: parent }))).toEqual(['root'])
  })

  test('名称、路径、不收名单里有密钥：不写，不回显', async () => {
    const w = await world()
    const key = fakeStripeKey()
    const root = join(w.root, key)
    mkdirSync(root)
    for (const [over, path] of [
      [{ name: key }, 'name'],
      [{ root }, 'root'],
      [{ exclude: ['a.md', `${key}/`] }, 'exclude.1'],
    ] as const) {
      const given = input(w, over as Partial<BotRegistration>)
      expect(await rejected(w, given)).toEqual([path])
      expect(JSON.stringify(await w.archive.add(given))).not.toContain(key)
    }
    const blind = createBotArchive({ home: w.home, gitleaksBin: join(w.root, 'nope') })
    expect(codeOf(await blind.add(input(w)))).toBe('secret_scan_unavailable')
    expect(existsSync(join(w.config, 'bots'))).toBe(false)
    data(await w.archive.add(input(w)))
    expect(codeOf(await w.archive.edit('demo-bot', { name: key }))).toBe('invalid_bot')
    expect(readFileSync(join(w.config, 'bots/demo-bot.yaml'), 'utf8')).not.toContain(key)
  })

  test('标识已占用、没登记过、有已暂存的改动', async () => {
    const w = await registered()
    expect(codeOf(await w.archive.add(input(w)))).toBe('bot_exists')
    expect(codeOf(await w.archive.edit('nope', { name: 'x' }))).toBe('bot_not_found')
    expect(codeOf(await w.archive.remove('../x'))).toBe('bot_not_found')
    expect(codeOf(await w.archive.sync('nope'))).toBe('bot_not_found')
    const file = join(w.config, 'bots/demo-bot.yaml')
    const mine = `${readFileSync(file, 'utf8')}# 我加的\n`
    writeFileSync(file, mine)
    configGit(w, 'add', 'bots/demo-bot.yaml')
    expect(codeOf(await w.archive.edit('demo-bot', { name: 'x' }))).toBe('bot_file_staged')
    expect(codeOf(await w.archive.remove('demo-bot'))).toBe('bot_file_staged')
    expect(readFileSync(file, 'utf8')).toBe(mine)
    // 文件被手动删掉但还没提交：不替他把这次删除带走。
    configGit(w, 'reset', '-q')
    unlinkSync(file)
    expect(codeOf(await w.archive.add(input(w)))).toBe('bot_exists')
    expect(existsSync(file)).toBe(false)
  })

  test('提交不成：新建、修改、移除都撤回，说明里没有钩子的输出', async () => {
    const w = await world()
    const hook = join(w.config, '.git/hooks/pre-commit')
    const original = readFileSync(hook, 'utf8')
    const block = () => writeFileSync(hook, '#!/bin/sh\necho 钩子内部输出 >&2\nexit 1\n')
    const file = join(w.config, 'bots/demo-bot.yaml')
    const clean = async (r: Promise<unknown>) => {
      const out = await r
      expect(codeOf(out as never)).toBe('config_commit_failed')
      expect(JSON.stringify(out)).not.toContain('钩子内部输出')
      expect(configGit(w, 'status', '--porcelain')).toBe('')
    }
    block()
    await clean(w.archive.add(input(w)))
    expect(existsSync(file)).toBe(false)
    writeFileSync(hook, original)
    data(await w.archive.add(input(w)))
    const text = readFileSync(file, 'utf8')
    block()
    await clean(w.archive.edit('demo-bot', { name: '改' }))
    await clean(w.archive.remove('demo-bot'))
    expect(readFileSync(file, 'utf8')).toBe(text)
  })

  test('写坏了的登记单独列出、可以移除，不影响别的', async () => {
    const w = await registered()
    writeFileSync(join(w.config, 'bots/bad.yaml'), 'id: bad\nname: 坏的\nextra: 1\n')
    writeFileSync(join(w.config, 'bots/moved.yaml'), `id: other\nname: x\nroot: ${w.bot}\n`)
    writeFileSync(join(w.config, 'bots/inside.yaml'), `id: inside\nname: x\nroot: ${w.brain}\n`)
    const all = data(await w.archive.list())
    expect(all.bots.map((b) => b.bot.id)).toEqual(['demo-bot'])
    expect(all.invalid.map((b) => b.id)).toEqual(['bad', 'inside', 'moved'])
    expect(all.invalid[0]?.message).toContain('config/bots/bad.yaml')
    expect(codeOf(await w.archive.sync('inside'))).toBe('invalid_bot')
    data(await w.archive.remove('bad'))
    expect(data(await w.archive.list()).invalid).toHaveLength(2)
    // 登记目录被换成链接时不读链接指向的内容。
    renameSync(join(w.config, 'bots'), join(w.root, 'bots'))
    symlinkSync(join(w.root, 'bots'), join(w.config, 'bots'))
    expect(codeOf(await w.archive.list())).toBe('invalid_bot')
    expect(codeOf(await w.archive.show('demo-bot'))).toBe('bot_not_found')
  })
})
