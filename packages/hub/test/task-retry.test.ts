import { afterEach, describe, expect, test } from 'bun:test'
import {
  HubClient,
  ok,
  operations,
  type PolicyConfig,
  policyVersion,
  taskRetryOp,
} from '@raindown/core'
import {
  createHubApp,
  createNodeService,
  createTaskRoutes,
  createTaskService,
  type RoleLookup,
  type TaskServiceOptions,
} from '../src/index.ts'
import {
  anyRole,
  contractInput,
  must,
  result,
  startTask,
  sys,
  tempLedger,
  WS,
} from './ledger-helpers.ts'
import { testToken } from './server-fixtures.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})
const code = (r: { ok: boolean; error?: { code: string } }) => r.error?.code ?? 'ok'

async function setup(roles: RoleLookup = anyRole, policy?: TaskServiceOptions['policy']) {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  let n = 0
  const tasks = createTaskService({
    ledger: l.store,
    workspaceExists: () => true,
    roles,
    ...(policy ? { policy } : {}),
    newTaskId: () => `t-retry-${++n}`,
  })
  const task = async () =>
    must(await tasks.createTask(contractInput({ cwd: l.dir }), { actor: 'user' })).task
  const block = (
    id: string,
    reason:
      | 'crashed'
      | 'workdir_missing'
      | 'node_lost'
      | 'other'
      | 'question'
      | 'awaiting_approval'
      | 'no_progress' = 'crashed',
    held = false,
  ) => {
    const d = startTask(l.store, id)
    must(
      l.store.append(
        {
          ...d['task.blocked'],
          payload: { reason, message: '等待恢复', ...(held ? { lease_held: true } : {}) },
        },
        sys,
      ),
    )
    return d
  }
  const app = createHubApp({
    token: testToken,
    mount: [{ path: '/', app: createTaskRoutes({ ledger: l.store, tasks }) }],
  })
  return { ...l, tasks, task, block, app }
}

