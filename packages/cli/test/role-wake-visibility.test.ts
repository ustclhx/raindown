import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { historyCursorQuery, raindownPaths } from '@raindown/core'
import { writeKbFile } from '../../core/test/helpers.ts'
import { type RunningHub, runHub } from '../../hub/src/index.ts'
import { entryInFile } from '../../hub/test/entry-file.ts'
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
    can: ['task_create'],
    wake: {
      url: `http://127.0.0.1:9/${URL_MARK}`,
      authorization: `secret://bots/${REF_MARK}`,
      pickup_minutes: 7,
    },
  })
  writePrincipal(home, 'bb', { name: '乙', kind: 'automated', workspaces: ['ws/demo'] })
  entryInFile(home, 'ws/demo', 'aa')
  commitPrincipals(home)
  writeRegistry(home, [roleRecord(AA, 'aa', 'automated'), roleRecord(AA + 1, 'bb', 'automated')])
  writeKbFile(home, 'internal/visible.md', {
    type: 'note',
    title: '周报写法',
    summary: '周报怎么写',
    workspace: 'ws/demo',
  })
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

  // 本人指给 aa 三张任务：一张用来读，两个入口各领一张、交一次结果。
  const assign = async (goal: string) => {
    const created = await req('/v1/delivery-tasks', userToken, {
      goal,
      workspace: 'ws/demo',
      assignee: 'aa',
    })
    expect(created.status).toBe(201)
    return JSON.parse(created.text).data.task.id as string
  }
  const taskId = await assign('整理周报')
  const netTask = await assign('网络入口领的')
  const localTask = await assign('本机会话领的')

  // 正向对照：本人经接口与命令行都读得到叫醒设置（证明标记确实在角色文件里、检查能发现它）。
  const mine = await req('/v1/roles/aa', userToken)
  expect(mine.status).toBe(200)
  expect(leaks(mine.text).sort()).toEqual(
    [URL_MARK, REF_MARK, '"wake"', 'recent_wakes', 'pickup_minutes', 'secret://'].sort(),
  )
  // 先折成布尔值再断言：失败时不把本人的设置原文打进日志。
  const mineWake = JSON.stringify(JSON.parse(mine.text).data.wake)
  expect(
    mineWake ===
      JSON.stringify({
        url: `http://127.0.0.1:9/${URL_MARK}`,
        authorization: `secret://bots/${REF_MARK}`,
        pickup_minutes: 7,
      }),
  ).toBe(true)
  const { runCli } = await import('../src/run.ts')
  const { commands } = await import('../src/commands/index.ts')
  process.env.RAINDOWN_HOME = home
  const shown = await runCli(['role', 'show', 'aa'], commands)
  expect(shown.exitCode).toBe(0)
  expect(
    shown.stdout.includes(
      `通知方式：有活时调用地址 http://127.0.0.1:9/${URL_MARK}（鉴权 secret://bots/${REF_MARK}）；有活后 7 分钟没来就转给你（手上满着的时间不算）`,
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

  /** 七个工具各成功调用一次（两个入口各一遍），领取和交结果用各自的任务。 */
  const toolRun = (task: string): [string, Record<string, unknown>][] => [
    ['task_list', {}],
    ['task_show', { id: task }],
    [
      'task_create',
      { goal: '角色建的任务', workspace: 'ws/demo', assignee: 'bb', idempotency_key: task },
    ],
    ['task_claim', { id: task }],
    ['raindown_report', {}],
    ['kb_search', { query: '周报' }],
    ['kb_get', { id: 'internal/visible' }],
  ]
  const reportArgs = (task: string, claim: string) => ({
    id: task,
    claim_id: claim,
    status: 'ready',
    summary: '整理好了',
    fields: { output: '周报正文' },
  })
  /** 工具业务成功：先确认，再查标记（入口返回 200 不代表工具成功）。 */
  const succeeded = (what: string, isError: boolean, doc: { ok?: boolean }) =>
    expect([what, isError, doc.ok === true]).toEqual([what, false, true])

  // 网络入口：工具清单、历史与七个工具。
  const rpc = async (what: string, method: string, params: unknown) => {
    const r = await req('/v1/mcp', secret, { jsonrpc: '2.0', id: 1, method, params })
    expect([what, r.status]).toEqual([what, 200])
    texts.push({ what: `网络入口 ${what}`, text: r.text })
    return JSON.parse(r.text)
  }
  const netTool = async (name: string, args: Record<string, unknown>) => {
    const r = await rpc(name, 'tools/call', { name, arguments: args })
    const doc = JSON.parse(r.result?.content?.[0]?.text ?? '{}')
    succeeded(`网络入口 ${name}`, r.result?.isError === true, doc)
    return doc
  }
  const tools = await rpc('tools/list', 'tools/list', {})
  expect(tools.result.tools.length > 0).toBe(true)
  await netTool('task_show', { id: taskId, section: 'history', ...historyCursorQuery() })
  let netClaim = ''
  for (const [name, args] of toolRun(netTask)) {
    const doc = await netTool(
      name,
      name === 'raindown_report' ? reportArgs(netTask, netClaim) : args,
    )
    if (name === 'task_claim') netClaim = doc.data.claim.claim_id
  }

  // 本机会话（真实子进程 raindown mcp --role aa）：同样的工具清单、历史与七个工具。
  const credFile = join(tempDirIn(track, 'raindown-wake-visibility-cred-'), 'aa.token')
  writeFileSync(credFile, `${secret}\n`, { mode: 0o600 })
  const sessionHome = await counterHome(track, hub.port, userToken)
  const s = await roleSession(track, sessionHome, {
    role: 'aa',
    env: { RAINDOWN_HUB_TOKEN_FILE: credFile },
  })
  const localTools = await s.tools()
  expect(localTools.length > 0).toBe(true)
  texts.push({ what: '本机会话 工具清单', text: JSON.stringify(localTools) })
  const localTool = async (name: string, args: Record<string, unknown>) => {
    const r = await s.call(name, args)
    succeeded(`本机会话 ${name}`, r.isError, r.doc)
    texts.push({ what: `本机会话 ${name}`, text: r.text })
    return r.doc
  }
  await localTool('task_show', { id: taskId, section: 'history', ...historyCursorQuery() })
  let localClaim = ''
  for (const [name, args] of toolRun(localTask)) {
    const doc = await localTool(
      name,
      name === 'raindown_report' ? reportArgs(localTask, localClaim) : args,
    )
    if (name === 'task_claim') localClaim = doc.data.claim.claim_id
  }

  // 每一段响应原文都非空、都不含标记（只比较命中的标记名，不打印原文）。
  // 直接请求 7 段，网络入口 1 + 1 + 7 段，本机会话 1 + 1 + 7 段。
  expect(texts.length).toBe(25)
  for (const { what, text } of texts) {
    expect([what, text.length > 0, leaks(text)]).toEqual([what, true, []])
  }
}, 60_000)
