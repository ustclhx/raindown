import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  fail,
  type IndexedPolicyRule,
  policyRuleHash,
  policyVersion,
  raindownPaths,
  type TaskStatus,
} from '@raindown/core'
import { stringify } from 'yaml'
import { createInboxReactor, createNodeService, type LedgerStore } from '../src/index.ts'
import { auditRules, createPolicyService, type PolicyService } from '../src/policy/service.ts'
import { deliveryDrafts, drafts, must, startTask, sys, tempLedger, WS } from './ledger-helpers.ts'
import { FakeClock } from './server-fixtures.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const rule: IndexedPolicyRule = {
  rule_index: 0,
  rule: { scope: WS, action: 'tool:Bash', level: 'supervisor' },
}
const otherRule: IndexedPolicyRule = {
  rule_index: 1,
  rule: { scope: WS, action: 'git.push', level: 'auto' },
}

async function setup(rules: IndexedPolicyRule[] = [rule]) {
  const ledger = await tempLedger()
  const home = join(ledger.dir, 'home')
  mkdirSync(join(home, 'config'), { recursive: true })
  const previousHome = process.env.RAINDOWN_HOME
  process.env.RAINDOWN_HOME = home
  cleanups.push(() => {
    if (previousHome === undefined) delete process.env.RAINDOWN_HOME
    else process.env.RAINDOWN_HOME = previousHome
    ledger.cleanup()
  })
  const clock = new FakeClock(Date.parse('2026-11-06T00:00:00Z'))
  const warnings: unknown[] = []
  let stamp = clock.now()
  const write = (input: unknown[], comment = '') => {
    const path = raindownPaths(home).policiesConfig
    writeFileSync(path, `${comment}${stringify(input)}`)
    // 显式推进文件时间，避免文件系统时间精度令快速连续写入不可见。
    stamp += 1000
    utimesSync(path, stamp / 1000, stamp / 1000)
  }
  write(rules.map((entry) => entry.rule))
  const create = (store: LedgerStore = ledger.store) => {
    const service = createPolicyService({
      home,
      ledger: store,
      clock,
      logger: { warn: (_message, detail) => warnings.push(detail) },
    })
    cleanups.push(() => service.stop())
    return service
  }
  const baseline = (service: PolicyService, baselineRules: IndexedPolicyRule[]) =>
    must(
      ledger.store.append(
        {
          type: 'hub.started',
          payload: {
            version: 'test',
            pid: 1,
            runtime: 'bun',
            port: 1234,
            policy_version: service.version(),
            policy_rules: baselineRules.map(policyRuleHash),
          },
        },
        sys,
      ),
    )
  const service = create()
  return { home, store: ledger.store, clock, warnings, write, create, baseline, service }
}

function createTask(
  store: LedgerStore,
  id: string,
  status: TaskStatus,
  matchedRules: IndexedPolicyRule[] = [rule],
  leaseToken?: string,
) {
  const d = drafts(id)
  must(
    store.append(
      {
        ...d['task.created'],
        payload: {
          ...d['task.created'].payload,
          mandate: {
            created_by: 'user',
            origin: 'user',
            policy_version: policyVersion([rule, otherRule]),
            matched_rules: auditRules(matchedRules),
          },
        },
      },
      { actor: 'user' },
    ),
  )
  if (status === 'queued') return
  if (leaseToken) {
    must(
      store.appendMany(
        [
          d['task.started'],
          {
            ...d['lease.granted'],
            payload: {
              ...d['lease.granted'].payload,
              token_sha256: createHash('sha256').update(leaseToken).digest('hex'),
              expires_at: '2026-11-06T01:00:00.000Z',
            },
          },
        ],
        sys,
      ),
    )
  } else startTask(store, id)
  if (status === 'blocked') must(store.append(d['task.blocked'], { actor: 'node:n1' }))
  if (status === 'verifying') must(store.append(d['task.verifying'], { actor: 'node:n1' }))
  if (status === 'done') must(store.append(d['task.done'], { actor: 'node:n1' }))
}

const changes = (store: LedgerStore) =>
  store.eventsAfter(0, undefined, 10_000).filter((event) => event.type === 'policy.changed')

