import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { commands } from '../packages/cli/src/commands/index.ts'
import { runCli } from '../packages/cli/src/run.ts'
import { useIsolatedEnv } from '../packages/cli/test/isolated-env.ts'
import { listPrincipals, listSources, raindownPaths } from '../packages/core/src/index.ts'
import type { EvidenceService } from '../packages/hub/src/delivery/evidence.ts'
import { type RunningHub, runHub } from '../packages/hub/src/index.ts'
import type { ProbeService } from '../packages/hub/src/probe/service.ts'
import { FakeClock } from '../packages/hub/test/server-fixtures.ts'
import { type DemoDeps, defaultDeps, EXIT, main, probePort } from './demo.ts'
import { BOT_EXIT, botMain, fillSheet } from './demo-bot.ts'
import {
  DEMO_ROLES,
  FEED_KEY_ENV,
  FEED_SOURCE,
  provisionObservations,
  roleEnvPath,
  SITE_SOURCE,
  targetHealthUrl,
} from './demo-observations.ts'
import { readTargetMode, startDemoTarget, targetStatePath } from './demo-target.ts'

/**
 * 演示环境里"监测与分诊"的那一套（add-observations-and-triage 第 10 节，demo-environment）：
 * 初始化建的数据源、角色、凭据与 `demo-roles.env`，靶子，演示 bot 的 `--task`，以及在演示目录里用假时钟
 * 跑完"当场演示一次故障""当场演示取证没通过"。只用临时目录和临时的假主目录，不碰真实的默认数据目录。
 */

useIsolatedEnv({ home: true })

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

function tempDir(prefix = 'demo-obs-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 两个相邻的空闲端口：中枢用前一个，靶子用后一个。 */
async function freePortPair(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const base = 20000 + Math.floor(Math.random() * 30000)
    if ((await probePort(base)) === 'free' && (await probePort(base + 1)) === 'free') return base
  }
  throw new Error('找不到相邻的空闲端口')
}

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

/** 递归记下全部文件（含内容）和目录，用于比较"一个文件都没写"。 */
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
      } else if (e.isFile()) out[key] = readFileSync(p, 'utf8')
      else out[key] = `<${e.isSymbolicLink() ? 'link' : 'other'}>`
    }
  }
  walk(dir)
  return out
}

