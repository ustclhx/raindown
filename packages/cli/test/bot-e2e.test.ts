import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import { entry, fakePlatform, page } from '../../core/test/bot-progress-helpers.ts'
import { initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/** bot 存档从头到尾（add-bot-archive 1.6、1.7）：真实中枢、真实的存档实现、命令行；bot 的文件夹是临时造的。 */

useIsolatedEnv({ home: true })
let hub: RunningHub | undefined
const homes: string[] = []
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const h of homes.splice(0)) rmSync(join(h, '..'), { recursive: true, force: true })
})

async function startHub(home: string) {
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
  })
  if (!started.ok) throw new Error(started.error.code)
  hub = started.data
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
}
const bot = async (...argv: string[]) => {
  const r = await runCli(['bot', ...argv], commands)
  return { code: r.exitCode, text: r.stdout, error: r.stderr }
}
/** 文件夹里每个文件的内容、权限和修改时间。 */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue
    const path = join(e.parentPath, e.name)
    const s = statSync(path)
    out[path.slice(root.length + 1)] = `${readFileSync(path, 'hex')} ${s.mode} ${s.mtimeMs}`
  }
  return out
}
const contents = (root: string) =>
  Object.fromEntries(Object.entries(snapshot(root)).map(([k, v]) => [k, v.split(' ')[0]]))

test('登记、核对、看改动、取回旧的一版、文件夹不见了、确认清空、移除；bot 的文件一直没被动过', async () => {
  const home = await initTempHome('raindown-bot-e2e-')
  homes.push(home)
  process.env.RAINDOWN_HOME = home
  const root = join(home, '..', 'demo')
  mkdirSync(join(root, 'skills', 'draw'), { recursive: true })
  mkdirSync(join(root, '记忆'))
  writeFileSync(join(root, 'MEMORY.md'), '第一行\n第二行\n')
  writeFileSync(join(root, '记忆', '每日 笔记.md'), '今天\r\n没有结尾换行')
  writeFileSync(join(root, 'skills', 'draw', 'run.sh'), 'echo hi\n', { mode: 0o755 })
  writeFileSync(join(root, 'AGENTS.md'), '平台生成的\n')
  await startHub(home)
  const brain = raindownPaths(home).brain
  const head = () => execFileSync('git', ['-C', brain, 'rev-parse', 'HEAD']).toString().trim()

  const inside = await bot('add', 'demo-bot', '--name', '示例', '--root', join(home, '..'))
  expect([inside.code, inside.error.startsWith('error[invalid_bot]')]).toEqual([1, true])
  const added = await bot(
    'add',
    'demo-bot',
    '--name',
    '示例',
    '--root',
    root,
    '--exclude',
    'AGENTS.md',
  )
  expect([added.code, added.error, added.text.includes('以前存过')]).toEqual([0, '', false])
  expect((await bot('list')).text).toContain('还没核对过')

  let before = snapshot(root)
  expect((await bot('sync')).text).toContain('新增 3 个')
  const first = head()
  const v1 = contents(root)
  delete v1['AGENTS.md']
  expect((await bot('sync', 'demo-bot')).text).toContain('没有变化')
  expect(head()).toBe(first)
  expect((await bot('list')).text).toContain('已存好')
  expect((await bot('show', 'demo-bot')).text).toContain('AGENTS.md：登记里写了不存')
  expect(snapshot(root)).toEqual(before)
  const report = await runCli(['report', 'show', '--today'], commands)
  expect(report.stdout).toContain('bot 的存档：没有要留意的地方。')

  writeFileSync(join(root, 'MEMORY.md'), '第一行\n改过的\n')
  before = snapshot(root)
  // 中枢重启后自己补跑一轮，不用人来要。
  await hub?.stop()
  await startHub(home)
  for (let i = 0; i < 400 && head() === first; i++) await Bun.sleep(25)
  expect(head()).not.toBe(first)
  const diff = (await bot('diff', 'demo-bot')).text
  expect([diff.includes('- 第二行'), diff.includes('+ 改过的')]).toEqual([true, true])
  const history = (await bot('history', 'demo-bot')).text.trim().split('\n')
  expect(history).toHaveLength(2)
  expect([history[0]?.includes(head()), history[1]?.includes(first)]).toEqual([true, true])

  const out = join(home, '..', 'out')
  expect((await bot('export', 'demo-bot', '--to', out, '--version', first)).error).toBe('')
  expect(contents(out)).toEqual(v1)
  expect(statSync(join(out, 'skills', 'draw', 'run.sh')).mode & 0o111).toBe(0)
  expect((await bot('export', 'demo-bot', '--to', out)).error).toContain('export_target_invalid')
  expect((await bot('export', 'demo-bot', '--to', join(root, 'x'))).code).toBe(2)
  expect((await bot('diff', 'demo-bot', '--version', '0'.repeat(40))).code).toBe(1)
  expect(snapshot(root)).toEqual(before)

  const saved = head()
  renameSync(root, `${root}-moved`)
  expect((await bot('sync', 'demo-bot')).error).toContain('打不开这个 bot 的文件夹')
  expect((await bot('list')).text).toContain('没核对成功')
  renameSync(`${root}-moved`, root)
  for (const name of readdirSync(root)) rmSync(join(root, name), { recursive: true })
  expect((await bot('sync', 'demo-bot')).error).toContain('--accept-empty')
  expect(head()).toBe(saved)
  expect((await bot('sync', 'demo-bot', '--accept-empty')).text).toContain('删掉 3 个')

  expect((await bot('remove', 'demo-bot')).code).toBe(0)
  expect((await bot('sync', 'demo-bot')).code).toBe(1)
  expect((await bot('list')).text).toContain('还没有登记 bot')

  // 搬了家：同一个标识登记新的文件夹，写明以前存过，历史接着往下。
  const moved = join(home, '..', 'demo-new')
  mkdirSync(moved)
  writeFileSync(join(moved, 'MEMORY.md'), '搬过来的\n')
  const again = await bot('add', 'demo-bot', '--name', '示例', '--root', moved)
  expect([again.code, again.text.includes('以前存过 3 版')]).toEqual([0, true])
  expect((await bot('sync', 'demo-bot')).text).toContain('新增 1 个')
  expect((await bot('history', 'demo-bot')).text.trim().split('\n')).toHaveLength(4)

  // 手工改过、没提交的登记不替人带走。
  const file = join(raindownPaths(home).config, 'bots', 'demo-bot.yaml')
  const edited = `${readFileSync(file, 'utf8')}# 手工加的\n`
  writeFileSync(file, edited)
  for (const argv of [
    ['edit', 'demo-bot', '--name', 'x'],
    ['remove', 'demo-bot'],
  ]) {
    expect((await bot(...argv)).error).toStartWith('error[bot_file_modified]')
  }
  expect(readFileSync(file, 'utf8')).toBe(edited)
}, 120_000)