test('首次加载只建立基线，启动和停止幂等；没有策略判定也每 60 秒按 mtime 检测变化', async () => {
  const { store, service, clock, write, warnings } = await setup()
  const initial = must(await service.load())
  expect(initial.version).toBe(policyVersion([rule]))
  expect(changes(store)).toEqual([])
  service.start()
  service.start()
  expect(clock.pending).toBe(1)
  write([otherRule.rule])
  await clock.advance(59_999)
  expect(changes(store)).toEqual([])
  await clock.advance(1)
  expect(changes(store)).toMatchObject([
    {
      actor: 'hub',
      payload: {
        from: initial.version,
        to: policyVersion([otherRule]),
        added: [policyRuleHash(otherRule)],
        removed: [policyRuleHash(rule)],
      },
    },
  ])
  expect(service.version()).toBe(policyVersion([otherRule]))
  await clock.advance(60_000)
  expect(changes(store)).toHaveLength(1)
  expect(warnings).toEqual([])
  await service.stop()
  expect(clock.pending).toBe(0)
})

test('重启从 hub.started 恢复基线，离线改动只记录一次；后续重启重放 policy.changed', async () => {
  const { store, service, baseline, create, write } = await setup()
  must(await service.load())
  baseline(service, [rule])
  await service.stop()
  write([otherRule.rule])
  const restarted = create()
  expect(restarted.version()).toBe(policyVersion([rule]))
  must(await restarted.load())
  expect(changes(store)).toMatchObject([
    {
      payload: { from: policyVersion([rule]), removed: [policyRuleHash(rule)] },
    },
  ])
  await restarted.stop()
  const next = create()
  expect(next.version()).toBe(policyVersion([otherRule]))
  must(await next.load())
  expect(changes(store)).toHaveLength(1)
})

test('仅改注释或无效规则不改变有效版本，保留有效规则索引变化也不通知', async () => {
  const { service, store, write, clock } = await setup()
  const version = must(await service.load()).version
  service.start()
  write([rule.rule], '# 修改说明\n')
  await clock.advance(60_000)
  write([{ scope: 'ws/*', action: 'git.push', level: 'auto' }, rule.rule])
  await clock.advance(60_000)
  const loaded = must(await service.load())
  expect(loaded.errors).toHaveLength(1)
  expect(loaded.rules[0]?.rule_index).toBe(1)
  expect(loaded.version).toBe(version)
  expect(service.version()).toBe(version)
  expect(changes(store)).toEqual([])
})

test('档位不认识的规则按要本人批生效：版本随之变化并通知', async () => {
  const { service, store, write } = await setup()
  const version = must(await service.load()).version
  write([rule.rule, { scope: WS, action: 'git.push', level: 'invalid' }])
  const loaded = must(await service.load())
  expect(loaded.errors).toHaveLength(1)
  expect(loaded.rules[1]?.rule).toEqual({ scope: WS, action: 'git.push', level: 'draft-approve' })
  expect(loaded.version).not.toBe(version)
  expect(service.version()).toBe(loaded.version)
  expect(changes(store)).toHaveLength(1)
})

test('并发主动加载串行比较有效版本，同一次变更只入账一次', async () => {
  const { service, store, write } = await setup()
  must(await service.load())
  write([])
  const results = await Promise.all([service.load(), service.load(), service.load()])
  expect(results.every((result) => result.ok)).toBe(true)
  expect(changes(store)).toHaveLength(1)
})

test('删除命中规则只通知 running、verifying、blocked 的受影响任务，不取消或通知其他任务', async () => {
  const { service, store, write } = await setup([rule, otherRule])
  must(await service.load())
  const statuses = ['running', 'verifying', 'blocked', 'queued', 'done'] as const
  for (const status of statuses) createTask(store, `t-${status}`, status)
  createTask(store, 't-unaffected', 'running', [otherRule])
  createTask(store, 't-no-rules', 'running', [])
  const seq = store.seq()
  write([otherRule.rule])
  must(await service.load())
  const events = store.eventsAfter(seq)
  expect(events.map((event) => event.type)).toEqual([
    'policy.changed',
    'task.policy_changed',
    'task.policy_changed',
    'task.policy_changed',
  ])
  expect(
    events
      .filter((event) => event.type === 'task.policy_changed')
      .map((event) => ({
        task_id: event.task_id,
        payload: event.payload,
      })),
  ).toEqual(
    ['running', 'verifying', 'blocked'].map((status) => ({
      task_id: `t-${status}`,
      payload: { policy_seq: seq + 1, rules: [policyRuleHash(rule)] },
    })),
  )
  for (const status of statuses) expect(store.getTask(`t-${status}`)?.status).toBe(status)
  expect(store.getTask('t-unaffected')?.status).toBe('running')
})

