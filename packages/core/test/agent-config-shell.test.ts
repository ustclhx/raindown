import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { renderAgentConfig, roleSessionToolNames } from '../src/index.ts'

/**
 * 生成的网络方式命令真的在 `zsh -f` 和 `bash` 里跑（add-bot-access 5.1 完成标准；D16；
 * role-onboarding "试用命令真的能跑""开着追踪运行试用命令"）。
 *
 * - Claude Code、Codex 的试用命令：客户端命令换成"留下标记 + `printenv RAINDOWN_ROLE_TOKEN | wc -c`"，
 *   读到时长度等于文件内容；读不到时退出码 1，并且标记文件不存在（证明客户端命令没有运行，不只看退出码）。
 * - 凭据路径带空格、单引号、双引号、美元符号、反引号、换行、以连字符开头的一段、非 ASCII；
 *   临时项目目录（工作目录）同样带空格和单引号；命令追踪开、关各跑一次。
 * - 追踪输出里不能有凭据：先算布尔值再断言，不把输出原文送进断言；另有一个把 `set +x` 挪到读文件之后的
 *   反例证明这个检查真能发现泄露。
 * - 通用说明的自检命令对一个本机假入口真的发一次请求，核对请求头；读不到凭据时一次请求都不发。
 * 只在临时目录和临时主目录里跑，不碰任何工具的全局配置。
 */

const SHELLS = ['zsh', 'bash'] as const
type Shell = (typeof SHELLS)[number]
const shellArgv = (shell: Shell, trace: boolean, file: string) =>
  shell === 'zsh'
    ? ['zsh', '-f', ...(trace ? ['-x'] : []), file]
    : ['bash', ...(trace ? ['-x'] : []), file]

/** 凭据路径里要覆盖的写法：每一项是凭据文件所在目录名的一段。 */
const PATH_CASES: readonly [string, string][] = [
  ['空格和单引号', "rd demo/it's here"],
  ['双引号', 'say "hi"'],
  ['美元符号', ['cost $HOME $', '{PATH}'].join('')],
  ['反引号', 'run `id` here'],
  ['换行', 'two\nlines'],
  ['以连字符开头', '-rf x/-n'],
  ['非 ASCII', '凭据 目录/ñ'],
]

let root: string
let home: string
let project: string
let mark: string

beforeAll(() => {
  for (const shell of SHELLS) {
    if (!Bun.which(shell)) throw new Error(`这组测试要真实运行 ${shell}，请先安装它`)
  }
  root = mkdtempSync(join(tmpdir(), 'rd-agent-shell-'))
  home = join(root, 'home')
  // 临时项目目录（试用命令的工作目录）也带空格和单引号。
  project = join(root, "my project's dir")
  mkdirSync(home)
  mkdirSync(project)
  mark = join(root, 'client-ran.mark')
})
afterAll(() => {
  // 缺外壳时 beforeAll 已明确失败，root 还没赋值，这里不再多报一个参数错误。
  if (root) rmSync(root, { recursive: true, force: true })
})

const token = () => `rdmark${randomUUID().replaceAll('-', '')}`

interface Run {
  code: number
  stdout: string
  stderr: string
}

