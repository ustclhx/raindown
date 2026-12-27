import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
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
import { botFailureText, createBotArchive, raindownPaths } from '../src/index.ts'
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

  test('改动碰巧和这一轮要写的一样：也停下，不认作自己写的', async () => {
    for (const stage of [false, true]) {
      const w = await stored()
      w.put('a.md', '甲 第二版')
      writeFileSync(join(w.brain, 'bots/demo-bot/a.md'), '甲 第二版')
      if (stage) {
        w.git('add', 'bots/demo-bot/a.md')
        writeFileSync(join(w.brain, 'bots/demo-bot/a.md'), '甲 第一版')
      }
      const before = state(w)
      expect(codeOf(await sync(w))).toBe('archive_modified')
      expect(state(w)).toEqual(before)
    }
  })

  test('只改了执行位（工作区或暂存区）：停下，不丢', async () => {
    const w = await stored()
    const file = join(w.brain, 'bots/demo-bot/a.md')
    w.put('a.md', '甲 第二版')
    w.git('update-index', '--chmod=+x', 'bots/demo-bot/a.md')
    let before = state(w)
    expect(codeOf(await sync(w))).toBe('archive_modified')
    expect(state(w)).toEqual(before)
    w.git('reset', '-q')
    chmodSync(file, 0o755)
    before = state(w)
    expect(codeOf(await sync(w))).toBe('archive_modified')
    expect(state(w)).toEqual(before)
    expect(statSync(file).mode & 0o111).toBe(0o111)
  })

  test('来源没变、存档目录被手改：不说已存好，成功时间不变', async () => {
    const w = await stored()
    const at = data(await w.archive.show('demo-bot')).status.last_success_at
    w.clock.now = new Date(w.clock.now.getTime() + 3_600_000)
    writeFileSync(join(w.brain, 'bots/demo-bot/a.md'), '手改')
    expect(codeOf(await sync(w))).toBe('archive_modified')
    expect(data(await w.archive.show('demo-bot')).status).toMatchObject({
      last_success_at: at,
      failure: 'archive_modified',
    })
  })

  test('访达留下的文件不挡路', async () => {
    const w = await stored()
    w.put('a.md', '甲 第二版')
    writeFileSync(join(w.brain, 'bots/demo-bot/.DS_Store'), 'x')
    expect(data(await sync(w))).toMatchObject({ changed: 1 })
    expect(w.status()).toBe('?? bots/demo-bot/.DS_Store\0')
  })

  test.each(['{}', '{"version":1,"files":[]}', '不是 JSON'])(
    '提交过的清单坏了（%s）：认不出是自己存的，停下，文件都还在',
    async (broken) => {
      const w = await stored()
      writeFileSync(join(w.brain, 'bots/demo-bot/archive.json'), broken)
      writeFileSync(join(w.brain, 'bots/demo-bot/手写.md'), '手写的')
      w.git('add', '.')
      w.git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qnm', 'x')
      w.put('a.md', '甲 第二版')
      const before = state(w)
      expect(codeOf(await sync(w))).toBe('archive_modified')
      expect(state(w)).toEqual(before)
      expect(w.stored('手写.md').toString()).toBe('手写的')
      // 看不出有没有疑似密钥：返回失败，不返回"没有异常"。
      const day = { from: 0, to: Number.MAX_SAFE_INTEGER, now: w.clock.now.getTime() }
      expect(codeOf(await w.archive.alerts(day))).toBe('git_failed')
    },
  )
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

  test('文件名很长（230 个字母）时提交不成，也完整恢复', async () => {
    const w = await registered()
    const long = `${'n'.repeat(230)}.md`
    w.put(long, '第一版')
    w.put('b.md', '乙 第一版')
    data(await sync(w))
    const hook = join(w.brain, '.git/hooks/pre-commit')
    const original = readFileSync(hook, 'utf8')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    w.put(long, '第二版')
    w.put('b.md', '乙 第二版')
    await failsAndRestores(w, () => writeFileSync(hook, original))
  })

  test('有一处恢复不了：明说没恢复干净，其余路径和暂存区照样恢复；按说明处理后能再存', async () => {
    const w = await stored()
    const dir = join(w.brain, 'bots/demo-bot')
    const hook = join(w.brain, '.git/hooks/pre-commit')
    const original = readFileSync(hook, 'utf8')
    writeFileSync(hook, `#!/bin/sh\nchmod 555 '${dir}/b'\nexit 1\n`)
    w.put('a.md', '甲 第二版')
    w.put('b/b.md', '乙 第二版')
    unlinkSync(join(w.bot, 'c/c.md'))
    const index = w.git('ls-files', '-s')
    const r = await sync(w)
    expect(codeOf(r)).toBe('restore_failed')
    expect(readFileSync(join(dir, 'a.md'), 'utf8')).toBe('甲 第一版')
    expect(readFileSync(join(dir, 'c/c.md'), 'utf8')).toBe('丙 第一版')
    expect(w.git('ls-files', '-s')).toBe(index)
    // 下一轮原因不变，不说成是别人改的。
    await sync(w)
    expect(data(await w.archive.show('demo-bot')).status.failure).toBe('restore_failed')
    chmodSync(join(dir, 'b'), 0o755)
    writeFileSync(hook, original)
    w.git('restore', '--source=HEAD', '--staged', '--worktree', 'bots/demo-bot')
    data(await sync(w))
    expect(w.status()).toBe('')
  })

  /** 一个假的 git：第二次列存档目录的暂存区时（检查做完、还没开始换文件）先替使用者做一件事。 */
  async function interleaved(change: string, code = 'archive_modified') {
    const w = await stored()
    const bin = join(w.root, 'git-wrapper')
    const count = join(w.root, 'count')
    writeFileSync(
      bin,
      `#!/bin/sh
case "$*" in *ls-files*)
  echo x >> '${count}'
  if [ "$(wc -l < '${count}')" -eq 2 ]; then (cd '${w.brain}/bots/demo-bot' && ${change}); fi;;
esac
exec git "$@"
`,
    )
    chmodSync(bin, 0o755)
    const archive = createBotArchive({
      home: w.home,
      now: () => w.clock.now,
      settleMs: 5,
      git: { bin },
    })
    w.put('a.md', '甲 第二版')
    w.put('b/b.md', '乙 第二版')
    w.put('new.md', '新的')
    unlinkSync(join(w.bot, 'c/c.md'))
    const head = w.head()
    expect(codeOf(await archive.sync('demo-bot'))).toBe(code)
    expect(w.head()).toBe(head)
    expect(leftovers(w)).toEqual([])
    return { w, dir: join(w.brain, 'bots/demo-bot') }
  }
  test('检查之后、替换之前保存的改动：保留它，别的恢复原样', async () => {
    const { w, dir } = await interleaved(`printf 手改 > b/b.md`)
    expect(readFileSync(join(dir, 'b/b.md'), 'utf8')).toBe('手改')
    expect(w.status()).toBe(' M bots/demo-bot/b/b.md\0')
  })
  test('检查之后、删除之前保存的改动：保留它', async () => {
    const { w, dir } = await interleaved(`printf 手改 > c/c.md`)
    expect(readFileSync(join(dir, 'c/c.md'), 'utf8')).toBe('手改')
    expect(w.status()).toBe(' M bots/demo-bot/c/c.md\0')
  })
  test('检查之后在要新增的位置出现了同名文件：保留它', async () => {
    const { w, dir } = await interleaved(`printf 我的 > new.md`)
    expect(readFileSync(join(dir, 'new.md'), 'utf8')).toBe('我的')
    expect(w.status()).toBe('?? bots/demo-bot/new.md\0')
  })

  test.each([
    ['替换', 'a.md'],
    ['删除', 'c/c.md'],
  ])('检查之后、%s之前手改并取消了读取权限：放回原处，内容还在', async (_, path) => {
    const { w, dir } = await interleaved(
      `printf 手改 > ${path} && chmod 000 ${path}`,
      'write_failed',
    )
    chmodSync(join(dir, path), 0o644)
    expect(readFileSync(join(dir, path), 'utf8')).toBe('手改')
    expect(w.status()).toBe(` M bots/demo-bot/${path}\0`)
  })

  test('撤回时遇到读不了的手改：放回原处，说明没恢复干净，别的照样恢复', async () => {
    const w = await stored()
    const dir = join(w.brain, 'bots/demo-bot')
    writeFileSync(
      join(w.brain, '.git/hooks/pre-commit'),
      `#!/bin/sh\nprintf 手改 > '${dir}/a.md'\nchmod 000 '${dir}/a.md'\nexit 1\n`,
    )
    w.put('a.md', '甲 第二版')
    w.put('b/b.md', '乙 第二版')
    expect(codeOf(await sync(w))).toBe('restore_failed')
    chmodSync(join(dir, 'a.md'), 0o644)
    expect(readFileSync(join(dir, 'a.md'), 'utf8')).toBe('手改')
    expect(w.status()).toBe(' M bots/demo-bot/a.md\0')
  })

  test('放不回原处的手改：留在临时文件夹里，写明原来在哪', async () => {
    const w = await stored()
    const file = join(w.brain, 'bots/demo-bot/a.md')
    // 手改要够大：挪开后核对它得花上几十毫秒，下面才一定赶得上。
    const big = 64 * 1024 * 1024
    writeFileSync(
      join(w.brain, '.git/hooks/pre-commit'),
      `#!/bin/sh\nhead -c ${big} /dev/zero > '${file}'\nexit 1\n`,
    )
    w.put('a.md', '甲 第二版')
    // 撤回时把手改挪开核对的那一瞬间，原位置又有了新文件。
    let edited = false
    let done = false
    const watch = () => {
      if (done) return
      const size = statSync(file, { throwIfNoEntry: false })?.size
      if (size === big) edited = true
      if (edited && size === undefined) {
        writeFileSync(file, '又写的')
        done = true
      } else setImmediate(watch)
    }
    watch()
    const r = await sync(w)
    done = true
    expect(codeOf(r)).toBe('restore_failed')
    expect(readFileSync(file, 'utf8')).toBe('又写的')
    const [kept] = leftovers(w)
    const dir = join(raindownPaths(w.home).state, kept as string)
    const [, name] = /^(old-\d+) 原来是 bots\/demo-bot\/a\.md\n$/.exec(
      readFileSync(join(dir, 'paths.txt'), 'utf8'),
    ) as RegExpExecArray
    expect(statSync(join(dir, name as string)).size).toBe(big)
  })

  test('没恢复干净的说明不叫人整个还原或直接删', () => {
    const doc = readFileSync(join(import.meta.dir, '../../../docs/bot-archive.md'), 'utf8')
    for (const text of [botFailureText('restore_failed'), doc]) {
      expect(text).not.toMatch(/git restore [^`\n]*bots\/<标识>(?!\/<文件>)/)
      expect(text).toContain('复制一份')
      expect(text).toContain('没存完时怎么收拾')
    }
  })

  test('提交不成、期间使用者又改了工作区和暂存区：只撤回自己写的', async () => {
    const w = await stored()
    const dir = join(w.brain, 'bots/demo-bot')
    writeFileSync(
      join(w.brain, '.git/hooks/pre-commit'),
      `#!/bin/sh
printf 手改 > '${dir}/b/b.md'
unset GIT_INDEX_FILE
git add bots/demo-bot/b/b.md
exit 1
`,
    )
    w.put('a.md', '甲 第二版')
    w.put('b/b.md', '乙 第二版')
    expect(codeOf(await sync(w))).toBe('write_failed')
    expect(readFileSync(join(dir, 'b/b.md'), 'utf8')).toBe('手改')
    expect(readFileSync(join(dir, 'a.md'), 'utf8')).toBe('甲 第一版')
    expect(w.status()).toBe('M  bots/demo-bot/b/b.md\0')
  })

  test('正在合并知识库时不提交，恢复原样', async () => {
    const w = await stored()
    w.put('a.md', '甲 第二版')
    const merging = join(w.brain, '.git/MERGE_HEAD')
    writeFileSync(merging, `${w.head()}\n`)
    await failsAndRestores(w, () => unlinkSync(merging))
  })

  test('核对期间登记被移除或改了不存名单：不落盘', async () => {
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
