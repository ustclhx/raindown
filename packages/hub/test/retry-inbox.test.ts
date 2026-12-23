import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type InboxConfig, parseInboxConfig } from '@raindown/core'
import {
  bindInboxLevels,
  createInboxReactor,
  type EventInput,
  type InboxReactor,
  type LedgerStore,
} from '../src/index.ts'
import { drafts, must, startTask, tempLedger, WS } from './ledger-helpers.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function setup(config: Pick<InboxConfig, 'levels'> = { levels: [] }) {
  const env = await tempLedger()
  const cursorPath = join(env.dir, 'state', 'inbox-reactor.json')
  const reactors: InboxReactor[] = []
  const reactor = (ledger = env.store) => {
    bindInboxLevels(ledger, () => config)
    const r = createInboxReactor({ ledger, cursorPath })
    reactors.push(r)
    return r
  }
  cleanups.push(() => {
    for (const r of reactors) r.stop()
    env.cleanup()
  })
  return { ...env, reactor }
}

function blocked(store: LedgerStore, id: string) {
  must(store.append(drafts(id)['task.created'], { actor: 'user' }))
  startTask(store, id)
  must(
    store.append(
      {
        type: 'task.blocked',
        task_id: id,
        workspace: WS,
        payload: { reason: 'crashed', message: '执行器退出 137', lease_held: false },
      },
      { actor: 'node:n1' },
    ),
  )
}

function retry(store: LedgerStore, id: string) {
  const event = must(
    store.appendMany(
      [
        {
          task_id: id,
          workspace: WS,
          type: 'task.attempt_ended',
          payload: { attempt: store.getTask(id)?.attempt ?? 1, reason: 'retry' },
        },
        {
          task_id: id,
          workspace: WS,
          type: 'task.requeued',
          payload: {
            reason: 'manual',
            requested_by: 'user',
            retry_reason: '资源恢复后再试',
            note: '旧版本说明',
          },
        },
      ],
      { actor: 'user' },
    ),
  )[1]
  if (!event) throw new Error('缺少重试事件')
  return event
}