async function runScript(shell: Shell, script: string, trace: boolean): Promise<Run> {
  const file = join(project, `try-${randomUUID()}.sh`)
  writeFileSync(file, `${script}\n`)
  const proc = Bun.spawn(shellArgv(shell, trace, file), {
    cwd: project,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, RAN_MARK: mark },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  rmSync(file, { force: true })
  return { code, stdout, stderr }
}

/** 生成某种工具的一条命令：缺省是"先试一单"，也可以取"平时干活"。 */
function tryCommand(
  tool: 'claude' | 'codex',
  credentialFile: string,
  which: 'try' | 'work' = 'try',
): string {
  const r = renderAgentConfig({
    connect: 'network',
    tool,
    role: 'aa',
    tools: roleSessionToolNames([]),
    url: 'http://127.0.0.1:47100/v1/mcp',
    credentialFile,
  })
  if (!r.ok) throw new Error(r.error.message)
  const sh = r.data.blocks.filter((b) => b.language === 'sh')
  expect(sh).toHaveLength(2)
  return sh[which === 'try' ? 0 : 1]?.text ?? ''
}

/**
 * 把客户端命令换成留标记加打印变量长度。先确认被换掉的确实是客户端命令，换完的脚本其余部分逐字不动。
 */
function withProbeClient(command: string, tool: 'claude' | 'codex'): string {
  const lines = command.split('\n')
  const at = lines.indexOf('  export RAINDOWN_ROLE_TOKEN')
  expect(at).toBeGreaterThan(0)
  expect(lines[at + 1]?.startsWith(tool === 'claude' ? '  claude -p ' : '  codex exec ')).toBe(true)
  expect(lines.at(-1)).toBe(')')
  return [
    ...lines.slice(0, at + 1),
    '  : > "$RAN_MARK"',
    '  printenv RAINDOWN_ROLE_TOKEN | wc -c',
    ')',
  ].join('\n')
}

/** 新建凭据文件所在目录，返回文件路径（文件名本身也带空格和单引号）。 */
function credPath(dirPart: string): string {
  const dir = join(root, 'creds', randomUUID(), dirPart)
  mkdirSync(dir, { recursive: true })
  return join(dir, "aa's cred.token")
}

const clearMark = () => rmSync(mark, { force: true })

describe('试用命令真的能跑（Claude Code、Codex）', () => {
  for (const tool of ['claude', 'codex'] as const) {
    for (const [name, dirPart] of PATH_CASES) {
      test(`${tool}：凭据路径带${name}，zsh -f 与 bash、追踪开关都读得到，子进程看得到变量，追踪里没有凭据`, async () => {
        const file = credPath(dirPart)
        const value = token()
        // 文件末尾带换行：$(cat) 去掉它，printenv 再加回一个，长度恰好等于文件内容。
        const content = `${value}\n`
        writeFileSync(file, content, { mode: 0o600 })
        const script = withProbeClient(tryCommand(tool, file), tool)
        for (const shell of SHELLS) {
          for (const trace of [false, true]) {
            clearMark()
            const r = await runScript(shell, script, trace)
            expect([shell, trace, r.code]).toEqual([shell, trace, 0])
            const length = Number.parseInt(r.stdout.trim(), 10) === Buffer.byteLength(content)
            expect([shell, trace, length]).toEqual([shell, trace, true])
            expect(existsSync(mark)).toBe(true)
            const leaked = r.stdout.includes(value) || r.stderr.includes(value)
            expect([shell, trace, leaked]).toEqual([shell, trace, false])
            // 正向对照：开着追踪时确实有追踪输出（看得到第一条 set +x 被执行）。
            const traced = r.stderr.includes('set +x')
            expect([shell, trace, traced]).toEqual([shell, trace, trace])
          }
        }
      }, 30_000)
    }

    test(`${tool}：凭据文件为空、只有一个换行、不存在、不可读时退出码 1，客户端命令没有运行`, async () => {
      const empty = credPath('empty')
      writeFileSync(empty, '')
      const newline = credPath('newline only')
      writeFileSync(newline, '\n')
      const missing = credPath('missing')
      const unreadable = credPath('unreadable')
      writeFileSync(unreadable, token())
      chmodSync(unreadable, 0o000)
      const dir = credPath('a dir')
      mkdirSync(dir)
      const broken = credPath('broken link')
      symlinkSync(credPath('gone'), broken)
      const cases: [string, string][] = [
        ['空文件', empty],
        ['只有换行', newline],
        ['不存在', missing],
        ['目录', dir],
        ['断掉的链接', broken],
      ]
      // root 读得到 0 权限的文件，这一项只在普通用户下有意义。
      if (process.getuid?.() !== 0) cases.push(['不可读', unreadable])
      for (const [name, file] of cases) {
        const script = withProbeClient(tryCommand(tool, file), tool)
        for (const shell of SHELLS) {
          for (const trace of [false, true]) {
            clearMark()
            const r = await runScript(shell, script, trace)
            expect([name, shell, trace, r.code]).toEqual([name, shell, trace, 1])
            expect([name, shell, trace, existsSync(mark)]).toEqual([name, shell, trace, false])
            expect([name, shell, trace, r.stdout === '']).toEqual([name, shell, trace, true])
          }
        }
        // 空文件、不存在、不可读、断链时打印说明（只有换行的文件和目录过了前一道检查，由后面的读取或非空检查拦下）。
        if (name !== '只有换行' && name !== '目录') {
          const r = await runScript('bash', script, false)
          expect(r.stderr.includes('凭据文件不可读或为空')).toBe(true)
        }
      }
      chmodSync(unreadable, 0o600)
    }, 30_000)
  }

  test('"平时干活"那条同样读得到凭据；读不到时不运行客户端', async () => {
    const file = credPath("work it's")
    const content = `${token()}\n`
    writeFileSync(file, content, { mode: 0o600 })
    const missing = credPath('work missing')
    for (const tool of ['claude', 'codex'] as const) {
      for (const shell of SHELLS) {
        clearMark()
        const r = await runScript(
          shell,
          withProbeClient(tryCommand(tool, file, 'work'), tool),
          true,
        )
        const length = Number.parseInt(r.stdout.trim(), 10) === Buffer.byteLength(content)
        const leaked = r.stderr.includes(content.trim())
        expect([tool, shell, r.code, length, leaked]).toEqual([tool, shell, 0, true, false])
        clearMark()
        const bad = await runScript(
          shell,
          withProbeClient(tryCommand(tool, missing, 'work'), tool),
          false,
        )
        expect([tool, shell, bad.code, existsSync(mark)]).toEqual([tool, shell, 1, false])
      }
    }
  }, 30_000)

  test('指向可读普通文件的符号链接照常读取（使用者正常的摆放方式，不拒绝）', async () => {
    const target = credPath('link target')
    const content = `${token()}\n`
    writeFileSync(target, content, { mode: 0o600 })
    const link = credPath('link')
    symlinkSync(target, link)
    for (const tool of ['claude', 'codex'] as const) {
      const script = withProbeClient(tryCommand(tool, link), tool)
      for (const shell of SHELLS) {
        clearMark()
        const r = await runScript(shell, script, false)
        const fine =
          r.code === 0 &&
          existsSync(mark) &&
          Number.parseInt(r.stdout.trim(), 10) === Buffer.byteLength(content)
        expect([tool, shell, fine]).toEqual([tool, shell, true])
      }
    }
  }, 30_000)

  test('反例：把 set +x 挪到读文件之后，开着追踪时凭据会出现在输出里（证明上面的泄露检查有效）', async () => {
    const file = credPath('control')
    const value = token()
    writeFileSync(file, value)
    const good = withProbeClient(tryCommand('claude', file), 'claude')
    const lines = good.split('\n').filter((l) => l !== '  set +x')
    const at = lines.indexOf('  export RAINDOWN_ROLE_TOKEN')
    const bad = [...lines.slice(0, at + 1), '  set +x', ...lines.slice(at + 1)].join('\n')
    for (const shell of SHELLS) {
      const r = await runScript(shell, bad, true)
      const leaked = r.stdout.includes(value) || r.stderr.includes(value)
      expect([shell, leaked]).toEqual([shell, true])
    }
  }, 30_000)

  test('反例：export 与读取写在一行时读取失败被掩盖，客户端命令照样运行（证明上面的标记检查有效）', async () => {
    const missing = credPath('control missing')
    const script = [
      '(',
      '  set +x',
      `  export RAINDOWN_ROLE_TOKEN="$(cat '${missing.replaceAll("'", `'\\''`)}' 2>/dev/null)"`,
      '  : > "$RAN_MARK"',
      ')',
    ].join('\n')
    for (const shell of SHELLS) {
      clearMark()
      await runScript(shell, script, false)
      expect([shell, existsSync(mark)]).toEqual([shell, true])
    }
  }, 30_000)
})

