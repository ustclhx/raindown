import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createBotArchive, ok, raindownPaths } from '../src/index.ts'
import { withWriteLock } from '../src/write/lock.ts'
import { cleanup, codeOf, data, registered, type World } from './bot-archive-helpers.ts'
import { fakeStripeKey, snapshot } from './helpers.ts'

/** 看版本、取出与日报提醒（add-bot-archive D7、D9）。 */

setDefaultTimeout(60_000)
afterEach(cleanup)

const HOUR = 3_600_000
/** 时钟往前拨 `hours` 再核对一次，返回新的一版。 */
async function save(w: World, hours = 1): Promise<string> {
  w.clock.now = new Date(w.clock.now.getTime() + hours * HOUR)
  const { commit } = data(await w.archive.sync('demo-bot'))
  if (commit === null) throw new Error('应当有新的一版')
  return commit
}
const lines = (n: number, tag = '') => Array.from({ length: n }, (_, i) => `${tag}${i}\n`).join('')

describe('历史与差异', () => {
  test('新的在前、按页翻；每一版写明改了哪些文件；只从 Git 读', async () => {
    const w = await registered()
    w.put('记忆/a b.md', '一\n二\n')
    w.put('x.md', 'x\n')
    const first = await save(w)
    w.put('记忆/a b.md', '一\n改\n三\n')
    unlinkSync(join(w.bot, 'x.md'))
    const second = await save(w)
    // 知识库里别的提交不算一版。
    writeFileSync(join(w.brain, 'other.txt'), 'x')
    w.git('add', '.')
    w.git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qnm', 'x')
    const other = w.head()
    w.put('new.md', '新')
    const third = await save(w)
    rmSync(join(w.brain, 'bots'), { recursive: true })

    const page = data(await w.archive.history('demo-bot', { limit: 2 }))
    expect(page.versions.map((v) => v.commit)).toEqual([third, second])
    expect(page.more).toBe(true)
    expect(page.versions[1]).toEqual({
      commit: second,
      at: '2026-12-20T10:00:00.000Z',
      files: [
        { path: 'x.md', change: 'deleted', added_lines: 0, deleted_lines: 1 },
        { path: '记忆/a b.md', change: 'changed', added_lines: 2, deleted_lines: 1 },
      ],
      lists: [],
      restored_from: null,
    })
    const rest = data(await w.archive.history('demo-bot', { limit: 2, before: second }))
    expect(rest).toMatchObject({ versions: [{ commit: first }], more: false })
    expect(data(await w.archive.history('demo-bot', { before: first })).versions).toEqual([])

    const diff = data(await w.archive.diff('demo-bot', second))
    expect(diff.version).toEqual(page.versions[1] as never)
    expect(diff.files[1]).toMatchObject({
      path: '记忆/a b.md',
      truncated: false,
      hunks: [
        [
          { kind: 'same', text: '一' },
          { kind: 'deleted', text: '二' },
          { kind: 'added', text: '改' },
          { kind: 'added', text: '三' },
        ],
      ],
    })
    expect(data(await w.archive.diff('demo-bot')).version.commit).toBe(third)
    expect(data(await w.archive.show('demo-bot'))).toMatchObject({
      head: { commit: third, at: '2026-12-20T11:00:00.000Z', files: 2 },
      files: [{ path: 'new.md' }, { path: '记忆/a b.md' }],
    })

    const to = join(w.root, 'out')
    for (const bad of [other, 'HEAD', first.slice(0, 8), '--all', '0'.repeat(40)]) {
      expect(codeOf(await w.archive.diff('demo-bot', bad))).toBe('bot_version_not_found')
      expect(codeOf(await w.archive.export('demo-bot', to, bad))).toBe('bot_version_not_found')
      expect(codeOf(await w.archive.history('demo-bot', { before: bad }))).toBe(
        'bot_version_not_found',
      )
    }
    expect(existsSync(to)).toBe(false)
    expect(codeOf(await w.archive.history('nope'))).toBe('bot_not_found')
    expect(codeOf(await w.archive.diff('../norms'))).toBe('bot_not_found')
  })

  test('不写条数时一页 30 个', async () => {
    const w = await registered()
    const add = (n: number) => {
      const file = join(w.brain, 'bots/demo-bot/a.md')
      mkdirSync(join(w.brain, 'bots/demo-bot'), { recursive: true })
      writeFileSync(file, `${n}`)
      w.git('add', '.')
      w.git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qnm', 'x')
    }
    for (let n = 0; n < 30; n++) add(n)
    const page = data(await w.archive.history('demo-bot'))
    expect([page.versions.length, page.more]).toEqual([30, false])
    add(30)
    const next = data(await w.archive.history('demo-bot'))
    expect([next.versions.length, next.more]).toEqual([30, true])
    const before = next.versions.at(-1)?.commit as string
    const rest = data(await w.archive.history('demo-bot', { before }))
    expect([rest.versions.length, rest.more]).toEqual([1, false])
  })

  test('使用者的 git 设置不影响差异；像分界的正文不会切错；太长的只给前面一部分', async () => {
    const w = await registered()
    w.put('a.md', 'diff --git a/x b/x\n@@ -1 +1 @@\n--- a\n')
    w.put('a2.md', '一\rdiff --git a/x b/x\u2028diff --git 二\n')
    w.put('b.md', lines(3000))
    w.git('config', 'diff.external', '/usr/bin/false')
    w.git('config', 'diff.renames', 'copies')
    w.git('config', 'color.ui', 'always')
    w.git('config', 'log.showSignature', 'true')
    await save(w)
    const [a, a2, b] = data(await w.archive.diff('demo-bot')).files
    expect(a2?.hunks).toEqual([
      [{ kind: 'added', text: '一\rdiff --git a/x b/x\u2028diff --git 二' }],
    ])
    expect(a?.hunks[0]?.map((l) => l.text)).toEqual(['diff --git a/x b/x', '@@ -1 +1 @@', '--- a'])
    expect(b).toMatchObject({ added_lines: 3000, truncated: true })
    expect(b?.hunks[0]).toHaveLength(2000)
  })

  test('还没存过：没有版本，不是出错', async () => {
    const w = await registered()
    expect(data(await w.archive.history('demo-bot'))).toEqual({ versions: [], more: false })
    expect(codeOf(await w.archive.diff('demo-bot'))).toBe('bot_version_not_found')
    expect(data(await w.archive.show('demo-bot'))).toMatchObject({ head: null, files: [] })
  })
})

