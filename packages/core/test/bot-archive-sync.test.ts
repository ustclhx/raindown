import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { clashingPaths, readListed } from '../src/bot-archive/collect.ts'
import { createBotArchive, raindownPaths, searchIndex } from '../src/index.ts'
import {
  cleanup,
  codeOf,
  data,
  registered,
  skipOf,
  type World,
  world,
} from './bot-archive-helpers.ts'
import { fakeStripeKey, snapshot, treeContents } from './helpers.ts'

/** 收集与存放（add-bot-archive D3、D4）。 */

setDefaultTimeout(60_000)
afterEach(cleanup)

const sync = (w: World, o?: { acceptEmpty?: boolean }) => w.archive.sync('demo-bot', o)

/** 核对没成：原因对得上，存档和工作区都没有变。 */
async function expectFailure(w: World, reason: string, o?: { acceptEmpty?: boolean }) {
  const before = { head: w.head(), tree: treeContents(w.brain), status: w.status() }
  const r = await sync(w, o)
  expect(codeOf(r)).toBe(reason)
  expect({ head: w.head(), tree: treeContents(w.brain), status: w.status() }).toEqual(before)
  return r
}

describe('按版本存下文字', () => {
  test('两家目录结构不同的 bot 都能存，各按自己的不存名单', async () => {
    const w = await registered({}, ['AGENTS.md', 'cache/'])
    w.put('AGENTS.md', '平台生成')
    w.put('cache/a.md', '缓存')
    w.put('MEMORY.md', '记忆')
    const other = join(w.root, 'other')
    mkdirSync(join(other, 'notes'), { recursive: true })
    writeFileSync(join(other, 'SOUL.md'), '人设')
    writeFileSync(join(other, 'notes/day.md'), '一天')
    data(
      await w.archive.add({
        id: 'other-bot',
        name: '另一个',
        root: other,
        exclude: ['notes/'],
        append_only: [],
        lists: [],
        roles: [],
      }),
    )
    data(await sync(w))
    data(await w.archive.sync('other-bot'))
    expect(w.manifest().files.map((f) => f.path)).toEqual(['MEMORY.md'])
    expect(w.manifest().skipped).toEqual([
      { path: 'AGENTS.md', reason: 'excluded', count: 1 },
      { path: 'cache/', reason: 'excluded', count: 1 },
    ])
    expect(w.git('ls-tree', '-r', '--name-only', 'HEAD', 'bots/other-bot/').split('\n')).toEqual([
      'bots/other-bot/SOUL.md',
      'bots/other-bot/archive.json',
    ])
  })

  test('改了一行记忆：恰好多一次提交，只含这个 bot 的路径，log.md 与 index.md 不变', async () => {
    const w = await registered()
    w.put('MEMORY.md', '一\n二\n')
    w.put('skills/say/run.sh', '#!/bin/sh\necho hi\n')
    chmodSync(join(w.bot, 'skills/say/run.sh'), 0o755)
    data(await sync(w))
    const [log, index] = ['log.md', 'index.md'].map((f) => readFileSync(join(w.brain, f), 'utf8'))
    const commits = w.commits()
    w.put('MEMORY.md', '一\n三\n')
    const source = snapshot(w.bot)
    expect(data(await sync(w))).toMatchObject({ changed: 1, added: 0, deleted: 0 })
    expect(w.commits()).toBe(commits + 1)
    expect(w.git('show', '--name-only', '--format=%an|%s', 'HEAD').split(/\n+/)).toEqual([
      'Raindown (system)|archive(system): demo-bot 改 1 增 0 删 0',
      'bots/demo-bot/MEMORY.md',
      'bots/demo-bot/archive.json',
    ])
    expect(readFileSync(join(w.brain, 'log.md'), 'utf8')).toBe(log as string)
    expect(readFileSync(join(w.brain, 'index.md'), 'utf8')).toBe(index as string)
    expect(w.status()).toBe('')
    // 脚本不带执行权限；bot 的文件夹原样没动。
    expect(w.git('ls-tree', '-r', 'HEAD', 'bots/')).not.toContain('100755')
    expect(lstatSync(join(w.brain, 'bots/demo-bot/skills/say/run.sh')).mode & 0o111).toBe(0)
    expect(snapshot(w.bot)).toEqual(source)
  })

  test('连着核对 96 轮没有变化：没有新提交，核对时间更新到最近一次', async () => {
    const w = await registered({ settleMs: 0 })
    w.put('MEMORY.md', '记忆')
    w.put('.hidden/x', 'x')
    data(await sync(w))
    const [head, tree] = [w.head(), treeContents(w.brain)]
    for (let i = 0; i < 96; i++) {
      w.clock.now = new Date(w.clock.now.getTime() + 15 * 60_000)
      // 天天在变的日志不是文字：不为它存一版。
      w.put(`data/${i}.jsonl`, '{}')
      if (i === 0) {
        // 第一次出现一个没存的目录要写进清单。
        data(await sync(w))
        expect(skipOf(w, 'data')).toEqual({ path: 'data', reason: 'not_text', count: 1 })
        continue
      }
      expect(data(await sync(w)).commit).toBeNull()
    }
    expect(w.git('rev-list', '--count', `${head}..HEAD`)).toBe('1')
    const { status } = data(await w.archive.show('demo-bot'))
    expect(status).toMatchObject({
      last_success_at: '2026-12-21T08:00:00.000Z',
      last_attempt_at: '2026-12-21T08:00:00.000Z',
      first_attempt_at: '2026-12-20T08:00:00.000Z',
      failure: null,
      consecutive_failures: 0,
      lists: [],
    })
    expect(tree.size).toBe(treeContents(w.brain).size)
  }, 120_000)

  test('中文与空格的名字、CRLF 与没有末尾换行，逐字节存下', async () => {
    const w = await registered()
    const files: Record<string, string> = {
      '记忆/今天 的事.md': '一\r\n二\r\n三',
      'a b/"引号" \'.md': 'x',
      'e\u0301.md': '组合字符',
    }
    for (const [p, c] of Object.entries(files)) w.put(p, c)
    // 使用者自己的转换与忽略规则不影响存档。
    writeFileSync(join(w.brain, '.gitattributes'), '*.md text eol=lf -diff\n')
    writeFileSync(join(w.brain, '.gitignore'), 'bots/\n')
    w.git('config', 'core.autocrlf', 'true')
    data(await sync(w))
    for (const [p, c] of Object.entries(files)) {
      expect(w.stored(p).toString('utf8')).toBe(c)
      expect(readFileSync(join(w.brain, 'bots/demo-bot', p), 'utf8')).toBe(c)
    }
    expect(data(await sync(w)).commit).toBeNull()
  })

  test('只改了大小写的改名、文件变成目录、删到没有文件的目录', async () => {
    const w = await registered()
    w.put('Memory.md', '记忆')
    w.put('note.md', '笔记')
    w.put('old/x.md', '旧')
    data(await sync(w))
    renameSync(join(w.bot, 'Memory.md'), join(w.bot, 'tmp'))
    renameSync(join(w.bot, 'tmp'), join(w.bot, 'MEMORY.md'))
    unlinkSync(join(w.bot, 'note.md'))
    w.put('note.md/in.md', '里面')
    rmSync(join(w.bot, 'old'), { recursive: true })
    expect(data(await sync(w))).toMatchObject({ changed: 0, added: 2, deleted: 3 })
    expect(w.manifest().files.map((f) => f.path)).toEqual(['MEMORY.md', 'note.md/in.md'])
    expect(existsSync(join(w.brain, 'bots/demo-bot/old'))).toBe(false)
    expect(w.status()).toBe('')
  })

  test('存档提交之后检索不重建索引，也查不到存档', async () => {
    const w = await registered()
    const db = join(raindownPaths(w.home).state, 'index.db')
    data(await searchIndex(w.home, { query: '独特的词语' }))
    const before = readFileSync(db)
    w.put('MEMORY.md', '独特的词语')
    data(await sync(w))
    expect(data(await searchIndex(w.home, { query: '独特的词语' })).results).toEqual([])
    expect(readFileSync(db).equals(before)).toBe(true)
  })
})

