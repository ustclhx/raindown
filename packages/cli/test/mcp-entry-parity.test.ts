import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { historyCursorQuery, raindownPaths } from '@raindown/core'
import { writeKbFile } from '../../core/test/helpers.ts'
import { openLedger, type RunningHub, runHub } from '../../hub/src/index.ts'
import { claimIdOf, must } from '../../hub/test/ledger-helpers.ts'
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
import { baseEnv, counterHome, main, type Track, tempDirIn } from './role-session-fixtures.ts'

/**
 * 两个入口相同（add-bot-access 2.7、D6；role-network-entry "网络入口与本机会话是同一套工具"，
 * task-ledger "角色看到的历史"的网络入口部分）。同一个角色 aa、同一份数据：本机会话是真实的
 * `raindown mcp --role aa` 子进程（按行收发原始 JSON-RPC，不经客户端开发包改写），网络入口是同一个中枢上的
 * `POST /v1/mcp`。逐字比较之前先断言两边非空，并另有期望值断言；成功的写在两份相同的数据上各做一次。
 */

const roots: string[] = []
const closers: (() => Promise<unknown> | unknown)[] = []
const track: Track = { roots, closers }
afterAll(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  cleanRoots(roots)
})

const AA = 2
const SEEN = `seen${'7'.repeat(6)}`
const HIDDEN = `hidden${'8'.repeat(6)}`
const plan = { role: 'aa', pickup_minutes: 1 }

/** 一份数据：角色 aa（ws/demo）、知识两条（一条在别的项目）、账本里几张固定编号的任务。 */
async function seed(o: { withOther?: boolean } = {}) {
  const home = await roleHome(roots, 'raindown-entry-parity-')
  writePrincipal(home, 'aa', {
    name: '网络入口',
    kind: 'automated',
    workspaces: ['ws/demo'],
    wake: { url: 'http://127.0.0.1:9/wake', pickup_minutes: 1 },
  })
  commitPrincipals(home)
  writeRegistry(home, [roleRecord(AA, 'aa', 'automated')])
  writeKbFile(home, 'internal/visible.md', {
    type: 'note',
    title: `可见 ${SEEN}`,
    summary: '可见',
    workspace: 'ws/demo',
  })
  writeKbFile(home, 'internal/secret.md', {
    type: 'note',
    title: `不可见 ${HIDDEN}`,
    summary: '不可见',
    workspace: 'ws/demo-other',
  })
  const paths = raindownPaths(home)
  mkdirSync(paths.state, { recursive: true })
  const store = await openLedger(paths.ledgerDb, { now: () => T0 })
  const write = (draft: Parameters<typeof store.append>[0], actor: string, at: number) =>
    must(store.append(draft, { actor, at })).seq
  write(createdDraft('t-vis'), 'user', T0)
  write(createdDraft('t-claim'), 'user', T0)
  if (o.withOther !== false) write(createdDraft('t-other', { ws: 'ws/demo-other' }), 'user', T0)
  // 失效的领取：aa 领了，本人放回。
  write(createdDraft('t-stale'), 'user', T0)
  write(roleClaimDraft('t-stale', 'aa', AA, T0 + minutes(90)), 'role:aa', T0 + minutes(1))
  write(releaseDraft('t-stale', 'aa', AA), 'user', T0 + minutes(2))
  // 带叫醒计划与没人来领的任务：放回后再超时。
  const q1 = write(createdDraft('t-wake', { assignee: 'aa', plan }), 'user', T0)
  write(overdueDraft('t-wake', q1, 'aa'), 'hub', T0 + minutes(1))
  write(roleClaimDraft('t-wake', 'aa', AA + 1, T0 + minutes(90)), 'role:aa', T0 + minutes(2))
  const q2 = write(releaseDraft('t-wake', 'aa', AA + 1, plan), 'user', T0 + minutes(3))
  write(overdueDraft('t-wake', q2, 'aa'), 'hub', T0 + minutes(4))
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
  return { home, hub, userToken }
}

type Hub = Awaited<ReturnType<typeof seed>>
// biome-ignore lint/suspicious/noExplicitAny: 原始 JSON-RPC 结果
type Rpc = Record<string, any>

