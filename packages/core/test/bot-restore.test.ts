import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type BotRestoreChoice,
  type BotRestorePlan,
  createBotArchive,
  type Result,
} from '../src/index.ts'
import { cleanup, codeOf, data, registered, type World } from './bot-archive-helpers.ts'
import { fakeStripeKey } from './helpers.ts'

/** 把文件恢复到某一版（add-bot-restore D2–D5）：接上存档、历史和提醒的部分。补行与换文件的细则另有测试。 */

setDefaultTimeout(60_000)
afterEach(cleanup)

const HOUR = 3_600_000
async function save(w: World): Promise<string> {
  w.clock.now = new Date(w.clock.now.getTime() + HOUR)
  const { commit } = data(await w.archive.sync('demo-bot'))
  if (commit === null) throw new Error('应当有新的一版')
  return commit
}
const text = (w: World, path: string) => readFileSync(join(w.bot, path), 'utf8')
const lines = (n: number) => Array.from({ length: n }, (_, i) => `${i}\n`).join('')
const plan = async (w: World, commit: string, path?: string): Promise<BotRestorePlan> =>
  data(await w.archive.restorePlan('demo-bot', commit, path === undefined ? {} : { path }))
const entry = (p: BotRestorePlan, path: string) => p.files.find((f) => f.path === path)
const leftovers = (w: World) => readdirSync(w.bot).filter((n) => n.startsWith('.raindown-restore-'))
/** 看一遍再照着写。 */
async function restore(w: World, commit: string, files: BotRestoreChoice[]) {
  const { base } = await plan(w, commit)
  w.clock.now = new Date(w.clock.now.getTime() + HOUR)
  return w.archive.restore('demo-bot', { commit, base, files })
}
const kinds = async (w: World) =>
  data(
    await w.archive.alerts({
      from: 0,
      to: Number.MAX_SAFE_INTEGER,
      now: w.clock.now.getTime(),
    }),
  ).map(({ kind, path }) => [kind, path])
const statusFile = (w: World) => join(w.home, 'state', 'bot-archive.json')
/** 放回之后、存版读文件夹之前，做一次 `then`：每次读之前都会问要隔多久再读，正好用来插手。 */
function afterRestored(w: World, path: string, content: string, then: () => void) {
  let done = false
  const o = {
    home: w.home,
    now: () => w.clock.now,
    get settleMs() {
      if (!done && existsSync(join(w.bot, path)) && text(w, path) === content) {
        done = true
        then()
      }
      return 5
    },
  }
  w.archive = createBotArchive(o)
}

