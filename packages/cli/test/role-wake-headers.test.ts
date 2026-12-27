import { afterEach, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  fail,
  initSecrets,
  loadPrincipal,
  loadSecrets,
  raindownPaths,
  type WakeConfig,
} from '@raindown/core'
import { type RunningHub, runHub } from '../../hub/src/index.ts'
import { cleanRoots, principalPath, roleHome } from '../../hub/test/roles-fixtures.ts'
import { headerValues, startReceiver, type TestServer } from '../../hub/test/wake-test-servers.ts'
import { useIsolatedEnv } from './isolated-env.ts'
import { main } from './role-session-fixtures.ts'

/**
 * 命令行登记请求头、正文样板和同时最多做几张（add-bot-connect 5.6、D15）：真实外壳、真实命令行、真实中枢、
 * 真实 sops。age 私钥和子进程的主目录都在临时目录里，不碰本机的。密钥只比较布尔值。
 */

useIsolatedEnv({ home: true })
const roots: string[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const newSecret = () => `s${randomBytes(9).toString('hex')}`

async function setup() {
  const home = await roleHome(roots, 'raindown-wake-headers-')
  const root = dirname(home)
  const ageKeyFile = join(root, '.config/sops/age/keys.txt')
  mkdirSync(dirname(ageKeyFile), { recursive: true })
  const init = await initSecrets(home, { ageKeyFile })
  if (!init.ok) throw new Error(init.error.code)
  const logs: string[] = []
  /** 为真时中枢解不开密钥库（命令行自己照常能存）。 */
  const broken = { load: false }
  const log = (...a: unknown[]) => void logs.push(JSON.stringify(a))
  const started = await runHub({
    home,
    port: 0,
    logger: { info: log, warn: log },
    // 不监听文件：保存角色之前主动重新加载就够了。
    secrets: {
      watch: false,
      load: async (h) =>
        broken.load
          ? fail('failure', 'sops_failed', '测试里解不开')
          : loadSecrets(h, { ageKeyFile }),
    },
    inbox: { watch: false, channels: [] },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub: RunningHub = started.data
  cleanups.push(() => hub.stop())
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  const sh = (line: string) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const full = line.replaceAll('raindown ', `${JSON.stringify(process.execPath)} ${main} `)
      const child = spawn('bash', ['--noprofile', '--norc', '-c', full], {
        cwd: root,
        env: { ...process.env, HOME: root, RAINDOWN_HOME: home },
      })
      let out = ''
      child.stdout.on('data', (d) => {
        out += d
      })
      child.stderr.on('data', (d) => {
        out += d
      })
      child.on('close', (code) => resolve({ code, out }))
    })
  const file = (name: string, value: string) => writeFileSync(join(root, name), `${value}\n`)
  const wakeOf = async () => {
    const p = await loadPrincipal(home, 'aa')
    return (p.ok ? p.data.wake : null) as Extract<WakeConfig, { url: string }>
  }
  /** 密钥库里此刻的位置。 */
  const stored = async () => {
    const r = await loadSecrets(home, { ageKeyFile })
    return r.ok ? [...r.data.keys()].sort() : null
  }
  return { home, root, logs, sh, file, wakeOf, stored, broken }
}

async function receiver(): Promise<TestServer> {
  const r = await startReceiver()
  cleanups.push(() => r.close())
  return r
}
async function nth(r: TestServer, n: number) {
  for (let i = 0; i < 1000 && r.received.length < n; i++) await new Promise((x) => setTimeout(x, 5))
  const got = r.received[n - 1]
  if (!got) throw new Error('接收端没有收到')
  return got
}

const ADD =
  'raindown role add aa --name 收通知 --kind automated --workspace ws/demo --max-active=5 --wake-no-auth'
/** 从文件读 X-Api-Key 的值；拼出来写，免得扫描把文件名当成密钥。 */
const keyFrom = (file: string) => `--wake-header-file=X-Api-Key=${file}`
const BODY = '{"input":"{{text}}","id":"{{id}}"}'

test('两个请求头各填一个密钥：收到的各是各的；文件里只有两个位置；换地址保存失败时旧地址仍收到旧密钥，新密钥没有发出；值不进文件、提交、日志和输出', async () => {
  const { home, logs, sh, file, wakeOf, stored } = await setup()
  const old = await receiver()
  const next = await receiver()
  const [key, other, fresh] = [newSecret(), newSecret(), newSecret()] as const
  file('key', key)
  file('fresh', fresh)

  const added = await sh(
    `printf '%s\\n' ${other} | ${ADD} --wake-url=${old.url('/hook')} --wake-header=X-Demo=plain --wake-header-file=X-Api-Key=key --wake-header-file=X-Other-Token=- --wake-body='${BODY}'`,
  )
  expect(added.code).toBe(0)
  expect(added.out.includes('同时最多做：5 张')).toBe(true)
  expect(added.out.includes('  请求头 X-Demo：plain\n')).toBe(true)
  expect(added.out.includes(`  正文样板：${BODY}`)).toBe(true)
  const headers = (await wakeOf()).headers ?? {}
  const refs = [headers['X-Api-Key'], headers['X-Other-Token']]
  expect(refs.every((x) => /^secret:\/\/wake-secrets\/aa\/[0-9a-f]{8}$/.test(x ?? ''))).toBe(true)
  expect(new Set(refs).size).toBe(2)

  expect((await sh('raindown task new 一张 --workspace=ws/demo --assignee=aa')).code).toBe(0)
  const first = await nth(old, 1)
  expect({
    key: headerValues(first, 'x-api-key')[0] === key,
    other: headerValues(first, 'x-other-token')[0] === other,
    plain: headerValues(first, 'x-demo')[0] === 'plain',
  }).toEqual({ key: true, other: true, plain: true })
  const body = JSON.parse(first.body)
  expect(Object.keys(body)).toEqual(['input', 'id'])
  expect(body.input).toBe('Raindown 有事要你处理，请调用 task_claim。')

  // 换地址、填新密钥，领取时长填错：没保存成，刚存的也删掉。
  const kept = await stored()
  const before = readFileSync(principalPath(home, 'aa'), 'utf8')
  const failed = await sh(
    `raindown role edit aa --wake-url=${next.url('/hook')} --wake-no-auth ${keyFrom('fresh')} --claim-minutes=1`,
  )
  expect(failed.code).toBe(1)
  expect(await stored()).toEqual(kept)
  expect(readFileSync(principalPath(home, 'aa'), 'utf8') === before).toBe(true)
  expect((await sh('raindown task new 又一张 --workspace=ws/demo --assignee=aa')).code).toBe(0)
  const second = await nth(old, 2)
  expect(headerValues(second, 'x-api-key')[0] === key).toBe(true)
  expect(next.received.length).toBe(0)

  // 只换地址：旧的请求头和正文清掉，提醒重填；新地址收到的是三个字段。
  const moved = await sh(`raindown role edit aa --wake-url=${next.url('/hook')} --wake-no-auth`)
  expect(moved.code).toBe(0)
  expect(
    moved.out.includes('原来的请求头 X-Demo、X-Api-Key、X-Other-Token和正文样板不会带到新的设置里'),
  ).toBe(true)
  expect((await sh('raindown task new 第三张 --workspace=ws/demo --assignee=aa')).code).toBe(0)
  const third = await nth(next, 1)
  expect(third.body).toBe('{"type":"raindown.wake","version":1,"role":"aa"}')
  expect(headerValues(third, 'x-api-key')).toEqual([])

  const shown = await sh('raindown role show aa')
  const doctor = await sh('raindown doctor')
  const history = await sh(`git -C '${raindownPaths(home).config}' log -p --all`)
  const seen = [added, failed, moved, shown, doctor, history].map((x) => x.out).join('\n')
  const everything = [seen, logs.join('\n'), readFileSync(principalPath(home, 'aa'), 'utf8')].join()
  expect([key, other, fresh].filter((v) => everything.includes(v)).length).toBe(0)
}, 60_000)

test('中枢读不出新存的密钥：不换设置，说清楚没换成，刚存的删掉，旧地址照样收到旧密钥；手填一个还没存的引用照旧允许', async () => {
  const { home, sh, file, stored, broken } = await setup()
  const old = await receiver()
  const [key, fresh] = [newSecret(), newSecret()] as const
  file('key', key)
  file('fresh', fresh)
  expect((await sh(`${ADD} --wake-url=${old.url('/hook')} ${keyFrom('key')}`)).code).toBe(0)
  const [before, kept] = [readFileSync(principalPath(home, 'aa'), 'utf8'), await stored()]
  broken.load = true
  const failed = await sh(`raindown role edit aa ${keyFrom('fresh')}`)
  expect(failed.code).toBe(1)
  expect(failed.out.includes('原来的设置照旧')).toBe(true)
  expect(readFileSync(principalPath(home, 'aa'), 'utf8') === before).toBe(true)
  expect(await stored()).toEqual(kept)
  expect((await sh('raindown task new 一张 --workspace=ws/demo --assignee=aa')).code).toBe(0)
  expect(headerValues(await nth(old, 1), 'x-api-key')[0] === key).toBe(true)
  const byHand = await sh('raindown role edit aa --wake-header=X-Api-Key=secret://bots/later')
  expect(byHand.code).toBe(0)
}, 60_000)

test('选项写错：重名、没有等号、清除和新写一起用、密钥是空的，都是用法错误，说明里不带写的内容，文件不变', async () => {
  const { home, sh, file, wakeOf } = await setup()
  const marker = newSecret()
  file('empty', '')
  file('key', marker)
  const url = 'http://127.0.0.1:9/hook'
  expect((await sh(`${ADD} --wake-url=${url} --wake-header=X-Demo=a`)).code).toBe(0)
  const before = readFileSync(principalPath(home, 'aa'), 'utf8')
  const outputs = await Promise.all(
    [
      `--wake-header=X-Demo=${marker} --wake-header=x-demo=b`,
      `--wake-header=${marker}`,
      `--wake-header-file=X-Api-Key=${marker}`,
      '--wake-header-file=X-Api-Key=empty',
      '--wake-headers-clear --wake-header=X-Demo=b',
    ].map((options) => sh(`raindown role edit aa ${options}`)),
  )
  expect(outputs.map((x) => x.code)).toEqual([2, 2, 2, 2, 2])
  expect(outputs.some((x) => x.out.includes(marker))).toBe(false)
  expect(readFileSync(principalPath(home, 'aa'), 'utf8') === before).toBe(true)

  // 单独改正文、清除请求头：地址不变，另一项不动。
  expect((await sh(`raindown role edit aa --wake-body='${BODY}'`)).code).toBe(0)
  expect(await wakeOf()).toEqual({
    url,
    headers: { 'X-Demo': 'a' },
    body: BODY,
    pickup_minutes: 15,
  })
  expect((await sh('raindown role edit aa --wake-headers-clear --max-active=2')).code).toBe(0)
  expect(await wakeOf()).toEqual({ url, body: BODY, pickup_minutes: 15 })
  expect((await sh('raindown role edit aa --wake-body=')).code).toBe(0)
  expect(await wakeOf()).toEqual({ url, pickup_minutes: 15 })
}, 60_000)
