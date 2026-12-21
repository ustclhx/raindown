import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { historyCursorQuery, raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '../../hub/src/index.ts'
import {
  cleanRoots,
  commitPrincipals,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import { testWakeSender } from '../../hub/test/wake-test-wiring.ts'
import { useIsolatedEnv } from './isolated-env.ts'
import { counterHome, roleSession, type Track, tempDirIn } from './role-session-fixtures.ts'

/**
 * 叫醒设置只给本人看（add-bot-access D7；role-wake"叫醒设置只给本人看"，3B1.3）：角色 aa 登记了带标记的地址和
 * 鉴权引用，经本机会话、网络入口、会话绑定视图、任务历史与工具输出读到的每一段响应全文都没有这些标记，
 * 也没有 `wake` 键；本人用 `raindown role show` 读得到（正向对照）。
 */

useIsolatedEnv({ home: true })
const roots: string[] = []
const closers: (() => Promise<unknown> | unknown)[] = []
const track: Track = { roots, closers }
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  cleanRoots(roots)
})

const AA = 2
const URL_MARK = 'mku31x'
const REF_MARK = 'mkr31x'
const MARKS = [URL_MARK, REF_MARK, '"wake"', 'recent_wakes', 'pickup_minutes', 'secret://']
const leaks = (text: string) => MARKS.filter((m) => text.includes(m))

test('角色经任何入口都读不到自己的叫醒设置；本人读得到', async () => {
  const home = await roleHome(roots, 'raindown-wake-visibility-')
  writePrincipal(home, 'aa', {
    name: '地址叫醒',
    kind: 'automated',
    workspaces: ['ws/demo'],
    wake: {
      url: `http://127.0.0.1:9/${URL_MARK}`,
      authorization: `secret://bots/${REF_MARK}`,
      pickup_minutes: 7,
    },
  })
  commitPrincipals(home)
  writeRegistry(home, [roleRecord(AA, 'aa', 'automated')])
  const sender = testWakeSender(home)
  closers.push(() => sender.stop())
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
    wakeTest: (role) => sender.test(role),
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub: RunningHub = started.data
  closers.push(() => hub.stop())
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const req = async (path: string, token: string, body?: unknown) => {
    const res = await fetch(`${hub.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: res.status, text: await res.text() }
  }

  // 本人指给 aa 一张任务。
  const created = await req('/v1/delivery-tasks', userToken, {
    goal: '整理周报',
    workspace: 'ws/demo',
    assignee: 'aa',
  })
  expect(created.status).toBe(201)
  const taskId = JSON.parse(created.text).data.task.id as string

  // 正向对照：本人经接口与命令行都读得到叫醒设置（证明标记确实在角色文件里、检查能发现它）。
  const mine = await req('/v1/roles/aa', userToken)
  expect(mine.status).toBe(200)
  expect(leaks(mine.text).sort()).toEqual(
    [URL_MARK, REF_MARK, '"wake"', 'recent_wakes', 'pickup_minutes', 'secret://'].sort(),
  )
  expect(JSON.parse(mine.text).data.wake).toEqual({
    url: `http://127.0.0.1:9/${URL_MARK}`,
    authorization: `secret://bots/${REF_MARK}`,
    pickup_minutes: 7,
  })
  const { runCli } = await import('../src/run.ts')
  const { commands } = await import('../src/commands/index.ts')
  process.env.RAINDOWN_HOME = home
  const shown = await runCli(['role', 'show', 'aa'], commands)
  expect(shown.exitCode).toBe(0)
  expect(
    shown.stdout.includes(
      `叫醒方式：有活时调用地址 http://127.0.0.1:9/${URL_MARK}（鉴权 secret://bots/${REF_MARK}）；通知后 7 分钟没人来领就转给你`,
    ),
  ).toBe(true)

  const texts: { what: string; text: string }[] = []
  const secret = roleSecret(AA)

  // 角色凭据直接请求：会话绑定视图、列表、任务说明、合同、历史；角色管理接口被拒（拒绝的正文也不含）。
  for (const [what, path, status] of [
    ['会话绑定', '/v1/binding', 200],
    ['列表', '/v1/tasks', 200],
    ['说明', `/v1/tasks/${taskId}`, 200],
    ['合同', `/v1/tasks/${taskId}?section=contract`, 200],
    ['历史', `/v1/tasks/${taskId}?section=history`, 200],
    ['角色管理（被拒）', '/v1/roles/aa', 403],
  ] as const) {
    const r = await req(path, secret)
    expect([what, r.status]).toEqual([what, status])
    texts.push({ what, text: r.text })
  }
  const wakeTest = await req('/v1/roles/aa/wake-test', secret, {})
  expect(wakeTest.status).toBe(403)
  texts.push({ what: '试一次叫醒（被拒）', text: wakeTest.text })

  // 网络入口：工具清单与工具输出。
  const rpc = async (what: string, method: string, params: unknown) => {
    const r = await req('/v1/mcp', secret, { jsonrpc: '2.0', id: 1, method, params })
    expect([what, r.status]).toEqual([what, 200])
    texts.push({ what: `网络入口 ${what}`, text: r.text })
    return JSON.parse(r.text)
  }
  await rpc('tools/list', 'tools/list', {})
  await rpc('task_list', 'tools/call', { name: 'task_list', arguments: {} })
  await rpc('task_show', 'tools/call', { name: 'task_show', arguments: { id: taskId } })
  await rpc('task_show 历史', 'tools/call', {
    name: 'task_show',
    arguments: { id: taskId, section: 'history', ...historyCursorQuery() },
  })

  // 本机会话（真实子进程 raindown mcp --role aa）。
  const credFile = join(tempDirIn(track, 'raindown-wake-visibility-cred-'), 'aa.token')
  writeFileSync(credFile, `${secret}\n`, { mode: 0o600 })
  const sessionHome = await counterHome(track, hub.port, userToken)
  const s = await roleSession(track, sessionHome, {
    role: 'aa',
    env: { RAINDOWN_HUB_TOKEN_FILE: credFile },
  })
  texts.push({ what: '本机会话 工具清单', text: JSON.stringify(await s.tools()) })
  for (const [name, args] of [
    ['task_list', {}],
    ['task_show', { id: taskId }],
    ['task_show', { id: taskId, section: 'history', ...historyCursorQuery() }],
    ['task_claim', { id: taskId }],
  ] as const) {
    const r = await s.call(name, args)
    expect([name, r.isError]).toEqual([name, false])
    texts.push({ what: `本机会话 ${name}`, text: r.text })
  }

  // 每一段响应原文都非空、都不含标记（只比较命中的标记名，不打印原文）。
  expect(texts.length).toBe(16)
  for (const { what, text } of texts) {
    expect([what, text.length > 0, leaks(text)]).toEqual([what, true, []])
  }
}, 60_000)