describe('取出', () => {
  test('较早的一版逐字节取回，不带清单和执行权限，bot 的文件夹不变', async () => {
    const w = await registered()
    w.put('记忆/今天 的事.md', '一\r\n二')
    w.put('skills/s/run.sh', '#!/bin/sh\n')
    chmodSync(join(w.bot, 'skills/s/run.sh'), 0o755)
    const old = await save(w)
    w.put('记忆/今天 的事.md', '改了')
    unlinkSync(join(w.bot, 'skills/s/run.sh'))
    await save(w)
    const source = snapshot(w.bot)
    const to = join(w.root, '取出 来')
    mkdirSync(to)
    expect(data(await w.archive.export('demo-bot', to, old))).toEqual({
      commit: old,
      files: 2,
      bytes: Buffer.byteLength('一\r\n二#!/bin/sh\n'),
    })
    expect([...snapshot(to).keys()].sort()).toEqual(['skills/s/run.sh', '记忆/今天 的事.md'])
    expect(readFileSync(join(to, '记忆/今天 的事.md'), 'utf8')).toBe('一\r\n二')
    expect(statSync(join(to, 'skills/s/run.sh')).mode & 0o111).toBe(0)
    expect(snapshot(w.bot)).toEqual(source)
    expect(readdirSync(w.root).filter((n) => n.startsWith('.'))).toEqual([])
  })

  test('取出途中目标的上级被登记给另一个 bot：不写进去', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    await save(w)
    const other = join(w.root, 'other')
    mkdirSync(other)
    // 读版本内容的那一刻，真的登记一次。
    const script = join(w.root, 'add.ts')
    writeFileSync(
      script,
      `import { createBotArchive } from ${JSON.stringify(join(import.meta.dir, '../src/index.ts'))}
const r = await createBotArchive({ home: ${JSON.stringify(w.home)} }).add(
  { id: 'other', name: '另一个', root: ${JSON.stringify(other)}, exclude: [], append_only: [], lists: [], roles: [] })
if (!r.ok) process.exit(1)
`,
    )
    const bin = join(w.root, 'git-wrapper')
    writeFileSync(
      bin,
      `#!/bin/sh
case "$*" in *cat-file*) '${process.execPath}' '${script}' </dev/null >/dev/null 2>&1;; esac
exec git "$@"
`,
    )
    chmodSync(bin, 0o755)
    const archive = createBotArchive({ home: w.home, git: { bin } })
    const r = await archive.export('demo-bot', join(other, 'out'))
    expect(data(await w.archive.list()).bots.map((b) => b.bot.id)).toEqual(['demo-bot', 'other'])
    expect(codeOf(r)).toBe('export_target_invalid')
    expect(readdirSync(other)).toEqual([])
  })

  test('取出等着写锁：别的写入没完时不动目标', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    await save(w)
    const to = join(w.root, 'out')
    let running: ReturnType<typeof w.archive.export> | undefined
    await withWriteLock(w.home, async () => {
      running = w.archive.export('demo-bot', to)
      await Bun.sleep(1500)
      expect(existsSync(to)).toBe(false)
      expect(readdirSync(w.root).filter((n) => n.startsWith('.'))).toEqual([])
      return ok(undefined)
    })
    data((await running) as never)
    expect(existsSync(join(to, 'MEMORY.md'))).toBe(true)
  })

  test('目标的名字很长也能取；长到不能用时给固定说明', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    await save(w)
    const long = join(w.root, 'n'.repeat(220))
    mkdirSync(long)
    data(await w.archive.export('demo-bot', long))
    expect(readFileSync(join(long, 'MEMORY.md'), 'utf8')).toBe('记忆')
    const r = await w.archive.export('demo-bot', join(w.root, 'n'.repeat(300)))
    expect(codeOf(r)).toBe('export_failed')
    expect(JSON.stringify(r)).not.toContain('nnn')
    // 上一级不让写：同样是固定说明，也不留临时文件夹。
    const locked = join(w.root, 'locked')
    mkdirSync(locked)
    chmodSync(locked, 0o555)
    expect(codeOf(await w.archive.export('demo-bot', join(locked, 'out')))).toBe('export_failed')
    expect(readdirSync(w.root).filter((n) => n.startsWith('.'))).toEqual([])
  })

  test('目标有东西、是文件或链接、在数据目录或 bot 文件夹里（含经链接绕路）：拒绝，原样不变', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    await save(w)
    const full = join(w.root, 'full')
    mkdirSync(full)
    writeFileSync(join(full, 'mine'), '我的')
    const empty = join(w.root, 'empty')
    mkdirSync(empty)
    symlinkSync(empty, join(w.root, 'link'))
    symlinkSync(w.bot, join(w.root, 'way'))
    symlinkSync(w.home, join(w.root, 'homeway'))
    const before = snapshot(w.root)
    for (const to of [
      full,
      join(full, 'mine'),
      join(w.root, 'link'),
      join(w.root, 'no/such'),
      'relative',
      join(w.bot, 'out'),
      join(w.root, 'way/out'),
      join(w.home, 'out'),
      join(w.root, 'homeway/state/out'),
    ])
      expect(codeOf(await w.archive.export('demo-bot', to))).toBe('export_target_invalid')
    expect(snapshot(w.root)).toEqual(before)
    // 经链接到达的普通位置可以用。
    symlinkSync(w.root, join(w.root, 'self'))
    data(await w.archive.export('demo-bot', join(w.root, 'self/out')))
    expect(readFileSync(join(w.root, 'out/MEMORY.md'), 'utf8')).toBe('记忆')
  })
})