test('全局变化追加失败不推进基线，重试记录同一变化及任务通知', async () => {
  const { service, store, create, baseline, write } = await setup()
  must(await service.load())
  baseline(service, [rule])
  await service.stop()
  createTask(store, 't-running', 'running')
  let reject = true
  const failing = create({
    ...store,
    append(event, options) {
      return reject && event.type === 'policy.changed'
        ? fail('failure', 'write_failed', '模拟全局追加失败')
        : store.append(event, options)
    },
  })
  const seq = store.seq()
  write([])
  expect((await failing.load()).ok).toBe(false)
  expect(store.seq()).toBe(seq)
  expect(failing.version()).toBe(policyVersion([rule]))
  reject = false
  must(await failing.load())
  expect(store.eventsAfter(seq).map((event) => event.type)).toEqual([
    'policy.changed',
    'task.policy_changed',
  ])
  expect(failing.version()).toBe(policyVersion([]))
})

test('审查5：单个任务通知写入失败不会阻断策略加载或其他任务通知', async () => {
  const { store, service, create, baseline, write, warnings } = await setup()
  must(await service.load())
  baseline(service, [rule])
  await service.stop()
  createTask(store, 't-bad', 'running')
  createTask(store, 't-good', 'running')
  const failing = create({
    ...store,
    append(event, options) {
      return event.task_id === 't-bad'
        ? fail('failure', 'write_failed', '单个任务草稿失败')
        : store.append(event, options)
    },
    appendMany(events, options) {
      return events.some((event) => event.task_id === 't-bad')
        ? fail('failure', 'write_failed', '单个任务草稿失败')
        : store.appendMany(events, options)
    },
  })
  write([])
  const loaded = await failing.load()
  expect(loaded.ok).toBe(true)
  expect(failing.version()).toBe(policyVersion([]))
  expect(changes(store)).toHaveLength(1)
  expect(store.taskEvents('t-good').some((event) => event.type === 'task.policy_changed')).toBe(
    true,
  )
  expect(warnings).toEqual([expect.objectContaining({ task_id: 't-bad' })])
})

test('审查6：启动策略损坏，运行中建立基线落账，离线修改后重启仍能报告变化', async () => {
  const { home, store, service, write, create } = await setup()
  writeFileSync(raindownPaths(home).policiesConfig, '[broken yaml')
  expect((await service.load()).ok).toBe(false)
  must(
    store.append(
      {
        type: 'hub.started',
        payload: { version: 'test', pid: 1, runtime: 'bun', port: 1234 },
      },
      sys,
    ),
  )
  service.start()
  write([rule.rule])
  must(await service.load())
  expect(changes(store)).toMatchObject([
    {
      payload: {
        from: null,
        to: policyVersion([rule]),
        added: [policyRuleHash(rule)],
        removed: [],
      },
    },
  ])
  await service.stop()
  write([])
  const restarted = create()
  must(await restarted.load())
  expect(changes(store)).toHaveLength(2)
  expect(changes(store)[1]).toMatchObject({
    payload: { from: policyVersion([rule]), to: policyVersion([]) },
  })
})