test('平台进度：从文件登记、试读到几件、读不通不登记、改掉、去掉；中枢停机不等试读完', async () => {
  const home = await initTempHome('raindown-bot-progress-')
  homes.push(home)
  process.env.RAINDOWN_HOME = home
  const p = fakePlatform(join(home, '..'))
  const file = join(home, '..', 'progress.yaml')
  const write = (value: unknown) => writeFileSync(file, JSON.stringify(value))
  await startHub(home)
  const add = ['add', 'demo-bot', '--name', '示例']
  expect([(await bot(...add)).code, (await bot(...add, '--progress-file', file)).code]).toEqual([
    2, 2,
  ])

  write({ ...p.config(), items: 'a..b' })
  const wrong = await bot(...add, '--progress-file', file)
  expect([wrong.code, wrong.error.includes('items：只能写点路径')]).toEqual([2, true])
  write(p.config())
  p.gives('open', page([entry('a', { status: '没见过' })]))
  const unread = await bot(...add, '--progress-file', file)
  expect(unread.error).toStartWith('error[invalid_bot]')
  expect(unread.error).toContain('第 1 个事项的状态是“没见过”')
  expect((await bot('list')).text).toContain('还没有登记 bot')

  p.gives('open', page([entry('a'), entry('b')]))
  const added = await bot(...add, '--progress-file', file)
  expect([added.code, added.error]).toEqual([0, ''])
  expect(added.text).toContain('没关的 2 件，最近关了的 0 件')
  expect(added.text.includes('raindown bot sync')).toBe(false)
  expect((await bot('list')).text).toContain('只看平台进度，不存档')
  const shown = (await bot('show', 'demo-bot')).text
  expect([shown.includes('平台进度：从 示例平台 读取'), shown.includes('没有登记文件夹')]).toEqual([
    true,
    true,
  ])
  expect((await bot('sync')).text).toContain('没有要核对的')
  expect((await bot('sync', 'demo-bot')).error).toStartWith('error[bot_not_archived]')

  // 也可以照抄登记文件，写成 progress: 下面一节。
  write({ progress: p.config({ platform: '换了名字' }) })
  expect((await bot('edit', 'demo-bot', '--progress-file', file)).text).toContain(
    '平台进度：从 换了名字',
  )
  expect((await bot('edit', 'demo-bot', '--clear-progress')).error).toContain('root')
  const both = await bot('edit', 'demo-bot', '--clear-progress', '--progress-file', file)
  expect(both.code).toBe(2)

  const started = join(p.dir, 'started')
  write(p.config({ open: ['/bin/sh', '-c', `echo $$ >'${started}'; exec sleep 300`] }))
  const waiting = bot('edit', 'demo-bot', '--progress-file', file)
  for (let i = 0; i < 400 && !existsSync(started); i++) await Bun.sleep(25)
  const pid = Number(readFileSync(started, 'utf8'))
  await hub?.stop()
  hub = undefined
  expect((await waiting).code).not.toBe(0)
  expect(() => process.kill(pid, 0)).toThrow()
}, 60_000)