describe('存什么、没存什么', () => {
  test('每种没存的原因都写进清单；不进链接、嵌套仓库和隐藏目录', async () => {
    const w = await registered()
    const outside = join(w.root, 'outside.md')
    writeFileSync(outside, '外面的内容')
    w.put('MEMORY.md', 'ok')
    w.put('.env', 'x')
    w.put('memory/.a.md', 'x')
    w.put('memory/.b.md', 'x')
    symlinkSync(outside, join(w.bot, 'link.md'))
    symlinkSync(w.root, join(w.bot, 'dirlink'))
    w.put('repo/.git/HEAD', 'x')
    w.put('repo/README.md', 'x')
    w.put('photo.png', 'x')
    w.put('bad.md', new Uint8Array([0xff, 0xfe, 0x41]))
    w.put('skills/s/tool.py', 'print(1)')
    w.put('skills/s/icon.bin', new Uint8Array([1, 0, 2]))
    w.put('big.md', 'a'.repeat(256 * 1024 + 1))
    w.put('edge.md', 'a'.repeat(256 * 1024))
    w.put('back\\slash.md', 'x')
    w.put('ctl\u0007.md', 'x')
    w.put('archive.json', '{}')
    data(await sync(w))
    const m = w.manifest()
    expect(m.files.map((f) => f.path)).toEqual(['MEMORY.md', 'edge.md', 'skills/s/tool.py'])
    expect(m.skipped).toEqual([
      { path: '', reason: 'hidden', count: 1 },
      { path: '', reason: 'not_text', count: 2 },
      { path: 'archive.json', reason: 'bad_name', count: 1 },
      { path: 'back\\slash.md', reason: 'bad_name', count: 1 },
      { path: 'big.md', reason: 'too_large', count: 1 },
      { path: 'ctl\u0007.md', reason: 'bad_name', count: 1 },
      { path: 'dirlink', reason: 'link', count: 1 },
      { path: 'link.md', reason: 'link', count: 1 },
      { path: 'memory', reason: 'hidden', count: 2 },
      { path: 'repo/', reason: 'link', count: 1 },
      { path: 'skills/s', reason: 'not_text', count: 1 },
    ])
    expect(w.git('grep', '-c', '', 'HEAD', '--', 'bots/')).not.toContain('外面')
  })

  test('只有大小写不同的重名（含目录段、字符组合方式）两边都不存', () => {
    expect([
      ...clashingPaths(['a.md', 'A.md', 'Notes/x.md', 'notes/y.md', 'é.md', 'e\u0301.md', 'b.md']),
    ]).toEqual(['a.md', 'A.md', 'Notes/x.md', 'notes/y.md', 'é.md', 'e\u0301.md'])
    expect(clashingPaths(['a/x.md', 'a/y.md', 'b/x.md']).size).toBe(0)
  })

  test('i.md 和 ı.md 是两个文件：两份都存，只排除一份时另一份照存', async () => {
    const w = await registered()
    w.put('i.md', '有点')
    w.put('ı.md', '无点')
    data(await w.archive.sync('demo-bot'))
    expect(w.manifest().files.map((f) => f.path)).toEqual(['i.md', 'ı.md'])
    data(await w.archive.edit('demo-bot', { exclude: ['i.md'] }))
    data(await w.archive.sync('demo-bot'))
    expect(w.manifest().files.map((f) => f.path)).toEqual(['ı.md'])
  })

  test('区分大小写的磁盘上：重名的记成名字不能用，其余照存', async () => {
    const w = await registered()
    w.put('MEMORY.md', 'ok')
    w.put('a.md', '小')
    // 不区分大小写的磁盘造不出这种重名，由上一条的判定函数覆盖。
    if (existsSync(join(w.bot, 'A.md'))) return
    w.put('A.md', '大')
    data(await sync(w))
    expect(w.manifest().files.map((f) => f.path)).toEqual(['MEMORY.md'])
    expect(skipOf(w, 'a.md')?.reason).toBe('bad_name')
    expect(skipOf(w, 'A.md')?.reason).toBe('bad_name')
  })

  test('列完之后文件被换成链接：不读链接指向的内容', async () => {
    const w = await world()
    w.put('a.md', '原来')
    const abs = join(w.bot, 'a.md')
    const stamp = lstatSync(abs, { bigint: true })
    expect((await readListed(abs, stamp))?.toString()).toBe('原来')
    const outside = join(w.root, 'outside.md')
    writeFileSync(outside, '外面')
    unlinkSync(abs)
    symlinkSync(outside, abs)
    expect(await readListed(abs, stamp)).toBeNull()
    // 换成同样大小、同样修改时间的另一个文件也认得出。
    unlinkSync(abs)
    writeFileSync(abs, '假的')
    utimesSync(abs, Number(stamp.atimeMs) / 1000, Number(stamp.mtimeMs) / 1000)
    expect(await readListed(abs, stamp)).toBeNull()
  })

  test('两次列清单之间被换成链接：记为链接，外面的内容不进存档', async () => {
    const w = await registered({ settleMs: 150 })
    w.put('MEMORY.md', 'ok')
    w.put('a.md', '原来')
    const outside = join(w.root, 'outside.md')
    writeFileSync(outside, '外面')
    const running = sync(w)
    await Bun.sleep(75)
    unlinkSync(join(w.bot, 'a.md'))
    symlinkSync(outside, join(w.bot, 'a.md'))
    data(await running)
    expect(w.manifest().files.map((f) => f.path)).toEqual(['MEMORY.md'])
    expect(skipOf(w, 'a.md')?.reason).toBe('link')
  })
})

