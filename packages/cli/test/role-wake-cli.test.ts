import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPrincipal, raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '../../hub/src/index.ts'
import {
  cleanRoots,
  commitPrincipals,
  principalPath,
  roleHome,
  writePrincipal,
} from '../../hub/test/roles-fixtures.ts'
import { testWakeSender } from '../../hub/test/wake-test-wiring.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'
import { main } from './role-session-fixtures.ts'

/**
 * `raindown role add|edit` 的叫醒选项与 `raindown role wake`（add-bot-access D7、D16；3B1.1、3B1.2、3B1.5）：
 * 真实中枢（随机端口）、真实命令行解析。选项按 D7 的编辑语义经中枢的 `applyWakeEdit` 组装；
 * 以连字符开头、带空格、带单引号的参数原样写进文件并原样交给进程。
 */

useIsolatedEnv({ home: true })
const roots: string[] = []
let hub: RunningHub | undefined
let stopSender: (() => Promise<void>) | undefined
afterEach(async () => {
  await hub?.stop()
  await stopSender?.()
  hub = undefined
  stopSender = undefined
  cleanRoots(roots)
})

async function setup() {
  const home = await roleHome(roots, 'raindown-wake-cli-')
  writePrincipal(home, 'self', { kind: 'automated' })
  commitPrincipals(home)
  const sender = testWakeSender(home)
  stopSender = () => sender.stop()
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
    wakeTest: (role) => sender.test(role),
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  process.env.RAINDOWN_HOME = home
  // 记下收到的参数的脚本：每个参数后跟一个 NUL，写进固定文件。
  const dir = mkdtempSync(join(tmpdir(), 'raindown-wake-cli-bin-'))
  roots.push(dir)
  const out = join(dir, 'argv.bin')
  const script = join(dir, 'record-argv')
  writeFileSync(script, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > '${out}'\n`)
  chmodSync(script, 0o755)
  const argv = () =>
    existsSync(out) ? readFileSync(out, 'utf8').split('\0').slice(0, -1) : (null as null)
  return { home, script, argv }
}

const cli = async (...argv: string[]) => {
  const r = await runCli([...argv, '--json'], commands)
  return { code: r.exitCode, doc: JSON.parse(r.stdout || r.stderr) }
}
const fileOf = (home: string, id: string) => readFileSync(principalPath(home, id), 'utf8')
const ADD = [
  'role',
  'add',
  'aa',
  '--name',
  '收通知',
  '--kind',
  'automated',
  '--workspace',
  'ws/demo',
]

describe('raindown role add|edit 的叫醒选项', () => {
  test('真实外壳里写的 --wake-arg=--mode=a、带空格、带单引号：原样写进文件，试一次时原样交给进程', async () => {
    const { home, script, argv } = await setup()
    // 经真实的 bash 解析引号（不是测试自己拼数组）。
    const line = [
      `${JSON.stringify(process.execPath)} ${JSON.stringify(main)}`,
      ...ADD,
      `--wake-command=${script}`,
      '--wake-arg=--mode=a',
      "--wake-arg='two words'",
      `--wake-arg="it's"`,
    ].join(' ')
    // 中枢就在本进程里，子进程要异步等，不能阻塞事件循环。
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn('bash', ['--noprofile', '--norc', '-c', line], {
        env: { ...process.env, RAINDOWN_HOME: home },
        stdio: 'ignore',
      })
      child.on('exit', resolve)
    })
    expect(code).toBe(0)
    const shown = await cli('role', 'show', 'aa')
    expect(shown.doc.data.wake).toEqual({
      command: [script, '--mode=a', 'two words', "it's"],
      pickup_minutes: 15,
    })
    // 文件读回后也逐项相同。
    const loaded = await loadPrincipal(home, 'aa')
    expect(loaded.ok && loaded.data.wake).toEqual({
      command: [script, '--mode=a', 'two words', "it's"],
      pickup_minutes: 15,
    })
    expect(argv()).toBeNull()
    const woke = await cli('role', 'wake', 'aa')
    expect(woke.code).toBe(0)
    expect(woke.doc.data).toMatchObject({ method: 'command', result: 'ok' })
    expect(argv()).toEqual(['--mode=a', 'two words', "it's"])
  })

  test('分开写的 --wake-arg --mode=a 是用法错误，不写文件', async () => {
    const { home, script } = await setup()
    const r = await cli(...ADD, `--wake-command=${script}`, '--wake-arg', '--mode=a')
    expect(r.code).toBe(2)
    expect(r.doc.error.code).toBe('invalid_arguments')
    expect(r.doc.error.message.includes('--wake-arg')).toBe(true)
    expect(existsSync(principalPath(home, 'aa'))).toBe(false)
  })

  test('给地址时要明确鉴权：都不写是用法错误；写 --wake-no-auth 或 --wake-auth 能保存；换地址不沿用旧鉴权', async () => {
    const { home } = await setup()
    const url = 'http://127.0.0.1:9/hook'
    const missing = await cli(...ADD, `--wake-url=${url}`)
    expect(missing.code).toBe(2)
    expect(missing.doc.error.code).toBe('invalid_arguments')
    expect(
      missing.doc.error.message.includes('--wake-auth=secret://<路径> 或 --wake-no-auth'),
    ).toBe(true)
    expect(existsSync(principalPath(home, 'aa'))).toBe(false)

    const saved = await cli(...ADD, `--wake-url=${url}`, '--wake-auth=secret://bots/a')
    expect(saved.code).toBe(0)
    expect(saved.doc.data.wake).toEqual({
      url,
      authorization: 'secret://bots/a',
      pickup_minutes: 15,
    })
    // 换地址：不写鉴权是用法错误、文件不变；写 --wake-no-auth 后旧的引用不再出现。
    const before = fileOf(home, 'aa')
    const url2 = 'http://127.0.0.1:9/other'
    const noAuth = await cli('role', 'edit', 'aa', `--wake-url=${url2}`)
    expect(noAuth.code).toBe(2)
    expect(fileOf(home, 'aa')).toBe(before)
    const switched = await cli('role', 'edit', 'aa', `--wake-url=${url2}`, '--wake-no-auth')
    expect(switched.code).toBe(0)
    expect(switched.doc.data.wake).toEqual({ url: url2, pickup_minutes: 15 })
    expect(fileOf(home, 'aa').includes('secret://')).toBe(false)
  })

  test('第 16 个 --wake-arg 被拒（invalid_role，说明最多 15 个），15 个能保存', async () => {
    const { home, script } = await setup()
    const args = (n: number) => Array.from({ length: n }, (_, i) => `--wake-arg=a${i}`)
    const over = await cli(...ADD, `--wake-command=${script}`, ...args(16))
    expect(over.code).toBe(1)
    expect(over.doc.error.code).toBe('invalid_role')
    expect(JSON.stringify(over.doc.error).includes('命令最多 15 个参数')).toBe(true)
    expect(existsSync(principalPath(home, 'aa'))).toBe(false)
    const ok = await cli(...ADD, `--wake-command=${script}`, ...args(15))
    expect(ok.code).toBe(0)
    expect(ok.doc.data.wake.command.length).toBe(16)
  })

  test('孤立或混用的选项都是用法错误，说明哪里不对', async () => {
    const { home, script } = await setup()
    const cases: [string[], string][] = [
      [['--wake-arg=x'], '--wake-arg 要和 --wake-command 一起用'],
      [['--wake-auth=secret://bots/a'], '--wake-auth 和 --wake-no-auth 要和 --wake-url 一起用'],
      [['--wake-no-auth'], '--wake-auth 和 --wake-no-auth 要和 --wake-url 一起用'],
      [
        ['--wake-url=http://127.0.0.1:9/x', '--wake-no-auth', `--wake-command=${script}`],
        '--wake-url 和 --wake-command 只能选一个',
      ],
      [
        ['--wake-self', `--wake-command=${script}`],
        '--wake-self（自己来）不能和其他叫醒选项一起用',
      ],
    ]
    for (const [extra, message] of cases) {
      const r = await cli('role', 'edit', 'self', ...extra)
      expect([extra.join(' '), r.code, r.doc.error.code, r.doc.error.message]).toEqual([
        extra.join(' '),
        2,
        'invalid_arguments',
        message,
      ])
    }
    expect(fileOf(home, 'self').includes('wake')).toBe(false)
  })

  test('只改时长保留原目标；自己来的角色只改时长报 wake_not_configured；--wake-self 清除；改名字保留叫醒方式', async () => {
    const { home, script } = await setup()
    const notConfigured = await cli('role', 'edit', 'self', '--pickup-minutes', '30')
    expect(notConfigured.code).toBe(1)
    expect(notConfigured.doc.error.code).toBe('wake_not_configured')

    expect((await cli(...ADD, `--wake-command=${script}`, '--wake-arg=-v')).code).toBe(0)
    const minutes = await cli('role', 'edit', 'aa', '--pickup-minutes', '30')
    expect(minutes.doc.data.wake).toEqual({ command: [script, '-v'], pickup_minutes: 30 })
    const renamed = await cli('role', 'edit', 'aa', '--name', '改个名字')
    expect(renamed.doc.data.wake).toEqual({ command: [script, '-v'], pickup_minutes: 30 })
    const self = await cli('role', 'edit', 'aa', '--wake-self')
    expect(self.code).toBe(0)
    expect(self.doc.data.wake).toBeNull()
    expect(fileOf(home, 'aa').includes('wake')).toBe(false)
  })

  test('命令行文字：保存后显示叫醒方式；role wake 显示结果和排查提示；没登记时说明怎么登记', async () => {
    const { script } = await setup()
    const human = async (...argv: string[]) => runCli(argv, commands)
    const added = await human(...ADD, `--wake-command=${script}`)
    expect(added.exitCode).toBe(0)
    expect(added.stdout.includes('叫醒方式：有活时执行本机命令')).toBe(true)
    const woke = await human('role', 'wake', 'aa')
    expect(woke.exitCode).toBe(0)
    expect(woke.stdout.startsWith('试了一次叫醒（执行本机命令）：成功，用时 ')).toBe(true)
    expect(woke.stdout.includes('命令以退出码 0 结束')).toBe(true)
    const self = await human('role', 'wake', 'self')
    expect(self.exitCode).toBe(1)
    expect(self.stderr.includes('raindown role edit self --wake-url=')).toBe(true)
  })
})

describe('叫 wake 的角色（role-identity "已有叫 wake 的角色"命令部分）', () => {
  test('raindown role wake wake 对这个角色试发：没登记时 wake_not_configured，登记后照常试发', async () => {
    const { home, script, argv } = await setup()
    writePrincipal(home, 'wake', { kind: 'automated' })
    commitPrincipals(home)
    const before = await cli('role', 'wake', 'wake')
    expect(before.code).toBe(1)
    expect(before.doc.error.code).toBe('wake_not_configured')
    expect(
      (await cli('role', 'edit', 'wake', `--wake-command=${script}`, '--wake-arg=wake')).code,
    ).toBe(0)
    const shown = await cli('role', 'show', 'wake')
    expect(shown.doc.data.role.id).toBe('wake')
    const woke = await cli('role', 'wake', 'wake')
    expect(woke.code).toBe(0)
    expect(woke.doc.data.result).toBe('ok')
    expect(argv()).toEqual(['wake'])
  })
})
