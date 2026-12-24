import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type InboxItemView,
  initRaindownHome,
  type LedgerEvent,
  NO_ADAPTER_CAPABILITIES,
  ok,
  type Result,
  raindownPaths,
  type TaskView,
} from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import type { ChannelMessage } from '../../hub/src/channels/types.ts'
import { askedSeq } from '../../hub/test/asked-seq.ts'
import { MemoryChannel, specOf } from '../../hub/test/channel-fixtures.ts'
import {
  ActivityQueue,
  type ExecutorOutcome,
  type ExecutorPlugin,
  idleSignal,
} from '../src/executor.ts'
import { type RunningNode, startNode } from '../src/index.ts'

/**
 * 新目录里没有主管（remove-supervisor 1）：`raindown init` 之后直接起真实的中枢与节点，
 * 项目登记了仓库、没有写 `supervisor` 段，worker 上报提问后停下，条目直接给本人，没有别的任务；
 * 推送马上到手机，在手机上回复后任务继续做完（remove-supervisor 8 的"卡住 → 推送 → 回复 → 继续"）。
 */

const quiet = { info() {}, warn() {}, error() {} }
let root: string
let home: string
let hub: RunningHub
let node: RunningNode
let headers: Record<string, string>
const phone = new MemoryChannel('telegram', 'telegram')

/** 一开工就经派工令牌上报提问、然后停下；收到回复即完成。 */
const asker: ExecutorPlugin = {
  type: 'asker',
  adapterCapabilities: NO_ADAPTER_CAPABILITIES,
  classify: () => null,
  run(_contract, ctx) {
    const activity = new ActivityQueue()
    let finish: (r: Result<ExecutorOutcome>) => void = () => {}
    const done = new Promise<Result<ExecutorOutcome>>((resolve) => {
      finish = resolve
    })
    const end = (outcome: ExecutorOutcome) => {
      activity.close()
      finish(ok(outcome))
    }
    void (async () => {
      const token = readFileSync(ctx.leaseTokenFile as string, 'utf8').trim()
      const res = await fetch(`${hub.url}/v1/tasks/${ctx.taskId}/report`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'question',
          summary: '需要选定标题',
          question: '标题用哪个？',
          options: [
            { label: 'A', description: '简短标题' },
            { label: 'B', description: '详细标题' },
          ],
          recommended: 'A',
        }),
      })
      if (!res.ok) throw new Error(`上报失败：${res.status} ${await res.text()}`)
      activity.push(idleSignal(new Date().toISOString(), '停下'))
    })().catch((err) => end({ outcome: 'cancelled', message: String(err) }))
    return {
      activity,
      done,
      cancel: async () => end({ outcome: 'cancelled' }),
      deliver: async (reply) => {
        end({
          outcome: 'done',
          result: {
            summary: `收到：${reply.text}`,
            artifacts: [],
            verify: [],
            executor: 'asker',
            node_id: ctx.nodeId,
          },
        })
        return 'delivered' as const
      },
    }
  },
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'raindown-fresh-home-'))
  home = join(root, 'home')
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    `id: demo\nkind: product\nname: Demo\ndescription: 测试\nrepos: [${JSON.stringify(repo)}]\n`,
  )
  // 回复随续约送达：缩短租约，免得等一分钟的三分之一。
  writeFileSync(raindownPaths(home).hubConfig, 'lease_ttl_s: 5\nlease_wait_max_s: 1\n')
  // 让内存渠道随时接收提问，不受本机静默时段影响。
  writeFileSync(raindownPaths(home).inboxConfig, 'quiet_hours: false\n')
  const h = await runHub({
    home,
    port: 0,
    logger: quiet as never,
    inbox: { watch: false, channels: [specOf(phone)] },
  })
  if (!h.ok) throw new Error(h.error.message)
  hub = h.data
  writeFileSync(raindownPaths(home).nodeConfig, `hub_url: ${hub.url}\n`)
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const n = await startNode({ home, logger: quiet, hostname: 'fresh-host', executors: [asker] })
  if (!n.ok) throw new Error(n.error.message)
  node = n.data
}, 20_000)

