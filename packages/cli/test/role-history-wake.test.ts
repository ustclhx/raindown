import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { historyCursorQuery, raindownPaths } from '@raindown/core'
import { openLedger, type RunningHub, runHub } from '../../hub/src/index.ts'
import { must } from '../../hub/test/ledger-helpers.ts'
import {
  cleanRoots,
  commitPrincipals,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import { FakeClock } from '../../hub/test/server-fixtures.ts'
import {
  createdDraft,
  minutes,
  overdueDraft,
  releaseDraft,
  roleClaimDraft,
  T0,
} from '../../hub/test/wake-ledger-fixtures.ts'
import { counterHome, roleSession, type Track, tempDirIn } from './role-session-fixtures.ts'

/**
 * 角色看到的历史不展示叫醒计划与没人来领（add-bot-access 1C.6；task-ledger "角色看到的历史"的本机会话部分，
 * 网络入口由第 2 节补）。账本夹具里三张指给 aa 的任务都带 `wake_plan` 与 `task.pickup_overdue`
 * （其中一张放回后再次超时，另一张失败后重试再超时）；角色 aa 经真实的 `raindown mcp --role aa` 会话和自己的凭据直接请求，
 * 把能到它手上的每一种读法（列表、任务说明、合同、历史的每一页、领取的回执，以及事件接口的拒绝）
 * 的响应原文整段检查，不含这两样的任何痕迹。本人读同一张任务的历史作正向对照。
 */

const roots: string[] = []
const closers: (() => Promise<unknown> | unknown)[] = []
const track: Track = { roots, closers }
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  cleanRoots(roots)
})

const AA = 2
/** 响应原文里不该出现的标记：事件类型、字段名与计划、超时载荷里的字段名。 */
const MARKERS = ['pickup_overdue', 'wake_plan', 'pickup_minutes', 'queued_seq']
const leaks = (text: string) => MARKERS.filter((m) => text.includes(m))

/**
 * 计划和超时载荷里的 `role` 按形状找：带 `role` 的对象同时带 `pickup_minutes` 或 `queued_seq`。
 * 只找这种形状，不误伤其他合法的 role 字段（如领取人、主体）。不是 JSON 的正文按原文已由 MARKERS 覆盖。
 */
function planShapedRoles(text: string): number {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return 0
  }
  let found = 0
  const walk = (v: unknown) => {
    if (Array.isArray(v)) for (const x of v) walk(x)
    else if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>
      if ('role' in o && ('pickup_minutes' in o || 'queued_seq' in o)) found++
      for (const x of Object.values(o)) walk(x)
    }
  }
  walk(doc)
  return found
}