describe('日报提醒', () => {
  const all = { from: 0, to: Number.MAX_SAFE_INTEGER }
  const kinds = async (w: World, o: { from: number; to: number }) =>
    data(await w.archive.alerts({ ...o, now: w.clock.now.getTime() })).map(
      ({ key: _, bot, name, ...rest }) => {
        expect([bot, name]).toEqual(['demo-bot', '示例 bot'])
        return rest
      },
    )

  test('大段删除：100 行变 40 行提一次，只在存下它的那段时间里；小改动不提', async () => {
    const w = await registered()
    w.put('MEMORY.md', lines(100))
    w.put('SOUL.md', lines(100))
    w.put('short.md', lines(10))
    await save(w)
    const start = w.clock.now.getTime()
    w.put('MEMORY.md', lines(40))
    w.put('SOUL.md', lines(71))
    w.put('short.md', '')
    await save(w)
    const end = w.clock.now.getTime()
    const expected = [{ kind: 'large_deletion' as const, path: 'MEMORY.md', deleted_lines: 60 }]
    expect(await kinds(w, all)).toEqual(expected)
    expect(await kinds(w, { from: end, to: end + 1000 })).toEqual(expected)
    expect(await kinds(w, { from: start, to: end })).toEqual([])
    const [alert] = data(await w.archive.alerts({ ...all, now: end }))
    expect(alert?.key).not.toContain('MEMORY')
    // 同一个文件再删一次是另一件事。
    w.put('MEMORY.md', lines(5))
    await save(w)
    const again = data(await w.archive.alerts({ ...all, now: end }))
    expect(new Set(again.map((a) => a.key)).size).toBe(2)
  })

  test('一次删掉许多文件只提一条；技能里新增脚本（第一版不算）', async () => {
    const w = await registered()
    for (let i = 0; i < 6; i++) w.put(`m/${i}.md`, lines(50))
    w.put('skills/s/first.sh', 'x')
    await save(w)
    expect(await kinds(w, all)).toEqual([])
    for (let i = 0; i < 3; i++) unlinkSync(join(w.bot, `m/${i}.md`))
    w.put('skills/s/new.py', 'x')
    w.put('skills/s/README.md', 'x')
    await save(w)
    expect(await kinds(w, all)).toEqual([
      { kind: 'large_deletion', deleted_files: 3 },
      { kind: 'new_script', path: 'skills/s/new.py' },
    ])
  })

  test('疑似密钥：仍在的一直报、标识不变；两份日报之间出现又修好的也报', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    w.put('b.md', fakeStripeKey())
    await save(w)
    const later = w.clock.now.getTime() + HOUR
    const secret = [{ kind: 'secret' as const, path: 'b.md' }]
    expect(await kinds(w, { from: later, to: later + 1 })).toEqual(secret)
    const key = async () =>
      data(await w.archive.alerts({ from: later, to: later + 1, now: later }))[0]?.key
    const before = await key()
    w.put('MEMORY.md', '记忆二')
    await save(w)
    expect(await key()).toBe(before)
    const from = w.clock.now.getTime() + 1
    w.put('b.md', '没有了')
    await save(w)
    expect(await kinds(w, { from, to: from + 9 * HOUR })).toEqual([])
    w.put('c.md', fakeStripeKey())
    await save(w)
    w.put('c.md', '也没有了')
    await save(w)
    expect(await kinds(w, { from, to: from + 9 * HOUR })).toEqual([
      { kind: 'secret', path: 'c.md' },
    ])
  })

  test('超过一天没核对成功：从上次成功算；从没成功过的从第一次核对算；还没核对过的不提', async () => {
    const w = await registered()
    const at = w.clock.now.getTime()
    const stale = (now: number) => w.archive.alerts({ from: 0, to: 0, now }).then(data)
    expect(await stale(at + 99 * HOUR)).toEqual([])
    rmSync(w.bot, { recursive: true })
    expect(codeOf(await w.archive.sync('demo-bot'))).toBe('root_unavailable')
    w.clock.now = new Date(at + 5 * HOUR)
    await w.archive.sync('demo-bot')
    expect(await stale(at + 24 * HOUR)).toEqual([])
    const [first] = await stale(at + 25 * HOUR)
    expect(first).toMatchObject({ kind: 'stale', last_success_at: null })
    // 同一次中断，过几天标识也不变。
    expect((await stale(at + 72 * HOUR))[0]?.key).toBe(first?.key as string)
    w.put('MEMORY.md', '记忆')
    await save(w)
    const ok = w.clock.now.getTime()
    expect(await stale(ok + 23 * HOUR)).toEqual([])
    expect(await stale(ok + 25 * HOUR)).toMatchObject([
      { kind: 'stale', last_success_at: new Date(ok).toISOString() },
    ])
  })

  test('读不出来返回错误，不当成没有异常；状态文件丢了当还没核对过', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    await save(w)
    const file = join(raindownPaths(w.home).state, 'bot-archive.json')
    writeFileSync(file, '坏了')
    expect(data(await w.archive.show('demo-bot')).status.last_attempt_at).toBeNull()
    expect(await kinds(w, all)).toEqual([])
    rmSync(join(w.brain, '.git/objects'), { recursive: true })
    const r = await w.archive.alerts({ ...all, now: 0 })
    expect(codeOf(r)).toBe('git_failed')
    expect(JSON.stringify(r)).not.toContain('fatal')
    expect(codeOf(await w.archive.list())).toBe('git_failed')
  })
})