describe('init 建演示用的数据源、角色和凭据', () => {
  test('建出两个数据源、四个角色、demo-fix 约定；文件都合法；再执行一次什么都不改', async () => {
    const fakeHome = tempDir()
    const demo = join(fakeHome, 'demo')
    const port = await freePortPair()
    const r = runner({ RAINDOWN_DEMO_HOME: demo, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
    expect(await main(['init'], r.deps)).toBe(EXIT.ok)

    const sources = await listSources(demo)
    const byId = Object.fromEntries(
      sources.entries.flatMap((e) => (e.ok ? [[e.source.id, e.source]] : [])),
    )
    expect(sources.entries.every((e) => e.ok)).toBe(true)
    expect(Object.keys(byId).sort()).toEqual([FEED_SOURCE, SITE_SOURCE])
    expect(byId[SITE_SOURCE]).toMatchObject({
      origin: 'internal',
      workspace: 'ws/demo',
      probe: { url: targetHealthUrl(port), every_minutes: 1 },
    })
    expect(byId[FEED_SOURCE]).toMatchObject({ origin: 'external', writers: ['feed-reader'] })

    const principals = await listPrincipals(demo)
    expect(principals.entries.every((e) => e.ok)).toBe(true)
    const roles = Object.fromEntries(
      principals.entries.flatMap((e) => (e.ok ? [[e.id, e.principal]] : [])),
    )
    expect(Object.keys(roles).sort()).toEqual(DEMO_ROLES.map((x) => x.id).sort())
    expect(roles['triage-bot']).toMatchObject({ can: ['data_query', 'task_propose'] })
    expect(roles['feed-reader']).toMatchObject({ can: ['data_put', 'data_query'] })
    const triageRule = roles['triage-bot']?.automation?.[0]
    expect(triageRule?.then).toMatchObject({ open: 'triage' })
    expect(triageRule?.if).toMatchObject({ check: 'consecutive_failures', n: 3 })
    const reviewRule = roles.reviewer?.automation?.[0]
    expect(reviewRule?.then).toMatchObject({ open: 'review' })
    expect(reviewRule?.if).toMatchObject({ check: 'deliverable_is', names: ['general'] })
    const fix = readFileSync(
      join(raindownPaths(demo).config, 'deliverables', 'demo-fix.yaml'),
      'utf8',
    )
    expect(fix.includes(`checker: hub_probe`) && fix.includes(`source: ${SITE_SOURCE}`)).toBe(true)
    expect(fix.includes('required_fields')).toBe(true)

    // 再执行一次：什么都不改，也不用起中枢。
    const before = snapshot(demo)
    const again = runner({ RAINDOWN_DEMO_HOME: demo, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
    expect(await main(['init'], again.deps)).toBe(EXIT.ok)
    expect(snapshot(demo)).toEqual(before)
    expect(again.out.join('\n')).toContain('已经初始化过')
  }, 30_000)

  test('demo-roles.env 与 init、env 的全部输出里没有任何凭据明文（按凭据文件内容逐个搜）', async () => {
    const fakeHome = tempDir()
    const demo = join(fakeHome, 'demo')
    const port = await freePortPair()
    const r = runner({ RAINDOWN_DEMO_HOME: demo, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
    expect(await main(['init'], r.deps)).toBe(EXIT.ok)
    expect(await main(['env'], r.deps)).toBe(EXIT.ok)

    const envText = readFileSync(roleEnvPath(demo), 'utf8')
    const vars = Object.fromEntries(
      envText
        .split('\n')
        .filter((l) => /^[A-Z_]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
    expect(Object.keys(vars).sort()).toEqual([...DEMO_ROLES.map((x) => x.env), FEED_KEY_ENV].sort())
    // 每个变量指向一个存在的凭据文件，文件只有自己能读，里面是真凭据（正向对照）。
    const secrets: string[] = []
    for (const [name, path] of Object.entries(vars)) {
      expect(existsSync(path), name).toBe(true)
      expect(statSync(path).mode & 0o077, name).toBe(0)
      const secret = readFileSync(path, 'utf8').trim()
      expect(secret.length > 20, name).toBe(true)
      secrets.push(secret)
    }
    expect(new Set(secrets).size).toBe(secrets.length)
    const everything = [
      envText,
      ...r.out,
      ...r.err,
      readFileSync(join(raindownPaths(demo).state, 'demo-instance.json'), 'utf8'),
    ]
    for (const secret of secrets) {
      // 先算布尔值再比，失败时不打印明文。
      const leaked = everything.some((t) => t.includes(secret))
      expect(leaked).toBe(false)
    }
    // env 的输出给了接入密钥文件位置的变量名和推送命令示例，但没有位置之外的东西。
    const envOut = r.out.join('\n')
    expect(envOut.includes(targetHealthUrl(port))).toBe(true)
    expect(envOut.includes(`/v1/data/${FEED_SOURCE}`)).toBe(true)
    expect(envOut.includes(`$${FEED_KEY_ENV}`)).toBe(true)
  }, 30_000)

  test('起不来中枢时说清楚、不留半截（端口被占用）', async () => {
    const fakeHome = tempDir()
    const demo = join(fakeHome, 'demo')
    const port = await freePortPair()
    const srv = createServer()
    await new Promise<void>((r) => srv.listen(port, '127.0.0.1', r))
    cleanups.push(() => void srv.close())
    const r = runner({ RAINDOWN_DEMO_HOME: demo, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
    expect(await main(['init'], r.deps)).toBe(EXIT.failure)
    expect(r.err.join('\n')).toContain(String(port))
    expect(existsSync(roleEnvPath(demo))).toBe(false)
  }, 30_000)
})

describe('靶子拒绝默认数据目录', () => {
  /** 一个假主目录：里面有真实存在的 raindown-home 和 flow-home（带一个哨兵文件）。 */
  function homeWithDefaults() {
    const fakeHome = tempDir()
    for (const d of ['raindown-home', 'flow-home']) {
      mkdirSync(join(fakeHome, d, 'state'), { recursive: true })
      writeFileSync(join(fakeHome, d, 'state', 'sentinel.txt'), 'keep')
    }
    return fakeHome
  }

  test('直接指向、波浪线写法、符号链接、父目录是链接、大小写变体：target 与 target fail 都退出码 2，一个文件都不写', async () => {
    const fakeHome = homeWithDefaults()
    const outside = tempDir()
    symlinkSync(join(fakeHome, 'raindown-home'), join(outside, 'link-to-default'))
    symlinkSync(fakeHome, join(outside, 'link-to-home'))
    // 悬空的链接：指向还不存在的默认目录里的子目录。
    symlinkSync(join(fakeHome, 'flow-home', 'later'), join(outside, 'dangling'))
    const cases: Record<string, string> = {
      直接: join(fakeHome, 'raindown-home'),
      波浪线: '~/raindown-home',
      flow: join(fakeHome, 'flow-home'),
      默认目录里面: join(fakeHome, 'raindown-home', 'demo'),
      符号链接: join(outside, 'link-to-default'),
      链接里面: join(outside, 'link-to-default', 'demo'),
      父目录是链接: join(outside, 'link-to-home', 'raindown-home'),
      悬空链接: join(outside, 'dangling'),
      大小写变体: join(fakeHome, 'RAINDOWN-Home'),
      大小写变体里面: join(fakeHome, 'Flow-HOME', 'demo'),
    }
    const before = snapshot(fakeHome)
    const beforeOutside = snapshot(outside)
    for (const [label, home] of Object.entries(cases)) {
      for (const args of [['target'], ['target', 'fail'], ['target', 'ok']]) {
        const r = runner({ RAINDOWN_DEMO_HOME: home }, fakeHome)
        expect(await main(args, r.deps), `${label} ${args.join(' ')}`).toBe(EXIT.usage)
        expect(r.err.join('\n'), label).toContain('默认数据目录')
      }
    }
    expect(snapshot(fakeHome)).toEqual(before)
    expect(snapshot(outside)).toEqual(beforeOutside)
    expect(lstatSync(join(outside, 'link-to-default')).isSymbolicLink()).toBe(true)
  })

  test('默认数据目录还不存在时，大小写变体也拒绝（在不分大小写的磁盘上它就是默认目录）', async () => {
    const fakeHome = tempDir()
    const before = snapshot(fakeHome)
    for (const name of ['RAINDOWN-HOME', 'Flow-Home', 'raindown-HOME/demo']) {
      for (const args of [['target'], ['target', 'fail'], ['init']]) {
        const r = runner({ RAINDOWN_DEMO_HOME: join(fakeHome, name) }, fakeHome)
        expect(await main(args, r.deps), `${name} ${args.join(' ')}`).toBe(EXIT.usage)
      }
    }
    expect(snapshot(fakeHome)).toEqual(before)
  })

  test('正向对照：真正的演示目录能切换靶子；写法不对的参数退出码 2', async () => {
    const fakeHome = homeWithDefaults()
    const demo = join(fakeHome, 'demo')
    const port = await freePortPair()
    const env = { RAINDOWN_DEMO_HOME: demo, RAINDOWN_DEMO_PORT: String(port) }
    // 这里只验靶子，不建演示数据源和角色（不起中枢）。
    const { provision: _skip, ...initDeps } = runner(env, fakeHome).deps
    expect(await main(['init'], initDeps)).toBe(EXIT.ok)
    const r = runner(env, fakeHome)
    expect(await main(['target', 'fail'], r.deps)).toBe(EXIT.ok)
    expect(readTargetMode(demo)).toBe('fail')
    expect(r.out.join('\n')).toContain('503')
    expect(await main(['target', 'ok'], r.deps)).toBe(EXIT.ok)
    expect(readTargetMode(demo)).toBe('ok')
    for (const bad of [
      ['target', 'maybe'],
      ['target', 'ok', 'fail'],
      ['target', '--yes'],
    ]) {
      expect(await main(bad, runner(env, fakeHome).deps)).toBe(EXIT.usage)
    }
    // 不是演示目录（没有标记）：拒绝，也不写。
    const plain = join(fakeHome, 'plain')
    mkdirSync(plain)
    const noMarker = runner({ RAINDOWN_DEMO_HOME: plain }, fakeHome)
    expect(await main(['target', 'fail'], noMarker.deps)).toBe(EXIT.failure)
    expect(existsSync(targetStatePath(plain))).toBe(false)
  })
})

describe('演示 bot 交的固定文字', () => {
  const text = (name: string) => ({ type: 'text', name, max_length: 2000 })
  const deliverable = (name: string, fields: object[], required: string[]) => ({
    name,
    spec: { fields, checks: [{ checker: 'required_fields', params: { fields: required } }] },
  })

  test('demo-fix 写"已恢复"；分诊四项、审查结论和意见各有固定的话；没有专门写的约定按字段类型填', () => {
    const fix = fillSheet('t-1', deliverable('demo-fix', [text('output')], ['output']))
    expect(String(fix.output).startsWith('已恢复')).toBe(true)
    const triage = fillSheet(
      't-1',
      deliverable(
        'triage',
        ['what_happened', 'impact', 'likely_cause', 'suggested_fix'].map(text),
        [],
      ),
    )
    expect(Object.keys(triage)).toEqual([
      'what_happened',
      'impact',
      'likely_cause',
      'suggested_fix',
    ])
    expect(new Set(Object.values(triage)).size).toBe(4)
    expect(Object.values(triage).some((v) => String(v).includes('演示 bot 处理了任务'))).toBe(false)
    const review = fillSheet(
      't-1',
      deliverable(
        'review',
        [
          { type: 'choice', name: 'conclusion', options: ['没发现问题', '有问题'] },
          text('comments'),
        ],
        [],
      ),
    )
    expect(review).toEqual({
      conclusion: '没发现问题',
      comments: '演示 bot 看过了这份结果单，没发现问题',
    })
    // 同一份约定两次填得一样；general 按字段类型填。
    expect(fillSheet('t-1', deliverable('demo-fix', [text('output')], ['output']))).toEqual(fix)
    expect(fillSheet('t-9', deliverable('general', [text('output')], ['output']))).toEqual({
      output: '演示 bot 处理了任务 t-9',
    })
  })
})

describe('靶子只做该做的', () => {
  async function get(
    port: number,
    path: string,
    method = 'GET',
    headers: Record<string, string> = {},
  ) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let body = ''
        res.on('data', (c) => {
          body += c
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', reject)
      req.end()
    })
  }

  test('只响应 /healthz，内容固定不回显请求，状态来自演示目录，只听本机地址', async () => {
    const fakeHome = tempDir()
    const demo = join(fakeHome, 'demo')
    mkdirSync(join(demo, 'state'), { recursive: true })
    const t = await startDemoTarget({ home: demo, port: 0 })
    cleanups.push(() => t.close())
    // 没有状态文件算正常；改成 fail 立刻生效，改回 ok 也是。
    expect((await get(t.port, '/healthz')).status).toBe(200)
    const mark = `m${crypto.randomUUID()}`
    const ok = await get(t.port, `/healthz?q=${mark}`, 'GET', { 'x-probe': mark })
    expect(ok).toEqual({ status: 200, body: 'ok\n' })
    writeFileSync(targetStatePath(demo), '{"mode":"fail"}\n')
    expect(await get(t.port, `/healthz?q=${mark}`, 'GET', { 'x-probe': mark })).toEqual({
      status: 503,
      body: 'unavailable\n',
    })
    // 状态文件坏了：按故障回，不装作一切正常。
    writeFileSync(targetStatePath(demo), 'not json')
    expect((await get(t.port, '/healthz')).status).toBe(503)
    writeFileSync(targetStatePath(demo), '{"mode":"ok"}\n')
    expect((await get(t.port, '/healthz')).status).toBe(200)
    // 别的路径、别的方法：固定文字，不含请求里的任何东西。
    for (const path of [
      '/',
      '/healthz/',
      `/${mark}`,
      '/state/demo-target.json',
      '/../etc/passwd',
    ]) {
      const res = await get(t.port, path)
      expect(res).toEqual({ status: 404, body: 'not found\n' })
    }
    const post = await get(t.port, `/healthz?x=${mark}`, 'POST')
    expect(post).toEqual({ status: 405, body: 'method not allowed\n' })
    // 只听 127.0.0.1：本机的其他网卡地址连不上（没有其他网卡就跳过这一条）。
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal)
    if (lan) {
      const refused = await new Promise<boolean>((resolve) => {
        const req = httpRequest(
          { host: lan.address, port: t.port, path: '/healthz', timeout: 2000 },
          () => resolve(false),
        )
        req.on('error', () => resolve(true))
        req.on('timeout', () => {
          req.destroy()
          resolve(true)
        })
        req.end()
      })
      expect(refused).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// 在演示目录里用假时钟跑一遍（demo-environment 的两个当场演示场景）
// ---------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: 命令行的 JSON 形状随命令而变，测试里逐层读取并断言
type Json = Record<string, any>

interface Demo {
  home: string
  port: number
  clock: FakeClock
  hub: RunningHub
  probes: ProbeService
  evidence: EvidenceService
  creds: Record<string, string>
  /** 靶子是否在响应 503。 */
  setTarget(mode: 'ok' | 'fail'): void
  cli(...args: string[]): Promise<{ exit: number; doc: Json; text: string }>
  /** 往前走 n 分钟，每分钟等这一次探测写完（采样条数涨了 1）再继续。 */
  minutes(n: number): Promise<void>
  samples(): Promise<number>
  /** 等账本序号两次读到一样（自动化判定与写入都做完了）。 */
  settle(): Promise<void>
}

async function startDemo(): Promise<Demo> {
  const fakeHome = tempDir()
  const home = join(fakeHome, 'demo')
  const port = await freePortPair()
  const r = runner({ RAINDOWN_DEMO_HOME: home, RAINDOWN_DEMO_PORT: String(port) }, fakeHome)
  expect(await main(['init'], r.deps)).toBe(EXIT.ok)
  const target = await startDemoTarget({ home, port: port + 1 })
  cleanups.push(() => target.close())
  process.env.RAINDOWN_HOME = home
  const clock = new FakeClock(Math.floor(Date.now() / 60_000) * 60_000)
  let probes: ProbeService | undefined
  let evidence: EvidenceService | undefined
  const started = await runHub({
    home,
    clock,
    logger: { info() {}, warn() {}, error() {} } as never,
    secrets: { watch: false },
    inbox: { watch: false },
    probe: {
      onReady: (s) => {
        probes = s.probes
        evidence = s.evidence
      },
    },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub = started.data
  cleanups.push(() => hub.stop())
  const env = Object.fromEntries(
    readFileSync(roleEnvPath(home), 'utf8')
      .split('\n')
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
  const cli = async (...args: string[]) => {
    const out = await runCli([...args, '--json'], commands)
    let doc: Json = {}
    try {
      doc = JSON.parse(out.stdout)
    } catch {}
    const human = await runCli(args, commands)
    return { exit: out.exitCode, doc, text: `${human.stdout}\n${human.stderr}` }
  }
  const samples = async () => {
    const q = await cli('data', 'query', SITE_SOURCE, '--limit', '50')
    return (q.doc.data?.samples ?? q.doc.data?.items ?? []).length as number
  }
  const status = async () => (await cli('hub', 'status')).doc.data?.ledger_seq as number
  const settle = async () => {
    let last = -1
    for (let i = 0; i < 100; i++) {
      const now = await status()
      if (now === last) return
      last = now
      await Bun.sleep(40)
    }
    throw new Error('账本一直在变')
  }
  return {
    home,
    port,
    clock,
    hub,
    get probes() {
      return probes as ProbeService
    },
    get evidence() {
      return evidence as EvidenceService
    },
    creds: env,
    setTarget: (mode) => writeFileSync(targetStatePath(home), `{"mode":"${mode}"}\n`),
    cli,
    samples,
    settle,
    async minutes(n) {
      for (let i = 0; i < n; i++) {
        const before = await samples()
        await clock.advance(60_000)
        for (let w = 0; w < 200 && (await samples()) < before + 1; w++) await Bun.sleep(25)
        expect(await samples()).toBe(before + 1)
        await settle()
      }
    },
  }
}

describe('在演示目录用假时钟跑：当场演示一次故障', () => {
  test('靶子故障 3 分钟：开出 1 张只读分诊任务；再等 3 分钟没有第二张、任务没有新增观察；恢复后连续 3 次成功，任务多一条恢复', async () => {
    const d = await startDemo()
    const triageTasks = async () => {
      const list = await d.cli('task', 'list', '--workspace', 'ws/demo', '--limit', '50')
      const all = (list.doc.data?.tasks ?? list.doc.data?.items ?? []) as Json[]
      return all.filter((t) => String(t.contract?.goal ?? '').includes('演示官网连续'))
    }
    // 正常时：探几次，不开任务（正向对照的另一面）。
    d.setTarget('ok')
    await d.minutes(2)
    expect(await triageTasks()).toHaveLength(0)

    d.setTarget('fail')
    await d.minutes(3)
    const opened = await triageTasks()
    expect(opened).toHaveLength(1)
    const id = opened[0]?.id as string
    const shown = await d.cli('task', 'show', id)
    expect(shown.exit).toBe(0)
    expect(JSON.stringify(shown.doc).includes('triage-bot')).toBe(true)
    expect(
      JSON.stringify(shown.doc).includes('"readonly":true') || shown.text.includes('只读'),
    ).toBe(true)

    // 任务上的观察记录（task.observed）：开单时没有，之后只在恢复、又出现时才加。
    const observed = async () => {
      const r = await d.cli('task', 'show', id)
      const events = (r.doc.data?.events ?? []) as Json[]
      return events.filter((e) => e.type === 'task.observed').map((e) => e.payload.kind as string)
    }
    expect(await observed()).toEqual([])

    // 再等 3 分钟：不开第二张，任务上没有新增观察，数据源里多了失败采样。
    const samplesBefore = await d.samples()
    await d.minutes(3)
    expect(await triageTasks()).toHaveLength(1)
    expect(await d.samples()).toBe(samplesBefore + 3)
    const q = await d.cli('data', 'query', SITE_SOURCE, '--limit', '50')
    expect(JSON.stringify(q.doc).includes('http_503')).toBe(true)
    expect(await observed()).toEqual([])

    // 恢复：连续 3 次成功后任务多一条"恢复"。
    d.setTarget('ok')
    await d.minutes(2)
    expect(await observed()).toEqual([])
    await d.minutes(1)
    expect(await observed()).toEqual(['recovered'])
    expect(await triageTasks()).toHaveLength(1)
  }, 120_000)
})

describe('在演示目录用假时钟跑：扮演 triage-bot 提建议', () => {
  test('领自动开出的分诊任务交结果单，再提一条建议；aa 领不了它', async () => {
    const d = await startDemo()
    d.setTarget('fail')
    await d.minutes(3)
    const list = await d.cli('task', 'list', '--workspace', 'ws/demo', '--limit', '50')
    const tasks = (list.doc.data?.tasks ?? []) as Json[]
    expect(tasks).toHaveLength(1)
    const id = tasks[0]?.id as string
    const run = async (role: string) => {
      const out: string[] = []
      const code = await botMain(
        [
          role,
          `--credential-file=${d.creds[DEMO_ROLES.find((r) => r.id === role)?.env as string]}`,
          '--once',
          '--task',
          id,
        ],
        {
          env: { RAINDOWN_DEMO_HOME: d.home },
          homeDir: join(d.home, '..'),
          out: (l) => out.push(l),
          err: (l) => out.push(l),
        },
      )
      return { code, text: out.join('\n') }
    }
    // 别的角色领不了，也提不了建议。
    const other = await run('aa')
    expect(other.code).toBe(BOT_EXIT.failure)
    expect((await d.cli('suggestion', 'list')).doc.data?.suggestions ?? []).toHaveLength(0)
    const done = await run('triage-bot')
    expect(done.code).toBe(BOT_EXIT.ok)
    const suggestions = ((await d.cli('suggestion', 'list')).doc.data?.suggestions ?? []) as Json[]
    expect(suggestions).toHaveLength(1)
    expect(JSON.stringify(suggestions[0]).includes('triage-bot')).toBe(true)
  }, 120_000)
})

describe('在演示目录用假时钟跑：演示 bot --task 与取证没通过', () => {
  async function bot(d: Demo, role: string, args: string[]) {
    const out: string[] = []
    const err: string[] = []
    const env = { RAINDOWN_DEMO_HOME: d.home }
    const code = await botMain(
      [
        role,
        `--credential-file=${d.creds[DEMO_ROLES.find((r) => r.id === role)?.env as string]}`,
        '--once',
        ...args,
      ],
      {
        env,
        homeDir: join(d.home, '..'),
        out: (l) => out.push(l),
        err: (l) => err.push(l),
      },
    )
    return { code, text: [...out, ...err].join('\n') }
  }

  test('--task 只领那一张；领不到说清原因、不去领别的；取证没通过要带所见确认才能签收；恢复后再查一次通过', async () => {
    const d = await startDemo()
    d.setTarget('fail')
    const make = async (title: string) => {
      const r = await d.cli(
        'task',
        'new',
        title,
        '--workspace',
        'ws/demo',
        '--deliverable',
        'demo-fix',
        '--assignee',
        'aa',
      )
      expect(r.exit).toBe(0)
      return r.doc.data.task.id as string
    }
    const first = await make('修好演示官网')
    const second = await make('修好演示官网（另一张）')

    // 只领第一张：第二张原样留着。
    const done = await bot(d, 'aa', ['--task', first])
    expect(done.code).toBe(BOT_EXIT.ok)
    expect(done.text).toContain(`已处理 ${first}`)
    const secondShown = await d.cli('task', 'show', second)
    expect(secondShown.text.includes('排队') || secondShown.text.includes('待领')).toBe(true)
    expect(secondShown.text.includes('阶段：待领')).toBe(true)

    // 取证没通过：任务页写明，不勾确认签收被拒，带所见的第几次与状态签收成功。
    await d.evidence.idle()
    const shown = await d.cli('task', 'show', first)
    expect(shown.text.includes('中枢取证')).toBe(true)
    expect(shown.text.includes('没通过')).toBe(true)
    const submission = (shown.text.match(/s-[A-Za-z0-9._-]+/) ?? [])[0] as string
    expect(submission).toBeTruthy()
    const bare = await d.cli('task', 'accept', first, '--submission-id', submission)
    expect(bare.exit).toBe(1)
    expect(bare.doc.error.code).toBe('evidence_not_passed')
    const confirmed = await d.cli(
      'task',
      'accept',
      first,
      '--submission-id',
      submission,
      '--accept-unverified',
      '--evidence-attempt',
      '1',
      '--evidence-outcome',
      'fail',
    )
    expect(confirmed.exit).toBe(0)

    // 另一张：靶子恢复后再查一次变为通过，普通签收成功。
    const third = await bot(d, 'aa', ['--task', second])
    expect(third.code).toBe(BOT_EXIT.ok)
    await d.evidence.idle()
    d.setTarget('ok')
    const again = await d.cli('task', 'evidence', second)
    expect(again.exit).toBe(0)
    expect(again.doc.data?.evidence?.state).toBe('pass')
    const shown2 = await d.cli('task', 'show', second)
    const submission2 = (shown2.text.match(/s-[A-Za-z0-9._-]+/) ?? [])[0] as string
    const plain = await d.cli('task', 'accept', second, '--submission-id', submission2)
    expect(plain.exit).toBe(0)
  }, 120_000)

  test('--task 领不到：写明原因，不去领别的任务', async () => {
    const d = await startDemo()
    const mine = await d.cli(
      'task',
      'new',
      '修好演示官网',
      '--workspace',
      'ws/demo',
      '--deliverable',
      'demo-fix',
      '--assignee',
      'aa',
    )
    const mineId = mine.doc.data.task.id as string
    const theirs = await d.cli(
      'task',
      'new',
      '给审查助手的活',
      '--workspace',
      'ws/demo',
      '--assignee',
      'reviewer',
    )
    const theirsId = theirs.doc.data.task.id as string
    // 不存在的任务、指给别人的任务：都说明原因，aa 名下那张没被领走。
    for (const id of ['t-20260101-000000-000000', theirsId]) {
      const r = await bot(d, 'aa', ['--task', id])
      expect(r.code).toBe(BOT_EXIT.failure)
      expect(r.text).toContain(`没处理完 ${id}`)
      expect(/没有这张任务|指给了别的角色/.test(r.text)).toBe(true)
    }
    const stillQueued = await d.cli('task', 'show', mineId)
    expect(stillQueued.text.includes('阶段：待领')).toBe(true)
    // 正向对照：不带 --task 时它会把指给自己的那张领走。
    const free = await bot(d, 'aa', [])
    expect(free.text).toContain(`已处理 ${mineId}`)
    expect(free.text.includes(theirsId)).toBe(false)
  }, 120_000)
})

void provisionObservations
void rmSync