describe('task_retry', () => {
  test('重试派工同时保留恢复提示、当前策略版本和原 mandate', async () => {
    let policy: PolicyConfig = { rules: [], version: policyVersion([]), errors: [], warnings: [] }
    const e = await setup(anyRole, { load: async () => ok(policy), current: () => policy })
    const target = await e.task()
    const originalMandate = target.mandate
    expect(originalMandate?.policy_version).toBe(policy.version)
    const d = startTask(e.store, target.id)
    must(e.store.append(d['task.failed'], sys))
    const rules: PolicyConfig['rules'] = [
      { rule_index: 0, rule: { scope: '*', action: 'task.retry', level: 'draft-approve' } },
    ]
    policy = { rules, version: policyVersion(rules), errors: [], warnings: [] }

    const retried = must(
      await e.tasks.retryTask(target.id, { actor: 'user', reason: '策略更新后重试' }),
    ).task
    expect(retried.mandate).toEqual(originalMandate)
    expect(retried.mandate?.policy_version).not.toBe(policy.version)
    expect(e.store.taskEvents(target.id).at(-1)).toMatchObject({
      type: 'task.requeued',
      payload: {
        reason: 'manual',
        requested_by: 'user',
        retry_reason: '策略更新后重试',
        note: '策略更新后重试',
        policy_version: policy.version,
      },
    })
    const nodes = createNodeService({ ledger: e.store, leaseTtlS: 60, leaseWaitMaxS: 0 })
    cleanups.push(() => nodes.close())
    must(
      nodes.registerNode(
        {
          node_id: 'n2',
          hostname: 'test',
          version: '0.0.0',
          capabilities: ['executor:fake'],
        },
        'node:n2',
      ),
    )
    const lease = must(
      await nodes.acquire({
        node_id: 'n2',
        capabilities: ['executor:fake'],
        wait_s: 0,
      }),
    ).lease
    expect(lease).toMatchObject({
      task_id: target.id,
      attempt: 2,
      recovery: { previous_end: { attempt: 1, reason: 'retry' }, prs: [] },
    })
    const shown = must(e.tasks.getTask(target.id))
    expect(shown.attempts).toMatchObject([
      { attempt: 1, policy_version: originalMandate?.policy_version },
      { attempt: 2, policy_version: policy.version },
    ])
    expect(shown.task.mandate).toEqual(originalMandate)
  })

  test('workdir_missing 在目录恢复后可重试，沿用原任务合同', async () => {
    const e = await setup()
    const target = await e.task()
    e.block(target.id, 'workdir_missing')
    const retried = must(await e.tasks.retryTask(target.id, { actor: 'user' })).task
    expect(retried).toMatchObject({ id: target.id, status: 'queued', contract: target.contract })
    expect(e.store.taskEvents(target.id).at(-1)).toMatchObject({
      type: 'task.requeued',
      payload: { reason: 'manual', requested_by: 'user' },
    })
    expect(e.store.taskEvents(target.id).at(-1)?.payload).not.toHaveProperty('retry_reason')
  })

  test('理由为空白时拒绝且不写入；理由入账前脱敏；其他身份不能重试', async () => {
    const e = await setup()
    const target = await e.task()
    e.block(target.id)
    const seq = e.store.seq()
    for (const reason of ['', '   ']) {
      expect(await e.tasks.retryTask(target.id, { actor: 'user', reason })).toMatchObject({
        ok: false,
        error: { kind: 'usage', code: 'invalid_arguments', details: { field: 'reason' } },
      })
    }
    for (const actor of ['codex', 'supervisor', 'node:n1']) {
      expect(code(await e.tasks.retryTask(target.id, { actor, reason: '再来' }))).toBe(
        'role_not_allowed',
      )
    }
    expect(e.store.seq()).toBe(seq)
    const secret = `ghp_${'R1'.repeat(18)}`
    must(
      await e.tasks.retryTask(target.id, {
        actor: 'user',
        reason: `  恢复目录后重试 ${secret}  `,
      }),
    )
    const payload = JSON.stringify(e.store.taskEvents(target.id).at(-1)?.payload)
    expect(payload).not.toContain(secret)
    expect(payload).toContain('恢复目录后重试')
  })

  test('原子结束派工并重排，保留合同、工作目录、分支与 PR', async () => {
    const e = await setup()
    const task = must(
      await e.tasks.createTask(
        contractInput({
          executor: 'codex-orca',
          cwd: e.dir,
          inputs: { review: { pr: 'https://github.com/o/r/pull/32' } },
        }),
        { actor: 'user' },
      ),
    ).task
    const d = startTask(e.store, task.id)
    must(
      e.store.append(
        {
          task_id: task.id,
          workspace: WS,
          type: 'task.branch_reported',
          payload: { branch: 'review-32', worktree: e.dir },
        },
        { actor: 'node:n1' },
      ),
    )
    must(
      e.store.append(
        { ...d['task.blocked'], payload: { reason: 'crashed', message: '退出' } },
        sys,
      ),
    )
    const seen: string[] = []
    const stop = e.store.subscribe((event) => {
      if (event.type === 'task.attempt_ended') seen.push(e.store.getTask(task.id)?.status ?? '')
    })
    const retried = must(
      await e.tasks.retryTask(task.id, { actor: 'user', reason: '再次审查 PR' }),
    ).task
    stop()
    expect(retried).toMatchObject({
      id: task.id,
      status: 'queued',
      attempt: 1,
      contract: task.contract,
      branch: 'review-32',
      worktree: e.dir,
    })
    expect(seen).toEqual(['queued'])
    expect(e.store.taskEvents(task.id).slice(-2)).toMatchObject([
      { type: 'task.attempt_ended', actor: 'user', payload: { attempt: 1, reason: 'retry' } },
      {
        type: 'task.requeued',
        actor: 'user',
        payload: {
          reason: 'manual',
          requested_by: 'user',
          retry_reason: '再次审查 PR',
          note: '再次审查 PR',
        },
      },
    ])
    startTask(e.store, task.id, 2)
    expect(e.store.getTask(task.id)?.attempt).toBe(2)
    expect(e.store.listTasks()).toHaveLength(1)
  })

  test('failed 可重试，清除旧结果与终态时间；其他终态与不允许的 blocked 原因拒绝', async () => {
    const e = await setup()
    const failed = await e.task()
    const d = startTask(e.store, failed.id)
    must(
      e.store.append(
        {
          ...d['task.failed'],
          payload: {
            result: {
              ...result(),
              artifacts: [{ kind: 'pr', ref: 'https://github.com/o/r/pull/32' }],
            },
          },
        },
        sys,
      ),
    )
    const before = e.store.getTask(failed.id)
    expect(before?.result?.artifacts).toHaveLength(1)
    const retried = must(await e.tasks.retryTask(failed.id, { actor: 'user' })).task
    expect(retried).toMatchObject({ status: 'queued', result: null, finished_at: null })
    for (const reason of ['question', 'awaiting_approval', 'no_progress'] as const) {
      const task = await e.task()
      e.block(task.id, reason)
      const seq = e.store.seq()
      expect(code(await e.tasks.retryTask(task.id, { actor: 'user' }))).toBe('invalid_transition')
      expect(e.store.seq()).toBe(seq)
    }
    const queued = await e.task()
    expect(code(await e.tasks.retryTask(queued.id, { actor: 'user' }))).toBe('invalid_transition')
    must(e.tasks.cancelTask(queued.id, { actor: 'user' }))
    expect(code(await e.tasks.retryTask(queued.id, { actor: 'user' }))).toBe('invalid_transition')
    expect(code(await e.tasks.retryTask('t-missing', { actor: 'user' }))).toBe('not_found')
  })

  test('活动租约拒绝重试，取消请求优先返回且不改账本', async () => {
    const e = await setup()
    const target = await e.task()
    e.block(target.id, 'crashed', true)
    const lease = e.store.activeLease(target.id)
    const seq = e.store.seq()
    expect(code(await e.tasks.retryTask(target.id, { actor: 'user' }))).toBe('lease_active')
    expect(e.store.seq()).toBe(seq)
    const heldResponse = await e.app.request(`/v1/tasks/${target.id}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${testToken}` },
    })
    expect(heldResponse.status).toBe(409)
    expect(await heldResponse.json()).toMatchObject({ error: { code: 'lease_active' } })
    must(e.tasks.cancelTask(target.id, { actor: 'user' }))
    const cancelledSeq = e.store.seq()
    expect(code(await e.tasks.retryTask(target.id, { actor: 'user' }))).toBe('cancel_requested')
    expect(e.store.seq()).toBe(cancelledSeq)
    expect(e.store.getTask(target.id)?.cancel_requested).toBe(true)
    expect(e.store.activeLease(target.id)).toEqual(lease)
    const cancelledResponse = await e.app.request(`/v1/tasks/${target.id}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${testToken}` },
    })
    expect(cancelledResponse.status).toBe(409)
    expect(await cancelledResponse.json()).toMatchObject({ error: { code: 'cancel_requested' } })
  })

  test('策略加载期间的取消请求在重试写入前重新检查', async () => {
    let loading = false
    let loaded!: () => void
    let resume!: () => void
    const started = new Promise<void>((resolve) => {
      loaded = resolve
    })
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    const e = await setup(anyRole, {
      load: async () => {
        if (loading) {
          loaded()
          await gate
        }
        return ok({ rules: [], version: policyVersion([]), errors: [], warnings: [] })
      },
    })
    const target = await e.task()
    e.block(target.id, 'other', true)
    loading = true
    const retry = e.tasks.retryTask(target.id, { actor: 'user' })
    await started
    must(e.tasks.cancelTask(target.id, { actor: 'user' }))
    const seq = e.store.seq()
    resume()
    expect(code(await retry)).toBe('cancel_requested')
    expect(e.store.seq()).toBe(seq)
    expect(e.store.getTask(target.id)?.cancel_requested).toBe(true)
  })

  test('已结束的当前派工重试只写 manual requeue，保留原结束事实', async () => {
    const e = await setup()
    for (const status of ['blocked', 'failed'] as const) {
      const target = await e.task()
      const d = startTask(e.store, target.id)
      must(
        e.store.appendMany(
          [
            {
              task_id: target.id,
              workspace: WS,
              type: 'task.attempt_ended',
              payload: { attempt: 1, reason: status === 'failed' ? 'failed' : 'blocked' },
            },
            status === 'failed'
              ? d['task.failed']
              : { ...d['task.blocked'], payload: { reason: 'crashed', message: '退出' } },
          ],
          sys,
        ),
      )
      const ended = e.store
        .taskEvents(target.id)
        .filter((event) => event.type === 'task.attempt_ended')
      must(await e.tasks.retryTask(target.id, { actor: 'user', reason: '恢复' }))
      expect(
        e.store.taskEvents(target.id).filter((event) => event.type === 'task.attempt_ended'),
      ).toEqual(ended)
      expect(e.store.taskEvents(target.id).at(-1)).toMatchObject({
        type: 'task.requeued',
        payload: { reason: 'manual', note: '恢复' },
      })
    }
  })

  test('操作由统一注册表导出；HubClient 与操作经 HTTP 校验输入及身份', async () => {
    const e = await setup()
    expect(operations.some((op) => op.name === 'task_retry' && op.cli === 'task retry')).toBe(true)
    const target = await e.task()
    e.block(target.id, 'other')
    const client = new HubClient({
      home: e.dir,
      actor: 'user',
      token: testToken,
      fetch: async (req) => e.app.fetch(req),
    })
    expect(must(await client.retryTask(target.id)).task.status).toBe('queued')
    const response = await e.app.request(`/v1/tasks/${target.id}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 123 }),
    })
    expect(response.status).toBe(400)
    expect(taskRetryOp.input.safeParse({ id: target.id, reason: '' }).success).toBe(false)
    expect(taskRetryOp.input.safeParse({ id: target.id, requested_by: 'supervisor' }).success).toBe(
      false,
    )
    const spoof = await e.app.request(`/v1/tasks/${target.id}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: '恢复', requested_by: 'supervisor' }),
    })
    expect(spoof.status).toBe(400)
  })
})
