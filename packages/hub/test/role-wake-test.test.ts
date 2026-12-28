import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { loadPrincipal, raindownPaths, showRoleData } from '@raindown/core'
import {
  createPrincipalService,
  type PrincipalServiceDeps,
  type RunningHub,
  runHub,
} from '../src/index.ts'
import { type WakeSender, wakeSettingsFingerprint } from '../src/wake/sender.ts'
import { cleanRoots, commitPrincipals, roleHome, writePrincipal } from './roles-fixtures.ts'
import { startReceiver, type TestServer } from './wake-test-servers.ts'
import { testWakeSender } from './wake-test-wiring.ts'

/**
 * 试一次叫醒（add-bot-access D12，role-wake"试一次叫醒"；3B1.1）：真实中枢上本人请求
 * `POST /v1/roles/:id/wake-test`，发送入口接真实发送器（测试接线，生产由 run.ts 传入）。
 * 只回方式、结果码、用时、排查提示；忙、没登记、取不到密钥、密钥值不合法各有不同的说明；
 * 不写账本，响应里没有地址、命令、鉴权引用、密钥值和对方的响应。
 */

const roots: string[] = []
let hub: RunningHub
let home: string
let userToken: string
let sender: WakeSender
let ok200: TestServer
let fail500: TestServer
let slow: TestServer
let releaseSlow: (() => void) | undefined
let slowArrived: (() => void) | undefined

/** 对方响应里的标记：不能出现在试发结果里。 */
const RESPONSE_MARK = 'resp-mark-7f3a'
/** 密钥值（运行时拼接）：不能出现在任何响应里。 */
const SECRET_VALUE = ['wk', 'secret', 'value', '42'].join('-')
const SECRET_PATH = 'bots/routine'
const BAD_SECRET_PATH = 'bots/broken'

beforeAll(async () => {
  ok200 = await startReceiver((_req, res) => res.end(RESPONSE_MARK))
  fail500 = await startReceiver((_req, res) => {
    res.statusCode = 500
    res.end(RESPONSE_MARK)
  })
  slow = await startReceiver((_req, res) => {
    releaseSlow = () => res.end(RESPONSE_MARK)
    slowArrived?.()
  })
  home = await roleHome(roots, 'raindown-wake-test-')
  const wake = (w: Record<string, unknown>) => ({ wake: { pickup_minutes: 15, ...w } })
  writePrincipal(home, 'aa', wake({ url: ok200.url() }))
  writePrincipal(home, 'bb', wake({ url: fail500.url() }))
  writePrincipal(home, 'cc', wake({ command: ['/bin/sh', '-c', 'exit 3'] }))
  writePrincipal(home, 'dd', wake({ url: ok200.url('/auth'), authorization: 'secret://bots/none' }))
  writePrincipal(
    home,
    'ee',
    wake({ url: ok200.url('/auth'), authorization: `secret://${BAD_SECRET_PATH}` }),
  )
  writePrincipal(home, 'ff', wake({ url: slow.url() }))
  writePrincipal(
    home,
    'gg',
    wake({ url: ok200.url('/auth'), authorization: `secret://${SECRET_PATH}` }),
  )
  writePrincipal(home, 'self', {})
  commitPrincipals(home)
  sender = testWakeSender(home, {
    // 坏值：带换行，不能放进请求头。
    secrets: { [SECRET_PATH]: SECRET_VALUE, [BAD_SECRET_PATH]: `${SECRET_VALUE}\nx` },
  })
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false },
    wakeTest: (role) => sender.test(role),
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
}, 30_000)

afterAll(async () => {
  await hub?.stop()
  await sender?.stop()
  for (const s of [ok200, fail500, slow]) await s?.close()
  cleanRoots(roots)
})

// biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
type Body = any

async function call(
  path: string,
  token: string | null = userToken,
): Promise<{ status: number; body: Body; text: string }> {
  const res = await fetch(`${hub.url}${path}`, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: '{}',
  })
  const text = await res.text()
  return { status: res.status, body: JSON.parse(text), text }
}
const wakeTest = (id: string) => call(`/v1/roles/${id}/wake-test`)
const seq = async () =>
  ((await (await fetch(`${hub.url}/v1/health`)).json()) as { data: { ledger_seq: number } }).data
    .ledger_seq