describe('task_retry 收件箱通知', () => {
  test('重试默认进日报；正文保留上一派工事实与重试理由', async () => {
    const { store, reactor } = await setup()
    const r = reactor()
    r.start()
    blocked(store, 'again')
    const event = retry(store, 'again')
    await r.idle()
    const item = store.getInboxItem(`retry.${event.seq}`)
    expect(item).toMatchObject({
      title: expect.stringMatching(/^\[ws\/[a-z-]+\] 已重试：/),
      source: 'task_retry',
      source_ref: 'again',
      reason: 'user',
      level: 'digest',
      actions: [],
      state: 'open',
    })
    expect(item?.body).toMatch(
      /^\d{4}-\d\d-\d\d \d\d:\d\d 你重试了这张任务，重新排队准备跑第 2 次。这条只作记录，不用处理。/,
    )
    expect(item?.body).toContain('你写的理由：资源恢复后再试')
    expect(item?.body).toContain('第 1 次为什么停下：工具崩溃。')
    expect(item?.body).toContain('执行器退出 137')
    expect(item?.body).toMatch(/后来怎么样，看任务页（任务编号 again）。$/)
    // 账本里的英文值、身份标识不进正文。
    expect(item?.body).not.toMatch(/crashed|retry|user|尚未开始/)
    expect(item?.body).not.toContain('旧版本说明')
    const created = store
      .eventsAfter(event.seq, {}, 100)
      .find((e) => e.type === 'inbox.item_created' && e.payload.item_id === item?.id)
    expect(created?.payload).toMatchObject({ source_seq: event.seq })
  })

  test('异步处理已开始并结束的新派工时，只展示源事件之前的失败事实；分级可覆盖', async () => {
    const config = must(
      parseInboxConfig({
        levels: [{ source: 'task_retry', reason: 'user', workspace: WS, level: 'decide' }],
      }),
    )
    const { store, reactor } = await setup(config)
    must(store.append(drafts('failed')['task.created'], { actor: 'user' }))
    startTask(store, 'failed')
    must(
      store.appendMany(
        [
          {
            type: 'task.attempt_ended',
            task_id: 'failed',
            workspace: WS,
            payload: { attempt: 1, reason: 'failed', last_report: '上次日志' },
          },
          {
            type: 'task.failed',
            task_id: 'failed',
            workspace: WS,
            payload: { result: { summary: '上次失败摘要', executor: 'fake', node_id: 'n1' } },
          },
        ],
        { actor: 'node:n1' },
      ),
    )
    const event = must(
      store.append(
        {
          type: 'task.requeued',
          task_id: 'failed',
          workspace: WS,
          payload: { reason: 'manual', requested_by: 'user', retry_reason: '修复依赖' },
        },
        { actor: 'user' },
      ),
    )
    startTask(store, 'failed', 2)
    must(
      store.append(
        {
          ...drafts('failed', { attempt: 2 })['task.failed'],
          payload: { message: '后续失败不能串入' },
        },
        { actor: 'node:n1' },
      ),
    )
    const r = reactor()
    r.start()
    await r.idle()
    const item = store.getInboxItem(`retry.${event.seq}`)
    expect(item?.level).toBe('decide')
    expect(item?.body).toContain('准备跑第 2 次。')
    expect(item?.body).toContain('第 1 次没做成：上次失败摘要')
    expect(item?.body).toContain('停下前最后的进展：上次日志')
    expect(item?.body).not.toContain('后续失败不能串入')
    expect(item).toMatchObject({ state: 'closed', closed: { reason: 'task_failed' } })
  })

  test.each(['done', 'failed', 'cancelled'] as const)(
    '任务 %s 时关闭重试通知，重复处理与重启保持幂等',
    async (status) => {
      const { store, reactor } = await setup()
      const r = reactor()
      r.start()
      blocked(store, 'terminal')
      const event = retry(store, 'terminal')
      await r.idle()
      const d = startTask(store, 'terminal', 2)
      const terminal = must(store.append(d[`task.${status}`], { actor: 'node:n1' }))
      await r.idle()
      const item = store.getInboxItem(`retry.${event.seq}`)
      expect(item).toMatchObject({
        state: 'closed',
        closed: { reason: `task_${status}`, cause_actor: 'node:n1' },
      })
      expect(item?.closed?.note).toContain('这条重试提醒自动关闭')
      r.stop()
      const seq = store.seq()
      const fresh = reactor()
      fresh.handle(terminal)
      fresh.start()
      fresh.reconcile()
      await fresh.idle()
      expect(store.seq()).toBe(seq)
      must(store.rebuild())
      expect(store.getInboxItem(`retry.${event.seq}`)).toEqual(item)
    },
  )

  test('终态只关闭此前的重试通知，之后的新重试通知保持打开', async () => {
    const { store, reactor } = await setup()
    blocked(store, 'again')
    const first = retry(store, 'again')
    const d = startTask(store, 'again', 2)
    must(store.append(d['task.failed'], { actor: 'node:n1' }))
    const second = retry(store, 'again')
    const r = reactor()
    r.start()
    await r.idle()
    expect(store.getInboxItem(`retry.${first.seq}`)).toMatchObject({
      state: 'closed',
      closed: { reason: 'task_failed' },
    })
    expect(store.getInboxItem(`retry.${second.seq}`)?.state).toBe('open')
  })

  test('旧账本人的 manual 使用 note；hub manual 与租约过期不通知', async () => {
    const { store, reactor } = await setup()
    const events = []
    for (const by of ['user', 'hub'] as const) {
      blocked(store, by)
      events.push(
        must(
          store.append(
            {
              ...drafts(by)['task.requeued:manual'],
              payload: { reason: 'manual', note: '历史重试说明' },
            },
            { actor: by },
          ),
        ),
      )
    }
    must(store.append(drafts('lease')['task.created'], { actor: 'user' }))
    startTask(store, 'lease')
    must(store.append(drafts('lease')['task.lease_expired'], { actor: 'hub' }))
    const expiry = must(
      store.append(drafts('lease')['task.requeued:lease_expired'], { actor: 'hub' }),
    )
    const r = reactor()
    r.start()
    await r.idle()
    expect(store.getInboxItem(`retry.${events[0]?.seq}`)?.body).toContain(
      '你写的理由：历史重试说明',
    )
    expect(store.getInboxItem(`retry.${events[1]?.seq}`)).toBeNull()
    expect(store.getInboxItem(`retry.${expiry.seq}`)).toBeNull()
    expect(store.listInboxItems({ source: 'task_retry' })).toHaveLength(1)
  })

  test('重复处理、重启和投影重建幂等；已关闭的重试条目不重新打开', async () => {
    const { store, reactor } = await setup()
    blocked(store, 'idempotent')
    const event = retry(store, 'idempotent')
    const r = reactor()
    r.start()
    await r.idle()
    must(
      store.append(
        {
          type: 'inbox.item_closed',
          task_id: 'idempotent',
          workspace: WS,
          payload: { item_id: `retry.${event.seq}`, reason: 'dismissed', via: 'web' },
        },
        { actor: 'user' },
      ),
    )
    r.stop()
    const snapshot = store.snapshot({ includeSoft: false }).inbox_items
    const seq = store.seq()
    const fresh = reactor()
    fresh.handle(event)
    fresh.handle(event)
    fresh.start()
    fresh.reconcile()
    await fresh.idle()
    expect(store.seq()).toBe(seq)
    must(store.rebuild())
    await fresh.idle()
    expect(store.snapshot({ includeSoft: false }).inbox_items).toEqual(snapshot)
    expect(store.getInboxItem(`retry.${event.seq}`)?.state).toBe('closed')
  })

  test('写入失败游标推进后重启，扫描历史事件补齐通知', async () => {
    const { store, reactor } = await setup()
    blocked(store, 'recover')
    const broken = reactor({
      ...store,
      appendMany(input: readonly EventInput[], opts: { actor: string }) {
        if (
          input.some((e) => e.type === 'inbox.item_created' && e.payload.source === 'task_retry')
        ) {
          return {
            ok: false as const,
            error: { kind: 'failure' as const, code: 'internal_error', message: '模拟写入失败' },
          }
        }
        return store.appendMany(input, opts)
      },
    })
    broken.start()
    const event = retry(store, 'recover')
    await broken.idle()
    expect(broken.processed()).toBeGreaterThanOrEqual(event.seq)
    expect(store.getInboxItem(`retry.${event.seq}`)).toBeNull()
    broken.stop()
    startTask(store, 'recover', 2)
    must(store.append(drafts('recover', { attempt: 2 })['task.done'], { actor: 'node:n1' }))
    const healed = reactor()
    healed.start()
    await healed.idle()
    expect(store.getInboxItem(`retry.${event.seq}`)).toMatchObject({
      level: 'digest',
      state: 'closed',
      closed: { reason: 'task_done' },
    })
    expect(store.getInboxItem(`retry.${event.seq}`)?.body).toContain('执行器退出 137')
    expect(store.listInboxItems({ source: 'task_retry' })).toHaveLength(1)
  })
})

