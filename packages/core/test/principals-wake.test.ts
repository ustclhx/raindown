import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import {
  applyWakeEdit,
  createPrincipal,
  type DoctorOptions,
  type DoctorReport,
  editPrincipal,
  fail,
  git,
  initRaindownHome,
  isNumericLoopbackHost,
  LOCAL_COMMAND_ENV,
  loadPrincipal,
  PRINCIPAL_FILE_MAX_BYTES,
  type Principal,
  planWake,
  principalFile,
  runDoctor,
  type VisibilityTask,
  type WakeConfig,
  type WakeEvent,
  type WakeRole,
  type WakeTarget,
  wakeNotification,
  wakeNotificationBody,
  wakeRecentRecord,
  wakeResultCode,
  wakeSecretRefs,
  wakeTargets,
} from '../src/index.ts'
import { doctorOptions } from './doctor-helpers.ts'

/**
 * 叫醒方式（add-bot-access 第 1B 节，D7、D8）：角色文件的 `wake` 读写与校验、编辑语义 `applyWakeEdit`、
 * 写入时与 doctor 的密钥检查、`planWake` 与 `wakeTargets` 两个纯函数。
 * 涉及密钥的断言一律先算布尔值再断言，不把命中的值交给 expect。
 */

let root: string
let home: string
const file = (id: string) => join(home, 'config', 'principals', `${id}.yaml`)
const noEvidence = () => null
const WORKSPACES = Array.from({ length: 64 }, (_, i) => `ws/p${String(i).padStart(2, '0')}`)

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'raindown-wake-'))
  home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  for (const ref of ['ws/demo', ...WORKSPACES]) {
    const id = ref.slice(3)
    writeFileSync(
      join(home, 'config', 'workspaces', `${id}.yaml`),
      stringify({ id, kind: 'product', name: id, description: '测试', repos: [] }),
    )
  }
  mkdirSync(join(home, 'config', 'principals'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const commits = async () =>
  Number((await git(join(home, 'config'), ['rev-list', '--count', 'HEAD'])).stdout.trim())

const BASE = { name: '机器人', kind: 'automated', owner: 'user', workspaces: ['ws/demo'], can: [] }
const parseWake = (wake: unknown) => principalFile.safeParse({ ...BASE, wake })
const problemsOf = (wake: unknown) => {
  const r = parseWake(wake)
  // 路径相对 `wake`。
  return r.success
    ? []
    : r.error.issues.map((i) => ({ path: i.path.slice(1).join('.'), message: i.message }))
}

/** doctor 有失败项时整体返回失败，检查项在 details 里。 */
const checksOf = (report: Awaited<ReturnType<typeof runDoctor>>) =>
  (report.ok ? report.data : (report.error.details as DoctorReport)).checks

/** GitHub 令牌格式的样例，运行时拼出（不在源码里留整段字面量）。 */
const ghToken = () => `gh${'p'}_${'A1b2C3d4'.repeat(5)}`

/** 普通上限：程序加 15 个参数，全部可打印，合计恰好 4096 字节。 */
function maxPrintableCommand(): string[] {
  const program = `/usr/local/bin/${'p'.repeat(497)}` // 512 字节
  const args = Array.from({ length: 15 }, (_, i) => `--a${String(i).padStart(2, '0')}=`)
  const used = Buffer.byteLength(program) + args.reduce((n, a) => n + Buffer.byteLength(a), 0)
  let rest = 4096 - used
  const out = args.map((a) => {
    const take = Math.min(rest, 512 - a.length)
    rest -= take
    return a + 'x y'.repeat(Math.ceil(take / 3)).slice(0, take)
  })
  return [program, ...out]
}

describe('角色文件里的叫醒方式（D7）', () => {
  test('地址、鉴权与回环例外：只认数字回环，localhost 与尾点写法都不算', () => {
    const auth = 'secret://bots/hook'
    const rejected = [
      'http://bot.example/hook',
      'http://localhost:8787/hook',
      'http://LOCALHOST.:8787/hook',
    ]
    for (const url of rejected) {
      const problems = problemsOf({ url, authorization: auth })
      expect(problems.map((p) => p.path)).toEqual(['authorization'])
      expect(problems[0]?.message?.includes('本机数字地址')).toBe(true)
    }
    for (const url of [
      'http://127.0.0.2:8787/hook',
      'http://[::1]:8787/hook',
      'https://bot.example/hook',
    ]) {
      expect(problemsOf({ url, authorization: auth })).toEqual([])
    }
    // 判断用解析后的地址对象：大小写、尾点、IPv6 方括号、端口与回环判断无关。
    expect(isNumericLoopbackHost(new URL('http://127.0.0.1.:1/'))).toBe(true)
    expect(isNumericLoopbackHost(new URL('http://[0:0:0:0:0:0:0:1]:9/'))).toBe(true)
    expect(isNumericLoopbackHost(new URL('http://128.0.0.1/'))).toBe(false)
    expect(isNumericLoopbackHost(new URL('http://localhost/'))).toBe(false)
    // 不带鉴权时普通 http 地址照常可以写。
    expect(problemsOf({ url: 'http://bot.example/hook' })).toEqual([])
  })

  test('鉴权写成明文：只接受 secret:// 引用，说明里没有这段明文', () => {
    const plain = ghToken()
    const problems = problemsOf({ url: 'https://bot.example/hook', authorization: plain })
    expect(problems.map((p) => p.path)).toEqual(['authorization'])
    const echoed = problems.some((p) => p.message.includes(plain))
    expect(echoed).toBe(false)
    expect(problems[0]?.message?.includes('secret://')).toBe(true)
  })

  test('地址的其他限制：协议、长度、用户名密码、片段', () => {
    const cases: [string, string][] = [
      ['ftp://bot.example/hook', 'http: 或 https:'],
      [`https://bot.example/${'a'.repeat(2048)}`, '2048'],
      ['https://u:p@bot.example/hook', '用户名或密码'],
      ['https://bot.example/hook#x', '不能带 #'],
      ['不是地址', '写法不对'],
    ]
    for (const [url, hint] of cases) {
      const problems = problemsOf({ url })
      expect(problems.map((p) => p.path)).toEqual(['url'])
      expect(problems[0]?.message).toContain(hint)
    }
    // 长度按字符（码点）算：四字节字符各算一个，恰好 2048 个可以，多一个不行。
    const base = 'https://bot.example/'
    const at = (n: number) => `${base}${'😀'.repeat(n - [...base].length)}`
    expect([...at(2048)].length).toBe(2048)
    expect(at(2048).length).toBeGreaterThan(2048)
    expect(problemsOf({ url: at(2048) })).toEqual([])
    expect(problemsOf({ url: at(2049) }).map((p) => p.path)).toEqual(['url'])
  })

  test('地址可以是 secret:// 引用，能和鉴权引用一起写；引用写错时说明怎么写、不回显', () => {
    expect(problemsOf({ url: 'secret://bots/demo' })).toEqual([])
    expect(problemsOf({ url: 'secret://bots/demo', authorization: 'secret://bots/hook' })).toEqual(
      [],
    )
    const tail = 'https://bot.example/hook/abcdef'
    for (const url of [
      'secret://',
      `secret://${tail}`,
      'SECRET://bots/demo',
      'x secret://bots/a',
    ]) {
      const problems = problemsOf({ url })
      expect(problems.map((p) => p.path)).toEqual(['url'])
      expect(problems[0]?.message.includes('abcdef')).toBe(false)
    }
    expect(problemsOf({ url: `secret://${tail}` })[0]?.message).toContain('secret://bots/demo')
  })

  test('url 与 command 恰好一个；authorization 不能单独跟 command', () => {
    expect(problemsOf({ url: 'https://a.example/', command: ['/bin/true'] })[0]?.message).toBe(
      'url 和 command 要恰好写一个',
    )
    expect(problemsOf({ pickup_minutes: 5 })[0]?.message).toBe('url 和 command 要恰好写一个')
    expect(
      problemsOf({ command: ['/bin/true'], authorization: 'secret://bots/hook' }).map(
        (p) => p.path,
      ),
    ).toEqual(['authorization'])
    expect(problemsOf({ command: ['/bin/true'], extra: 1 }).length).toBeGreaterThan(0)
  })

  test('命令：第 16 个参数、相对路径、单项字节、空字符与换行、合计字节', () => {
    const sixteen = ['/bin/echo', ...Array.from({ length: 16 }, (_, i) => `a${i}`)]
    expect(problemsOf({ command: sixteen })).toEqual([
      { path: 'command', message: '命令最多 15 个参数' },
    ])
    expect(problemsOf({ command: sixteen.slice(0, 16) })).toEqual([])
    expect(problemsOf({ command: ['poke-bot'] })[0]?.message).toContain('完整路径')
    expect(problemsOf({ command: ['/bin/x', 'a'.repeat(513)] })[0]?.path).toBe('command.1')
    expect(problemsOf({ command: ['/bin/x', ''] })[0]?.path).toBe('command.1')
    expect(problemsOf({ command: ['/bin/x', 'a\nb'] })[0]?.message).toContain('换行')
    expect(problemsOf({ command: ['/bin/x', 'a\0b'] })[0]?.message).toContain('空字符')
    const tooMuch = ['/bin/x', ...Array.from({ length: 9 }, () => 'z'.repeat(500))]
    expect(problemsOf({ command: tooMuch })[0]?.message).toContain('4096')
    expect(problemsOf({ command: [] })[0]?.message).toContain('程序')
    // 4096 字节只按 UTF-8 字节数计：一个汉字三字节。
    expect(problemsOf({ command: ['/bin/x', '汉'.repeat(171)] })[0]?.path).toBe('command.1')
    expect(problemsOf({ command: ['/bin/x', '汉'.repeat(170)] })).toEqual([])
  })

  test('等待时长：1–1440 的整数，缺省 15', () => {
    const ok = parseWake({ url: 'https://a.example/' })
    expect(ok.success && ok.data.wake?.pickup_minutes).toBe(15)
    for (const bad of [0, 1441, 1.5]) {
      expect(problemsOf({ url: 'https://a.example/', pickup_minutes: bad }).length).toBe(1)
    }
    expect(problemsOf({ url: 'https://a.example/', pickup_minutes: 1440 })).toEqual([])
  })

  test('两个都写的手改文件：角色不生效，doctor 指出 wake 字段', async () => {
    writeFileSync(
      file('aa'),
      stringify({ ...BASE, wake: { url: 'https://a.example/', command: ['/bin/true'] } }),
    )
    const loaded = await loadPrincipal(home, 'aa')
    expect(loaded.ok).toBe(false)
    expect(!loaded.ok && loaded.error.code).toBe('invalid_role')
    const report = await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home))
    const check = checksOf(report).find((c) => c.id === 'principal.aa')
    expect(check?.ok).toBe(false)
    expect(check?.message).toContain('wake')
  })
})