describe('疑似密钥', () => {
  test('一个文件命中：另外两个照存，它保留上一版；密钥不出现在任何地方', async () => {
    const w = await registered()
    for (const f of ['a.md', 'b.md', 'c.md']) w.put(f, `${f} 第一版\n`)
    data(await sync(w))
    const key = fakeStripeKey()
    w.put('a.md', 'a 第二版\n')
    w.put('b.md', `b 第二版\n${key}\n`)
    w.put('c.md', 'c 第二版\n')
    w.put('new.md', `新文件 ${key}`)
    const r = await sync(w)
    expect(data(r)).toMatchObject({ changed: 2, added: 0, deleted: 0 })
    expect(w.stored('a.md').toString()).toBe('a 第二版\n')
    expect(w.stored('b.md').toString()).toBe('b.md 第一版\n')
    expect(w.stored('c.md').toString()).toBe('c 第二版\n')
    // 清单里写的是存档里实际的内容；上一版没有的只记一笔。
    const m = w.manifest()
    expect(m.files.map((f) => f.path)).toEqual(['a.md', 'b.md', 'c.md'])
    expect(m.files[1]?.bytes).toBe(w.stored('b.md').length)
    for (const path of ['b.md', 'new.md'])
      expect(skipOf(w, path)).toEqual({
        path,
        reason: 'secret',
        count: 1,
        rules: ['stripe-access-token'],
      })
    const everything = [
      JSON.stringify(r),
      JSON.stringify(await w.archive.show('demo-bot')),
      JSON.stringify(await w.archive.diff('demo-bot')),
      w.git('log', '-p', '--all'),
      ...[...snapshot(w.home).values()].map((v) => Buffer.from(v.content, 'base64').toString()),
    ].join('\n')
    expect(everything).not.toContain(key)
    // 没改掉之前，再核对不重复存；改掉之后存上。
    expect(data(await sync(w)).commit).toBeNull()
    w.put('b.md', 'b 第三版\n')
    unlinkSync(join(w.bot, 'new.md'))
    data(await sync(w))
    expect(w.stored('b.md').toString()).toBe('b 第三版\n')
    expect(w.manifest().skipped).toEqual([])
  })

  test('拆在两个文件里的密钥不算命中；被 gitleaks 按名字或开头跳过的文件照样扫', async () => {
    const w = await registered()
    const key = fakeStripeKey()
    w.put('1.md', key.slice(0, 12))
    w.put('2.md', key.slice(12))
    w.put('skills/s/icon.svg', `<svg id="${key}"/>`)
    w.put('skills/s/package-lock.json', `{"k":"${key}"}`)
    w.put('skills/s/doc.txt', `%PDF-1.4\n${key}\n`)
    w.put('skills/node_modules/x.js', `// ${key}\n`)
    data(await sync(w))
    expect(w.manifest().files.map((f) => f.path)).toEqual(['1.md', '2.md'])
    expect(w.manifest().skipped.map((s) => [s.path, s.reason])).toEqual([
      ['skills/node_modules/x.js', 'secret'],
      ['skills/s/doc.txt', 'secret'],
      ['skills/s/icon.svg', 'secret'],
      ['skills/s/package-lock.json', 'secret'],
    ])
  })

  test('名字本身像密钥：只记个数，名字不写进清单', async () => {
    const w = await registered()
    const key = fakeStripeKey()
    w.put('MEMORY.md', 'ok')
    w.put(`${key}.md`, 'x')
    w.put(`${key}/pic.png`, 'x')
    data(await sync(w))
    expect(w.manifest().files.map((f) => f.path)).toEqual(['MEMORY.md'])
    expect(w.manifest().skipped).toEqual([
      { path: '', reason: 'not_text', count: 1 },
      { path: '', reason: 'secret', count: 1, rules: ['stripe-access-token'] },
    ])
    expect(w.git('log', '-p', '--name-only', '--all')).not.toContain(key)
    expect(data(await sync(w)).commit).toBeNull()
  })

  test('唯一的文件命中密钥：保留的旧文件算"有文件"，不当成清空', async () => {
    const w = await registered()
    w.put('MEMORY.md', '第一版')
    data(await sync(w))
    w.put('MEMORY.md', fakeStripeKey())
    data(await sync(w, { acceptEmpty: true }))
    expect(w.stored('MEMORY.md').toString()).toBe('第一版')
  })

  test('gitleaks 用不了、报告归不到文件上：整轮失败，不带扫描器的输出', async () => {
    const w = await registered()
    w.put('MEMORY.md', '第一版')
    data(await sync(w))
    w.put('MEMORY.md', '第二版')
    const fake = join(w.root, 'fake-gitleaks')
    const script = (out: string, code: number) =>
      writeFileSync(fake, `#!/bin/sh\necho 内部输出 >&2\necho '${out}'\nexit ${code}\n`, {
        mode: 0o755,
      })
    script('', 0)
    const bins: [string, () => void][] = [
      [join(w.root, 'nope'), () => {}],
      [fake, () => script('坏了', 2)],
      [fake, () => script('[{"RuleID":"x","File":"somewhere/else"}]', 1)],
      [fake, () => script('[{"RuleID":"x","File":"c/99"}]', 1)],
    ]
    for (const [gitleaksBin, prepare] of bins) {
      prepare()
      const broken = createBotArchive({ home: w.home, settleMs: 0, gitleaksBin })
      const r = await expectFailure({ ...w, archive: broken }, 'secret_scan_unavailable')
      expect(JSON.stringify(r)).not.toContain('内部输出')
    }
  })
})

