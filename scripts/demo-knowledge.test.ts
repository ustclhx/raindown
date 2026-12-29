import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { commands } from '../packages/cli/src/commands/index.ts'
import { runCli } from '../packages/cli/src/run.ts'
import { useIsolatedEnv } from '../packages/cli/test/isolated-env.ts'
import { listPrincipals, loadHubConfig, raindownPaths } from '../packages/core/src/index.ts'
import { runHub } from '../packages/hub/src/index.ts'
import { FakeClock } from '../packages/hub/test/server-fixtures.ts'
import { type DemoDeps, defaultDeps, EXIT, main } from './demo.ts'
import { BOT_EXIT, BOT_USAGE, botMain, parseBotArgs } from './demo-bot.ts'
import {
  DOMAIN_ID,
  LIBRARIAN_RULES,
  NORM_ID,
  normText,
  proposedNormText,
  RELEASE_ID,
  RELEASE_OLD_ID,
  RESEARCH_SAMPLE,
  SKILL_MARKER,
  skillScriptPath,
} from './demo-knowledge.ts'
import { DEMO_ROLES, roleEnvPath } from './demo-observations.ts'
import { freePort } from './free-port.ts'

/**
 * 演示环境里"知识"的那一套（add-reviewed-knowledge 第 9 节，demo-environment"照知识一节做一遍"的自动部分、
 * knowledge-patrol"样例跑通"）：init 建的规范、项目说明、技能、两个角色与它们的凭据，演示 bot 的三个单次动作与
 * `--once` 打印的经验一节，整理员的规则有线索时真的开出任务并提出一份差异，技能脚本在任何一步都不被执行。
 * 只用临时目录和临时的假主目录，不碰真实的默认数据目录。
 */

useIsolatedEnv({ home: true })

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

function tempDir(prefix = 'demo-kb-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// biome-ignore lint/suspicious/noExplicitAny: 命令行的 JSON 形状随命令而变，测试里逐层读取并断言
type Json = Record<string, any>

interface Run {
  deps: DemoDeps
  out: string[]
  err: string[]
}

function runner(env: Record<string, string | undefined>, homeDir: string): Run {
  const r: Run = { out: [], err: [], deps: undefined as unknown as DemoDeps }
  r.deps = {
    ...defaultDeps(),
    env: { PATH: process.env.PATH, ...env },
    homeDir,
    out: (l) => r.out.push(l),
    err: (l) => r.err.push(l),
  }
  return r
}

/** 递归记下全部文件（含内容摘要）和目录，用于比较"一个文件都没写"。 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.name === '.git') continue
      const key = relative(dir, p)
      if (e.isDirectory()) {
        out[`${key}/`] = ''
        walk(p)
      } else if (e.isFile()) out[key] = Bun.SHA256.hash(readFileSync(p), 'hex')
      else out[key] = '<other>'
    }
  }
  walk(dir)
  return out
}

/** 测试里自己写提交人（不依赖本机的 git 配置）。 */
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'demo-test',
  GIT_AUTHOR_EMAIL: 'demo-test@example.invalid',
  GIT_COMMITTER_NAME: 'demo-test',
  GIT_COMMITTER_EMAIL: 'demo-test@example.invalid',
}
function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', dir, ...args], { env: gitEnv, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args[0]} 失败`)
  return r.stdout.trim()
}

function readEnvFile(home: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(roleEnvPath(home), 'utf8')
      .split('\n')
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
}