describe('写入与读回（D7、role-identity）', () => {
  test('命令的极限：64 个项目加 15 个参数、合计 4096 字节的可打印文字写入成功，读回逐项相同', async () => {
    const command = maxPrintableCommand()
    expect(command.length).toBe(16)
    expect(command.reduce((n, a) => n + Buffer.byteLength(a), 0)).toBe(4096)
    expect(command.every((a) => /^[\x20-\x7e]+$/.test(a))).toBe(true)
    const before = await commits()
    const made = await createPrincipal(
      home,
      'aa',
      {
        name: '极限',
        kind: 'automated',
        workspaces: WORKSPACES,
        wake: { command, pickup_minutes: 15 },
      },
      noEvidence,
    )
    expect(made.ok).toBe(true)
    expect(await commits()).toBe(before + 1)
    const loaded = await loadPrincipal(home, 'aa')
    expect(loaded.ok && loaded.data.wake).toEqual({ command, pickup_minutes: 15 })
    expect(loaded.ok && loaded.data.workspaces.length).toBe(64)
  })

  test('写完读不回：程序 1 字节加 8 个各 500 字节的 U+0001 参数输入合法，转义后超限被拒，文件和提交不变', async () => {
    const command = ['/', ...Array.from({ length: 8 }, () => '\u0001'.repeat(500))]
    // 先证明输入本身满足单项、合计与路径条件：失败原因只能是序列化超限。
    expect(problemsOf({ command })).toEqual([])
    expect(command.reduce((n, a) => n + Buffer.byteLength(a), 0)).toBe(4001)

    // 新建：文件不出现、没有新提交。
    const before = await commits()
    const created = await createPrincipal(
      home,
      'aa',
      {
        name: '超限',
        kind: 'automated',
        workspaces: WORKSPACES,
        wake: { command, pickup_minutes: 15 },
      },
      noEvidence,
    )
    expect(created.ok).toBe(false)
    expect(!created.ok && created.error.code).toBe('invalid_role')
    expect(!created.ok && created.error.message).toContain('通知命令转义后太长')
    expect(await commits()).toBe(before)
    expect(() => readFileSync(file('aa'))).toThrow()

    // 修改：原文件逐字节不变、没有新提交。
    const ok = await createPrincipal(
      home,
      'aa',
      { name: '超限', kind: 'automated', workspaces: WORKSPACES },
      noEvidence,
    )
    expect(ok.ok).toBe(true)
    const text = readFileSync(file('aa'), 'utf8')
    const mid = await commits()
    const edited = await editPrincipal(
      home,
      'aa',
      { wake: { command, pickup_minutes: 15 } },
      noEvidence,
    )
    expect(!edited.ok && edited.error.code).toBe('invalid_role')
    expect(!edited.ok && edited.error.message).toContain('通知命令转义后太长')
    expect(readFileSync(file('aa'), 'utf8')).toBe(text)
    expect(await commits()).toBe(mid)
    expect(PRINCIPAL_FILE_MAX_BYTES).toBe(16 * 1024)
  })

  test('第 16 个参数被拒，文件不变；正向对照 15 个参数能写入', async () => {
    await createPrincipal(
      home,
      'aa',
      { name: 'a', kind: 'automated', workspaces: ['ws/demo'] },
      noEvidence,
    )
    const text = readFileSync(file('aa'), 'utf8')
    const args = Array.from({ length: 16 }, (_, i) => `a${i}`)
    const r = await editPrincipal(
      home,
      'aa',
      { wake: { command: ['/bin/echo', ...args], pickup_minutes: 15 } },
      noEvidence,
    )
    expect(!r.ok && r.error.code).toBe('invalid_role')
    expect(!r.ok && r.error.message).toContain('命令最多 15 个参数')
    expect(readFileSync(file('aa'), 'utf8')).toBe(text)
    const fifteen = await editPrincipal(
      home,
      'aa',
      { wake: { command: ['/bin/echo', ...args.slice(0, 15)], pickup_minutes: 15 } },
      noEvidence,
    )
    expect(fifteen.ok).toBe(true)
  })

  test('改其他字段保留通知方式：改名字、项目、能力、领取时长后 wake 原样', async () => {
    const command = maxPrintableCommand()
    await createPrincipal(
      home,
      'aa',
      {
        name: '原名',
        kind: 'automated',
        workspaces: ['ws/demo'],
        wake: { command, pickup_minutes: 7 },
      },
      noEvidence,
    )
    const steps = [
      { name: '新名' },
      { workspaces: ['ws/demo', 'ws/p00'] },
      { can: ['task_create'] },
      { claim_minutes: 30 },
    ]
    for (const step of steps) {
      const before = await commits()
      const r = await editPrincipal(home, 'aa', step, noEvidence)
      expect(r.ok).toBe(true)
      expect(r.ok && r.data.after.wake).toEqual({ command, pickup_minutes: 7 })
      expect(await commits()).toBe(before + 1)
      const loaded = await loadPrincipal(home, 'aa')
      expect(loaded.ok && loaded.data.wake).toEqual({ command, pickup_minutes: 7 })
    }
    // 地址方式同样保留，含鉴权引用。
    const url: WakeConfig = {
      url: 'https://bot.example/hook',
      authorization: 'secret://bots/hook',
      pickup_minutes: 9,
    }
    expect((await editPrincipal(home, 'aa', { wake: url }, noEvidence)).ok).toBe(true)
    expect((await editPrincipal(home, 'aa', { name: '再改' }, noEvidence)).ok).toBe(true)
    const loaded = await loadPrincipal(home, 'aa')
    expect(loaded.ok && loaded.data.wake).toEqual(url)
    // 显式清除（自己来）才去掉。
    expect((await editPrincipal(home, 'aa', { wake: null }, noEvidence)).ok).toBe(true)
    const cleared = await loadPrincipal(home, 'aa')
    expect(cleared.ok && 'wake' in cleared.data).toBe(false)
    expect(readFileSync(file('aa'), 'utf8').includes('wake')).toBe(false)
  })

  test('地址或命令里带密钥：写入被拒，说明不含这段字符串，没有新提交；正向对照去掉后能写入', async () => {
    await createPrincipal(
      home,
      'aa',
      { name: 'a', kind: 'automated', workspaces: ['ws/demo'] },
      noEvidence,
    )
    const secret = ghToken()
    const bad: WakeConfig[] = [
      { url: `https://bot.example/hook?token=${secret}`, pickup_minutes: 15 },
      { command: ['/bin/poke', `--key=${secret}`], pickup_minutes: 15 },
    ]
    for (const wake of bad) {
      const before = await commits()
      const text = readFileSync(file('aa'), 'utf8')
      const r = await editPrincipal(home, 'aa', { wake }, noEvidence)
      expect(!r.ok && r.error.code).toBe('invalid_role')
      const message = r.ok ? '' : `${r.error.message}${JSON.stringify(r.error.details ?? {})}`
      const echoed = message.includes(secret)
      expect(echoed).toBe(false)
      expect(message.includes('authorization 引用')).toBe(true)
      expect(message.includes('github-token')).toBe(true)
      expect(await commits()).toBe(before)
      expect(readFileSync(file('aa'), 'utf8')).toBe(text)
    }
    const fine = await editPrincipal(
      home,
      'aa',
      { wake: { url: 'https://bot.example/hook', pickup_minutes: 15 } },
      noEvidence,
    )
    expect(fine.ok).toBe(true)
  })

  test('doctor 用同一套规则查手改的文件：名字、地址、程序、参数各放一次测试串，命中项都在，整份报告不含它', async () => {
    // 能过显示名长度限制（≤ 40 字）的高置信样例，运行时拼出。
    const secret = `gh${'p'}_${'A1b2C3'.repeat(5)}`
    expect(secret.length <= 40).toBe(true)
    const files: [string, Record<string, unknown>, string][] = [
      ['n1', { ...BASE, name: secret, wake: { command: ['/bin/poke'] } }, 'principal.n1'],
      [
        'u1',
        { ...BASE, wake: { url: `https://bot.example/hook?k=${secret}` } },
        'principal.u1.wake_secret',
      ],
      ['p1', { ...BASE, wake: { command: [`/opt/${secret}`] } }, 'principal.p1.wake_secret'],
      ['a1', { ...BASE, wake: { command: ['/bin/poke', secret] } }, 'principal.a1.wake_secret'],
    ]
    for (const [id, content] of files) writeFileSync(file(id), stringify(content))
    writeFileSync(file('bb'), stringify({ ...BASE, wake: { command: ['/bin/poke', 'plain'] } }))
    const report = await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home))
    const checks = checksOf(report)
    for (const [id, , check] of files) {
      const found = checks.find((c) => c.id === check)
      expect(found !== undefined).toBe(true)
      // 地址、程序、参数命中的是叫醒方式的密钥检查（error）；名字所在的那一行是角色合法。
      if (id !== 'n1') expect(found?.ok === false && found.severity === 'error').toBe(true)
    }
    const echoed = JSON.stringify(report).includes(secret)
    expect(echoed).toBe(false)
    expect(checks.some((c) => c.id === 'principal.bb.wake_secret')).toBe(false)
  })
})

