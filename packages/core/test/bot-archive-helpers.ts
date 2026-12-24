import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type BotArchive,
  type BotManifest,
  createBotArchive,
  initRaindownHome,
  type Result,
  raindownPaths,
} from '../src/index.ts'

/** bot 存档测试共用：临时数据目录、自己造的假 bot 文件夹。 */

const roots: string[] = []
export function cleanup(): void {
  for (const r of roots.splice(0)) {
    execFileSync('chmod', ['-R', 'u+rwx', r])
    rmSync(r, { recursive: true, force: true })
  }
}

export function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
  return r.data
}
export const codeOf = (r: Result<unknown>) => (r.ok ? 'ok' : r.error.code)

export interface World {
  root: string
  home: string
  brain: string
  config: string
  /** 假 bot 的文件夹。 */
  bot: string
  archive: BotArchive
  /** 注入的时钟；测试自己往前拨。 */
  clock: { now: Date }
  put(path: string, content: string | Uint8Array): void
  git(...args: string[]): string
  head(): string
  commits(): number
  status(): string
  stored(path: string): Buffer
  manifest(): BotManifest
}

type Options = Partial<Parameters<typeof createBotArchive>[0]>

export async function world(o: Options = {}): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), 'raindown-bot-'))
  roots.push(root)
  const home = join(root, 'home')
  data(await initRaindownHome(home))
  const bot = join(root, 'demo')
  mkdirSync(bot)
  const { brain, config } = raindownPaths(home)
  const clock = { now: new Date('2026-12-20T08:00:00Z') }
  const run = (args: string[]) =>
    execFileSync('git', ['-c', 'core.quotePath=false', '-C', brain, ...args], {
      maxBuffer: 1 << 28,
    })
  const w: World = {
    root,
    home,
    brain,
    config,
    bot,
    clock,
    archive: createBotArchive({ home, now: () => clock.now, settleMs: 5, ...o }),
    put(path, content) {
      const abs = join(bot, path)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    },
    git: (...args) => run(args).toString('utf8').trimEnd(),
    head: () => w.git('rev-parse', 'HEAD'),
    commits: () => Number(w.git('rev-list', '--count', 'HEAD')),
    status: () => w.git('status', '--porcelain', '-z'),
    // 按树里的对象号读，不把路径放上命令行。
    stored(path) {
      const line = w
        .git('ls-tree', '-r', '-z', 'HEAD')
        .split('\0')
        .find((l) => l.endsWith(`\tbots/demo-bot/${path}`))
      if (!line) throw new Error(`存档里没有 ${path}`)
      return run(['cat-file', 'blob', line.split(/[ \t]/)[2] as string])
    },
    manifest: () => JSON.parse(w.stored('archive.json').toString('utf8')),
  }
  return w
}

/** 登记好 `demo-bot` 的一套。 */
export async function registered(o: Options = {}, exclude: string[] = []): Promise<World> {
  const w = await world(o)
  data(
    await w.archive.add({
      id: 'demo-bot',
      name: '示例 bot',
      root: w.bot,
      exclude,
      append_only: [],
      lists: [],
      roles: [],
    }),
  )
  return w
}

export const skipOf = (w: World, path: string) => w.manifest().skipped.find((s) => s.path === path)