test('回答后又失败，重试只写失败原因。再排队未启动时不借用前次结果', async () => {
  const { store, reactor } = await setup()
  const id = 'reasons'
  const r = reactor()
  r.start()
  must(store.append(drafts(id)['task.created'], { actor: 'user' }))
  startTask(store, id)
  const base = { task_id: id, workspace: WS }
  must(
    store.appendMany(
      [
        {
          ...base,
          type: 'task.blocked',
          payload: { reason: 'question', message: '先前的问题', lease_held: true },
        },
        { ...base, type: 'task.unblocked', payload: {} },
        {
          ...base,
          type: 'task.failed',
          payload: {
            result: {
              executor: 'fake',
              node_id: 'n1',
              summary: '写到一半',
              reported_reason: '没有空间',
              reason: 'worker_failed',
            },
          },
        },
      ],
      { actor: 'node:n1' },
    ),
  )
  const again = () =>
    must(
      store.append(
        { ...base, type: 'task.requeued', payload: { reason: 'manual', requested_by: 'user' } },
        { actor: 'user' },
      ),
    )
  const first = again()
  must(
    store.append(
      {
        ...base,
        type: 'task.blocked',
        payload: {
          reason: 'other',
          message: 'isolation_unavailable：执行配置 dev 要求隔离',
          lease_held: false,
        },
      },
      { actor: 'hub' },
    ),
  )
  const second = again()
  await r.idle()
  const body = (seq: number) => store.getInboxItem(`retry.${seq}`)?.body
  expect(body(first.seq)).toContain('没有空间')
  expect(body(first.seq)).not.toContain('先前的问题')
  expect(body(second.seq)).toContain('上次没有开始')
  expect(body(second.seq)).not.toContain('写到一半')
})