describe('叫醒引用的密钥：doctor 区分四种情况（D17）', () => {
  const withRef = () =>
    writeFileSync(
      file('aa'),
      stringify({
        ...BASE,
        wake: { url: 'https://bot.example/hook', authorization: 'secret://bots/only-aa' },
      }),
    )
  const run = async (status: NonNullable<DoctorOptions['hubStatus']>) => {
    const report = await runDoctor(
      home,
      'RAINDOWN_HOME',
      doctorOptions(home, { hubStatus: status }),
    )
    return checksOf(report).find((c) => c.id === 'wake.secrets')
  }
  const status = (wake_secrets: unknown) => async () => ({
    ok: true as const,
    data: { wake_secrets } as never,
  })

  test('中枢没运行：未知，不报缺失', async () => {
    withRef()
    let calls = 0
    const check = await run(async () => {
      calls++
      return fail('retryable', 'hub_unavailable', '没有运行')
    })
    expect(calls).toBe(1)
    expect(check?.message).toBe('通知用的密钥：未知：中枢没有运行')
    expect(check?.severity).toBe('info')
    expect(check?.message.includes('缺少')).toBe(false)
  })

  test('未初始化、缺少路径、解密失败、齐全各一例', async () => {
    withRef()
    const missing = [{ role: 'aa', path: 'bots/only-aa' }]
    const a = await run(status({ library: 'not_initialized', last_load: 'never', missing }))
    expect(a?.message?.includes('密钥库未初始化') ?? false).toBe(true)
    expect(a?.severity).toBe('warning')
    const b = await run(status({ library: 'initialized', last_load: 'ok', missing }))
    expect(b?.message?.includes('缺少 secret://bots/only-aa（角色 aa）') ?? false).toBe(true)
    const c = await run(status({ library: 'initialized', last_load: 'failed', missing: [] }))
    expect(c?.message?.includes('解密失败') ?? false).toBe(true)
    const d = await run(status({ library: 'initialized', last_load: 'ok', missing: [] }))
    expect(d?.ok).toBe(true)
    const e = await run(status(undefined))
    expect(e?.message?.includes('未知') ?? false).toBe(true)
  })

  test('文字与真实状态对上：首次解密失败、成功后失败、成功后库文件被移走且没有缺失', async () => {
    withRef()
    const missing = [{ role: 'aa', path: 'bots/only-aa' }]
    // 首次就失败：不说"沿用上次成功的值"，列出取不到的路径。
    const first = await run(status({ library: 'initialized', last_load: 'failed', missing }))
    expect(first?.message.includes('沿用上次成功的值')).toBe(false)
    expect(first?.message.includes('上次解密失败。之前成功加载过的值仍可用')).toBe(true)
    expect(first?.message.includes('secret://bots/only-aa（角色 aa）')).toBe(true)
    // 成功后失败：没有缺失。
    const later = await run(status({ library: 'initialized', last_load: 'failed', missing: [] }))
    expect(later?.ok).toBe(false)
    expect(later?.message.includes('沿用上次成功的值')).toBe(false)
    expect(later?.message.includes('取不到')).toBe(false)
    // 成功加载后库文件被移走：内存值还在，不能说都已就绪。
    const gone = await run(status({ library: 'not_initialized', last_load: 'ok', missing: [] }))
    expect(gone?.ok).toBe(false)
    expect(gone?.severity).toBe('warning')
    expect(gone?.message.includes('都已就绪')).toBe(false)
    expect(gone?.message.includes('找不到密钥库文件。如有已加载的值，重启后将取不到')).toBe(true)
    const absent = await run(status({ library: 'not_initialized', last_load: 'failed', missing }))
    expect(absent?.message.includes('上次解密失败')).toBe(true)
    expect(absent?.message.includes('如有已加载的值')).toBe(true)
    expect(absent?.message.includes('secret://bots/only-aa')).toBe(true)
    expect(absent?.message.includes('当前使用内存中的值')).toBe(false)
    // 从没加载过、库不在：仍是"未初始化"。
    const never = await run(status({ library: 'not_initialized', last_load: 'never', missing }))
    expect(never?.message.includes('密钥库未初始化')).toBe(true)
  })

  test('只有地址是引用时也查；两个引用都缺时两条都报', async () => {
    writeFileSync(
      file('aa'),
      stringify({
        ...BASE,
        wake: { url: 'secret://bots/demo', authorization: 'secret://bots/hook' },
      }),
    )
    const loaded = await loadPrincipal(home, 'aa')
    const refs = loaded.ok ? wakeSecretRefs(loaded.data.wake) : []
    expect(refs).toEqual([
      { field: 'url', path: 'bots/demo' },
      { field: 'authorization', path: 'bots/hook' },
    ])
    const missing = refs.map(({ path }) => ({ role: 'aa', path }))
    const both = await run(status({ library: 'initialized', last_load: 'ok', missing }))
    expect(both?.message).toContain('secret://bots/demo（角色 aa）、secret://bots/hook（角色 aa）')
    writeFileSync(file('aa'), stringify({ ...BASE, wake: { url: 'secret://bots/demo' } }))
    const one = await run(
      status({ library: 'initialized', last_load: 'ok', missing: missing.slice(0, 1) }),
    )
    expect(one?.message).toContain('缺少 secret://bots/demo（角色 aa）')
  })

  test('没有角色登记鉴权引用时不查中枢，也没有这一项；命令参数里像引用的文字不算', async () => {
    writeFileSync(
      file('aa'),
      stringify({ ...BASE, wake: { command: ['/bin/poke', 'secret://bots/only-aa'] } }),
    )
    let calls = 0
    const check = await run(async () => {
      calls++
      return fail('retryable', 'hub_unavailable', '没有运行')
    })
    expect(calls).toBe(0)
    expect(check).toBeUndefined()
  })
})

