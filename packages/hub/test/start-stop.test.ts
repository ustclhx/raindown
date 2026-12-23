import { afterAll, beforeAll, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRaindownHome, raindownPaths } from '@raindown/core'
import { openLedger, runHub } from '../src/index.ts'

/**
 * 中枢还在启动时收到停止信号：在启动的每一步各停一次，都要停得干净——退出码 0、没有报错、锁与进程号文件释放，
 * 同一个数据目录马上能再启动。数据目录上次运行在两天前，所以启动时正好要补备份、补日报。
 */

const FIXTURE = join(import.meta.dir, 'fixtures', 'start-stop-hub.ts')
const root = mkdtempSync(join(tmpdir(), 'raindown-start-stop-'))
const template = join(root, 'template')

function run(home: string, stage: string) {
  const child = spawn(process.execPath, [FIXTURE], {
    // 显式环境：不继承会话里的 RAINDOWN_*、CLAUDE_* 变量。
    env: {
      HOME: join(root, 'user'),
      PATH: process.env.PATH ?? '',
      RAINDOWN_HOME: home,
      RAINDOWN_START_STOP_STAGE: stage,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (c: Buffer) => {
    out += c.toString('utf8')
  })
  child.stderr.on('data', (c: Buffer) => {
    err += c.toString('utf8')
  })
  return new Promise<{ exit: number | string; out: string; err: string }>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ exit: code ?? signal ?? 'unknown', out: out.trim(), err: err.trim() })
    })
  })
}

beforeAll(async () => {
  const init = await initRaindownHome(template)
  if (!init.ok) throw new Error(init.error.message)
  expect(await run(template, 'prepare')).toEqual({ exit: 0, out: 'stopped', err: '' })
}, 60_000)

afterAll(() => rmSync(root, { recursive: true, force: true }))

/** 停在这一步时，`hub.started` 写了没有：没走到监听的不该留下启动记录。 */
test.each([
  ['secrets', '读完配置与密钥、还没开库', 'hub_stopped_during_start', false],
  ['ledger', '账本与采样库已打开', 'hub_stopped_during_start', false],
  ['routes', '正在挂接口、马上开始监听', 'hub_stopped_during_start', false],
  ['listening', '已开始监听、正在补备份', 'hub_stopped_during_start', true],
  ['scheduler', '定时器已装好、收件箱还没起', 'hub_stopped_during_start', true],
  ['inbox', '收件箱刚起、正在补日报，后面没有等待了', 'stopped', true],
] as const)(
  '启动到 %s（%s）时收到停止信号：干净退出，能马上再启动',
  async (stage, _what, how, marked) => {
    const home = join(root, stage)
    cpSync(template, home, { recursive: true })
    expect(await run(home, stage)).toEqual({ exit: 0, out: how, err: '' })
    expect(existsSync(raindownPaths(home).hubPid)).toBe(false)

    const ledger = await openLedger(raindownPaths(home).ledgerDb)
    const starts = ledger.eventsAfter(0, {}, 1000).filter((e) => e.type === 'hub.started').length
    ledger.close()
    expect(starts).toBe(marked ? 2 : 1)

    const again = await runHub({ home, port: 0, logger: { info() {}, warn() {} } })
    if (!again.ok) throw new Error(again.error.message)
    try {
      expect((await fetch(`${again.data.url}/v1/health`)).status).toBe(200)
    } finally {
      await again.data.stop()
    }
  },
  60_000,
)
