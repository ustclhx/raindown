import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENDPOINTS, type EndpointDef } from '@raindown/core'
import { stringify } from 'yaml'
import { type RunningHub, runHub } from '../src/index.ts'
import { gate } from './bot-archive-fixtures.ts'
import {
  at,
  fakePlatform,
  item,
  MINUTE,
  progressConfig,
  readOk,
  source,
  T0,
} from './bot-progress-fixtures.ts'
import {
  collectingLogger,
  E2eClock,
  httpCall,
  type LogLines,
  userTokenOf,
} from './roles-e2e-fixtures.ts'
import {
  boundRecord,
  boundSecret,
  cleanRoots,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/** 中枢接上平台进度之后（add-platform-progress D3、D4、D7）：定时、启动、停机、谁能看、内容留在哪。 */

const PATH = '/v1/bot-progress'
const MARK = '平台事项标题标记'
const roots: string[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  cleanRoots(roots)
})

async function start(
  platform: ReturnType<typeof fakePlatform> | null,
  clock?: E2eClock,
  prepare?: (home: string) => void,
) {
  const home = await roleHome(roots, 'raindown-progress-hub-')
  prepare?.(home)
  writePrincipal(home, 'helper')
  writePrincipal(home, 'outside', { name: '外部 bot', kind: 'automated', reads_external: true })
  writeRegistry(home, [
    roleRecord(1, 'helper', 'human'),
    roleRecord(2, 'outside', 'automated'),
    boundRecord(1, 'claude'),
  ])
  const logs: LogLines = []
  const started = await runHub({
    home,
    port: 0,
    ...(clock ? { clock } : {}),
    logger: collectingLogger(logs) as never,
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
    ...(platform ? { botProgress: { sources: platform.sources, read: platform.read } } : {}),
  })
  if (!started.ok) throw new Error(started.error.code)
  hub = started.data
  const url = hub.url
  const token = userTokenOf(home)
  return {
    home,
    logs,
    url,
    token,
    user: (path: string, body?: unknown) =>
      httpCall(url, path, token, body === undefined ? {} : { body }),
  }
}
async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000
  while (!(await check()) && Date.now() < end) await Bun.sleep(5)
  expect(await check()).toBe(true)
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('什么时候读', () => {
  test('启动后立即读一轮，不挡监听；之后每分钟一轮', async () => {
    const platform = fakePlatform(source('a'))
    const g = gate()
    platform.behave.set('a', async () => {
      await g.passed
      return readOk([item('a1')])
    })
    const clock = new E2eClock()
    const { home, user } = await start(platform, clock)
    await until(() => platform.calls.length === 1)
    expect((await user(PATH)).body.data).toMatchObject({
      bots: [{ id: 'a', last_success_at: null, problem: null }],
      items: [],
    })
    g.open()
    // 这一轮存完了才推进时钟：没做完时到点不会另起一轮。
    const state = join(home, 'state', 'bot-progress.json')
    let saved = ''
    const settled = async () => {
      await until(() => existsSync(state) && readFileSync(state, 'utf8') !== saved)
      saved = readFileSync(state, 'utf8')
      await Bun.sleep(50)
    }
    await settled()
    expect((await user(PATH)).body.data.items).toHaveLength(1)
    for (const n of [2, 3]) {
      await clock.advance(MINUTE)
      await settled()
      expect(platform.calls).toHaveLength(n)
    }
  }, 30_000)

  /** 真的登记文件：只看平台进度，命令是给定的一段脚本。 */
  const register = (home: string, script: string) => {
    mkdirSync(join(home, 'config', 'bots'), { recursive: true })
    // 各写一份：同一个数组写成 YAML 会变成别名，登记文件不收。
    const command = () => ['/bin/sh', '-c', script]
    writeFileSync(
      join(home, 'config', 'bots', 'demo-bot.yaml'),
      stringify({
        id: 'demo-bot',
        name: '示例 bot',
        progress: { ...progressConfig('demo-bot'), open: command(), recent: command() },
      }),
    )
  }

  test('照登记文件真的运行命令，读到的显示出来', async () => {
    const { user } = await start(null, undefined, (home) => {
      const out = [{ id: 7, title: '真的事项', status: 'doing', updated_at: at(T0) }]
      register(home, `echo '${JSON.stringify(out)}'`)
    })
    await until(async () => (await user(PATH)).body.data.items.length === 1)
    const { bots, items } = (await user(PATH)).body.data
    expect(bots).toMatchObject([{ id: 'demo-bot', name: '示例 bot', problem: null }])
    expect(items).toMatchObject([{ id: '7', title: '真的事项', state: 'doing', closed_at: null }])
  }, 30_000)

  test('停机：在途的命令连同它起的进程都结束了，中枢才停完', async () => {
    let file = ''
    await start(null, undefined, (home) => {
      file = join(home, 'pids')
      register(home, `sleep 600 & echo "$$ $!" > '${file}'; wait`)
    })
    await until(() => existsSync(file) && readFileSync(file, 'utf8').endsWith('\n'))
    const pids = readFileSync(file, 'utf8').trim().split(' ').map(Number)
    expect(pids.map(alive)).toEqual([true, true])
    await (hub as RunningHub).stop()
    expect(pids.map(alive)).toEqual([false, false])
  }, 30_000)
})

