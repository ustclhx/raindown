import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSupervisorConfig, ok, type Role } from '@raindown/core'
import { Hono } from 'hono'
import {
  createTaskService,
  createWakeScheduler,
  type RoleLookup,
  type WorkspaceInfo,
} from '../src/index.ts'
import { createPrPassthrough } from '../src/pr/passthrough.ts'
import { createWorkerReportRoutes } from '../src/worker-report/routes.ts'
import { contract, must, startTask, tempLedger } from './ledger-helpers.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * PR 评论与唤醒：主管启用、调度器在跑时，直通、没有任务接收、恢复被拒、worker 交回都不产生唤醒任务，
 * 后三种进收件箱。
 */

const WS = 'ws/demo'
const PR = 'https://github.com/acme/demo/pull/40'
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

const SUPERVISOR = {
  name: 'supervisor',
  executor: 'claude-sdk',
  kind: 'supervisor',
  permissions: {
    setting_sources: [],
    allowedTools: ['Read', 'Grep', 'Glob'],
    disallowedTools: ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
  },
  creatable_by: [],
} as unknown as Role
const roles: RoleLookup = async (name) =>
  ok(name === 'supervisor' ? SUPERVISOR : { name, executor: 'fake', creatable_by: ['*'] })

async function setup() {
  const clock = new FakeClock(Date.parse('2026-10-26T08:00:00.000Z'))
  const l = await tempLedger({ now: clock.now })
  cleanups.push(l.cleanup)
  const root = mkdtempSync(join(tmpdir(), 'raindown-pr-wake-'))
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const workspaces: Record<string, WorkspaceInfo> = {
    [WS]: {
      ref: WS,
      repos: [repo],
      supervisor: defaultSupervisorConfig(),
      github: { watch: true },
    },
  }
  let n = 0
  const tasks = createTaskService({
    ledger: l.store,
    workspaceExists: async (ref) => ref in workspaces,
    workspaces: async (ref) => workspaces[ref] ?? null,
    roles,
    now: clock.now,
    newTaskId: () => `t-w${String(++n).padStart(3, '0')}`,
  })
  const scheduler = createWakeScheduler({
    ledger: l.store,
    tasks,
    clock,
    workspaces: async (ref) => workspaces[ref] ?? null,
    listWorkspaces: async () => Object.values(workspaces),
    supervisorRole: async () => ok(SUPERVISOR),
    logger: { warn() {} },
  })
  scheduler.start()
  cleanups.push(() => scheduler.stop())
  const wakes = () =>
    l.store
      .eventsAfter(0, {}, 10_000)
      .filter((e) => e.type === 'supervisor.wake_started')
      .map((e) => e.payload as { task_id: string; origin: string; events: number[] })
  return { store: l.store, scheduler, wakes, clock, workspace: workspaces[WS] as WorkspaceInfo }
}

test('没有任务接收、恢复被拒、worker 交回：都进收件箱，主管启用时也没有唤醒任务', async () => {
  const s = await setup()
  const passthrough = createPrPassthrough({
    ledger: s.store,
    workspaces: async () => s.workspace,
    // 执行配置 gone 已被删除。
    roles: async (name) => ok(name === 'gone' ? null : { name, creatable_by: ['*'] }),
    now: s.clock.now,
  })
  passthrough.start()
  cleanups.push(() => void passthrough.stop())
  const subscribed = (id: string, pr: string, role = 'dev') => {
    must(
      s.store.append(
        {
          type: 'task.created',
          task_id: id,
          workspace: WS,
          payload: { contract: contract({ role }) },
        },
        { actor: 'user' },
      ),
    )
    startTask(s.store, id)
    must(
      s.store.append(
        { type: 'pr.subscribed', task_id: id, workspace: WS, payload: { pr, role: 'author' } },
        { actor: 'hub' },
      ),
    )
  }
  const comment = async (n: number) => {
    const pr = `https://github.com/acme/demo/pull/${n}`
    const e = must(
      s.store.append(
        {
          type: 'pr.event',
          workspace: WS,
          payload: {
            pr,
            kind: 'issue_comment',
            actor: 'acme',
            actor_kind: 'human',
            allowed: true,
            text: '顺带加一个导出 CSV 的功能',
            url: `${pr}#issuecomment-1`,
            cursor: `2026-10-26T08:00:00.000Z|${n}`,
          },
        },
        { actor: 'hub' },
      ),
    )
    await passthrough.idle()
    return e.seq
  }
  subscribed('running', PR)
  subscribed('ended', 'https://github.com/acme/demo/pull/41', 'gone')
  must(
    s.store.append(
      {
        type: 'task.done',
        task_id: 'ended',
        workspace: WS,
        payload: { result: { summary: '完成', executor: 'fake', node_id: 'n1' } },
      },
      { actor: 'node:n1' },
    ),
  )
  const delivered = await comment(40)
  // 直通给运行中的任务：没有条目。
  expect(s.store.taskHasPrInput('running', delivered)).toBe(true)
  expect(s.store.listInboxItems({ state: 'open' })).toEqual([])
  const rejected = await comment(41)
  const lonely = await comment(42)

  const lease = s.store.activeLease('running')
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('actor', 'dev')
    c.set('auth', {
      kind: 'task',
      task: {
        actor: 'dev',
        task_id: 'running',
        workspace: WS,
        lease_id: lease?.lease_id ?? '',
        attempt: 1,
      },
    })
    await next()
  })
  app.route('/', createWorkerReportRoutes({ ledger: s.store, now: s.clock.now }))
  const res = await app.request('/v1/tasks/running/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'progress',
      summary: '继续原任务',
      handback: { pr_event_seq: delivered, reason: '导出 CSV 是另一件工作' },
    }),
  })
  expect(await res.json()).toMatchObject({ ok: true })
  await s.scheduler.idle()
  expect(
    s.store
      .listInboxItems({ state: 'open' })
      .map((i) => i.id)
      .sort(),
  ).toEqual([`prc.${delivered}.running`, `prc.${lonely}`, `prc.${rejected}.ended`].sort())
  expect(s.wakes()).toEqual([])
  // 正向对照：同一个调度器收到使用者的指令仍会唤醒，说明上面的空结果不是调度器没在跑。
  must(
    s.store.append(
      { type: 'user.instruction', workspace: WS, payload: { text: '看一下进度', via: 'cli' } },
      { actor: 'user' },
    ),
  )
  await s.scheduler.idle()
  expect(s.wakes()).toHaveLength(1)
})

test('调度器创建唤醒时由事件涉及任务的已固化污染计算 source', async () => {
  const s = await setup()
  must(
    s.store.append(
      {
        type: 'task.created',
        task_id: 'tainted',
        workspace: WS,
        payload: {
          contract: contract(),
          origin: 'instruction',
          mandate: {
            created_by: 'supervisor',
            origin: 'supervisor',
            policy_version: '012345abcdef',
            pr_sourced: true,
          },
        },
      },
      { actor: 'user' },
    ),
  )
  startTask(s.store, 'tainted')
  must(
    s.store.append(
      {
        type: 'task.done',
        task_id: 'tainted',
        workspace: WS,
        payload: { result: { summary: '完成', executor: 'fake', node_id: 'n1' } },
      },
      { actor: 'node:n1' },
    ),
  )
  await s.scheduler.idle()
  const [wake] = s.wakes()
  expect(wake).toMatchObject({ origin: 'instruction' })
  expect(s.store.wakeOf(wake?.task_id ?? '')?.source).toBe('pr')
})