/** 响应全文里是否出现地址、命令、引用、密钥值或对方的响应（只给布尔值）。 */
function leaks(text: string): Record<string, boolean> {
  return {
    port: [ok200, fail500, slow].some((s) => text.includes(String(s.port))),
    path: text.includes('/hook') || text.includes('/auth'),
    command: text.includes('/bin/sh') || text.includes('exit 3'),
    ref: text.includes('secret://') || text.includes(SECRET_PATH) || text.includes(BAD_SECRET_PATH),
    secret: text.includes(SECRET_VALUE),
    response: text.includes(RESPONSE_MARK),
  }
}
const NO_LEAKS = {
  port: false,
  path: false,
  command: false,
  ref: false,
  secret: false,
  response: false,
}

describe('试一次叫醒：只回方式、结果码、用时和排查提示', () => {
  test('地址回 200：成功，只有四个字段；接收端收到一次；账本不动', async () => {
    const before = { seq: await seq(), received: ok200.received.length }
    const r = await wakeTest('aa')
    expect(r.status).toBe(200)
    expect(Object.keys(r.body.data).sort()).toEqual(['duration_ms', 'hint', 'method', 'result'])
    expect(r.body.data.method).toBe('url')
    expect(r.body.data.result).toBe('ok')
    expect(r.body.data.hint === '地址回了成功。之后有活时，中枢会按这个地址通知它').toBe(true)
    expect(ok200.received.length - before.received).toBe(1)
    expect(await seq()).toBe(before.seq)
    expect(leaks(r.text)).toEqual(NO_LEAKS)
    // 试发也记进最近记录（trigger 为 test），记录里同样没有地址。
    const last = sender.recent('aa').at(-1)
    expect(last?.trigger).toBe('test')
    expect(last?.result).toBe('ok')
  })

  test('地址回 500：结果 http_500，提示去接收的一方查看；不带对方的响应', async () => {
    const r = await wakeTest('bb')
    expect(r.status).toBe(200)
    expect(r.body.data.result).toBe('http_500')
    expect(r.body.data.hint === '地址回了 500：请在接收的一方查看它为什么没有接受这次请求').toBe(
      true,
    )
    expect(leaks(r.text)).toEqual(NO_LEAKS)
  })

  test('命令以 3 退出：结果 exit_3，提示在本机终端直接运行；不带命令和输出', async () => {
    const r = await wakeTest('cc')
    expect(r.status).toBe(200)
    expect(r.body.data.method).toBe('command')
    expect(r.body.data.result).toBe('exit_3')
    expect(r.body.data.hint === '命令以退出码 3 结束：请在本机终端直接运行这条命令查看输出').toBe(
      true,
    )
    expect(leaks(r.text)).toEqual(NO_LEAKS)
  })

  test('取不到密钥与密钥值不合法：都是 secret_missing、都没发送，排查提示不同，不带引用和值', async () => {
    const before = ok200.received.length
    const missing = await wakeTest('dd')
    const invalid = await wakeTest('ee')
    expect([missing.status, invalid.status]).toEqual([200, 200])
    expect([missing.body.data.result, invalid.body.data.result]).toEqual([
      'secret_missing',
      'secret_missing',
    ])
    expect(missing.body.data.hint.startsWith('鉴权引用的密钥取不到')).toBe(true)
    expect(invalid.body.data.hint.startsWith('鉴权引用的密钥值含换行')).toBe(true)
    expect(missing.body.data.hint === invalid.body.data.hint).toBe(false)
    expect(ok200.received.length).toBe(before)
    expect(leaks(missing.text)).toEqual(NO_LEAKS)
    expect(leaks(invalid.text)).toEqual(NO_LEAKS)
    // 正向对照：存好值的引用照常发出、成功。
    const good = await wakeTest('gg')
    expect(good.body.data.result).toBe('ok')
    expect(ok200.received.length).toBe(before + 1)
    expect(leaks(good.text)).toEqual(NO_LEAKS)
  })

  test('同一角色正在发：第二次 409 wake_busy、没有第二个请求；结束后第一次照常返回', async () => {
    const arrived = new Promise<void>((r) => {
      slowArrived = r
    })
    const first = wakeTest('ff')
    await arrived
    const second = await wakeTest('ff')
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('wake_busy')
    expect(second.body.error.message.includes('正在发送一次通知')).toBe(true)
    expect(slow.received.length).toBe(1)
    releaseSlow?.()
    const done = await first
    expect(done.status).toBe(200)
    expect(done.body.data.result).toBe('ok')
    expect(leaks(second.text)).toEqual(NO_LEAKS)
    expect(leaks(done.text)).toEqual(NO_LEAKS)
  })

  test('自己来的角色：409 wake_not_configured，说明怎么登记；没有这个角色：404 role_not_found', async () => {
    const before = sender.recent('self').length
    const self = await wakeTest('self')
    expect(self.status).toBe(409)
    expect(self.body.error.code).toBe('wake_not_configured')
    expect(self.body.error.message.includes('raindown role edit self --wake-url=')).toBe(true)
    expect(sender.recent('self').length).toBe(before)
    const ghost = await wakeTest('ghost')
    expect(ghost.status).toBe(404)
    expect(ghost.body.error.code).toBe('role_not_found')
  })

  test('不是本人：降级身份 403 user_only，不带令牌 401；都没有发送', async () => {
    const before = ok200.received.length
    const res = await fetch(`${hub.url}/v1/roles/aa/wake-test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'X-Raindown-Actor': 'claude',
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('user_only')
    const none = await call('/v1/roles/aa/wake-test', null)
    expect(none.status).toBe(401)
    expect(ok200.received.length).toBe(before)
  })
})

describe('role show 的叫醒设置与最近记录（只给本人，D7、D12）', () => {
  test('带出当前叫醒方式与最近记录；记录里没有设置指纹', async () => {
    // 先试发两次，最近记录里有成功和失败各一条。
    await wakeTest('aa')
    await wakeTest('bb')
    const service = createPrincipalService({
      entryOf: () => [],
      home,
      tokens: { roleCredentials: () => [] } as unknown as PrincipalServiceDeps['tokens'],
      ledger: {} as PrincipalServiceDeps['ledger'],
      recentWakes: (id) => sender.recent(id),
    })
    const shown = await service.show('aa')
    if (!shown.ok) throw new Error(shown.error.code)
    const doc = showRoleData.parse(shown.data)
    // 本人设置与记录先折成布尔值再断言：失败时不把原文打进日志。
    expect(
      JSON.stringify(doc.wake) === JSON.stringify({ url: ok200.url(), pickup_minutes: 15 }),
    ).toBe(true)
    expect(doc.recent_wakes.length).toBeGreaterThan(0)
    for (const r of doc.recent_wakes) {
      expect(Object.keys(r).sort()).toEqual([
        'duration_ms',
        'method',
        'more_triggers',
        'result',
        'started_at',
        'trigger',
        'triggers',
      ])
    }
    const aa = await loadPrincipal(home, 'aa')
    if (!aa.ok || !aa.data.wake) throw new Error('aa 没有叫醒方式')
    const fingerprint = wakeSettingsFingerprint(aa.data.wake)
    expect(fingerprint.length).toBe(64)
    expect(JSON.stringify(doc).includes(fingerprint)).toBe(false)
    // 自己来的角色：叫醒方式为 null，没有记录。
    const self = await service.show('self')
    if (!self.ok) throw new Error(self.error.code)
    expect(self.data.wake === null && self.data.recent_wakes.length === 0).toBe(true)
    // 不提供最近记录时为空（只读角色文件）。
    const bare = createPrincipalService({
      entryOf: () => [],
      home,
      tokens: { roleCredentials: () => [] } as unknown as PrincipalServiceDeps['tokens'],
      ledger: {} as PrincipalServiceDeps['ledger'],
    })
    const plain = await bare.show('aa')
    expect(plain.ok && plain.data.recent_wakes.length === 0).toBe(true)
  })
})

test('泄露检查本身能发现标记（正向对照）', () => {
  const found = leaks(
    `${ok200.url()} secret://${SECRET_PATH} ${SECRET_VALUE} ${RESPONSE_MARK} /bin/sh`,
  )
  expect(Object.values(found).every(Boolean)).toBe(true)
})