describe('通用说明的自检命令真的能跑', () => {
  interface Seen {
    method: string
    authorizationMatches: boolean
    accept: string | null
    contentType: string | null
    hasOrigin: boolean
    rpcMethod: unknown
  }
  let seen: Seen[] = []
  let expected = ''
  let server: ReturnType<typeof Bun.serve>

  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = (await req.json().catch(() => null)) as { method?: unknown } | null
        const authorizationMatches = req.headers.get('authorization') === expected
        seen.push({
          method: req.method,
          authorizationMatches,
          accept: req.headers.get('accept'),
          contentType: req.headers.get('content-type'),
          hasOrigin: req.headers.has('origin'),
          rpcMethod: body?.method,
        })
        // 像真实入口一样：凭据不对回 401。
        if (!authorizationMatches) {
          return Response.json({ ok: false, error: { code: 'unauthorized' } }, { status: 401 })
        }
        return Response.json({ jsonrpc: '2.0', id: 1, result: { ok: true } })
      },
    })
  })
  afterAll(() => server.stop(true))

  const selfCheck = (credentialFile: string) => {
    const r = renderAgentConfig({
      connect: 'network',
      tool: 'generic',
      role: 'aa',
      tools: roleSessionToolNames([]),
      url: `http://127.0.0.1:${server.port}/v1/mcp`,
      credentialFile,
    })
    if (!r.ok) throw new Error(r.error.message)
    return r.data.blocks[0]?.text ?? ''
  }

  const OK_REQUEST: Seen = {
    method: 'POST',
    authorizationMatches: true,
    accept: 'application/json, text/event-stream',
    contentType: 'application/json',
    hasOrigin: false,
    rpcMethod: 'initialize',
  }

  test('正常文件（末尾无换行、一个换行；路径带空格、单引号、换行和非 ASCII；指向它的符号链接）：两种外壳、追踪开关都发出一次带正确请求头的 initialize，显示 HTTP 200、退出 0，输出里没有凭据', async () => {
    const value = token()
    expected = `Bearer ${value}`
    const files: [string, string][] = []
    for (const [name, content] of [
      ['末尾无换行', value],
      ['一个换行', `${value}\n`],
    ] as const) {
      const file = credPath(`it's\n凭据 ${name}`)
      writeFileSync(file, content, { mode: 0o600 })
      files.push([name, file])
    }
    const link = credPath('generic link')
    symlinkSync(files[1]?.[1] ?? '', link)
    files.push(['符号链接', link])
    for (const [name, file] of files) {
      const script = selfCheck(file)
      for (const shell of SHELLS) {
        for (const trace of [false, true]) {
          seen = []
          const r = await runScript(shell, script, trace)
          const fine =
            r.code === 0 &&
            isDeepStrictEqual(seen, [OK_REQUEST]) &&
            r.stdout.includes('"result"') &&
            r.stdout.trimEnd().endsWith('HTTP 200')
          const leaked = r.stdout.includes(value) || r.stderr.includes(value)
          expect([name, shell, trace, fine, leaked]).toEqual([name, shell, trace, true, false])
        }
      }
    }
  }, 60_000)

  test('凭据文件为空、只有换行、只有空白、是目录、不存在、断掉的链接、不可读：退出码 1，一次请求都不发，打印说明', async () => {
    const empty = credPath('generic empty')
    writeFileSync(empty, '')
    const newline = credPath('generic newline')
    writeFileSync(newline, '\n')
    const blank = credPath('generic blank')
    writeFileSync(blank, ' \t\n\n')
    const dir = credPath('generic dir')
    mkdirSync(dir)
    const missing = credPath('generic missing')
    const broken = credPath('generic broken')
    symlinkSync(credPath('generic gone'), broken)
    const unreadable = credPath('generic unreadable')
    writeFileSync(unreadable, token())
    chmodSync(unreadable, 0o000)
    const cases: [string, string][] = [
      ['空文件', empty],
      ['只有换行', newline],
      ['只有空白', blank],
      ['目录', dir],
      ['不存在', missing],
      ['断掉的链接', broken],
    ]
    if (process.getuid?.() !== 0) cases.push(['不可读', unreadable])
    for (const [name, file] of cases) {
      for (const shell of SHELLS) {
        for (const trace of [false, true]) {
          seen = []
          const r = await runScript(shell, selfCheck(file), trace)
          const fine =
            r.code === 1 &&
            seen.length === 0 &&
            r.stdout === '' &&
            r.stderr.includes('凭据文件不是普通文件、不可读或没有内容')
          expect([name, shell, trace, fine]).toEqual([name, shell, trace, true])
        }
      }
    }
    chmodSync(unreadable, 0o600)
  }, 60_000)

  test('凭据不对：发出一次请求，显示 HTTP 401，命令以非零退出（不再假装成功）', async () => {
    expected = `Bearer ${token()}`
    const file = credPath('generic wrong')
    const wrong = token()
    writeFileSync(file, `${wrong}\n`)
    for (const shell of SHELLS) {
      seen = []
      const r = await runScript(shell, selfCheck(file), false)
      const fine =
        r.code !== 0 &&
        seen.length === 1 &&
        seen[0]?.authorizationMatches === false &&
        r.stdout.trimEnd().endsWith('HTTP 401')
      const leaked = r.stdout.includes(wrong) || r.stderr.includes(wrong)
      expect([shell, fine, leaked]).toEqual([shell, true, false])
    }
  }, 30_000)
})