describe('先看', () => {
  test('只列现在没有的和不同的；没有写入和新版本；后来才有的文件不列', async () => {
    const w = await registered()
    w.put('MEMORY.md', '甲\n乙\n')
    w.put('SOUL.md', '人设\n')
    w.put('gone.md', '没了\n')
    w.put('empty.md', '')
    const first = await save(w)
    w.put('MEMORY.md', '甲\n丙\n')
    w.put('later.md', '后来的')
    unlinkSync(join(w.bot, 'gone.md'))
    unlinkSync(join(w.bot, 'empty.md'))
    const head = w.head()
    const p = await plan(w, first)
    expect(p).toMatchObject({ id: 'demo-bot', commit: first, leftover: null })
    expect(p.files).toEqual([
      {
        path: 'MEMORY.md',
        state: 'differs',
        blocked: null,
        whole: true,
        lines: [{ line: 2, text: '乙', after: 1 }],
        hunks: [
          [
            { kind: 'same', text: '甲' },
            { kind: 'deleted', text: '丙' },
            { kind: 'added', text: '乙' },
          ],
        ],
        truncated: false,
      },
      expect.objectContaining({ path: 'empty.md', state: 'missing', whole: true, hunks: [] }),
      expect.objectContaining({
        path: 'gone.md',
        state: 'missing',
        lines: [],
        hunks: [[{ kind: 'added', text: '没了' }]],
      }),
    ])
    expect([w.head(), readdirSync(w.bot).sort()]).toEqual([
      head,
      ['MEMORY.md', 'SOUL.md', 'later.md'],
    ])
    expect(codeOf(await w.archive.restorePlan('demo-bot', '0'.repeat(40)))).toBe(
      'bot_version_not_found',
    )
  })

  test('差异太长先给一部分；单独要一个就给全，摘要不变', async () => {
    const w = await registered()
    w.put('MEMORY.md', lines(3000))
    w.put('b.md', '旧')
    const first = await save(w)
    w.put('MEMORY.md', '新\n')
    w.put('b.md', '新')
    const all = await plan(w, first)
    expect(entry(all, 'MEMORY.md')?.truncated).toBe(true)
    const one = await plan(w, first, 'MEMORY.md')
    expect(one.files.map((f) => [f.path, f.truncated])).toEqual([['MEMORY.md', false]])
    expect(one.files[0]?.hunks.flat()).toHaveLength(3001)
    expect(one.base).toBe(all.base)
    expect((await plan(w, first, 'nope.md')).files).toEqual([])
  })

  test('不能选的写明原因，不显示内容', async () => {
    const w = await registered()
    const key = fakeStripeKey()
    for (const p of ['key.md', 'big.md', 'bin.md', 'out.md', 'link.md', 'dir.md', 'up/a.md'])
      w.put(p, `旧 ${p}\n`)
    w.put('Case.md', '旧\n')
    w.put('repo/a.md', '旧\n')
    const first = await save(w)
    w.put('key.md', `新 ${key}`)
    w.put('big.md', 'x'.repeat(256 * 1024 + 1))
    w.put('bin.md', Buffer.from([0, 1]))
    data(await w.archive.edit('demo-bot', { exclude: ['out.md'] }))
    for (const p of ['link.md', 'dir.md', 'Case.md']) unlinkSync(join(w.bot, p))
    symlinkSync(join(w.root, 'elsewhere'), join(w.bot, 'link.md'))
    mkdirSync(join(w.bot, 'dir.md'))
    w.put('case.md', '另一个')
    renameSync(join(w.bot, 'up'), join(w.root, 'up'))
    symlinkSync(join(w.root, 'up'), join(w.bot, 'up'))
    mkdirSync(join(w.bot, 'repo/.git'))
    const p = await plan(w, first)
    expect(Object.fromEntries(p.files.map((f) => [f.path, f.blocked]))).toEqual({
      'Case.md': 'path_conflict',
      'big.md': 'too_large',
      'bin.md': 'not_text',
      'dir.md': 'path_conflict',
      'key.md': 'secret',
      'link.md': 'link',
      'out.md': 'excluded',
      'repo/a.md': 'path_conflict',
      'up/a.md': 'path_conflict',
    })
    for (const f of p.files) expect([f.whole, f.lines, f.hunks]).toEqual([false, [], []])
    expect(JSON.stringify(p)).not.toContain(key)
    const r = await w.archive.restore('demo-bot', {
      commit: first,
      base: p.base,
      files: [{ path: 'up/a.md' }],
    })
    expect(codeOf(r)).toBe('bot_restore_blocked')
  })
})

describe('名字', () => {
  test('文件名里有密钥：不给原名、合成一条，被排除和被挡住的也一样；不能选', async () => {
    const w = await registered()
    const key = fakeStripeKey()
    w.put('ok.md', '旧')
    await save(w)
    // 存版不会收这种名字，只会是别人手工提交进历史的。
    const names = [`${key}.md`, `out/${key}.md`, `${key}x/big.md`]
    for (const name of names) {
      const abs = join(w.brain, 'bots/demo-bot', name)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, '正文没有密钥')
    }
    w.git('add', '-A', 'bots')
    w.git(
      ...['-c', 'user.name=测试', '-c', 'user.email=test@example.invalid'],
      ...['commit', '-q', '-m', '手工'],
    )
    const commit = w.head()
    data(await w.archive.edit('demo-bot', { exclude: ['out/'] }))
    w.put(`${key}x/big.md`, 'x'.repeat(256 * 1024 + 1))
    w.put('ok.md', '新')
    const p = await plan(w, commit)
    expect(p.files.map((f) => [f.path, f.blocked, f.whole])).toEqual([
      ['', 'secret', false],
      ['ok.md', null, true],
    ])
    expect(JSON.stringify([p, await plan(w, commit, names[0])])).not.toContain(key)
    for (const path of [...names, '']) {
      const r = await w.archive.restore('demo-bot', { commit, base: p.base, files: [{ path }] })
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).not.toContain(key)
    }
    expect(existsSync(join(w.bot, names[0] as string))).toBe(false)
  })

  test('登记里换了大小写或字符写法，规则照样管用，找回缺失的文件也是', async () => {
    const w = await registered()
    for (const p of ['d/a.md', 'é.md', 'no.md', 'cache/x.md', 'cache/gone.md']) w.put(p, '旧\n')
    const first = await save(w)
    for (const p of ['d/a.md', 'é.md', 'no.md', 'cache/x.md']) w.put(p, '新\n')
    unlinkSync(join(w.bot, 'cache/gone.md'))
    data(
      await w.archive.edit('demo-bot', {
        append_only: ['D/A.md', 'e\u0301.md'],
        exclude: ['NO.md', 'Cache/'],
      }),
    )
    const p = await plan(w, first)
    expect(Object.fromEntries(p.files.map((f) => [f.path, [f.blocked, f.whole]]))).toEqual({
      'cache/gone.md': ['excluded', false],
      'cache/x.md': ['excluded', false],
      'd/a.md': [null, false],
      'no.md': ['excluded', false],
      'é.md': [null, false],
    })
    expect(codeOf(await restore(w, first, [{ path: 'd/a.md' }]))).toBe('bot_restore_blocked')
    data(await w.archive.sync('demo-bot'))
    expect(w.manifest().files.map((f) => f.path)).toEqual(['d/a.md', 'é.md'])
  })
})