describe('applyWakeEdit（D7 的编辑语义，函数层）', () => {
  const url: WakeConfig = {
    url: 'https://bot.example/hook',
    authorization: 'secret://bots/hook',
    pickup_minutes: 20,
  }
  const command: WakeConfig = { command: ['/bin/poke', '--quiet'], pickup_minutes: 30 }
  const value = (r: ReturnType<typeof applyWakeEdit>) => {
    if (!r.ok) throw new Error(r.error.message)
    return r.data
  }
  const code = (r: ReturnType<typeof applyWakeEdit>) =>
    r.ok ? 'ok' : `${r.error.kind}:${r.error.code}`

  test('没提供任何叫醒项：保持（undefined，不改文件里的值）', () => {
    expect(value(applyWakeEdit(url, {}))).toBeUndefined()
    expect(value(applyWakeEdit(undefined, {}))).toBeUndefined()
    expect(value(applyWakeEdit(url, { wake_arg: [] }))).toBeUndefined()
  })

  test('显式自己来：清除', () => {
    expect(value(applyWakeEdit(url, { wake_self: true }))).toBeNull()
    expect(value(applyWakeEdit(undefined, { wake_self: true }))).toBeNull()
  })

  test('只改时长：保留地址和鉴权引用；原来是自己来则 wake_not_configured', () => {
    expect(value(applyWakeEdit(url, { pickup_minutes: 5 }))).toEqual({ ...url, pickup_minutes: 5 })
    expect(value(applyWakeEdit(command, { pickup_minutes: 5 }))).toEqual({
      ...command,
      pickup_minutes: 5,
    })
    expect(code(applyWakeEdit(undefined, { pickup_minutes: 5 }))).toBe(
      'failure:wake_not_configured',
    )
  })

  test('换方式整体替换；没给时长沿用原时长，原来没有则 15', () => {
    expect(
      value(
        applyWakeEdit(url, {
          wake_command: '/bin/other',
          wake_arg: ['--mode=a', 'two words', "it's"],
        }),
      ),
    ).toEqual({ command: ['/bin/other', '--mode=a', 'two words', "it's"], pickup_minutes: 20 })
    expect(
      value(applyWakeEdit(command, { wake_url: 'https://x.example/', wake_no_auth: true })),
    ).toEqual({ url: 'https://x.example/', pickup_minutes: 30 })
    expect(value(applyWakeEdit(undefined, { wake_command: '/bin/x' }))).toEqual({
      command: ['/bin/x'],
      pickup_minutes: 15,
    })
    expect(value(applyWakeEdit(command, { wake_command: '/bin/x', pickup_minutes: 3 }))).toEqual({
      command: ['/bin/x'],
      pickup_minutes: 3,
    })
  })

  test('换地址必须明确鉴权，地址变了不沿用旧引用', () => {
    expect(code(applyWakeEdit(url, { wake_url: 'https://other.example/hook' }))).toBe(
      'usage:invalid_arguments',
    )
    const noAuth = value(
      applyWakeEdit(url, { wake_url: 'https://other.example/hook', wake_no_auth: true }),
    )
    expect(noAuth).toEqual({ url: 'https://other.example/hook', pickup_minutes: 20 })
    expect(noAuth !== null && noAuth !== undefined && 'authorization' in noAuth).toBe(false)
    expect(
      value(
        applyWakeEdit(url, {
          wake_url: 'https://other.example/hook',
          wake_auth: 'secret://bots/new',
        }),
      ),
    ).toEqual({
      url: 'https://other.example/hook',
      authorization: 'secret://bots/new',
      pickup_minutes: 20,
    })
    // 同一地址也一样要明确。
    expect(code(applyWakeEdit(url, { wake_url: url.url }))).toBe('usage:invalid_arguments')
    expect(
      code(
        applyWakeEdit(url, {
          wake_url: url.url,
          wake_auth: 'secret://bots/hook',
          wake_no_auth: true,
        }),
      ),
    ).toBe('usage:invalid_arguments')
  })

  test('地址是 secret:// 引用：可以不写鉴权（就是不带），也可以带；两个鉴权选项不能一起写', () => {
    const wake_url = 'secret://bots/demo'
    const bare = { url: wake_url, pickup_minutes: 20 }
    expect(value(applyWakeEdit(url, { wake_url }))).toEqual(bare)
    expect(value(applyWakeEdit(url, { wake_url, wake_no_auth: true }))).toEqual(bare)
    expect(value(applyWakeEdit(url, { wake_url, wake_auth: 'secret://bots/hook' }))).toEqual({
      ...bare,
      authorization: 'secret://bots/hook',
    })
    expect(
      code(applyWakeEdit(url, { wake_url, wake_auth: 'secret://bots/hook', wake_no_auth: true })),
    ).toBe('usage:invalid_arguments')
  })

  test('孤立和混用的参数一律用法错误', () => {
    const bad = [
      { wake_arg: ['x'] },
      { wake_auth: 'secret://bots/hook' },
      { wake_no_auth: true },
      { wake_url: 'https://a.example/', wake_no_auth: true, wake_self: true },
      { wake_command: '/bin/x', wake_self: true },
      { wake_self: true, pickup_minutes: 5 },
      { wake_url: 'https://a.example/', wake_no_auth: true, wake_command: '/bin/x' },
    ]
    for (const input of bad) {
      expect(code(applyWakeEdit(url, input))).toBe('usage:invalid_arguments')
    }
  })
})