test('审查7：恢复只读取最近策略启动基线之后的策略变化，不重放无关账本', async () => {
  const { store, service, baseline, create, write } = await setup()
  for (let i = 0; i < 20; i++)
    must(store.append({ type: 'hub.resumed', payload: { slept_ms: i, extended_leases: 0 } }, sys))
  must(await service.load())
  const start = baseline(service, [rule])
  write([otherRule.rule])
  must(await service.load())
  await service.stop()
  const reads: { after: number; type: string }[] = []
  const restarted = create({
    ...store,
    eventsAfter() {
      throw new Error('恢复不应读取完整账本')
    },
    eventsBetween(type, from, to, limit, after = 0) {
      reads.push({ after, type })
      return store.eventsBetween(type, from, to, limit, after)
    },
  })
  expect(restarted.version()).toBe(policyVersion([otherRule]))
  expect(reads.length).toBeGreaterThan(0)
  expect(reads.every((read) => read.type === 'policy.changed' && read.after >= start.seq)).toBe(
    true,
  )
})

function delegateApproval(store: LedgerStore, id: string, version: string, leaseToken?: string) {
  createTask(store, id, 'running', [], leaseToken)
  const base = { task_id: id, workspace: WS }
  const decision = must(
    store.append(
      {
        ...base,
        type: 'policy.decided',
        payload: {
          task_id: id,
          policy_version: version,
          request: { tool: 'Bash', command: 'bun test', actions: ['tool:Bash'] },
          level: 'supervisor',
          matched_rules: auditRules([rule]),
          actions: [],
        },
      },
      { actor: 'policy' },
    ),
  )
  const blocked = must(
    store.append(
      {
        ...base,
        type: 'task.blocked',
        payload: {
          reason: 'awaiting_approval',
          message: '等待测试授权',
          lease_held: true,
          decision_id: decision.seq,
          request: { tool: 'Bash', command: 'bun test', reason: '测试' },
        },
      },
      { actor: 'node:n1' },
    ),
  )
  must(
    store.append(
      {
        ...base,
        type: 'task.reply_delegated',
        payload: {
          task_id: id,
          block_seq: blocked.seq,
          kind: 'awaiting_approval',
          decision_id: decision.seq,
          policy_version: version,
          deadline: '2026-11-06T01:00:00Z',
        },
      },
      sys,
    ),
  )
  return { ...base, block_seq: blocked.seq }
}

function recordDeliveryTracking(store: LedgerStore, version: string) {
  const id = 't-delivery-boundary'
  delegateApproval(store, id, version)
  must(
    store.append(
      {
        type: 'task.replied',
        task_id: id,
        workspace: WS,
        payload: { reply_id: 'r-delivery-boundary', kind: 'approve', via: 'supervisor' },
      },
      { actor: 'supervisor' },
    ),
  )
  return must(
    store.append(
      {
        type: 'task.reply_fetched',
        task_id: id,
        workspace: WS,
        payload: { reply_id: 'r-delivery-boundary', lease_id: `l-${id}-1` },
      },
      sys,
    ),
  )
}

async function pendingApproval(id: string) {
  const context = await setup()
  const { store, service, clock } = context
  must(await service.load())
  const token = 'test-policy-approval-lease-token-0001'
  const base = delegateApproval(store, id, service.version(), token)
  const replyId = `r-${id}`
  must(
    store.append(
      {
        type: 'task.replied',
        task_id: id,
        workspace: WS,
        payload: {
          reply_id: replyId,
          kind: 'approve',
          via: 'supervisor',
          reason: '批准测试',
          policy_version: service.version(),
        },
      },
      { actor: 'supervisor' },
    ),
  )
  const nodes = (ledger: LedgerStore = store) => {
    const node = createNodeService({ ledger, clock, leaseTtlS: 60, leaseWaitMaxS: 0 })
    cleanups.push(() => node.close())
    return node
  }
  return {
    ...context,
    ...base,
    replyId,
    nodes,
    leaseId: `l-${id}-1`,
    leaseToken: token,
  }
}