describe('只给本人', () => {
  test('角色、外部 bot、助手（降级与绑定凭据）、无凭据都被拒，返回里没有 bot 名字和标题', async () => {
    const platform = fakePlatform(source('a', { name: '示例 bot' }))
    platform.behave.set('a', () => readOk([item('a1', { title: MARK })]))
    const { url, token, user } = await start(platform)
    await until(async () => (await user(PATH)).text.includes(MARK))
    const def = (ENDPOINTS as Record<string, EndpointDef>)['bot-progress']
    expect([def?.path, def?.role, def?.userOnly]).toEqual([PATH, 'deny', true])
    for (const c of [
      { token: roleSecret(1), status: 403 },
      { token: roleSecret(2), status: 403 },
      { token, headers: { 'X-Raindown-Actor': 'claude' }, status: 403 },
      { token: boundSecret(1), status: 403 },
      { token: null, status: 401 },
    ]) {
      const r = await httpCall(url, PATH, c.token, c.headers ? { headers: c.headers } : {})
      expect(r.status).toBe(c.status)
      expect([r.text.includes(MARK), r.text.includes('示例 bot')]).toEqual([false, false])
    }
  }, 30_000)

  test('标题只留在状态文件里：不进账本、收件箱、检索和日志，关联的任务说明里也没有；疑似密钥哪都没有', async () => {
    const secret = `${'gh'}p_${'q'.repeat(36)}`
    const platform = fakePlatform(source('a'))
    const { home, logs, user } = await start(platform)
    const created = await user('/v1/delivery-tasks', {
      goal: '整理周报',
      workspace: 'ws/demo',
    })
    expect(created.status).toBe(201)
    const task = created.body.data.task?.id ?? created.body.data.id
    platform.behave.set('a', () =>
      readOk([
        item('a1', {
          title: `${MARK} ${secret}`,
          state: 'needs_owner',
          question: MARK,
          task_ids: [task],
        }),
      ]),
    )
    await (hub as RunningHub).stop()
    // 换成新的一次启动，启动那一轮就读到它。
    const again = await runHub({
      home,
      port: 0,
      logger: collectingLogger(logs) as never,
      secrets: { watch: false },
      inbox: { watch: false, channels: [] },
      botProgress: { sources: platform.sources, read: platform.read },
    })
    if (!again.ok) throw new Error(again.error.code)
    hub = again.data
    const mine = () => httpCall(again.data.url, PATH, userTokenOf(home))
    await until(async () => (await mine()).text.includes(MARK))
    const seen = await mine()
    expect(seen.body.data.items[0].task_id).toBe(task)
    expect(seen.text).not.toContain(secret)
    for (const path of [`/v1/tasks/${task}`, '/v1/tasks', '/v1/inbox']) {
      const r = await httpCall(again.data.url, path, roleSecret(1))
      expect([path, r.text.includes(MARK)]).toEqual([path, false])
    }
    await hub.stop()
    const files = readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((f) =>
      statSync(join(home, f)).isFile(),
    )
    const having = (text: string) => files.filter((f) => readFileSync(join(home, f)).includes(text))
    expect(having(MARK)).toEqual(['state/bot-progress.json'])
    expect(having(secret)).toEqual([])
    expect(logs.join('\n')).not.toContain(MARK)
  }, 30_000)

  test('试单不关联：只写着试单的单独显示；同时写着一张真任务的关联那一张', async () => {
    const platform = fakePlatform(source('a'))
    const clock = new E2eClock()
    const { user } = await start(platform, clock)
    const trial = await user('/v1/roles/helper/trials', {})
    const made = await user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const task = made.body.data.task?.id ?? made.body.data.id
    const main = trial.body.data.main_task_id
    expect(typeof main).toBe('string')
    platform.behave.set('a', () =>
      readOk([item('only', { task_ids: [main] }), item('both', { task_ids: [main, task] })]),
    )
    await Bun.sleep(50)
    await clock.advance(MINUTE)
    await until(async () => (await user(PATH)).body.data.items.length === 2)
    const { items } = (await user(PATH)).body.data
    expect(
      Object.fromEntries(items.map((i: { id: string; task_id: string }) => [i.id, i.task_id])),
    ).toEqual({
      only: null,
      both: task,
    })
  }, 30_000)
})
