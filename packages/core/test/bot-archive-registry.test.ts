import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  type BotProgressConfig,
  type BotRegistration,
  botState,
  botStatusText,
  createBotArchive,
} from '../src/index.ts'
import { cleanup, codeOf, data, registered, type World, world } from './bot-archive-helpers.ts'
import { entry, fakePlatform, page } from './bot-progress-helpers.ts'
import { fakeStripeKey } from './helpers.ts'

/** 登记 bot 的文件夹（add-bot-archive D2）。 */

setDefaultTimeout(60_000)
afterEach(cleanup)

const input = (w: World, over: Partial<BotRegistration> = {}): BotRegistration => ({
  id: 'demo-bot',
  name: '示例 bot',
  root: w.bot,
  exclude: [],
  append_only: [],
  lists: [],
  roles: [],
  ...over,
})
const configGit = (w: World, ...args: string[]) =>
  execFileSync('git', ['-C', w.config, ...args], { encoding: 'utf8' }).trimEnd()

const AS_USER = ['-c', 'user.name=测试', '-c', 'user.email=test@example.invalid']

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
    const first = input(w, { exclude: ['AGENTS.md'], roles: ['demo-role'] })
    expect(data(await w.archive.add(first))).toEqual({ bot: first, earlier: null, progress: null })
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
    // 重新登记后接着原来的历史（bot 搬了家也一样），状态从头算；结果里写明这个标识以前存过。
    const moved = join(w.root, 'moved')
    renameSync(w.bot, moved)
    expect(data(await w.archive.add(input(w, { root: moved })))).toEqual({
      bot: input(w, { root: moved }),
      earlier: { versions: 1, last_at: '2026-12-20T08:00:00.000Z' },
      progress: null,
    })
    const again = data(await w.archive.show('demo-bot'))
    expect(again.status.last_success_at).toBeNull()
    expect(again.head?.files).toBe(1)
    writeFileSync(join(moved, 'MEMORY.md'), '搬家后')
    data(await w.archive.sync('demo-bot'))
    expect(data(await w.archive.history('demo-bot')).versions).toHaveLength(2)
  })

  test('名单里只有大小写或字符写法不同的算重复，不保存；早先存下的仍读得出来', async () => {
    const w = await world()
    for (const [exclude, append_only, at] of [
      [['cache/', 'Cache/'], [], 'exclude'],
      [[], ['é.md', 'e\u0301.md'], 'append_only'],
      [[], ['MEMORY.md', 'memory.md'], 'append_only'],
    ] as const)
      expect(
        await rejected(w, input(w, { exclude: [...exclude], append_only: [...append_only] })),
      ).toEqual([at])
    data(await w.archive.add(input(w, { exclude: ['a.md'] })))
    const file = join(w.config, 'bots/demo-bot.yaml')
    writeFileSync(file, readFileSync(file, 'utf8').replace('- a.md', '- a.md\n  - A.md'))
    expect(data(await w.archive.show('demo-bot')).bot.exclude).toEqual(['a.md', 'A.md'])
  })

  test('格式不对的逐项说明', async () => {
    const w = await world()
    expect(
      await rejected(w, {
        id: 'Demo Bot',
        name: ' ',
        root: '~/demo',
        exclude: ['/abs', '../up', 'a//b'],
        append_only: ['/abs.md', 'notes/', 'skills/run.sh', 'MEMORY.md'],
        lists: [],
        roles: ['X'],
      }),
    ).toEqual([
      'id',
      'name',
      'root',
      'exclude.0',
      'exclude.1',
      'exclude.2',
      ...['append_only.0', 'append_only.1', 'append_only.2'],
      'roles.0',
    ])
  })

  test('只能补行的文件：写进登记文件、读得回来、没写的不变、清空后不留这一项', async () => {
    const w = await world()
    const text = () => readFileSync(join(w.config, 'bots/demo-bot.yaml'), 'utf8')
    const given = input(w, { append_only: ['MEMORY.md', 'notes/计划.MD'] })
    expect(data(await w.archive.add(given)).bot).toEqual(given)
    expect(text()).toContain('append_only:\n  - MEMORY.md\n  - notes/计划.MD\n')
    data(await w.archive.edit('demo-bot', { name: '新名字' }))
    expect(data(await w.archive.show('demo-bot')).bot.append_only).toEqual(given.append_only)
    data(await w.archive.edit('demo-bot', { append_only: ['SOUL.md'] }))
    expect(data(await w.archive.show('demo-bot')).bot.append_only).toEqual(['SOUL.md'])
    data(await w.archive.edit('demo-bot', { append_only: [] }))
    expect(text()).not.toContain('append_only')
    // 没有这一项的登记文件照样能读。
    expect(data(await w.archive.show('demo-bot')).bot.append_only).toEqual([])
    const twice = await w.archive.edit('demo-bot', { append_only: ['a.md', 'a.md'] })
    expect(codeOf(twice)).toBe('invalid_bot')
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

  test('名称、路径、不存名单里有密钥：不写，不回显', async () => {
    const w = await world()
    const key = fakeStripeKey()
    const root = join(w.root, key)
    mkdirSync(root)
    for (const [over, path] of [
      [{ name: key }, 'name'],
      [{ root }, 'root'],
      [{ exclude: ['a.md', `${key}/`] }, 'exclude.1'],
      [{ append_only: ['a.md', `${key}.md`] }, 'append_only.1'],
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

  test('登记文件里有还没提交的改动：修改和移除都停下，改动还在', async () => {
    const w = await registered()
    const file = join(w.config, 'bots/demo-bot.yaml')
    const mine = `${readFileSync(file, 'utf8')}# 我加的\n`
    writeFileSync(file, mine)
    const head = configGit(w, 'rev-parse', 'HEAD')
    expect(codeOf(await w.archive.edit('demo-bot', { name: 'x' }))).toBe('bot_file_modified')
    expect(codeOf(await w.archive.remove('demo-bot'))).toBe('bot_file_modified')
    expect(readFileSync(file, 'utf8')).toBe(mine)
    expect(configGit(w, 'rev-parse', 'HEAD')).toBe(head)
  })

  test('只改了登记文件的执行位也算没提交的改动', async () => {
    const w = await registered()
    const file = join(w.config, 'bots/demo-bot.yaml')
    chmodSync(file, 0o755)
    expect(codeOf(await w.archive.edit('demo-bot', { name: 'x' }))).toBe('bot_file_modified')
    expect(codeOf(await w.archive.remove('demo-bot'))).toBe('bot_file_modified')
    expect(statSync(file).mode & 0o111).toBe(0o111)
  })

  test('文件换好、还没暂存时又手改：不带进提交，也不丢', async () => {
    const w = await registered()
    const file = join(w.config, 'bots/demo-bot.yaml')
    const bin = join(w.root, 'git-wrapper')
    const once = join(w.root, 'once')
    writeFileSync(
      bin,
      `#!/bin/sh
case "$*" in *update-index*)
  if [ ! -e '${once}' ]; then touch '${once}'; echo '# 我加的' >> '${file}'; fi;;
esac
exec git "$@"
`,
    )
    chmodSync(bin, 0o755)
    const head = configGit(w, 'rev-parse', 'HEAD')
    const archive = createBotArchive({ home: w.home, git: { bin } })
    const r = await archive.edit('demo-bot', { name: '新名字' })
    expect(codeOf(r)).toBe('bot_write_failed')
    expect(configGit(w, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(file, 'utf8')).toContain('# 我加的')
    expect(configGit(w, 'status', '--porcelain')).toBe(' M bots/demo-bot.yaml')
  })

  test('值都没变的保存不写文件：注释、没存进历史的改动都原样留着', async () => {
    const w = await registered()
    const file = join(w.config, 'bots/demo-bot.yaml')
    const text = `# 手写的说明\n${readFileSync(file, 'utf8')}`
    writeFileSync(file, text)
    const before = [configGit(w, 'rev-parse', 'HEAD'), configGit(w, 'status', '--porcelain')]
    expect(before[1]).toBe(' M bots/demo-bot.yaml')
    data(await w.archive.edit('demo-bot', { name: input(w).name }))
    expect(readFileSync(file, 'utf8')).toBe(text)
    expect([configGit(w, 'rev-parse', 'HEAD'), configGit(w, 'status', '--porcelain')]).toEqual(
      before,
    )
  })

  test('提交被拒、期间又手改并暂存、再追加一行：两份都留着', async () => {
    const w = await registered()
    const file = join(w.config, 'bots/demo-bot.yaml')
    writeFileSync(
      join(w.config, '.git/hooks/pre-commit'),
      `#!/bin/sh
unset GIT_INDEX_FILE
echo '# 暂存的' >> '${file}'
git add bots/demo-bot.yaml
echo '# 再加的' >> '${file}'
exit 1
`,
    )
    const r = await w.archive.edit('demo-bot', { name: '新名字' })
    expect(codeOf(r)).toBe('config_commit_failed')
    expect(JSON.stringify(r)).toContain('没能完整撤回')
    expect(r).toMatchObject({ error: { details: { outcome: 'partial' } } })
    const staged = configGit(w, 'show', ':bots/demo-bot.yaml')
    expect(staged).toContain('# 暂存的')
    expect(staged).not.toContain('# 再加的')
    expect(readFileSync(file, 'utf8')).toContain('# 再加的')
  })

  test.each([
    ['没写完的列表', 'roles: [\n'],
    ['超过大小上限', `# ${'x'.repeat(70_000)}\n`],
  ])(
    '登记写坏了、看不出是哪个文件夹（%s）：不能取出和新登记，日报算读不出，别的照常核对',
    async (_, tail) => {
      const w = await registered()
      w.put('MEMORY.md', '记忆')
      data(await w.archive.sync('demo-bot'))
      const other = join(w.root, 'other')
      mkdirSync(other)
      data(await w.archive.add(input(w, { id: 'other', root: other })))
      const file = join(w.config, 'bots/other.yaml')
      const good = readFileSync(file, 'utf8')
      const day = { from: 0, to: 1, now: 1 }
      // 只是别的字段写错、还认得出文件夹的，不挡别的。
      writeFileSync(file, `${good}extra: 1\n`)
      expect(codeOf(await w.archive.export('demo-bot', join(other, 'out')))).toBe(
        'export_target_invalid',
      )
      expect(codeOf(await w.archive.alerts(day))).toBe('ok')

      writeFileSync(file, good + tail)
      expect(codeOf(await w.archive.export('demo-bot', join(other, 'out')))).toBe('invalid_bot')
      expect(readdirSync(other)).toEqual([])
      expect(codeOf(await w.archive.add(input(w, { id: 'two', root: other })))).toBe('invalid_bot')
      expect(codeOf(await w.archive.alerts(day))).toBe('git_failed')
      w.put('MEMORY.md', '记忆二')
      expect(data(await w.archive.sync('demo-bot')).changed).toBe(1)
      // 提交过以后可以移除，移除后就不挡了。
      configGit(w, 'add', '.')
      configGit(w, ...AS_USER, 'commit', '-qnm', 'x')
      data(await w.archive.remove('other'))
      data(await w.archive.export('demo-bot', join(other, 'out')))
    },
  )

  test('写进文件会超过读取上限的名单：新建和修改都不保存，原来的照样能用', async () => {
    const w = await world()
    const exclude = Array.from({ length: 100 }, (_, i) => `${i}-${'x'.repeat(700)}`)
    expect(await rejected(w, input(w, { exclude }))).toEqual(['exclude'])
    // 按字节算：中文一个字三个字节，字数没超也不行。
    const chinese = Array.from({ length: 40 }, (_, i) => `${i}-${'长'.repeat(600)}`)
    expect(await rejected(w, input(w, { exclude: chinese }))).toEqual(['exclude'])
    const append_only = exclude.map((p) => `${p}.md`)
    expect(await rejected(w, input(w, { append_only }))).toEqual(['append_only'])
    data(await w.archive.add(input(w)))
    expect(codeOf(await w.archive.edit('demo-bot', { exclude }))).toBe('invalid_bot')
    expect(data(await w.archive.show('demo-bot')).bot).toEqual(input(w))
    data(await w.archive.remove('demo-bot'))
  })

  test('一份登记读不了：单独列为无效，别的照常核对；日报返回失败', async () => {
    const w = await registered()
    const other = join(w.root, 'other')
    mkdirSync(other)
    data(await w.archive.add(input(w, { id: 'locked', root: other })))
    const file = join(w.config, 'bots/locked.yaml')
    chmodSync(file, 0o000)
    const all = data(await w.archive.list())
    expect(all.bots.map((b) => b.bot.id)).toEqual(['demo-bot'])
    expect(all.invalid.map((b) => b.id)).toEqual(['locked'])
    expect(all.invalid[0]?.message).toContain('读不了')
    data(await w.archive.sync('demo-bot'))
    for (const r of [
      await w.archive.sync('locked'),
      await w.archive.show('locked'),
      await w.archive.edit('locked', { name: 'x' }),
      await w.archive.remove('locked'),
      // 不知道它登记着哪个文件夹，没法判断会不会撞上。
      await w.archive.add(input(w, { id: 'two', root: other })),
    ]) {
      expect(codeOf(r)).toBe('invalid_bot')
      expect(JSON.stringify(r)).not.toContain('EACCES')
    }
    expect(codeOf(await w.archive.alerts({ from: 0, to: 1, now: 1 }))).toBe('git_failed')
    chmodSync(file, 0o644)
    expect(data(await w.archive.alerts({ from: 0, to: 1, now: 1 }))).toEqual([])
    chmodSync(join(w.config, 'bots'), 0o000)
    expect(codeOf(await w.archive.list())).toBe('invalid_bot')
    expect(codeOf(await w.archive.sync('demo-bot'))).toBe('invalid_bot')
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
      expect(out).toMatchObject({ error: { details: { outcome: 'undone' } } })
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
    // 手写的登记还没提交过：移除会让它找不回来，先请他提交。
    expect(codeOf(await w.archive.remove('bad'))).toBe('bot_file_modified')
    configGit(w, 'add', '.')
    configGit(
      w,
      '-c',
      'user.name=测试',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qnm',
      'x',
    )
    data(await w.archive.remove('bad'))
    expect(data(await w.archive.list()).invalid).toHaveLength(2)
    // 登记目录被换成链接时不读链接指向的内容。
    renameSync(join(w.config, 'bots'), join(w.root, 'bots'))
    symlinkSync(join(w.root, 'bots'), join(w.config, 'bots'))
    expect(codeOf(await w.archive.list())).toBe('invalid_bot')
    expect(codeOf(await w.archive.show('demo-bot'))).toBe('bot_not_found')
  })
})

describe('平台进度一节（add-platform-progress D1）', () => {
  /** 只看进度的登记：没有文件夹。 */
  const only = (w: World, progress: BotProgressConfig, id = 'demo-bot'): BotRegistration => {
    const { root: _, ...rest } = input(w, { id })
    return { ...rest, progress }
  }
  const fileOf = (w: World, id = 'demo-bot') => join(w.config, 'bots', `${id}.yaml`)

  test('只登记进度：试读到几件写在结果里，读回来一样；不存档、不核对、不算异常', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    p.gives('open', page([entry('a'), entry('b')]))
    p.gives('recent', page([entry('c', { status: 'done' })]))
    const bot = only(w, p.config())
    expect(data(await w.archive.add(bot))).toEqual({
      bot,
      earlier: null,
      progress: { open: 2, closed: 1 },
    })
    const overview = data(await w.archive.list()).bots[0]
    expect(overview).toEqual({
      bot,
      status: expect.objectContaining({ first_attempt_at: null }),
      head: null,
      skipped: [],
    })
    if (!overview) throw new Error('没有列出')
    expect([botState(overview), botStatusText(overview, 0)]).toEqual([
      'none',
      '只看平台进度，不存档',
    ])
    expect(codeOf(await w.archive.sync('demo-bot'))).toBe('bot_not_archived')
    expect(data(await w.archive.show('demo-bot')).status.last_attempt_at).toBeNull()
    const later = Date.parse('2027-01-20T00:00:00Z')
    expect(data(await w.archive.alerts({ from: 0, to: later, now: later }))).toEqual([])
    expect(codeOf(await w.archive.history('demo-bot'))).toBe('ok')
    expect(data(await w.archive.remove('demo-bot'))).toEqual({ id: 'demo-bot' })
  })

  test('两节都写、改进度、去掉进度；没有文件夹的不能把进度也去掉，也不能写不存的名单和只能补行的文件', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    const both = input(w, { progress: p.config() })
    expect(data(await w.archive.add(both)).bot).toEqual(both)
    w.put('MEMORY.md', '记忆')
    data(await w.archive.sync('demo-bot'))
    const calls = p.calls().length
    // 不改进度的修改不去读平台。
    p.missing('open')
    data(await w.archive.edit('demo-bot', { name: '新名字' }))
    expect(p.calls()).toHaveLength(calls)
    // 改进度要先读得通；读不通时文件不变。
    const text = readFileSync(fileOf(w), 'utf8')
    const refused = await w.archive.edit('demo-bot', { progress: p.config({ platform: '改名' }) })
    expect([codeOf(refused), readFileSync(fileOf(w), 'utf8')]).toEqual(['invalid_bot', text])
    p.gives('open', page([]))
    const renamed = p.config({ platform: '改名' })
    expect(data(await w.archive.edit('demo-bot', { progress: renamed })).progress).toEqual(renamed)
    expect('progress' in data(await w.archive.edit('demo-bot', { progress: null }))).toBe(false)
    expect(readFileSync(fileOf(w), 'utf8').includes('progress:')).toBe(false)

    data(await w.archive.add(only(w, p.config(), 'watcher')))
    expect(codeOf(await w.archive.edit('watcher', { progress: null }))).toBe('invalid_bot')
    expect(codeOf(await w.archive.edit('watcher', { exclude: ['a'] }))).toBe('invalid_bot')
    const noFolder = { ...only(w, p.config(), 'second'), append_only: ['MEMORY.md'] }
    expect(await rejected(w, noFolder)).toEqual(['append_only'])
    const { root: _, ...neither } = input(w, { id: 'nothing' })
    expect(await rejected(w, neither)).toEqual(['root'])
  })

  test('读不通就不登记，写明哪里对不上；命令里像有密钥的不保存，也不去运行', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    p.gives('open', page([entry('a', { status: 'archived' })]))
    expect(await rejected(w, only(w, p.config()))).toEqual(['progress.status'])
    p.missing('open')
    expect(await rejected(w, only(w, p.config()))).toEqual(['progress.open'])
    p.gives('open', page([]))
    const calls = p.calls().length
    const secret = p.config({ open: p.command('open', fakeStripeKey()) })
    expect(await rejected(w, only(w, secret))).toEqual(['progress.open'])
    // 标识占用了、文件夹不对的，也不用等一次试读。
    expect(await rejected(w, input(w, { root: w.home, progress: p.config() }))).toEqual(['root'])
    expect(p.calls()).toHaveLength(calls)
  })

  test('没有文件夹的登记写坏了，不挡着别的 bot；看不出有没有文件夹的照旧挡住', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    data(await w.archive.add(only(w, p.config(), 'watcher')))
    const good = readFileSync(fileOf(w, 'watcher'), 'utf8')
    writeFileSync(fileOf(w, 'watcher'), good.replace('platform: 示例平台', 'platform: ""'))
    expect(data(await w.archive.list()).invalid).toEqual([
      expect.objectContaining({ id: 'watcher', progress: 'only' }),
    ])
    expect(codeOf(await w.archive.alerts({ from: 0, to: 1, now: 1 }))).toBe('ok')
    data(await w.archive.add(input(w)))
    data(await w.archive.remove('demo-bot'))
    for (const [text, progress] of [
      [good.replace('name:', 'rooot: /tmp/x\nname:'), 'also'],
      [good.replace('name:', 'root: tmp\nname:'), 'also'],
      ['id: watcher\nname: 看\n', undefined],
    ] as const) {
      writeFileSync(fileOf(w, 'watcher'), text)
      expect(data(await w.archive.list()).invalid[0]?.progress).toBe(progress)
      expect(codeOf(await w.archive.add(input(w)))).toBe('invalid_bot')
      expect(codeOf(await w.archive.alerts({ from: 0, to: 1, now: 1 }))).not.toBe('ok')
    }
  })

  test('试读到一半被要求停下：不保存，可以稍后再试', async () => {
    const stop = new AbortController()
    stop.abort()
    const w = await world({ progress: { signal: stop.signal } })
    const r = await w.archive.add(only(w, fakePlatform(w.root).config()))
    expect([codeOf(r), existsSync(fileOf(w))]).toEqual(['hub_busy', false])
  })
})