// ---------- planWake 与 wakeTargets（D8） ----------

const role = (id: string, wake?: WakeConfig, workspaces = ['ws/demo']): WakeRole => ({
  id,
  workspaces,
  ...(wake ? { wake } : {}),
})
const W: WakeConfig = { url: 'https://bot.example/hook', pickup_minutes: 12 }

describe('planWake：四个条件同时满足才写计划', () => {
  const delivery = { kind: 'delivery', assignee: 'aa', trial_part: null }
  const created = { type: 'task.created' }
  const cases: [string, Parameters<typeof planWake>, boolean][] = [
    ['本人建单、指派、登记了叫醒', [created, 'user', delivery, role('aa', W)], true],
    ['本人重试', [{ type: 'task.requeued' }, 'user', delivery, role('aa', W)], true],
    [
      '本人放回待领',
      [{ type: 'task.handed_off', payload: { mode: 'release' } }, 'user', delivery, role('aa', W)],
      true,
    ],
    ['试单主任务', [created, 'user', { ...delivery, trial_part: 'main' }, role('aa', W)], true],
    ['没指派', [created, 'user', { ...delivery, assignee: null }, role('aa', W)], false],
    ['指派给自己来的角色', [created, 'user', delivery, role('aa')], false],
    ['角色文件不合法或不存在', [created, 'user', delivery, null], false],
    ['角色文件不是被指派的那个', [created, 'user', delivery, role('bb', W)], false],
    ['角色写入', [created, 'role', delivery, role('aa', W)], false],
    ['降级身份等其他调用方', [created, 'other', delivery, role('aa', W)], false],
    ['试单对照任务', [created, 'user', { ...delivery, trial_part: 'decoy' }, role('aa', W)], false],
    [
      '转给角色（reassign）',
      [{ type: 'task.handed_off', payload: { mode: 'reassign' } }, 'user', delivery, role('aa', W)],
      false,
    ],
    [
      '本人接管（takeover）',
      [{ type: 'task.handed_off', payload: { mode: 'takeover' } }, 'user', delivery, role('aa', W)],
      false,
    ],
    // 有来源的任务（add-task-sharing-rules D7）：不看是谁写的。
    ['有来源、角色建的', [created, 'role', { ...delivery, sourced: true }, role('aa', W)], true],
    ['有来源、中枢建的', [created, 'hub', { ...delivery, sourced: true }, role('aa', W)], true],
    [
      '有来源、中枢重新排队',
      [{ type: 'task.requeued' }, 'hub', { ...delivery, sourced: true }, role('aa', W)],
      true,
    ],
    ['没有来源、中枢写的', [created, 'hub', delivery, role('aa', W)], false],
    [
      '给自己起、同一次就领走了',
      [created, 'role', { ...delivery, sourced: true, taken: true }, role('aa', W)],
      false,
    ],
    [
      '有来源、指给自己来的角色',
      [created, 'hub', { ...delivery, sourced: true }, role('aa')],
      false,
    ],
    ['不是入队事件', [{ type: 'task.claimed' }, 'user', delivery, role('aa', W)], false],
  ]
  for (const [name, args, expected] of cases) {
    test(name, () => {
      const plan = planWake(...args)
      expect(plan).toEqual(expected ? { role: 'aa', pickup_minutes: 12 } : null)
    })
  }
})