/** 本人的批准，等着随续约交给节点。 */
async function userApproval(id: string) {
  const context = await setup([otherRule])
  const { store, service, clock } = context
  must(await service.load())
  const leaseToken = 'test-user-approval-lease-token-0001'
  createTask(store, id, 'running', [otherRule], leaseToken)
  const base = { task_id: id, workspace: WS }
  const blocked = must(
    store.append(
      {
        ...base,
        type: 'task.blocked',
        payload: {
          reason: 'awaiting_approval',
          message: '等待测试授权',
          lease_held: true,
          request: { tool: 'Bash', command: 'bun test', reason: '测试' },
        },
      },
      { actor: 'node:n1' },
    ),
  )
  const replyId = `r-${id}`
  must(
    store.append(
      { ...base, type: 'task.replied', payload: { reply_id: replyId, kind: 'approve' } },
      { actor: 'user' },
    ),
  )
  const nodes = (ledger: LedgerStore = store) => {
    const node = createNodeService({ ledger, clock, leaseTtlS: 60, leaseWaitMaxS: 0 })
    cleanups.push(() => node.close())
    return node
  }
  return {
    ...context,
    ...base,
    block_seq: blocked.seq,
    replyId,
    nodes,
    leaseId: `l-${id}-1`,
    leaseToken,
  }
}

test('本人的批准经续约交给节点后只记一次交付；策略变化不撤回它，送达确认后恢复运行', async () => {
  const c = await userApproval('t-fetched')
  const node = c.nodes()
  const renew = () => must(node.renew(c.leaseId, { lease_token: c.leaseToken }))
  expect(renew().reply).toMatchObject({ reply_id: c.replyId, block_seq: c.block_seq })
  expect(renew().reply?.reply_id).toBe(c.replyId)
  const fetched = () =>
    c.store.taskEvents(c.task_id).filter((event) => event.type === 'task.reply_fetched')
  expect(fetched()).toHaveLength(1)
  expect(fetched()[0]).toMatchObject({
    actor: 'hub',
    payload: { reply_id: c.replyId, lease_id: c.leaseId },
  })
  must(c.store.rebuild())
  expect(c.store.getReply(c.replyId)).toMatchObject({
    state: 'pending',
    fetched_at: fetched()[0]?.ts,
  })
  expect(renew().reply?.reply_id).toBe(c.replyId)
  expect(fetched()).toHaveLength(1)

  const reactor = createInboxReactor({ ledger: c.store })
  reactor.start()
  cleanups.push(() => reactor.stop())
  c.write([])
  must(await c.service.load())
  await reactor.idle()
  const notices = c.store.listInboxItems({ state: 'open', source: 'policy' })
  expect(notices).toMatchObject([{ task_id: c.task_id, level: 'decide' }])
  expect(notices[0]?.body).toContain(policyRuleHash(otherRule))
  expect(c.store.pendingReply(c.task_id)?.id).toBe(c.replyId)
  const ack = () =>
    must(
      node.ackReply(c.leaseId, {
        lease_token: c.leaseToken,
        reply_id: c.replyId,
        outcome: 'delivered',
      }),
    )
  expect(ack().task.status).toBe('running')
  expect(c.store.getReply(c.replyId)?.state).toBe('delivered')
  const seq = c.store.seq()
  ack()
  expect(c.store.seq()).toBe(seq)
})

function legacyPolicyWithdraw(c: Awaited<ReturnType<typeof pendingApproval>>) {
  const changed = must(
    c.store.append(
      {
        type: 'policy.changed',
        payload: {
          from: c.service.version(),
          to: policyVersion([]),
          added: [],
          removed: [policyRuleHash(rule)],
        },
      },
      sys,
    ),
  )
  must(
    c.store.appendMany(
      [
        {
          type: 'task.policy_changed',
          task_id: c.task_id,
          workspace: WS,
          payload: { policy_seq: changed.seq, rules: [policyRuleHash(rule)] },
        },
        {
          type: 'task.reply_escalated',
          task_id: c.task_id,
          workspace: WS,
          payload: {
            reason: 'policy_changed',
            block_seq: c.block_seq,
            dropped_reply_id: c.replyId,
            policy_version: c.service.version(),
            to_version: policyVersion([]),
          },
        },
      ],
      sys,
    ),
  )
  expect(c.store.getReply(c.replyId)?.state).toBe('dropped')
}