test('角色 aa 经本机会话与凭据读带叫醒计划和没人来领的任务：任何读法的响应全文都没有它们；本人读得到', async () => {
  const home = await roleHome(roots, 'raindown-role-history-wake-')
  writePrincipal(home, 'aa', {
    name: '地址叫醒',
    kind: 'automated',
    workspaces: ['ws/demo'],
    wake: { url: 'http://127.0.0.1:9/wake', pickup_minutes: 1 },
  })
  commitPrincipals(home)
  writeRegistry(home, [roleRecord(AA, 'aa', 'automated')])

  // 账本夹具：生产路径还不写计划和超时，直接写草稿。
  const paths = raindownPaths(home)
  mkdirSync(paths.state, { recursive: true })
  const store = await openLedger(paths.ledgerDb, { now: () => T0 })
  const plan = { role: 'aa', pickup_minutes: 1 }
  const write = (draft: Parameters<typeof store.append>[0], actor: string, at: number) =>
    must(store.append(draft, { actor, at })).seq
  // 一张：入队 → 超时（仍待领）。
  const q1 = write(createdDraft('t-wait', { assignee: 'aa', plan }), 'user', T0)
  write(overdueDraft('t-wait', q1, 'aa'), 'hub', T0 + minutes(1))
  // 另一张：入队 → 超时 → 领取 → 放回（带计划）→ 再超时。
  const q2 = write(createdDraft('t-loop', { assignee: 'aa', plan }), 'user', T0)
  write(overdueDraft('t-loop', q2, 'aa'), 'hub', T0 + minutes(1))
  write(roleClaimDraft('t-loop', 'aa', AA, T0 + minutes(90)), 'role:aa', T0 + minutes(2))
  const q3 = write(releaseDraft('t-loop', 'aa', AA, plan), 'user', T0 + minutes(3))
  write(overdueDraft('t-loop', q3, 'aa'), 'hub', T0 + minutes(4))
  // 第三张：领取 → aa 报失败 → 本人带计划重试 → 再超时。
  write(createdDraft('t-retry', { assignee: 'aa' }), 'user', T0)
  write(roleClaimDraft('t-retry', 'aa', AA + 1, T0 + minutes(90)), 'role:aa', T0 + minutes(2))
  write(
    {
      task_id: 't-retry',
      workspace: 'ws/demo',
      type: 'task.failed',
      payload: { message: '做不了' },
    },
    'role:aa',
    T0 + minutes(3),
  )
  const q4 = write(
    {
      task_id: 't-retry',
      workspace: 'ws/demo',
      type: 'task.requeued',
      payload: { reason: 'manual', wake_plan: plan },
    },
    'user',
    T0 + minutes(4),
  )
  write(overdueDraft('t-retry', q4, 'aa'), 'hub', T0 + minutes(5))
  store.close()

  const started = await runHub({
    home,
    port: 0,
    clock: new FakeClock(T0 + minutes(10)),
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub: RunningHub = started.data
  closers.push(() => hub.stop())
  const userToken = readFileSync(paths.hubToken, 'utf8').trim()
  const get = async (path: string, token: string) => {
    const res = await fetch(`${hub.url}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    return { status: res.status, text: await res.text() }
  }

  // 正向对照：本人读到的历史里有计划和超时，说明夹具确实带着它们。
  for (const [id, markers, shaped] of [
    ['t-wait', ['pickup_overdue', 'wake_plan', 'pickup_minutes', 'queued_seq'], 2],
    ['t-loop', MARKERS, 4],
    ['t-retry', MARKERS, 2],
  ] as const) {
    const mine = await get(`/v1/tasks/${id}?section=events`, userToken)
    expect(mine.status).toBe(200)
    expect([id, leaks(mine.text), planShapedRoles(mine.text)]).toEqual([id, [...markers], shaped])
  }

  // 角色 aa 的本机会话（真实子进程）。
  const credFile = join(tempDirIn(track, 'raindown-role-history-cred-'), 'aa.token')
  writeFileSync(credFile, `${roleSecret(AA)}\n`, { mode: 0o600 })
  const sessionHome = await counterHome(track, hub.port, userToken)
  const s = await roleSession(track, sessionHome, {
    role: 'aa',
    env: { RAINDOWN_HUB_TOKEN_FILE: credFile },
  })
  const texts: { what: string; text: string }[] = []
  const call = async (what: string, name: string, args: Record<string, unknown>) => {
    const r = await s.call(name, args)
    expect([what, r.isError]).toEqual([what, false])
    texts.push({ what, text: r.text })
    return r
  }

  const list = await call('task_list', 'task_list', {})
  const listed = (list.doc.data.tasks as { id: string }[]).map((t) => t.id).sort()
  expect(listed).toEqual(['t-loop', 't-retry', 't-wait'])
  const historyTypes: string[] = []
  for (const id of ['t-wait', 't-loop', 't-retry']) {
    await call(`task_show ${id}`, 'task_show', { id })
    await call(`task_show ${id} contract`, 'task_show', { id, section: 'contract' })
    let cursor = historyCursorQuery()
    let page = 0
    while (cursor !== null) {
      const r = await call(`task_show ${id} history ${page++}`, 'task_show', {
        id,
        section: 'history',
        ...cursor,
      })
      for (const item of r.doc.data.items as { event?: { type: string } }[]) {
        if (item.event) historyTypes.push(`${id} ${item.event.type}`)
      }
      cursor = historyCursorQuery(r.doc.data)
    }
  }
  // 历史确实读到了入队、领取、放回（名单里的事件照常给角色）。
  expect(historyTypes).toEqual([
    't-wait task.created',
    't-loop task.created',
    't-loop task.claimed',
    't-loop task.handed_off',
    't-retry task.created',
    't-retry task.claimed',
    't-retry task.failed',
    't-retry task.requeued',
  ])
  // 领取的回执（含任务说明）也是角色拿得到的内容。
  await call('task_claim t-wait', 'task_claim', { id: 't-wait' })

  // 同一个凭据直接请求中枢：列表、详情三种读法、事件接口（角色被拒，拒绝的正文也不含）。
  const secret = roleSecret(AA)
  for (const [what, path, status] of [
    ['GET 列表', '/v1/tasks', 200],
    ['GET 说明', '/v1/tasks/t-loop', 200],
    ['GET 合同', '/v1/tasks/t-loop?section=contract', 200],
    ['GET 历史', '/v1/tasks/t-loop?section=history', 200],
    ['GET 说明（重试）', '/v1/tasks/t-retry', 200],
    ['GET 历史（重试）', '/v1/tasks/t-retry?section=history', 200],
    ['GET 原始事件（角色不可用）', '/v1/tasks/t-loop?section=events', 400],
    ['GET 事件', '/v1/events?task_id=t-loop', 403],
    ['GET 单条事件', `/v1/events/${q3 + 1}`, 403],
  ] as const) {
    const r = await get(path, secret)
    expect([what, r.status]).toEqual([what, status])
    texts.push({ what, text: r.text })
  }

  // 每一段响应原文都非空、都不含标记（只比较命中的标记名，不打印原文）。
  expect(texts.length).toBeGreaterThanOrEqual(20)
  for (const { what, text } of texts) {
    expect([what, text.length > 0, leaks(text), planShapedRoles(text)]).toEqual([what, true, [], 0])
  }
}, 30_000)