describe('wakeTargets：D8 的表逐行', () => {
  const vt = (over: Partial<VisibilityTask> = {}): VisibilityTask => ({
    id: 't-1',
    workspace: 'ws/demo',
    status: 'queued',
    assignee: 'aa',
    trial_run: null,
    trial_part: null,
    ...over,
  })
  const ev = (type: string, payload: unknown, actor = 'user', seq = 7): WakeEvent => ({
    seq,
    type,
    actor,
    task_id: 't-1',
    payload,
  })
  const files = new Map<string, WakeRole>([
    ['aa', role('aa', W)],
    ['bb', role('bb', W)],
    ['cc', role('cc')],
    ['far', role('far', W, ['ws/demo-other'])],
  ])
  const lookup = (id: string) => files.get(id) ?? null
  const plan = { wake_plan: { role: 'aa', pickup_minutes: 12 } }
  const held = (claimant: string) => ({ claim_id: 'c-9', claimant })

  test('带 wake_plan 的三种入队事件叫醒 wake_plan.role（按入队序号）', () => {
    for (const [type, payload] of [
      ['task.created', plan],
      ['task.requeued', { reason: 'manual', ...plan }],
      ['task.handed_off', { mode: 'release', to_claim: null, ...plan }],
    ] as const) {
      expect(wakeTargets(ev(type, payload), { task: vt(), claim: null }, lookup)).toEqual([
        { role: 'aa', trigger: { kind: 'queued', event: type, seq: 7, task_id: 't-1' } },
      ])
    }
  })

  test('入队事件没有计划：无（含角色建的、没指派的）', () => {
    expect(wakeTargets(ev('task.created', {}), { task: vt(), claim: null }, lookup)).toEqual([])
    expect(
      wakeTargets(ev('task.created', {}, 'role:bb'), { task: vt(), claim: null }, lookup),
    ).toEqual([])
  })

  /**
   * 持有类的每一种目标（转交、回答、退回）都要看此刻能否看见任务：同一组用例逐个跑，
   * 以后加第四种目标漏查范围就会失败。当前领取人也设成那个角色，排除"领取人不符"误过。
   */
  const holderTargets: [string, (to: string) => WakeEvent][] = [
    [
      '转交',
      (to) =>
        ev('task.handed_off', {
          mode: 'reassign',
          to_claim: { claim_id: 'c-9', claimant: `role:${to}`, due_at: null },
        }),
    ],
    ['回答', () => ev('task.unblocked', { reply_id: 'r-1' })],
    ['点头', () => ev('task.unblocked', { approval: { approval_id: 'a-1', decision: 'agreed' } })],
    ['退回', () => ev('task.returned', { submission_id: 's-1', reason: '再改' })],
  ]
  for (const [name, event] of holderTargets) {
    test(`${name}：持有角色此刻看不到这张任务就不叫；正向对照看得到的角色叫一次`, () => {
      // far 只能进 ws/demo-other，任务在 ws/demo。
      const unseen = { task: vt({ status: 'running' }), claim: held('role:far') }
      expect(wakeTargets(event('far'), unseen, lookup).length).toBe(0)
      const seen = { task: vt({ status: 'running' }), claim: held('role:bb') }
      expect(wakeTargets(event('bb'), seen, lookup).map((t) => t.role)).toEqual(['bb'])
    })
  }

  test('转给角色：叫醒新领取的角色（按领取编号），自己来的角色不叫', () => {
    const reassign = (to: string) => ({
      mode: 'reassign',
      to_claim: { claim_id: 'c-2', claimant: `role:${to}`, due_at: null },
    })
    const task = {
      task: vt({ status: 'running' }),
      claim: { claim_id: 'c-2', claimant: 'role:bb' },
    }
    expect(wakeTargets(ev('task.handed_off', reassign('bb')), task, lookup)).toEqual([
      {
        role: 'bb',
        trigger: {
          kind: 'held',
          event: 'task.handed_off',
          seq: 7,
          task_id: 't-1',
          claim_id: 'c-2',
        },
      },
    ])
    expect(wakeTargets(ev('task.handed_off', reassign('cc')), task, lookup)).toEqual([])
    expect(wakeTargets(ev('task.handed_off', reassign('gone')), task, lookup)).toEqual([])
  })

  test('本人回答提问、本人退回：叫醒有效领取的持有角色（不是原合同指派）', () => {
    const task = { task: vt({ status: 'running', assignee: 'aa' }), claim: held('role:bb') }
    const expectBb = (type: 'task.unblocked' | 'task.returned'): WakeTarget[] => [
      {
        role: 'bb',
        trigger: { kind: 'held', event: type, seq: 7, task_id: 't-1', claim_id: 'c-9' },
      },
    ]
    expect(wakeTargets(ev('task.unblocked', { reply_id: 'r-1' }), task, lookup)).toEqual(
      expectBb('task.unblocked'),
    )
    // 点头的决定和回答提问一样：同意、不同意都叫。
    for (const decision of ['agreed', 'declined']) {
      const decided = ev('task.unblocked', { approval: { approval_id: 'a-1', decision } })
      expect(wakeTargets(decided, task, lookup)).toEqual(expectBb('task.unblocked'))
    }
    expect(
      wakeTargets(ev('task.returned', { submission_id: 's-1', reason: '再改' }), task, lookup),
    ).toEqual(expectBb('task.returned'))
    // 规范没做到由中枢退回的，一样叫它来改。
    expect(
      wakeTargets(ev('task.returned', { submission_id: 's-1', reason: 'x' }, 'hub'), task, lookup),
    ).toEqual(expectBb('task.returned'))
    // 从平台读来的退回不叫醒：本人就在平台上答的（add-platform-signoff D9）。
    const platform_answer = { bot: 'demo-bot', platform: '示例平台' }
    expect(
      wakeTargets(
        ev('task.returned', { submission_id: 's-1', reason: '再改', platform_answer }),
        task,
        lookup,
      ),
    ).toEqual([])
  })

  test('回答或退回不是本人、没有回复编号、持有人是本人、自己来、看不见：无', () => {
    const task = (claimant: string, over: Partial<VisibilityTask> = {}) => ({
      task: vt({ status: 'running', ...over }),
      claim: held(claimant),
    })
    const unblocked = (actor: string, payload: unknown = { reply_id: 'r-1' }) =>
      ev('task.unblocked', payload, actor)
    expect(wakeTargets(unblocked('codex'), task('role:bb'), lookup)).toEqual([])
    expect(wakeTargets(unblocked('claude'), task('role:bb'), lookup)).toEqual([])
    expect(wakeTargets(unblocked('user', {}), task('role:bb'), lookup)).toEqual([])
    expect(wakeTargets(unblocked('user'), task('user'), lookup)).toEqual([])
    // 持有人没等回答就接着做（本人自己持有的也一样）。
    for (const who of ['role:bb', 'user']) {
      expect(wakeTargets(unblocked(who, { resumed: true }), task(who), lookup)).toEqual([])
    }
    expect(wakeTargets(unblocked('user'), task('role:cc'), lookup)).toEqual([])
    expect(wakeTargets(unblocked('user'), task('role:far'), lookup)).toEqual([])
    expect(
      wakeTargets(
        ev('task.returned', { submission_id: 's-1', reason: 'x' }, 'codex'),
        task('role:bb'),
        lookup,
      ),
    ).toEqual([])
    expect(wakeTargets(unblocked('user'), { task: vt(), claim: null }, lookup)).toEqual([])
  })

  test('其他事件、别的任务的事件：无', () => {
    const task = { task: vt({ status: 'running' }), claim: held('role:bb') }
    for (const type of ['task.claimed', 'task.submitted', 'task.cancelled', 'task.replied']) {
      expect(wakeTargets(ev(type, plan), task, lookup)).toEqual([])
    }
    expect(
      wakeTargets(
        { ...ev('task.created', plan), task_id: 't-2' },
        { task: vt(), claim: null },
        lookup,
      ),
    ).toEqual([])
  })
})