describe('放回去', () => {
  test('整份换和补行：先存一版现在的，放回后再存一版，历史写明恢复到哪一版', async () => {
    const w = await registered()
    w.put('MEMORY.md', '甲\n乙\n')
    w.put('skills/s/run.sh', '旧\n')
    w.put('skills/s/lost.sh', '丢\n')
    const first = await save(w)
    w.put('MEMORY.md', '甲\n丙\n')
    w.put('skills/s/run.sh', '坏\n')
    chmodSync(join(w.bot, 'skills/s/run.sh'), 0o755)
    unlinkSync(join(w.bot, 'skills/s/lost.sh'))
    // 这些改动还没存过：恢复之前要先留底。
    const before = w.commits()
    const r = data(
      await restore(w, first, [
        { path: 'MEMORY.md', lines: [2] },
        { path: 'skills/s/run.sh' },
        { path: 'skills/s/lost.sh' },
      ]),
    )
    expect(r).toEqual({
      files: ['MEMORY.md', 'skills/s/run.sh', 'skills/s/lost.sh'],
      not_executable: ['skills/s/lost.sh'],
      saved: 'new',
      commit: w.head(),
      originals: null,
    })
    expect(w.commits()).toBe(before + 2)
    expect(text(w, 'MEMORY.md')).toBe('甲\n乙\n丙\n')
    expect(text(w, 'skills/s/run.sh')).toBe('旧\n')
    expect(statSync(join(w.bot, 'skills/s/run.sh')).mode & 0o777).toBe(0o755)
    expect(leftovers(w)).toEqual([])
    const [latest, kept] = data(await w.archive.history('demo-bot')).versions
    expect(latest?.restored_from).toEqual({ commit: first, at: '2026-12-20T09:00:00.000Z' })
    expect(kept?.restored_from).toBeNull()
    expect(data(await w.archive.diff('demo-bot')).version).toEqual(latest as never)
    expect(w.git('show', `${kept?.commit}:bots/demo-bot/skills/s/run.sh`)).toBe('坏')
    // 临时文件夹来过又走，不留下痕迹。
    expect(data(await w.archive.sync('demo-bot')).commit).toBeNull()
  })

  test('看过之后任何一项变了都不写：文件、文件夹、不存名单、只能补行的文件、换一版', async () => {
    const w = await registered()
    w.put('a.md', '旧\n')
    w.put('b.md', '旧\n')
    const first = await save(w)
    w.put('a.md', '新\n')
    const second = await save(w)
    w.put('a.md', '更新\n')
    const { base } = await plan(w, first)
    const attempt = async (commit = first) =>
      codeOf(await w.archive.restore('demo-bot', { commit, base, files: [{ path: 'a.md' }] }))
    expect(await attempt(second)).toBe('bot_changed')
    // 没选的文件变了也算。
    w.put('b.md', '新\n')
    expect(await attempt()).toBe('bot_changed')
    w.put('b.md', '旧\n')
    expect((await plan(w, first)).base).toBe(base)
    for (const [change, undo] of [
      [{ exclude: ['c.md'] }, { exclude: [] }],
      [{ append_only: ['a.md'] }, { append_only: [] }],
    ]) {
      data(await w.archive.edit('demo-bot', change as object))
      expect(await attempt()).toBe('bot_changed')
      data(await w.archive.edit('demo-bot', undo as object))
    }
    // 内容一样、位置一样，却是另一个文件夹。
    const copy = join(w.root, 'copy')
    execFileSync('cp', ['-R', w.bot, copy])
    renameSync(w.bot, join(w.root, 'old'))
    renameSync(copy, w.bot)
    expect(await attempt()).toBe('bot_changed')
    expect(text(w, 'a.md')).toBe('更新\n')
  })

  test('现在的内容和刚存的那版不同：不换', async () => {
    const w = await registered()
    w.put('a.md', '旧\n')
    const first = await save(w)
    w.put('a.md', '甲\n')
    const { base } = await plan(w, first)
    // 存版时是乙，扫描途中又变回看过的甲：甲没有留底。
    w.put('a.md', '乙\n')
    const bin = join(w.root, 'scan')
    const real = execFileSync('which', ['gitleaks'], { encoding: 'utf8' }).trim()
    const target = join(w.bot, 'a.md')
    writeFileSync(bin, `#!/bin/sh\nprintf '甲\\n' > '${target}'\nexec '${real}' "$@"\n`)
    chmodSync(bin, 0o755)
    const racing = createBotArchive({ home: w.home, settleMs: 5, gitleaksBin: bin })
    const r = await racing.restore('demo-bot', { commit: first, base, files: [{ path: 'a.md' }] })
    expect(codeOf(r)).toBe('bot_changed')
    expect([text(w, 'a.md'), w.stored('a.md').toString()]).toEqual(['甲\n', '乙\n'])
  })

  test('选得不对都不写：没选、重复、没列出的文件和行、只能补行的整份换', async () => {
    const w = await registered()
    w.put('MEMORY.md', '甲\n乙\n')
    w.put('same.md', '一样')
    w.put('skills/s/run.sh', '旧\n')
    const first = await save(w)
    w.put('MEMORY.md', '甲\n丙\n')
    w.put('skills/s/run.sh', '新\n')
    data(await w.archive.edit('demo-bot', { append_only: ['MEMORY.md'] }))
    expect(entry(await plan(w, first), 'MEMORY.md')?.whole).toBe(false)
    for (const files of [
      [],
      [{ path: 'skills/s/run.sh' }, { path: 'skills/s/run.sh' }],
      [{ path: 'same.md' }],
      [{ path: '../out.md' }],
      [{ path: 'MEMORY.md' }],
      [{ path: 'MEMORY.md', lines: [] }],
      [{ path: 'MEMORY.md', lines: [1] }],
      [{ path: 'MEMORY.md', lines: [2, 2] }],
      [{ path: 'skills/s/run.sh', lines: [1] }],
    ] as BotRestoreChoice[][])
      expect([files, codeOf(await restore(w, first, files))]).toEqual([
        files,
        'bot_restore_blocked',
      ])
    expect([text(w, 'MEMORY.md'), text(w, 'skills/s/run.sh')]).toEqual(['甲\n丙\n', '新\n'])
    // 不在了的，就能整份找回来。
    unlinkSync(join(w.bot, 'MEMORY.md'))
    expect(entry(await plan(w, first), 'MEMORY.md')?.whole).toBe(true)
  })

  test('两边各自没有密钥、补行后才凑成一个：不写', async () => {
    const w = await registered()
    const mark = (edge: string) => `-----${edge} RSA PRIVATE ${'KEY'}-----`
    const body = Array.from({ length: 4 }, (_, i) => `${i}aB3dE5fG7hJ9kL1mN`.repeat(3))
    const current = `${mark('BEGIN')}\n乙\n`
    w.put('a.md', ['乙', ...body, mark('END'), ''].join('\n'))
    const first = await save(w)
    w.put('a.md', current)
    expect(entry(await plan(w, first), 'a.md')?.blocked).toBeNull()
    const r = await restore(w, first, [{ path: 'a.md', lines: [2, 3, 4, 5, 6] }])
    expect(r).toMatchObject({
      error: { code: 'bot_restore_blocked', message: expect.stringContaining('密钥') },
    })
    expect(text(w, 'a.md')).toBe(current)
  })

  test('文件夹被清空也能恢复；和最近一版一样时没有新的提交', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆')
    w.put('notes/a.md', '笔记')
    const first = await save(w)
    rmSync(join(w.bot, 'MEMORY.md'))
    rmSync(join(w.bot, 'notes'), { recursive: true })
    expect(codeOf(await w.archive.sync('demo-bot'))).toBe('emptied')
    const r = data(await restore(w, first, [{ path: 'MEMORY.md' }, { path: 'notes/a.md' }]))
    expect(r).toMatchObject({ saved: 'same', commit: null, originals: null })
    expect([w.head(), text(w, 'notes/a.md'), leftovers(w)]).toEqual([first, '笔记', []])
  })

  test('现在的样子存不成就停下；写不进去时恢复原样', async () => {
    const w = await registered()
    w.put('a.md', '旧\n')
    w.put('locked/b.md', '旧\n')
    const first = await save(w)
    w.put('a.md', '新\n')
    w.put('locked/b.md', '新\n')
    chmodSync(join(w.bot, 'locked'), 0o555)
    const files = [{ path: 'a.md' }, { path: 'locked/b.md' }]
    expect(codeOf(await restore(w, first, files))).toBe('bot_restore_failed')
    expect([text(w, 'a.md'), text(w, 'locked/b.md'), leftovers(w)]).toEqual(['新\n', '新\n', []])
    chmodSync(join(w.bot, 'locked'), 0o755)
    const { base } = await plan(w, first)
    mkdirSync(join(w.bot, 'shut'))
    chmodSync(join(w.bot, 'shut'), 0)
    const r = await w.archive.restore('demo-bot', { commit: first, base, files })
    expect([codeOf(r), text(w, 'a.md')]).toEqual(['unreadable', '新\n'])
  })

  test('放回后 bot 用早先打开的旧文件接着写：存成了，原件留着并写明在哪', async () => {
    const w = await registered()
    w.put('a.md', '旧\n')
    const first = await save(w)
    w.put('a.md', '新\n')
    const fd = openSync(join(w.bot, 'a.md'), 'a')
    afterRestored(w, 'a.md', '旧\n', () => writeSync(fd, '后来写的\n'))
    const r = data(await restore(w, first, [{ path: 'a.md' }]))
    closeSync(fd)
    const originals = join(w.bot, leftovers(w)[0] as string)
    expect(r).toMatchObject({ saved: 'new', commit: w.head(), originals })
    expect(readFileSync(join(originals, 'originals/a.md'), 'utf8')).toBe('新\n后来写的\n')
  })

  test('放回后文件夹被整个挪走：没存成，只给原件文件夹的名字，不给已经不在的位置', async () => {
    const w = await registered()
    w.put('a.md', '旧\n')
    const first = await save(w)
    w.put('a.md', '新\n')
    const moved = join(w.root, 'moved')
    afterRestored(w, 'a.md', '旧\n', () => renameSync(w.bot, moved))
    const { saved, originals } = data(await restore(w, first, [{ path: 'a.md' }]))
    expect([saved, originals?.startsWith('.raindown-restore-')]).toEqual(['failed', true])
    expect(readFileSync(join(moved, originals as string, 'originals/a.md'), 'utf8')).toBe('新\n')
  })

  test('有的恢复不了：列出文件和原件在哪', async () => {
    const w = await registered()
    w.put('a.md', '旧\n')
    w.put('locked/b.md', '旧\n')
    const first = await save(w)
    w.put('a.md', '新\n')
    w.put('locked/b.md', '新\n')
    chmodSync(join(w.bot, 'locked'), 0o555)
    const fs = await import('node:fs/promises')
    const real = fs.default.link
    // 第一个换好以后，bot 又写了它；第二个换不进去。
    fs.default.link = (async (from: string, to: string) => {
      await real(from, to)
      if (to === join(w.bot, 'a.md')) writeFileSync(to, 'bot 刚写的\n')
    }) as typeof real
    let r: Result<unknown>
    try {
      r = await restore(w, first, [{ path: 'a.md' }, { path: 'locked/b.md' }])
    } finally {
      fs.default.link = real
    }
    if (r.ok) throw new Error('应当失败')
    const originals = join(w.bot, leftovers(w)[0] as string)
    expect(r.error).toMatchObject({
      code: 'bot_restore_partial',
      message: expect.stringContaining('请核对列出的文件'),
      details: { left: ['a.md'], originals },
    })
    expect(text(w, 'a.md')).toBe('bot 刚写的\n')
    expect((await plan(w, first)).leftover).toBe(originals)
  })
})