test('退回：先看不写；整份换和补行各一个，丢了的脚本找回来；看过之后又变了就停下；历史写明退回到哪一版', async () => {
  const home = await initTempHome('raindown-bot-restore-')
  homes.push(home)
  process.env.RAINDOWN_HOME = home
  const root = join(home, '..', 'demo')
  mkdirSync(join(root, 'skills', 'draw'), { recursive: true })
  const at = (path: string) => join(root, path)
  writeFileSync(at('MEMORY.md'), '苹果\n香蕉\n樱桃\n')
  writeFileSync(at('SOUL.md'), '你叫小明\n')
  writeFileSync(at('skills/draw/run.sh'), 'echo hi\n', { mode: 0o755 })
  await startHub(home)
  const add = ['add', 'demo-bot', '--name', '示例', '--root', root, '--append-only', 'MEMORY.md']
  expect((await bot(...add)).error).toBe('')
  expect((await bot('sync', 'demo-bot')).code).toBe(0)
  const first = /[0-9a-f]{40}/.exec((await bot('history', 'demo-bot')).text)?.[0] as string

  writeFileSync(at('MEMORY.md'), '苹果\n新记的\n')
  writeFileSync(at('SOUL.md'), '改坏了\n')
  rmSync(at('skills/draw/run.sh'))
  const before = snapshot(root)
  const look = ['restore', 'demo-bot', '--version', first]
  const seen = await bot(...look)
  expect(seen.error).toBe('')
  expect(seen.text).toContain('2：香蕉（放在现在的第 1 行后面）')
  expect(seen.text).toContain('skills/draw/run.sh（现在没有）')
  expect(snapshot(root)).toEqual(before)
  const baseOf = async () => JSON.parse((await bot(...look, '--json')).text).data.base as string

  const old = await baseOf()
  writeFileSync(at('SOUL.md'), '又改了\n')
  const late = await bot(...look, '--base', old, '--file', 'SOUL.md')
  expect(late.error).toStartWith('error[bot_changed]')
  expect(readFileSync(at('SOUL.md'), 'utf8')).toBe('又改了\n')
  const base = await baseOf()
  const whole = await bot(...look, '--base', base, '--file', 'MEMORY.md')
  expect(whole.error).toContain('只能补行的文件不能整份换')

  const pick = ['--file', 'SOUL.md', '--file', 'skills/draw/run.sh', '--lines', 'MEMORY.md=2']
  const done = await bot(...look, '--base', base, ...pick)
  expect([done.code, done.error]).toEqual([0, ''])
  expect(done.text).toContain('已经放回 3 个文件')
  expect(done.text).toContain('自己加上执行权限：skills/draw/run.sh')
  expect(readFileSync(at('MEMORY.md'), 'utf8')).toBe('苹果\n香蕉\n新记的\n')
  expect(readFileSync(at('SOUL.md'), 'utf8')).toBe('你叫小明\n')
  expect(readFileSync(at('skills/draw/run.sh'), 'utf8')).toBe('echo hi\n')
  expect(readdirSync(root).filter((n) => n.startsWith('.'))).toEqual([])
  const [latest] = (await bot('history', 'demo-bot')).text.split('\n')
  expect(latest).toMatch(/退回到 .+ 那一版；/)
  expect((await bot('diff', 'demo-bot')).text).toMatch(/^退回到 /)
}, 120_000)