/** 全新的演示目录（跑过 init）。 */
async function freshDemo() {
  const fakeHome = tempDir()
  const home = join(fakeHome, 'demo')
  const port = await freePort(2)
  const r = runner({ RAINDOWN_DEMO_HOME: home, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
  expect(await main(['init'], r.deps)).toBe(EXIT.ok)
  return { fakeHome, home, port, init: r }
}

describe('init 建知识样例', () => {
  test('换个问法搜得到新的那条，被取代的旧笔记搜不到、按标识还读得到', async () => {
    const { home } = await freshDemo()
    process.env.RAINDOWN_HOME = home
    const cli = async (...args: string[]) =>
      JSON.parse((await runCli([...args, '--json'], commands)).stdout).data
    const found = (await cli('kb', 'search', '新版本要怎么上线')).results.map(
      (r: { id: string }) => r.id,
    )
    expect(found[0]).toBe(RELEASE_ID)
    expect(found).not.toContain(RELEASE_OLD_ID)
    expect((await cli('kb', 'search', '域名快到期了怎么办')).results[0].id).toBe(DOMAIN_ID)
    expect((await cli('kb', 'get', RELEASE_OLD_ID)).fields).toMatchObject({
      superseded: true,
      superseded_by: RELEASE_ID,
    })
  }, 180_000)

  test('规范 v1、项目说明、带可执行位的技能脚本、researcher 与 librarian；巡检没有问题；再执行一次什么都不改', async () => {
    const { fakeHome, home, port, init } = await freshDemo()
    const brain = raindownPaths(home).brain

    // 全局规范：第 1 版，提醒，不写项目。
    const norm = readFileSync(join(brain, 'norms/report-how-verified.md'), 'utf8')
    expect(norm).toBe(normText(1))
    expect(norm.includes('workspace:')).toBe(false)
    expect(readFileSync(join(brain, 'internal/demo-project.md'), 'utf8')).toContain(
      'workspace: ws/demo',
    )

    // 技能脚本在提交里是 100755，别的文件是 100644。
    const tree = git(brain, 'ls-tree', '-r', 'HEAD', '--', 'skills')
    expect(tree).toMatch(/^100755 blob \w+\tskills\/hello\/scripts\/hello\.sh$/m)
    expect(tree).toMatch(/^100644 blob \w+\tskills\/hello\/SKILL\.md$/m)
    expect(git(brain, 'status', '--porcelain')).toBe('')
    // 初始化没有执行它：标记文件不存在；脚本内容只在被执行时才写标记。
    expect(existsSync(join(home, SKILL_MARKER))).toBe(false)
    expect(readFileSync(skillScriptPath(home), 'utf8')).toContain(
      `$RAINDOWN_DEMO_HOME/${SKILL_MARKER}`,
    )

    // 角色：researcher 能读外部内容、只有写外部调研；librarian 只有提知识修改并带一条每天的规则；aa 加了提知识修改与 ws/global。
    const roles = Object.fromEntries(
      (await listPrincipals(home)).entries.flatMap((e) => (e.ok ? [[e.id, e.principal]] : [])),
    )
    expect(roles.researcher).toMatchObject({
      reads_external: true,
      can: ['kb_research'],
      workspaces: ['ws/demo'],
    })
    expect(roles.librarian).toMatchObject({
      kind: 'automated',
      can: ['kb_propose'],
      workspaces: ['ws/demo', 'ws/global'],
    })
    expect(roles.aa).toMatchObject({ can: ['kb_propose'], workspaces: ['ws/demo', 'ws/global'] })
    const rule = roles.librarian?.automation?.[0]
    expect(rule?.when).toMatchObject({ on: 'schedule', workspace: 'ws/demo' })
    expect(rule?.if).toEqual({ check: 'knowledge_signals' })
    expect(rule?.then).toMatchObject({ open: 'task' })
    expect(rule?.then.goal.includes('kb_propose')).toBe(true)

    // 凭据位置文件多了两个变量，指向真实存在、只有自己能读的文件。
    const vars = readEnvFile(home)
    expect(Object.keys(vars)).toContain('CRED_RESEARCHER')
    expect(Object.keys(vars)).toContain('CRED_LIBRARIAN')
    for (const name of ['CRED_RESEARCHER', 'CRED_LIBRARIAN']) {
      expect(existsSync(vars[name] as string), name).toBe(true)
      expect(statSync(vars[name] as string).mode & 0o077, name).toBe(0)
    }

    // 巡检：样例本身没有任何问题。
    process.env.RAINDOWN_HOME = home
    const validated = await runCli(['kb', 'validate', '--json'], commands)
    expect(validated.exitCode).toBe(0)
    expect(JSON.parse(validated.stdout).data.issues).toEqual([])

    // 再执行一次：什么都不改。
    const before = snapshot(home)
    const headBefore = git(brain, 'rev-parse', 'HEAD')
    const again = runner({ RAINDOWN_DEMO_HOME: home, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
    expect(await main(['init'], again.deps)).toBe(EXIT.ok)
    expect(snapshot(home)).toEqual(before)
    expect(git(brain, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(again.out.join('\n')).toContain('已经初始化过')
    expect(init.out.join('\n')).toContain('知识样例')
  }, 180_000)

  test('早先建的演示目录：再执行 init 只补 aa 的提知识修改与 ws/global，已有凭据不变', async () => {
    const { fakeHome, home, port } = await freshDemo()
    const cred = (name: string) => readFileSync(readEnvFile(home)[name] as string, 'utf8')
    const before = { aa: cred('CRED_AA'), lib: cred('CRED_LIBRARIAN') }
    // 退回到早先的样子：aa 没有能力、只在 ws/demo。
    const file = join(raindownPaths(home).config, 'principals', 'aa.yaml')
    const text = readFileSync(file, 'utf8')
    expect(text.includes('kb_propose')).toBe(true)
    writeFileSync(
      file,
      text.replace(/can:[\s\S]*?(?=\n\w)/, 'can: []').replace(/ {2}- ws\/global\n/, ''),
    )
    git(raindownPaths(home).config, 'commit', '-qam', '退回到早先的样子')
    const stale = (await listPrincipals(home)).entries.find((e) => e.ok && e.id === 'aa')
    expect(stale?.ok && (stale.principal.can ?? [])).toEqual([])
    expect(stale?.ok && stale.principal.workspaces).toEqual(['ws/demo'])

    const again = runner({ RAINDOWN_DEMO_HOME: home, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
    expect(await main(['init'], again.deps)).toBe(EXIT.ok)
    const fixed = (await listPrincipals(home)).entries.find((e) => e.ok && e.id === 'aa')
    expect(fixed?.ok && fixed.principal.can).toEqual(['kb_propose'])
    expect(fixed?.ok && fixed.principal.workspaces).toEqual(['ws/demo', 'ws/global'])
    expect({ aa: cred('CRED_AA'), lib: cred('CRED_LIBRARIAN') }).toEqual(before)
  }, 180_000)

  test('demo-roles.env、init 与 env 的输出、知识库文件里没有任何凭据明文（按凭据文件内容逐个搜）', async () => {
    const { home, init, fakeHome, port } = await freshDemo()
    const env = runner({ RAINDOWN_DEMO_HOME: home, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
    expect(await main(['env'], env.deps)).toBe(EXIT.ok)
    const vars = readEnvFile(home)
    expect(Object.keys(vars).sort()).toEqual(
      [...DEMO_ROLES.map((x) => x.env), 'FEED_KEY_FILE'].sort(),
    )
    const secrets = Object.values(vars).map((p) => readFileSync(p, 'utf8').trim())
    expect(secrets.every((s) => s.length > 20)).toBe(true)
    expect(new Set(secrets).size).toBe(secrets.length)
    const brain = raindownPaths(home).brain
    const everything = [
      readFileSync(roleEnvPath(home), 'utf8'),
      ...init.out,
      ...init.err,
      ...env.out,
      ...env.err,
      git(brain, 'log', '--all', '-p'),
      ...Object.values(snapshotText(brain)),
    ]
    for (const secret of secrets) {
      // 先算布尔值再比，失败时不打印明文。
      expect(everything.some((t) => t.includes(secret))).toBe(false)
    }
    // env 的输出把两个新角色的凭据变量也列出来。
    expect(env.out.join('\n')).toContain('$CRED_RESEARCHER')
    expect(env.out.join('\n')).toContain('$CRED_LIBRARIAN')
  }, 180_000)
})

/** 目录下全部文本文件（不含 .git）的内容。 */
function snapshotText(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.name === '.git') continue
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) out[relative(dir, p)] = readFileSync(p, 'utf8')
    }
  }
  walk(dir)
  return out
}

describe('演示 bot 的三个单次动作：参数与拒绝默认数据目录', () => {
  const MODES: string[][] = [['--propose-norm'], ['--research'], ['--get', NORM_ID]]

  test('每个动作单独就能解析；和 --listen、--once、--task 或彼此一起写，用法错误', () => {
    for (const mode of MODES) {
      const parsed = parseBotArgs(['aa', '--credential-file', 'x', ...mode])
      expect(parsed.ok, mode.join(' ')).toBe(true)
      if (parsed.ok) {
        expect(parsed.value.action).not.toBeNull()
        expect(parsed.value.once).toBe(false)
        expect(parsed.value.listen).toBeNull()
      }
    }
    const bad: string[][] = [
      ['--propose-norm', '--once'],
      ['--research', '--listen', '0'],
      ['--get', NORM_ID, '--once', '--task', 't-20260101-000000-000000'],
      ['--propose-norm', '--research'],
      ['--research', '--get', NORM_ID],
      ['--get'],
      ['--get', ''],
      ['--propose-norm', '--task', 't-20260101-000000-000000'],
    ]
    for (const args of bad) {
      const parsed = parseBotArgs(['aa', '--credential-file', 'x', ...args])
      expect(parsed.ok, args.join(' ')).toBe(false)
      if (!parsed.ok) expect(parsed.exit, args.join(' ')).toBe(BOT_EXIT.usage)
    }
  })

  test('演示目录指向默认数据目录（含波浪线写法）：三个动作都退出码 2，一个文件都不写', async () => {
    const fakeHome = tempDir()
    for (const d of ['raindown-home', 'flow-home']) {
      mkdirSync(join(fakeHome, d, 'state'), { recursive: true })
      writeFileSync(join(fakeHome, d, 'state', 'sentinel.txt'), 'keep')
    }
    const before = snapshot(fakeHome)
    for (const home of [
      join(fakeHome, 'raindown-home'),
      '~/flow-home',
      join(fakeHome, 'RAINDOWN-Home'),
    ]) {
      for (const mode of MODES) {
        const out: string[] = []
        const code = await botMain(['aa', '--credential-file=missing', ...mode], {
          env: { RAINDOWN_DEMO_HOME: home },
          homeDir: fakeHome,
          out: (l) => out.push(l),
          err: (l) => out.push(l),
        })
        expect(code, `${home} ${mode.join(' ')}`).toBe(BOT_EXIT.usage)
        expect(out.join('\n')).toContain('默认数据目录')
      }
    }
    expect(snapshot(fakeHome)).toEqual(before)
  })

  test('凭据文件放在默认数据目录里：拒绝读取', async () => {
    const { fakeHome, home } = await freshDemo()
    mkdirSync(join(fakeHome, 'raindown-home'), { recursive: true })
    writeFileSync(join(fakeHome, 'raindown-home', 'tok.token'), 'rdr_not-a-real-credential')
    const out: string[] = []
    const code = await botMain(
      ['aa', `--credential-file=${join(fakeHome, 'raindown-home', 'tok.token')}`, '--propose-norm'],
      {
        env: { RAINDOWN_DEMO_HOME: home },
        homeDir: fakeHome,
        out: (l) => out.push(l),
        err: (l) => out.push(l),
      },
    )
    expect(code).toBe(BOT_EXIT.failure)
    expect(out.join('\n')).toContain('默认数据目录')
  }, 180_000)
})

// ---------------------------------------------------------------------------
// 在演示目录里起中枢（假时钟）
// ---------------------------------------------------------------------------

interface Demo {
  home: string
  port: number
  fakeHome: string
  creds: Record<string, string>
  clock: FakeClock
  cli(...args: string[]): Promise<{ exit: number; doc: Json; text: string }>
  bot(
    role: string,
    args: string[],
    credential?: string,
  ): Promise<{ code: number; out: string[]; err: string[] }>
}

async function startDemo(
  startAt: number = Math.floor(Date.now() / 60_000) * 60_000,
): Promise<Demo> {
  const { fakeHome, home, port } = await freshDemo()
  process.env.RAINDOWN_HOME = home
  const clock = new FakeClock(startAt)
  const started = await runHub({
    home,
    clock,
    logger: { info() {}, warn() {}, error() {} } as never,
    secrets: { watch: false },
    inbox: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  cleanups.push(() => started.data.stop())
  const creds = readEnvFile(home)
  return {
    home,
    port,
    fakeHome,
    creds,
    clock,
    async cli(...args) {
      const json = await runCli([...args, '--json'], commands)
      let doc: Json = {}
      try {
        doc = JSON.parse(json.stdout)
      } catch {}
      const human = await runCli(args, commands)
      return { exit: json.exitCode, doc, text: `${human.stdout}\n${human.stderr}` }
    },
    async bot(role, args, credential) {
      const out: string[] = []
      const err: string[] = []
      const env = DEMO_ROLES.find((r) => r.id === role)?.env
      const code = await botMain(
        [role, `--credential-file=${credential ?? creds[env as string]}`, ...args],
        {
          env: { RAINDOWN_DEMO_HOME: home },
          homeDir: fakeHome,
          out: (l) => out.push(l),
          err: (l) => err.push(l),
        },
      )
      return { code, out, err }
    },
  }
}

const brainHead = (home: string) => git(raindownPaths(home).brain, 'rev-parse', 'HEAD')

describe('在演示目录跑：三个单次动作单独就能用', () => {
  test('--propose-norm：aa 按当前版本加 1 提一份规范修改，待批、知识库没变；没有这项能力的角色说清缺什么', async () => {
    const d = await startDemo()
    const head = brainHead(d.home)
    const proposed = await d.bot('aa', ['--propose-norm'])
    expect(proposed.code).toBe(BOT_EXIT.ok)
    expect(proposed.out.join('\n')).toContain('从第 1 版到第 2 版')
    const list = await d.cli('suggestion', 'list')
    const pending = (list.doc.data.suggestions as Json[]).filter((s) => s.state === 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ by: 'aa', kind: 'kb_diff', workspace: 'ws/global' })
    // 本人看到的差异正是写死的那一版，批准之前知识库一个字没动。
    const shown = await d.cli('suggestion', 'show', pending[0]?.id)
    expect(shown.doc.data.content.kb_diff.after).toBe(proposedNormText(1))
    expect(brainHead(d.home)).toBe(head)
    expect(readFileSync(join(raindownPaths(d.home).brain, `${NORM_ID}.md`), 'utf8')).toBe(
      normText(1),
    )

    // 没有"提知识修改"的角色：不去试，说清楚缺什么，退出码 1，没有多出建议。
    const denied = await d.bot('triage-bot', ['--propose-norm'])
    expect(denied.code).toBe(BOT_EXIT.failure)
    expect(denied.err.join('\n')).toContain('提知识修改')
    const after = await d.cli('suggestion', 'list')
    expect(after.doc.data.suggestions).toHaveLength(1)
  }, 180_000)

  test('--research：researcher 写一条，默认查不到、加 --research 才查到；aa 读它与读不存在的标识同码；researcher 自己读得到', async () => {
    const d = await startDemo()
    const wrote = await d.bot('researcher', ['--research'])
    expect(wrote.code).toBe(BOT_EXIT.ok)
    const id = wrote.out.join('\n').match(/外部调研编号：(research\/demo\/r-[0-9a-f]+)/)?.[1]
    expect(id).toBeDefined()
    const known = id as string

    const plain = await d.cli('kb', 'search', '演示调研')
    expect(plain.text).not.toContain(known)
    expect('research' in plain.doc.data).toBe(false)
    const withResearch = await d.cli('kb', 'search', '演示调研', '--research')
    expect(withResearch.doc.data.research.items.map((i: Json) => i.id)).toEqual([known])
    expect(withResearch.text).toContain('外部调研（未核实）')

    // aa 读这条：与读一个不存在的标识同一个错误码（同一次请求里比较）。
    const real = await d.bot('aa', ['--get', known])
    const missing = await d.bot('aa', ['--get', 'research/demo/r-000000000000'])
    expect(real.code).toBe(BOT_EXIT.failure)
    expect(missing.code).toBe(BOT_EXIT.failure)
    const code = (r: { out: string[] }) => JSON.parse(r.out.join('\n')).error.code
    expect(code(real)).toBe('not_found')
    expect(code(real)).toBe(code(missing))
    // 正向对照：researcher 自己读得到，正文在 data 里，标注未核实。
    const own = await d.bot('researcher', ['--get', known])
    expect(own.code).toBe(BOT_EXIT.ok)
    const doc = JSON.parse(own.out.join('\n'))
    expect(doc.data.unverified).toBe(true)
    expect(JSON.stringify(doc.data.data).includes(RESEARCH_SAMPLE.title)).toBe(true)

    // 写进知识库的只有调研文件本身：索引页和日志里没有标题。
    const brain = raindownPaths(d.home).brain
    for (const f of ['log.md', 'index.md']) {
      expect(readFileSync(join(brain, f), 'utf8').includes('演示调研')).toBe(false)
    }
    expect(existsSync(join(brain, `${known}.md`))).toBe(true)
  }, 180_000)

  test('--get：读一条可信知识，把返回原样打印；读不到时退出码 1', async () => {
    const d = await startDemo()
    const r = await d.bot('aa', ['--get', NORM_ID])
    expect(r.code).toBe(BOT_EXIT.ok)
    expect(r.err).toEqual([])
    const doc = JSON.parse(r.out.join('\n'))
    expect(doc.ok).toBe(true)
    expect(doc.data.id).toBe(NORM_ID)
    expect(doc.data.fields.version).toBe(1)
  }, 180_000)
})

describe('在演示目录跑：--once 逐张处理并打印领取响应里的经验一节', () => {
  test('签收的任务进经验、没签收的不进、换凭据后还在、换项目没有', async () => {
    const d = await startDemo()
    const newTask = async (goal: string, ws = 'ws/demo') =>
      (await d.cli('task', 'new', goal, '--workspace', ws, '--assignee', 'aa', '--sign-off')).doc
        .data.task.id as string
    const once = async (credential?: string) =>
      (await d.bot('aa', ['--once'], credential)).out.join('\n')

    const a = await newTask('任务甲')
    const b = await newTask('任务乙')
    const first = await once()
    // 逐张处理：每张一行结果，后面跟这张领取时的经验一节；还没有任何签收，两张都是"无"。
    for (const id of [a, b]) {
      expect(first).toContain(`已处理 ${id}`)
      expect(first).toContain(`${id} 领取时的经验一节：无`)
    }
    // 只签收乙。
    const sub = (await d.cli('task', 'show', b)).doc.data.delivery.submissions[0].submission_id
    expect((await d.cli('task', 'accept', b, '--submission-id', sub)).exit).toBe(0)

    // 换一份新凭据（旧的撤销）：经验还在，只有乙，没有没签收的甲。
    const oldId = (d.creds.CRED_AA as string).split('/').pop()?.replace('.token', '') as string
    expect((await d.cli('role', 'credential', 'revoke', oldId)).exit).toBe(0)
    const issued = await d.cli('role', 'credential', 'issue', 'aa')
    const fresh = issued.doc.data.credential.file as string
    const c = await newTask('任务丙')
    const second = await once(fresh)
    const line = second.split('\n').find((l) => l.includes(`${c} 领取时的经验一节`)) as string
    expect(line).toBeDefined()
    const section = JSON.parse(line.slice(line.indexOf('：') + 1))
    expect(section.items.map((i: Json) => i.task)).toEqual([b])
    expect(line.includes(a)).toBe(false)

    // 换到别的项目：经验一节为空（经验只在同一个项目里）。
    expect(
      (
        await d.cli(
          'role',
          'edit',
          'aa',
          '--workspace',
          'ws/demo',
          '--workspace',
          'ws/global',
          '--workspace',
          'ws/demo-other',
        )
      ).exit,
    ).toBe(0)
    const other = await newTask('别的项目的任务', 'ws/demo-other')
    expect(await once(fresh)).toContain(`${other} 领取时的经验一节：无`)
  }, 180_000)
})

describe('做法样例：照说明读完再交，规范由另一个角色核', () => {
  test('aa 做、审查助手核，核完自动完成；从头到尾不在"等你"里', async () => {
    const d = await startDemo()
    const made = await d.cli(
      ...['task', 'new', '写这周的周报', '--workspace', 'ws/demo'],
      ...['--assignee', 'aa', '--playbook', 'weekly-report'],
    )
    const id = made.doc.data.task.id as string
    const waiting = async () =>
      (await d.cli('task', 'list', '--stage', 'waiting-human')).doc.data.tasks.length
    const status = async () => (await d.cli('task', 'show', id)).doc.data.task.status

    expect((await d.bot('aa', ['--once'])).out.join('\n')).toContain(`已处理 ${id}`)
    expect([await status(), await waiting()]).toEqual(['verifying', 0])
    expect((await d.bot('reviewer', ['--once'])).out.join('\n')).toContain('已处理 ')
    expect([await status(), await waiting()]).toEqual(['done', 0])
  }, 180_000)
})

describe('整理员样例：规则真的开出任务，再以它的凭据提出一份差异', () => {
  test('一次真的搜不到、一份结果被退回，09:00 开出一张只读的 ws/demo 任务；会话的工具是六个加 kb_propose；改规范仍要本人批，知识库没变', async () => {
    // 假时钟停在 08:59，往后走到 09:00 之后。
    const d = await startDemo(new Date(2026, 11, 21, 8, 59, 0).getTime())
    const head = brainHead(d.home)
    // 没有线索这条规则不开任务。线索一：只能进一个项目的 aa 真的去搜、按词真的没有对上。
    const missed = await d.bot('aa', ['--search', 'invoice-title'])
    expect([missed.code, missed.out[0]]).toEqual([BOT_EXIT.ok, '没有搜到：invoice-title'])
    // 整理员自己有整理规则，搜不到不算线索；帮助和文档都写"符合条件的"，不说搜不到就会记。
    const own = await d.bot('librarian', ['--search', 'receipt-footer'])
    expect(own.out[0]).toBe('没有搜到：receipt-footer')
    const md = readFileSync(new URL('../docs/demo.md', import.meta.url), 'utf8')
    for (const text of [BOT_USAGE, md]) expect(text).toContain('符合条件的搜索没找到结果时')
    // 线索二：退回一份结果。
    const made = await d.cli(
      'task',
      'new',
      '写一页发布说明',
      '--workspace',
      'ws/demo',
      '--assignee',
      'aa',
      '--sign-off',
    )
    const returned = made.doc.data.task.id as string
    await d.bot('aa', ['--once'])
    const sub = (await d.cli('task', 'show', returned)).doc.data.delivery.submissions[0]
      .submission_id
    expect(
      (await d.cli('task', 'return', returned, '漏了撤回的步骤', '--submission-id', sub)).exit,
    ).toBe(0)
    await d.clock.advance(90_000)
    let tasks: Json[] = []
    for (let i = 0; i < 200 && tasks.length === 0; i++) {
      const list = await d.cli('task', 'list', '--workspace', 'ws/demo', '--limit', '50')
      tasks = (list.doc.data.tasks as Json[]).filter((t) =>
        String(t.contract?.goal ?? '').includes('kb_propose'),
      )
      if (tasks.length === 0) await Bun.sleep(25)
    }
    expect(tasks).toHaveLength(1)
    const shown = await d.cli('task', 'show', tasks[0]?.id)
    expect(
      JSON.stringify(shown.doc).includes('"readonly":true') || shown.text.includes('只读'),
    ).toBe(true)
    // 两条线索都写在任务里。
    for (const clue of ['invoice-title', returned])
      expect([clue, JSON.stringify(shown.doc).includes(clue)]).toEqual([clue, true])
    expect(JSON.stringify(shown.doc).includes('receipt-footer')).toBe(false)
    // 目标就是规则里写的那句（规则按现在的模式写，开出来的任务带着它）。
    expect(tasks[0]?.contract.goal).toBe(
      (LIBRARIAN_RULES.match(/goal: (.+)/) as RegExpMatchArray)[1],
    )

    // 整理员会话的工具：六个基础工具加 kb_propose，别的都没有。
    const cfg = await loadHubConfig(d.home)
    if (!cfg.ok) throw new Error('读不到配置')
    const token = readFileSync(d.creds.CRED_LIBRARIAN as string, 'utf8').trim()
    const client = new Client({ name: 'knowledge-test', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${cfg.data.port}/v1/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    )
    const names = (await client.listTools()).tools.map((t) => t.name).sort()
    await client.close()
    expect(names).toEqual(
      [
        'kb_get',
        'kb_propose',
        'kb_search',
        'raindown_report',
        'task_claim',
        'task_list',
        'task_show',
      ].sort(),
    )

    // 以整理员的凭据改一条规范：仍须本人批，知识库一个字没变。
    const proposed = await d.bot('librarian', ['--propose-norm'])
    expect(proposed.code).toBe(BOT_EXIT.ok)
    const pending = ((await d.cli('suggestion', 'list')).doc.data.suggestions as Json[]).filter(
      (s) => s.state === 'pending',
    )
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ by: 'librarian', kind: 'kb_diff' })
    expect(brainHead(d.home)).toBe(head)
    expect(readFileSync(join(raindownPaths(d.home).brain, `${NORM_ID}.md`), 'utf8')).toBe(
      normText(1),
    )
  }, 180_000)
})

describe('带脚本的技能在演示里的任何一步都不被执行', () => {
  test('读取、检查、领取带技能的任务之后，标记文件不存在、脚本仍有可执行位；正向对照：人自己执行才会写', async () => {
    const d = await startDemo()
    const script = skillScriptPath(d.home)
    const marker = join(d.home, SKILL_MARKER)
    expect(statSync(script).mode & 0o111).not.toBe(0)

    // 正向对照：手动执行一次，标记文件就出现（证明脚本真的会写、位置对）。
    const manual = spawnSync('sh', [script], {
      env: { PATH: process.env.PATH, RAINDOWN_DEMO_HOME: d.home },
    })
    expect(manual.status).toBe(0)
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)

    // 演示里会碰到它的每一步：读取、检索、检查、建带技能的任务并让 bot 领取。
    const got = await d.cli('kb', 'get', 'skills/hello/scripts/hello.sh')
    expect(got.exit).toBe(0)
    expect(got.doc.data.note).toBe('Raindown 不执行这个文件')
    expect((await d.cli('kb', 'search', 'hello')).exit).toBe(0)
    expect((await d.cli('kb', 'validate')).exit).toBe(0)
    const created = await d.cli(
      'task',
      'new',
      '带技能的任务',
      '--workspace',
      'ws/demo',
      '--assignee',
      'aa',
      '--skill',
      'hello',
    )
    expect(created.exit).toBe(0)
    const claimed = await d.bot('aa', ['--once'])
    expect(claimed.code).toBe(BOT_EXIT.ok)
    // 同一个技能也经 bot 的读取走一遍。
    expect((await d.bot('aa', ['--get', 'skills/hello/scripts/hello.sh'])).code).toBe(BOT_EXIT.ok)

    expect(existsSync(marker)).toBe(false)
    expect(statSync(script).mode & 0o111).not.toBe(0)
    expect(git(raindownPaths(d.home).brain, 'status', '--porcelain')).toBe('')
  }, 180_000)
})