describe('历史和提醒', () => {
  /** 旧版 5 行、没有脚本；现在 100 行，恢复会删掉很多行。 */
  async function shrinking() {
    const w = await registered()
    w.put('SOUL.md', lines(5))
    w.put('skills/s/old.sh', '旧')
    const first = await save(w)
    w.put('SOUL.md', lines(100))
    unlinkSync(join(w.bot, 'skills/s/old.sh'))
    await save(w)
    return { w, first, files: [{ path: 'SOUL.md' }, { path: 'skills/s/old.sh' }] }
  }

  test('放回的文件不报大段删除和新脚本；状态里没有这一项的旧文件照样能用；之后再删照报', async () => {
    const { w, first, files } = await shrinking()
    const old = JSON.parse(readFileSync(statusFile(w), 'utf8'))
    delete old['demo-bot'].restored
    writeFileSync(statusFile(w), JSON.stringify(old))
    const { commit } = data(await restore(w, first, files))
    expect(JSON.parse(readFileSync(statusFile(w), 'utf8'))['demo-bot'].restored).toEqual([
      { commit, paths: files.map((f) => f.path) },
    ])
    // 之后的核对不会把它弄丢，也不放进对外的状态。
    data(await w.archive.sync('demo-bot'))
    expect(await kinds(w)).toEqual([])
    expect(data(await w.archive.show('demo-bot')).status).not.toHaveProperty('restored')
    w.put('SOUL.md', lines(100))
    await save(w)
    w.put('SOUL.md', lines(5))
    await save(w)
    expect(await kinds(w)).toEqual([['large_deletion', 'SOUL.md']])
  })

  test('同一版里混进的别的脚本、放回后又被改的文件、疑似密钥照报', async () => {
    const { w, first, files } = await shrinking()
    afterRestored(w, 'SOUL.md', lines(5), () => {
      w.put('skills/s/other.sh', '混进来的')
      w.put('SOUL.md', lines(4))
      w.put('key.md', fakeStripeKey())
    })
    const r = await restore(w, first, files)
    expect(r).toMatchObject({ ok: true, data: { saved: 'new' } })
    expect((await kinds(w)).sort()).toEqual([
      ['large_deletion', 'SOUL.md'],
      ['new_script', 'skills/s/other.sh'],
      ['secret', 'key.md'],
    ])
  })

  test('只在提交说明里写着恢复：照报；指的不是更早的一版就不显示', async () => {
    const { w, first } = await shrinking()
    w.put('SOUL.md', lines(5))
    await save(w)
    const amend = (line: string) =>
      w.git(
        ...['-c', 'user.name=测试', '-c', 'user.email=test@example.invalid'],
        ...['commit', '-q', '--amend', '-m', 'x', '-m', line],
      )
    const from = async () =>
      data(await w.archive.history('demo-bot')).versions[0]?.restored_from?.commit ?? null
    amend(`Raindown-Origin: restore ${first}`)
    expect(await from()).toBe(first)
    expect(await kinds(w)).toEqual([['large_deletion', 'SOUL.md']])
    for (const line of [`restore ${'a'.repeat(40)}`, 'restore', `move ${first}`]) {
      amend(`Raindown-Origin: ${line}`)
      expect(await from()).toBeNull()
    }
  })

  test('放回了但没存成：说清原件在哪，不免提醒；之后自动存上，清掉原件不影响', async () => {
    const { w, first, files } = await shrinking()
    const shut = join(w.bot, 'shut')
    afterRestored(w, 'SOUL.md', lines(5), () => mkdirSync(shut, { mode: 0 }))
    const r = await restore(w, first, files)
    const originals = join(w.bot, leftovers(w)[0] as string)
    expect(data(r)).toMatchObject({ saved: 'failed', commit: null, originals })
    expect(text(w, 'SOUL.md')).toBe(lines(5))
    expect(readFileSync(join(originals, 'originals/SOUL.md'), 'utf8')).toBe(lines(100))
    chmodSync(shut, 0o755)
    expect((await plan(w, first)).leftover).toBe(originals)
    await save(w)
    expect(w.manifest().skipped).toEqual([])
    expect(await kinds(w)).toEqual([
      ['large_deletion', 'SOUL.md'],
      ['new_script', 'skills/s/old.sh'],
    ])
  })
})