describe('通知格式、结果码与记录（D9–D12）', () => {
  test('请求体恰好是三项', () => {
    const body = wakeNotificationBody('aa')
    expect(body).toBe('{"type":"raindown.wake","version":1,"role":"aa"}')
    expect(wakeNotification.parse(JSON.parse(body))).toEqual({
      type: 'raindown.wake',
      version: 1,
      role: 'aa',
    })
    expect(wakeNotification.safeParse({ ...JSON.parse(body), task: 't-1' }).success).toBe(false)
  })

  test('结果码：固定写法与带值写法', () => {
    for (const ok of [
      'ok',
      'http_500',
      'redirect_refused',
      'timeout',
      'unreachable',
      'secret_missing',
      'exit_3',
      'signal_SIGKILL',
      'spawn_failed',
      'skipped',
    ]) {
      expect(wakeResultCode.safeParse(ok).success).toBe(true)
    }
    for (const bad of ['http_', 'exit_0', 'signal_kill', 'error']) {
      expect(wakeResultCode.safeParse(bad).success).toBe(false)
    }
  })

  test('最近记录不接受设置指纹；命令环境白名单', () => {
    const record = {
      started_at: '2026-12-21T00:00:00.000Z',
      duration_ms: 12,
      method: 'url',
      result: 'ok',
      trigger: 'auto',
      triggers: [{ event: 'task.created', task_id: 't-20261221-000000-abcdef' }],
      more_triggers: 0,
    }
    expect(wakeRecentRecord.safeParse(record).success).toBe(true)
    expect(wakeRecentRecord.safeParse({ ...record, fingerprint: 'x' }).success).toBe(false)
    expect([...LOCAL_COMMAND_ENV]).toEqual([
      'PATH',
      'HOME',
      'USER',
      'LOGNAME',
      'LANG',
      'LC_ALL',
      'TMPDIR',
    ])
  })

  test('读出的角色带叫醒方式（加载与类型）', async () => {
    writeFileSync(file('aa'), stringify({ ...BASE, wake: { url: 'https://bot.example/hook' } }))
    const loaded = await loadPrincipal(home, 'aa')
    const expected: Principal = {
      id: 'aa',
      name: '机器人',
      kind: 'automated',
      owner: 'user',
      workspaces: ['ws/demo'],
      can: [],
      reads_external: false,
      claim_minutes: 120,
      wake: { url: 'https://bot.example/hook', pickup_minutes: 15 },
    }
    expect(loaded.ok && loaded.data).toEqual(expected)
  })
})