/** 网络入口：发一条消息，返回原始 JSON-RPC 响应。 */
async function net(h: Hub, msg: Rpc): Promise<Rpc> {
  const res = await fetch(`${h.hub.url}/v1/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${roleSecret(AA)}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(msg),
  })
  return (await res.json()) as Rpc
}

/** 本机会话：真实子进程，按行收发原始 JSON-RPC（不经开发包的客户端解析）。 */
async function local(h: Hub) {
  const sessionHome = await counterHome(track, h.hub.port, h.userToken)
  const credFile = join(tempDirIn(track, 'raindown-entry-parity-cred-'), 'aa.token')
  writeFileSync(credFile, `${roleSecret(AA)}\n`, { mode: 0o600 })
  const child = Bun.spawn([process.execPath, main, 'mcp', '--role', 'aa'], {
    env: { ...baseEnv(), RAINDOWN_HOME: sessionHome, RAINDOWN_HUB_TOKEN_FILE: credFile },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  closers.push(() => child.kill())
  const waiting = new Map<number | string, (r: Rpc) => void>()
  void (async () => {
    let buffer = ''
    // 流式解码：中文被管道分块截断时，半个字符留到下一块，不出替换字符。
    const decoder = new TextDecoder()
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true })
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        if (line.trim() === '') continue
        const msg = JSON.parse(line) as Rpc
        waiting.get(msg.id)?.(msg)
      }
    }
  })()
  const send = (msg: Rpc) => {
    child.stdin.write(`${JSON.stringify(msg)}\n`)
    child.stdin.flush()
  }
  let next = 1
  const request = (method: string, params?: Rpc) =>
    new Promise<Rpc>((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })
    })
  await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'parity', version: '0' },
  })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return request
}

const callOf = (name: string, args: Rpc = {}) => ({ name, arguments: args })
const text = (r: Rpc) => r.result?.content?.[0]?.text as string
const doc = (r: Rpc) => JSON.parse(text(r)) as Rpc

/** 两个入口各调一次同一个工具，返回两边的 `content[0].text` 与 `isError`。 */
async function both(
  h: Hub,
  request: Awaited<ReturnType<typeof local>>,
  name: string,
  args: Rpc = {},
) {
  const l = await request('tools/call', callOf(name, args))
  const n = await net(h, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: callOf(name, args),
  })
  return { l, n }
}

describe('两个入口逐字相同', () => {
  test('清单、稳定读取与固定错误：每一对逐字相同，且各自符合期望', async () => {
    const h = await seed()
    const request = await local(h)
    // 清单。
    const lt = (await request('tools/list')).result.tools
    const nt = (await net(h, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools
    expect(lt.map((t: { name: string }) => t.name)).toEqual([
      'task_list',
      'task_claim',
      'task_show',
      'raindown_report',
      'kb_search',
      'kb_get',
    ])
    // 先比较再断言：失败时不把清单正文打出来。
    expect(JSON.stringify(nt) === JSON.stringify(lt)).toBe(true)

    const cases: [string, string, Rpc, (d: Rpc, isError: boolean) => unknown, unknown][] = [
      [
        '列表',
        'task_list',
        {},
        (d) => d.data.tasks.map((t: { id: string }) => t.id).sort(),
        ['t-claim', 't-stale', 't-vis', 't-wake'],
      ],
      ['看得到的任务', 'task_show', { id: 't-vis' }, (d) => d.data.id, 't-vis'],
      ['别的项目的任务', 'task_show', { id: 't-other' }, (d) => d.error.code, 'not_found'],
      ['不存在的编号', 'task_show', { id: 't-none' }, (d) => d.error.code, 'not_found'],
      [
        '检索可见',
        'kb_search',
        { query: SEEN },
        (d) => d.data.results.map((r: { id: string }) => r.id),
        ['internal/visible'],
      ],
      [
        '检索不可见',
        'kb_search',
        { query: HIDDEN },
        // 说明按词没有对上；意思相近的也只有看得到的那条。
        (d) => [d.data.note !== undefined, d.data.results.map((r: { id: string }) => r.id)],
        [true, ['internal/visible']],
      ],
      ['读可见条目', 'kb_get', { id: 'internal/visible' }, (d) => d.data.id, 'internal/visible'],
      ['读不可见条目', 'kb_get', { id: 'internal/secret' }, (d) => d.error.code, 'not_found'],
      ['参数错误的领取', 'task_claim', { id: 7 }, (d) => d.error.code, 'invalid_arguments'],
      [
        '失效的领取上报',
        'raindown_report',
        {
          id: 't-stale',
          claim_id: claimIdOf(AA),
          status: 'ready',
          summary: '整理好了',
          fields: { output: '周报' },
        },
        (d, isError) => [isError, d.error.code],
        [true, 'claim_inactive'],
      ],
    ]
    for (const [what, name, args, pick, want] of cases) {
      const { l, n } = await both(h, request, name, args)
      expect([what, text(l).length > 0, text(n).length > 0]).toEqual([what, true, true])
      // 正文逐字比较、isError 按原值比较（一边缺省一边 false 也算不同），都先算布尔值再断言。
      expect([what, text(n) === text(l), n.result.isError === l.result.isError]).toEqual([
        what,
        true,
        true,
      ])
      expect([what, pick(doc(n), n.result.isError === true)]).toEqual([what, want])
    }
    // 业务说明里的编号：不存在的编号可以出现在说明里（已校验的格式），两边相同。
    const { n } = await both(h, request, 'task_show', { id: 't-none' })
    expect(doc(n).error.message.includes('t-none')).toBe(true)
  }, 60_000)

  test('看不见与不存在分不出来：同一个编号，一份里是别的项目的真实任务、一份里不存在，网络入口两次完整正文逐字相同', async () => {
    const [withOther, without] = await Promise.all([seed(), seed({ withOther: false })])
    // 先确认两份数据确实不同：本人在第一份读得到它，第二份没有。
    const userRead = async (h: Hub) =>
      (
        await fetch(`${h.hub.url}/v1/tasks/t-other`, {
          headers: { Authorization: `Bearer ${h.userToken}` },
        })
      ).status
    expect([await userRead(withOther), await userRead(without)]).toEqual([200, 404])
    const msg = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: callOf('task_show', { id: 't-other' }),
    }
    const [a, b] = [await net(withOther, msg), await net(without, msg)]
    expect(JSON.stringify(a).length > 0).toBe(true)
    expect(JSON.stringify(a) === JSON.stringify(b)).toBe(true)
    expect(doc(a).error.code).toBe('not_found')
    // 正例：看得到的任务读得到。
    const seen = await net(withOther, { ...msg, params: callOf('task_show', { id: 't-vis' }) })
    expect(doc(seen).data.id).toBe('t-vis')
  }, 60_000)

  test('成功的写：两份相同的数据上各领取并交单一次（本机一次、网络一次），同一裁决、同一事件类型序列', async () => {
    const [h1, h2] = await Promise.all([seed(), seed()])
    const request = await local(h1)
    const viaLocal = async (name: string, args: Rpc) => request('tools/call', callOf(name, args))
    const viaNet = async (name: string, args: Rpc) =>
      net(h2, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: callOf(name, args) })
    const run = async (h: Hub, call: (name: string, args: Rpc) => Promise<Rpc>) => {
      const claimed = await call('task_claim', { id: 't-claim' })
      const claim = doc(claimed).data.claim.claim_id as string
      const reported = await call('raindown_report', {
        id: 't-claim',
        claim_id: claim,
        status: 'ready',
        summary: '整理好了',
        fields: { output: '周报' },
      })
      const events = (
        (await (
          await fetch(`${h.hub.url}/v1/tasks/t-claim`, {
            headers: { Authorization: `Bearer ${h.userToken}` },
          })
        ).json()) as Rpc
      ).data.events as { type: string; actor: string }[]
      return {
        // isError 记原值：成功时两边都缺省（不是 false）。
        claim: [String(claimed.result.isError), doc(claimed).data.claimed],
        report: [String(reported.result.isError), doc(reported).ok],
        events: events.map((e) => `${e.type} ${e.actor}`),
      }
    }
    const [a, b] = [await run(h1, viaLocal), await run(h2, viaNet)]
    expect(a).toEqual({
      claim: ['undefined', true],
      report: ['undefined', true],
      events: [
        'task.created user',
        'task.claimed role:aa',
        'task.submitted role:aa',
        'task.checked hub',
      ],
    })
    expect(JSON.stringify(b) === JSON.stringify(a)).toBe(true)
  }, 60_000)
})

describe('两个入口看到的历史', () => {
  const MARKERS = ['pickup_overdue', 'wake_plan', 'pickup_minutes', 'queued_seq']
  test('带叫醒计划与没人来领的任务：两个入口读到的每一页历史都不含它们，且逐字相同；本人读得到（正向对照）', async () => {
    const h = await seed()
    const mine = await fetch(`${h.hub.url}/v1/tasks/t-wake?section=events`, {
      headers: { Authorization: `Bearer ${h.userToken}` },
    })
    const mineText = await mine.text()
    expect(MARKERS.filter((m) => mineText.includes(m))).toEqual(MARKERS)
    const request = await local(h)
    let cursor = historyCursorQuery()
    const types: string[] = []
    let pages = 0
    while (cursor !== null) {
      const { l, n } = await both(h, request, 'task_show', {
        id: 't-wake',
        section: 'history',
        ...cursor,
      })
      expect(text(l).length > 0 && text(n) === text(l)).toBe(true)
      expect(MARKERS.filter((m) => text(n).includes(m))).toEqual([])
      for (const item of doc(n).data.items as { event?: { type: string } }[]) {
        if (item.event) types.push(item.event.type)
      }
      cursor = historyCursorQuery(doc(n).data)
      pages++
    }
    expect(pages >= 1).toBe(true)
    expect(types).toEqual(['task.created', 'task.claimed', 'task.handed_off'])
    // 说明与合同也一样。
    for (const args of [{ id: 't-wake' }, { id: 't-wake', section: 'contract' }]) {
      const { l, n } = await both(h, request, 'task_show', args)
      expect([
        text(l).length > 0 && text(n) === text(l),
        MARKERS.filter((m) => text(n).includes(m)),
      ]).toEqual([true, []])
    }
  }, 60_000)
})
