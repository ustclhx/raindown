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
 * 项目登记了仓库、没有写 `supervisor` 段，worker 上报提问后停下（有主管时会先委托给它代答），
 * 条目直接给本人，没有委托、没有唤醒任务。
 */

const quiet = { info() {}, warn() {}, error() {} }
let root: string
let home: string
let hub: RunningHub
let node: RunningNode
let headers: Record<string, string>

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
      deliver: async () => {
        end({
          outcome: 'done',
          result: {
            summary: '用了 A',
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
    inbox: { watch: false, channels: [specOf(new MemoryChannel())] },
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

test('worker 提问卡住：条目直接给本人，没有委托、没有唤醒任务；本人回复后完成', async () => {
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
    // 条目可早于异步委托判定出现。等到实际推送或已标明委托，避免本人抢先回复取消委托。
    (r) =>
      r.items.some(
        (i) => i.task_id === task.id && (i.pushed_at !== null || /supervisor|主管/.test(i.title)),
      ),
    '提问推送给本人',
  )
  const stuck = await show(task.id)
  expect(stuck.task.blocked).toMatchObject({ reason: 'question', basis: 'reported' })
  const item = items.find((i) => i.task_id === task.id)
  expect(item?.title).not.toMatch(/supervisor|主管/)

  expect(item?.pushed_at).toBeString()
  await api('POST', `/v1/tasks/${task.id}/reply`, { kind: 'text', text: '用 A' })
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