afterAll(async () => {
  await node?.stop()
  await hub?.stop()
  rmSync(root, { recursive: true, force: true })
})

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${hub.url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const json = (await res.json()) as { ok: boolean; data: T; error?: unknown }
  if (!json.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json.error)}`)
  return json.data
}

async function until<T>(read: () => Promise<T>, pred: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const v = await read()
    if (pred(v)) return v
    if (Date.now() > deadline) throw new Error(`等待 ${what} 超时：${JSON.stringify(v)}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('worker 提问卡住：条目直接给本人，没有别的任务；本人回复后完成', async () => {
  const show = (id: string) =>
    api<{ task: TaskView; events: LedgerEvent[] }>('GET', `/v1/tasks/${id}`)
  const { task } = await api<{ task: TaskView }>('POST', '/v1/tasks', {
    goal: '跑一下测试',
    workspace: 'ws/demo',
    role: 'dev',
    executor: 'asker',
    cwd: home,
  })
  await until(
    () => show(task.id),
    (r) => r.task.status === 'blocked',
    'blocked',
  )
  const { items } = await until(
    () => api<{ items: InboxItemView[] }>('GET', '/v1/inbox'),
    (r) => r.items.some((i) => i.task_id === task.id && i.pushed_at !== null),
    '提问推送给本人',
  )
  const stuck = await show(task.id)
  expect(stuck.task.blocked).toMatchObject({ reason: 'question', basis: 'reported' })
  const item = items.find((i) => i.task_id === task.id)
  expect(item?.title).not.toMatch(/supervisor|主管/)

  expect(item?.pushed_at).toBeString()
  await api('POST', `/v1/tasks/${task.id}/reply`, {
    block_seq: askedSeq(stuck.events),
    kind: 'text',
    text: '用 A',
  })
  const { events } = await until(
    () => show(task.id),
    (r) => r.task.status === 'done',
    'done',
  )
  expect(events.map((e) => e.type)).not.toContain('task.reply_delegated')
  // 整个过程只有本人建的这一个任务：没有唤醒任务。
  const { tasks } = await api<{ tasks: TaskView[] }>('GET', '/v1/tasks')
  expect(tasks.map((t) => t.id)).toEqual([task.id])
}, 30_000)

test('卡住马上推送到手机：带着问题和选项；在手机上回复后任务继续做完，消息改成已处理', async () => {
  const { task } = await api<{ task: TaskView }>('POST', '/v1/tasks', {
    goal: '再跑一遍',
    workspace: 'ws/demo',
    role: 'dev',
    executor: 'asker',
    cwd: home,
  })
  const ofTask = (m: ChannelMessage) => (m.kind === 'item' && m.item.task_id === task.id ? m : null)
  const sent = async () => phone.sent.map((x) => ofTask(x.message)).filter((m) => m !== null)
  const [message] = await until(sent, (list) => list.length > 0, '推送到手机')
  const item = (message as Extract<ChannelMessage, { kind: 'item' }>).item
  expect(item).toMatchObject({ state: 'open', level: 'interrupt', actions: ['reply'] })
  expect(item.text).toContain('标题用哪个？')
  expect(item.options).toEqual(['A', 'B'])
  const read = () => api<{ task: TaskView; events: LedgerEvent[] }>('GET', `/v1/tasks/${task.id}`)
  const at = (events: LedgerEvent[], type: string) =>
    Date.parse(events.find((e) => e.type === type)?.ts ?? '')
  const stuck = await read()
  expect(stuck.task.status).toBe('blocked')
  // 没有任何等待：从卡住入账到推送入账只隔处理时间，不等代答判定。
  const { items } = await api<{ items: InboxItemView[] }>('GET', '/v1/inbox')
  const pushedAt = Date.parse(items.find((i) => i.id === item.id)?.pushed_at ?? '')
  const delay = pushedAt - at(stuck.events, 'task.blocked')
  expect(delay).toBeGreaterThanOrEqual(0)
  expect(delay).toBeLessThan(5_000)

  const reply = await phone.handler?.({ item: item.short_id, action: 'reply', text: 'A' })
  expect(reply?.ok).toBe(true)
  const { task: finished, events } = await until(read, (r) => r.task.status === 'done', 'done')
  expect(finished.result?.summary).toBe('收到：A')
  const steps = events.map((e) => e.type)
  const order = ['task.blocked', 'task.replied', 'task.unblocked', 'task.done'].map((t) =>
    steps.indexOf(t as LedgerEvent['type']),
  )
  expect(order).not.toContain(-1)
  expect(order).toEqual([...order].sort((a, b) => a - b))
  expect(events.find((e) => e.type === 'task.replied')).toMatchObject({
    actor: 'user',
    payload: { kind: 'text', text: 'A', via: 'telegram' },
  })
  await until(
    async () => phone.updates.map((x) => ofTask(x.message)?.item.state),
    (states) => states.includes('closed'),
    '手机上的消息改成已处理',
  )
}, 30_000)