for (const laterFetch of [false, true]) {
  test(`交付机制之前的旧批准仍接受迟到delivered（${laterFetch ? '之后有交付记录' : '账本没有交付记录'}）`, async () => {
    const c = await pendingApproval('t-legacy-delivered')
    const node = c.nodes()
    if (laterFetch) recordDeliveryTracking(c.store, c.service.version())
    legacyPolicyWithdraw(c)
    const delivered = must(
      node.ackReply(c.leaseId, {
        lease_token: c.leaseToken,
        reply_id: c.replyId,
        outcome: 'delivered',
      }),
    )
    expect(delivered.task.status).toBe('running')
    expect(c.store.getReply(c.replyId)?.state).toBe('delivered')
    expect(c.store.taskEvents(c.task_id).at(-1)).toMatchObject({
      type: 'task.unblocked',
      payload: {
        reply_id: c.replyId,
        note: expect.stringContaining('批准在撤回生效前已交给节点'),
      },
    })
    must(c.store.rebuild())
    expect(c.store.getTask(c.task_id)?.status).toBe('running')
    expect(c.store.getReply(c.replyId)?.state).toBe('delivered')
  })
}

test('旧策略撤回批准的迟到delivered确认不能解锁后来的新blocked回合', async () => {
  const c = await pendingApproval('t-legacy-stale-round')
  const node = c.nodes()
  legacyPolicyWithdraw(c)
  must(node.renew(c.leaseId, { lease_token: c.leaseToken, resumed: {} }))
  must(
    node.renew(c.leaseId, {
      lease_token: c.leaseToken,
      blocked: { request_id: 'next-round', reason: 'awaiting_approval', message: '新的待批请求' },
    }),
  )
  expect(
    node.ackReply(c.leaseId, {
      lease_token: c.leaseToken,
      reply_id: c.replyId,
      outcome: 'delivered',
    }),
  ).toMatchObject({ ok: false, error: { code: 'invalid_transition' } })
  expect(c.store.getTask(c.task_id)).toMatchObject({
    status: 'blocked',
    blocked: { message: '新的待批请求' },
  })
  expect(c.store.getReply(c.replyId)?.state).toBe('dropped')
})

test('交付标记落账失败时续约不向节点回传批准，重试成功后才交付', async () => {
  const c = await userApproval('t-fetch-write-failed')
  let reject = true
  const node = c.nodes({
    ...c.store,
    append(event, options) {
      return reject && event.type === 'task.reply_fetched'
        ? fail('failure', 'write_failed', '模拟交付标记失败')
        : c.store.append(event, options)
    },
  })
  expect(node.renew(c.leaseId, { lease_token: c.leaseToken })).toMatchObject({
    ok: false,
    error: { code: 'write_failed' },
  })
  expect(
    c.store.taskEvents(c.task_id).filter((event) => event.type === 'task.reply_fetched'),
  ).toHaveLength(0)
  expect(c.store.getReply(c.replyId)?.state).toBe('pending')
  reject = false
  expect(must(node.renew(c.leaseId, { lease_token: c.leaseToken })).reply?.reply_id).toBe(c.replyId)
})

test('交付任务不收策略变化：同一条受影响的规则只通知托管任务，交付任务事件不变（add-delivery-tasks D7）', async () => {
  const { service, store, write, warnings } = await setup([rule, otherRule])
  must(await service.load())
  createTask(store, 't-managed', 'running')
  const d = deliveryDrafts('t-delivery')
  must(
    store.append(
      {
        ...d['task.created'],
        payload: {
          ...d['task.created'].payload,
          mandate: {
            created_by: 'user',
            origin: 'user',
            policy_version: policyVersion([rule, otherRule]),
            matched_rules: auditRules([rule]),
          },
        },
      },
      { actor: 'user' },
    ),
  )
  must(store.append(d['task.claimed'], { actor: 'user' }))
  expect(store.getTask('t-delivery')?.status).toBe('running')
  const deliveryEvents = store.taskEvents('t-delivery').length
  const seq = store.seq()
  write([otherRule.rule])
  must(await service.load())
  const notified = store
    .eventsAfter(seq)
    .filter((event) => event.type === 'task.policy_changed')
    .map((event) => event.task_id)
  expect(notified).toEqual(['t-managed'])
  expect(store.taskEvents('t-delivery')).toHaveLength(deliveryEvents)
  expect(store.getTask('t-delivery')?.status).toBe('running')
  // 不是靠账本拒收交付任务的事件挡住的：扫描本身不碰交付任务，没有写入失败的告警。
  expect(warnings).toEqual([])
})
