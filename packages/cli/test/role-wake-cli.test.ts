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
import { argsErrorText, runCli } from '../src/run.ts'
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
/** 两个值序列化后是否相同：本人设置、提示这类断言先折成布尔值，失败时不把原文打进日志。 */
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const BIN = `${JSON.stringify(process.execPath)} ${JSON.stringify(main)}`

/**
 * 经真实的 bash 运行一行命令（引号由外壳解析，不是测试自己拼数组）。行首的 `raindown` 换成本仓库的命令行。
 * 中枢就在本进程里，子进程要异步等，不能阻塞事件循环。
 */
async function sh(home: string, line: string) {
  const full = line.replace(/^raindown /, `${BIN} `)
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn('bash', ['--noprofile', '--norc', '-c', full], {
      env: { ...process.env, RAINDOWN_HOME: home },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d
    })
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}
/** `--json` 的输出（成功在标准输出，失败在标准错误）。 */
// biome-ignore lint/suspicious/noExplicitAny: 命令行 JSON 输出
const jsonOf = (r: { stdout: string; stderr: string }): any => JSON.parse(r.stdout || r.stderr)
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
const ADD_LINE = `raindown ${ADD.join(' ')}`

describe('raindown role add|edit 的叫醒选项', () => {
  test('真实外壳里写的 --wake-arg=--mode=a、带空格、带单引号：原样写进文件，试一次时原样交给进程', async () => {
    const { home, script, argv } = await setup()
    const added = await sh(
      home,
      `${ADD_LINE} --wake-command=${script} --wake-arg=--mode=a --wake-arg='two words' --wake-arg="it's"`,
    )
    expect(added.code).toBe(0)
    const expected = { command: [script, '--mode=a', 'two words', "it's"], pickup_minutes: 15 }
    const shown = await cli('role', 'show', 'aa')
    expect(same(shown.doc.data.wake, expected)).toBe(true)
    // 文件读回后也逐项相同。
    const loaded = await loadPrincipal(home, 'aa')
    expect(loaded.ok && same(loaded.data.wake, expected)).toBe(true)
    expect(argv()).toBeNull()
    const woke = await sh(home, 'raindown role wake aa --json')
    expect(woke.code).toBe(0)
    expect(jsonOf(woke).data.result).toBe('ok')
    expect(same(argv(), ['--mode=a', 'two words', "it's"])).toBe(true)
  })

  test('真实外壳里分开写的 --wake-arg --mode=a 是用法错误，说明要用等号连写，不写文件', async () => {
    const { home, script } = await setup()
    const r = await sh(home, `${ADD_LINE} --wake-command=${script} --wake-arg --mode=a`)
    expect(r.code).toBe(2)
    expect(r.stderr.includes('每个参数请写成 --wake-arg=参数，等号不能省')).toBe(true)
    expect(r.stderr.includes('ambiguous')).toBe(false)
    expect(existsSync(principalPath(home, 'aa'))).toBe(false)
  })

  test('别的选项的值以连字符开头时，同样提示用等号连写（说法不带"每个参数"）', () => {
    const text = argsErrorText("Option '--name' argument is ambiguous.")
    expect(text.includes('请写成 --name=值，等号不能省')).toBe(true)
    expect(text.includes('每个参数')).toBe(false)
    // 不是这一类的报错原样返回。
    expect(argsErrorText("Unknown option '--nope'") === "Unknown option '--nope'").toBe(true)
  })

  test('真实外壳里给地址时要明确鉴权：都不写是用法错误；写了能保存；换地址不写鉴权被拒、文件不变，写 --wake-no-auth 后不沿用旧鉴权', async () => {
    const { home } = await setup()
    const url = 'http://127.0.0.1:9/hook'
    const missing = await sh(home, `${ADD_LINE} --wake-url=${url} --json`)
    expect(missing.code).toBe(2)
    expect(jsonOf(missing).error.code).toBe('invalid_arguments')
    expect(
      jsonOf(missing).error.message.includes('--wake-auth=secret://<路径> 或 --wake-no-auth'),
    ).toBe(true)
    expect(
      jsonOf(missing).error.message.startsWith('网址本身就能通知到 bot 时，先存进密钥库'),
    ).toBe(true)
    expect(existsSync(principalPath(home, 'aa'))).toBe(false)

    const saved = await sh(home, `${ADD_LINE} --wake-url=${url} --wake-auth=secret://bots/a --json`)
    expect(saved.code).toBe(0)
    expect(
      same(jsonOf(saved).data.wake, { url, authorization: 'secret://bots/a', pickup_minutes: 15 }),
    ).toBe(true)
    const before = fileOf(home, 'aa')
    const url2 = 'http://127.0.0.1:9/other'
    const noAuth = await sh(home, `raindown role edit aa --wake-url=${url2} --json`)
    expect(noAuth.code).toBe(2)
    expect(jsonOf(noAuth).error.code).toBe('invalid_arguments')
    expect(fileOf(home, 'aa') === before).toBe(true)
    const switched = await sh(
      home,
      `raindown role edit aa --wake-url=${url2} --wake-no-auth --json`,
    )
    expect(switched.code).toBe(0)
    expect(same(jsonOf(switched).data.wake, { url: url2, pickup_minutes: 15 })).toBe(true)
    expect(fileOf(home, 'aa').includes('secret://')).toBe(false)
  })

  test('--wake-url=secret://… 不用写鉴权；role add、edit、show 显示位置，明文地址仍要写鉴权', async () => {
    const { home } = await setup()
    const added = await sh(home, `${ADD_LINE} --wake-url=secret://bots/demo`)
    expect(added.code).toBe(0)
    const line = '有活时调用密钥库 secret://bots/demo 里存的网址（不带鉴权）'
    expect(added.stdout.includes(line)).toBe(true)
    const shown = await sh(home, 'raindown role show aa')
    expect(shown.stdout.includes(line)).toBe(true)
    const doc = await cli('role', 'show', 'aa')
    expect(same(doc.doc.data.wake, { url: 'secret://bots/demo', pickup_minutes: 15 })).toBe(true)
    const both = await sh(
      home,
      'raindown role edit aa --wake-url=secret://bots/demo --wake-auth=secret://bots/hook',
    )
    expect(both.code).toBe(0)
    expect(both.stdout.includes('里存的网址（鉴权 secret://bots/hook）')).toBe(true)
    // 密钥库里没有值：不发，提示说的是网址。
    const woke = await cli('role', 'wake', 'aa')
    expect(woke.doc.data.result).toBe('secret_missing')
    expect(woke.doc.data.hint.startsWith('密钥库里取不到这个角色的网址')).toBe(true)
    const before = fileOf(home, 'aa')
    const plain = await cli('role', 'edit', 'aa', '--wake-url=https://bot.example/hook')
    expect([plain.code, plain.doc.error.code]).toEqual([2, 'invalid_arguments'])
    expect(fileOf(home, 'aa') === before).toBe(true)
  })

  test('真实外壳里第 16 个 --wake-arg 被拒（invalid_role，说明最多 15 个），15 个能保存', async () => {
    const { home, script } = await setup()
    const args = (n: number) => Array.from({ length: n }, (_, i) => `--wake-arg=a${i}`).join(' ')
    const over = await sh(home, `${ADD_LINE} --wake-command=${script} ${args(16)} --json`)
    expect(over.code).toBe(1)
    expect(jsonOf(over).error.code).toBe('invalid_role')
    expect(JSON.stringify(jsonOf(over).error).includes('命令最多 15 个参数')).toBe(true)
    expect(existsSync(principalPath(home, 'aa'))).toBe(false)
    const ok = await sh(home, `${ADD_LINE} --wake-command=${script} ${args(15)} --json`)
    expect(ok.code).toBe(0)
    expect(jsonOf(ok).data.wake.command.length).toBe(16)
  })

  test('等待时间不是数字：用法错误，说明填 1 到 1440 的整数分钟', async () => {
    const { home } = await setup()
    const r = await sh(home, 'raindown role edit self --pickup-minutes abc')
    expect(r.code).toBe(2)
    expect(r.stderr.includes('等待时间请填 1 到 1440 的整数，单位为分钟')).toBe(true)
    expect(r.stderr.includes('NaN')).toBe(false)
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
        '--wake-self（自己来）不能和其他通知选项一起用',
      ],
    ]
    for (const [extra, message] of cases) {
      const r = await cli('role', 'edit', 'self', ...extra)
      expect([extra.join(' '), r.code, r.doc.error.code, r.doc.error.message === message]).toEqual([
        extra.join(' '),
        2,
        'invalid_arguments',
        true,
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
    const expected = { command: [script, '-v'], pickup_minutes: 30 }
    const minutes = await cli('role', 'edit', 'aa', '--pickup-minutes', '30')
    expect(same(minutes.doc.data.wake, expected)).toBe(true)
    const renamed = await cli('role', 'edit', 'aa', '--name', '改个名字')
    expect(same(renamed.doc.data.wake, expected)).toBe(true)
    const self = await cli('role', 'edit', 'aa', '--wake-self')
    expect(self.code).toBe(0)
    expect(self.doc.data.wake === null).toBe(true)
    expect(fileOf(home, 'aa').includes('wake')).toBe(false)
  })

  test('命令行文字：保存后显示叫醒方式；role wake 显示结果和排查提示', async () => {
    const { script } = await setup()
    const human = async (...argv: string[]) => runCli(argv, commands)
    const added = await human(...ADD, `--wake-command=${script}`)
    expect(added.exitCode).toBe(0)
    expect(added.stdout.includes('通知方式：有活时运行本机命令')).toBe(true)
    expect(added.stdout.includes('有活后 15 分钟没来就转给你（手上满着的时间不算）')).toBe(true)
    const woke = await human('role', 'wake', 'aa')
    expect(woke.exitCode).toBe(0)
    expect(woke.stdout.startsWith('试了一次通知（运行本机命令）：成功，用时 ')).toBe(true)
    expect(woke.stdout.includes('命令正常结束')).toBe(true)
  })

  test('没登记时的说明：照抄里面的三种写法（换掉占位）在真实外壳里都能保存', async () => {
    const { home, script, argv } = await setup()
    const self = await sh(home, 'raindown role wake self')
    expect(self.code).toBe(1)
    const text = self.stderr
    const phrases = [
      '请先用 raindown role edit self --wake-url=地址 --wake-no-auth 登记。',
      '需要鉴权时把 --wake-no-auth 换成 --wake-auth=secret://路径。',
      '运行本机程序请用 --wake-command=程序的绝对路径',
    ]
    expect(phrases.map((p) => text.includes(p))).toEqual([true, true, true])
    // 按说明组出三条命令，只把占位换成真实的值。
    const first = /请先用 (raindown role edit self --wake-url=地址 --wake-no-auth) 登记/.exec(
      text,
    )?.[1]
    expect(first === undefined).toBe(false)
    const fill = (line: string) =>
      line
        .replace('地址', 'http://127.0.0.1:9/hook')
        .replace('secret://路径', 'secret://bots/a')
        .replace('程序的绝对路径', script)
    const lines = [
      fill(first as string),
      fill((first as string).replace('--wake-no-auth', '--wake-auth=secret://路径')),
      fill('raindown role edit self --wake-command=程序的绝对路径'),
    ]
    const expected = [
      { url: 'http://127.0.0.1:9/hook', pickup_minutes: 15 },
      { url: 'http://127.0.0.1:9/hook', authorization: 'secret://bots/a', pickup_minutes: 15 },
      { command: [script], pickup_minutes: 15 },
    ]
    for (const [i, line] of lines.entries()) {
      const r = await sh(home, line)
      const loaded = await loadPrincipal(home, 'self')
      expect([i, r.code, loaded.ok && same(loaded.data.wake, expected[i])]).toEqual([i, 0, true])
    }
    // 最后一种登记之后试一次照常成功。
    expect((await cli('role', 'wake', 'self')).code).toBe(0)
    expect(same(argv(), [])).toBe(true)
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
    expect(same(argv(), ['wake'])).toBe(true)
  })
})