describe('读不到不等于删光了', () => {
  test('文件夹被挪走、换成链接：存档不变，状态写明原因和上次成功的时间', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    data(await sync(w))
    const moved = join(w.root, 'moved')
    renameSync(w.bot, moved)
    w.clock.now = new Date('2026-12-20T09:00:00Z')
    await expectFailure(w, 'root_unavailable')
    symlinkSync(moved, w.bot)
    // 确认清空也不能让它把"打不开"存成清空。
    await expectFailure(w, 'root_unavailable', { acceptEmpty: true })
    expect(data(await w.archive.show('demo-bot')).status).toMatchObject({
      last_success_at: '2026-12-20T08:00:00.000Z',
      last_attempt_at: '2026-12-20T09:00:00.000Z',
      failure: 'root_unavailable',
      consecutive_failures: 2,
      lists: [],
    })
    unlinkSync(w.bot)
    renameSync(moved, w.bot)
    data(await sync(w))
    expect(data(await w.archive.show('demo-bot')).status).toMatchObject({
      failure: null,
      consecutive_failures: 0,
      lists: [],
    })
  })

  test('一个子目录或一个文件读不了：整轮失败，那里的内容不变', async () => {
    const w = await registered()
    w.put('MEMORY.md', '第一版')
    w.put('memory/a.md', '里面')
    data(await sync(w))
    w.put('MEMORY.md', '第二版')
    chmodSync(join(w.bot, 'memory'), 0)
    await expectFailure(w, 'unreadable')
    chmodSync(join(w.bot, 'memory'), 0o755)
    chmodSync(join(w.bot, 'memory/a.md'), 0)
    await expectFailure(w, 'unreadable')
    chmodSync(join(w.bot, 'memory/a.md'), 0o644)
    data(await sync(w))
    expect(w.stored('memory/a.md').toString()).toBe('里面')
  })

  test('能打开但没有可存的：保留上一版，本人确认后才存成清空；确认时又有文件就照常存', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    w.put('b.md', 'b')
    data(await sync(w))
    unlinkSync(join(w.bot, 'MEMORY.md'))
    unlinkSync(join(w.bot, 'b.md'))
    w.put('pic.png', 'x')
    await expectFailure(w, 'emptied')
    w.put('b.md', '回来了')
    expect(data(await sync(w, { acceptEmpty: true }))).toMatchObject({ changed: 1, deleted: 1 })
    unlinkSync(join(w.bot, 'b.md'))
    await expectFailure(w, 'emptied')
    expect(data(await sync(w, { acceptEmpty: true }))).toMatchObject({ deleted: 1 })
    expect(w.manifest().files).toEqual([])
    // 已经是清空的，之后不再要求确认。
    expect(data(await sync(w)).commit).toBeNull()
  })

  test('核对时一直在写：放弃这一轮；只变一次的重读后照存', async () => {
    const w = await registered({ settleMs: 60 })
    w.put('MEMORY.md', '第一版')
    data(await sync(w))
    let n = 0
    const timer = setInterval(() => w.put('MEMORY.md', `正在写 ${n++}`), 10)
    try {
      await expectFailure(w, 'unstable')
    } finally {
      clearInterval(timer)
    }
    const running = sync(w)
    await Bun.sleep(30)
    w.put('MEMORY.md', '写完了')
    data(await running)
    expect(w.stored('MEMORY.md').toString()).toBe('写完了')
  })

  test('超过 3000 个文件或 32 MiB：整轮失败，上一版不动', async () => {
    const w = await registered({ settleMs: 0 })
    w.put('MEMORY.md', '记忆')
    data(await sync(w))
    for (let i = 0; i < 3000; i++) w.put(`n/${i}.md`, 'x')
    await expectFailure(w, 'archive_too_large')
    rmSync(join(w.bot, 'n'), { recursive: true })
    for (let i = 0; i < 129; i++) w.put(`n/${i}.md`, 'x'.repeat(256 * 1024))
    await expectFailure(w, 'archive_too_large')
  })
})
