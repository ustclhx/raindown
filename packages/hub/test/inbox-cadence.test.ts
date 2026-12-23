import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_INBOX_CADENCE,
  type InboxItemView,
  parseInboxConfig,
  resolveInboxLevel,
} from '@raindown/core'
import {
  type EventInput,
  isQuiet,
  type LedgerStore,
  lastTimePoint,
  planPushes,
  quietEnd,
} from '../src/index.ts'
import { createItem, inboxRig, local, MemoryChannel, specOf } from './channel-fixtures.ts'
import { drafts, must, WS } from './ledger-helpers.ts'

/**
 * 推送节奏（add-m1-inbox 3.3；inbox spec "推送节奏"）：注入时钟，时间按系统本地时区。
 */

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function rig(start: number, channels = [new MemoryChannel()]) {
  const r = await inboxRig({ start, channels: channels.map((c) => specOf(c)) })
  cleanups.push(r.cleanup)
  await r.settle()
  return { ...r, channel: channels[0] as MemoryChannel, channels }
}

/** 建任务、开始执行、卡住；反应器据此开出 Interrupt 条目。 */
function blockTask(
  ledger: LedgerStore,
  id: string,
  reason: 'question' | 'no_progress' = 'question',
) {
  const d = drafts(id)
  must(ledger.append(d['task.created'] as EventInput, { actor: 'user' }))
  must(ledger.appendMany([d['task.started'], d['lease.granted']] as EventInput[], { actor: 'hub' }))
  return must(
    ledger.append(
      {
        task_id: id,
        workspace: WS,
        type: 'task.blocked',
        payload: { reason, message: '用哪个分支？', tail: ['$ git status'], lease_held: true },
      },
      { actor: 'node:n1' },
    ),
  )
}

describe('纯函数', () => {
  const quiet = DEFAULT_INBOX_CADENCE.quiet
  test('静默时段跨越午夜：23:00–08:00', () => {
    expect(isQuiet(local(26, 22, 59), quiet)).toBe(false)
    expect(isQuiet(local(26, 23, 0), quiet)).toBe(true)
    expect(isQuiet(local(27, 2, 0), quiet)).toBe(true)
    expect(isQuiet(local(27, 8, 0), quiet)).toBe(false)
    expect(quietEnd(local(26, 23, 30), quiet)).toBe(local(27, 8))
    expect(quietEnd(local(27, 2, 0), quiet)).toBe(local(27, 8))
    expect(quietEnd(local(27, 9, 0), quiet)).toBeNull()
    expect(isQuiet(local(27, 2, 0), null)).toBe(false)
    // 不跨午夜的时段
    const nap = { start: '12:00', end: '13:30' }
    expect(isQuiet(local(26, 12, 10), nap)).toBe(true)
    expect(isQuiet(local(26, 13, 30), nap)).toBe(false)
  })

  test('最近一个 Decide 时间点：今天或昨天', () => {
    const times = ['09:00', '18:00']
    expect(lastTimePoint(local(26, 10), times)).toBe(local(26, 9))
    expect(lastTimePoint(local(26, 18), times)).toBe(local(26, 18))
    expect(lastTimePoint(local(26, 8), times)).toBe(local(25, 18))
    expect(lastTimePoint(local(26, 8), [])).toBeNull()
  })

  test('planPushes：已推送到该渠道的不再推送，Digest 级条目不单独推送', () => {
    const item = (over: Partial<InboxItemView>): InboxItemView => ({
      id: 'sup.1',
      short_id: '1',
      level: 'interrupt',
      source: 'supervisor',
      source_ref: 'x',
      reason: null,
      workspace: null,
      task_id: null,
      title: 't',
      body: '',
      actions: [],
      state: 'open',
      created_at: new Date(local(26, 10)).toISOString(),
      created_by: 'hub',
      updated_at: new Date(local(26, 10)).toISOString(),
      deferred_until: null,
      pushed_at: null,
      channels: [],
      closed: null,
      ...over,
    })
    const pushed = item({
      id: 'sup.2',
      short_id: '2',
      channels: [
        {
          channel: 'a',
          ref: 'r',
          kind: 'item',
          sent_at: '2026-10-26T02:00:00.000Z',
          synced_at: null,
          failed: null,
        },
      ],
    })
    const digest = item({ id: 'pol.3', short_id: '3', level: 'digest', source: 'policy' })
    const plan = planPushes([item({}), pushed, digest], 'a', local(26, 10, 5), {
      ...DEFAULT_INBOX_CADENCE,
    })
    expect(plan.map((p) => p.items.map((i) => i.id))).toEqual([['sup.1']])
    // 另一个渠道还没推送过 sup.2
    expect(planPushes([pushed], 'b', local(26, 10, 5), { ...DEFAULT_INBOX_CADENCE })).toHaveLength(
      1,
    )
  })
})

describe('配置', () => {
  test('节奏字段：默认值、覆盖、写错时取默认值并报告', () => {
    const empty = parseInboxConfig({})
    if (!empty.ok) throw new Error('parse')
    expect(empty.data.cadence).toEqual({ ...DEFAULT_INBOX_CADENCE })

    const custom = parseInboxConfig({
      quiet_hours: { start: '22:30', end: '07:00' },
      decide: { times: ['18:00', '12:00'], threshold: 3 },
      digest: { time: '07:45' },
      snippet_max_chars: 300,
    })
    if (!custom.ok) throw new Error('parse')
    expect(custom.data.errors).toEqual([])
    expect(custom.data.cadence).toEqual({
      quiet: { start: '22:30', end: '07:00' },
      decide_times: ['12:00', '18:00'],
      decide_threshold: 3,
      digest_time: '07:45',
      snippet_max_chars: 300,
    })

    const off = parseInboxConfig({ quiet_hours: false })
    if (!off.ok) throw new Error('parse')
    expect(off.data.cadence?.quiet).toBeNull()

    const bad = parseInboxConfig({
      levels: [{ reason: 'no_progress', level: 'digest' }],
      quiet_hours: { start: '25:00', end: '08:00' },
      decide: { threshold: 0 },
    })
    if (!bad.ok) throw new Error('parse')
    expect(bad.data.levels).toHaveLength(1)
    expect(bad.data.cadence?.quiet).toEqual(DEFAULT_INBOX_CADENCE.quiet)
    expect(bad.data.cadence?.decide_threshold).toBe(5)
    expect(bad.data.errors.map((e) => e.field)).toEqual(['quiet_hours.start', 'decide.threshold'])
  })
})

describe('Interrupt', () => {
  test('白天生成的 Interrupt 立即推送，推送记录投影到 pushed_at 与 channels', async () => {
    const r = await rig(local(26, 10))
    const blocked = blockTask(r.ledger, 't-day')
    await r.settle()
    await r.inbox.pusher.tick()
    const id = `blk.${blocked.seq}`
    expect(r.channel.sentIds()).toEqual([[id]])
    const item = r.ledger.getInboxItem(id) as InboxItemView
    expect(item.deferred_until).toBeNull()
    expect(item.pushed_at).not.toBeNull()
    expect(item.channels).toEqual([
      {
        channel: 'memory',
        ref: 'memory-1',
        kind: 'item',
        sent_at: item.pushed_at as string,
        synced_at: null,
        failed: null,
      },
    ])
    const pushed = r.ledger.latestEvent(undefined, 'inbox.pushed')
    expect(pushed?.payload).toEqual({
      channel: 'memory',
      ref: 'memory-1',
      op: 'send',
      kind: 'item',
      item_ids: [id],
    })
  })

  test('夜间卡住：条目立即生成，推送顺延到 08:00（inbox.item_updated 写 deferred_until）', async () => {
    const r = await rig(local(27, 2))
    const blocked = blockTask(r.ledger, 't-night')
    await r.settle()
    await r.inbox.pusher.tick()
    const id = `blk.${blocked.seq}`
    const item = r.ledger.getInboxItem(id) as InboxItemView
    expect(item.state).toBe('open')
    expect(item.deferred_until).toBe(new Date(local(27, 8)).toISOString())
    const updated = r.ledger.latestEvent(undefined, 'inbox.item_updated')
    expect(updated?.payload).toEqual({ item_id: id, deferred_until: item.deferred_until })
    expect(r.channel.sent).toHaveLength(0)

    await r.clock.advance(local(27, 7, 59) - r.clock.now())
    await r.settle()
    expect(r.channel.sent).toHaveLength(0)

    await r.clock.advance(60_000)
    await r.settle()
    expect(r.channel.sentIds()).toEqual([[id]])
  })
})

describe('Decide', () => {
  test('按时间点合并成一条消息推送', async () => {
    const r = await rig(local(26, 10))
    for (const id of ['sup.a', 'sup.b', 'sup.c']) createItem(r.ledger, id, 'decide')
    await r.settle()
    await r.inbox.pusher.tick()
    expect(r.channel.sent).toHaveLength(0)

    await r.clock.advance(local(26, 18) - r.clock.now())
    await r.settle()
    expect(r.channel.sentIds()).toEqual([['sup.a', 'sup.b', 'sup.c']])
    expect(r.channel.sent[0]?.message.kind).toBe('batch')
    const pushed = r.ledger.latestEvent(undefined, 'inbox.pushed')
    expect(pushed?.payload).toMatchObject({ kind: 'batch', item_ids: ['sup.a', 'sup.b', 'sup.c'] })

    // 之后新生成的 Decide 等下一个时间点
    createItem(r.ledger, 'sup.d', 'decide')
    await r.settle()
    await r.inbox.pusher.tick()
    expect(r.channel.sent).toHaveLength(1)
    await r.clock.advance(local(27, 9) - r.clock.now())
    await r.settle()
    // 有事的日子 08:30 的日报条目也会推送；这里只看 Decide 合并消息
    expect(r.channel.sentIds().filter((ids) => !ids[0]?.startsWith('rpt.'))).toEqual([
      ['sup.a', 'sup.b', 'sup.c'],
      ['sup.d'],
    ])
  })

  test('未推送的 Decide 达到阈值（5）时提前推送；静默时段内不提前', async () => {
    const r = await rig(local(26, 10))
    for (let i = 1; i <= 4; i++) createItem(r.ledger, `sup.${i}`, 'decide')
    await r.settle()
    await r.inbox.pusher.tick()
    expect(r.channel.sent).toHaveLength(0)
    createItem(r.ledger, 'sup.5', 'decide')
    await r.settle()
    await r.inbox.pusher.tick()
    expect(r.channel.sentIds()).toEqual([['sup.1', 'sup.2', 'sup.3', 'sup.4', 'sup.5']])

    // 夜里攒够 5 条：等到静默时段结束
    await r.clock.advance(local(26, 23, 30) - r.clock.now())
    for (let i = 6; i <= 10; i++) createItem(r.ledger, `sup.${i}`, 'decide')
    await r.settle()
    await r.inbox.pusher.tick()
    expect(r.channel.sent).toHaveLength(1)
    await r.clock.advance(local(27, 8) - r.clock.now())
    await r.settle()
    expect(r.channel.sentIds()[1]).toEqual(['sup.6', 'sup.7', 'sup.8', 'sup.9', 'sup.10'])
  })
})

describe('日报（取代每日摘要）', () => {
  test('08:30 算前一天的日报：有失败的任务和策略记录时生成 rpt.<日报日期> 并推送；正常的一天不进收件箱；有事的下一天取代前一份', async () => {
    const r = await rig(local(25, 15))
    // 昨天（25 日）完成一个、失败一个
    const done = drafts('t-done')
    must(r.ledger.append(done['task.created'] as EventInput, { actor: 'user' }))
    must(
      r.ledger.appendMany([done['task.started'], done['lease.granted']] as EventInput[], {
        actor: 'hub',
      }),
    )
    must(r.ledger.append(done['task.done'] as EventInput, { actor: 'node:n1' }))
    const failed = drafts('t-failed')
    must(r.ledger.append(failed['task.created'] as EventInput, { actor: 'user' }))
    must(
      r.ledger.appendMany([failed['task.started'], failed['lease.granted']] as EventInput[], {
        actor: 'hub',
      }),
    )
    must(r.ledger.append(failed['task.failed'] as EventInput, { actor: 'node:n1' }))
    createItem(r.ledger, 'pol.1', 'digest', { source: 'policy' })
    createItem(r.ledger, 'sup.d1', 'decide')
    await r.settle()

    await r.clock.advance(local(26, 8, 30) - r.clock.now())
    await r.settle()
    // 日报日期是计划时刻（26 日 08:30）的前一天；不再生成旧的 dig.<生成日>。
    expect(r.ledger.getInboxItem('dig.2026-10-26')).toBeNull()
    const report = r.ledger.dailyReport('2026-10-25')
    expect(report?.attention_reasons).toEqual(['task_failed', 'digest_items'])
    expect(report?.tasks).toEqual({ created: 2, done: 1, failed: ['t-failed'] })
    const item = r.ledger.getInboxItem('rpt.2026-10-25') as InboxItemView
    expect(item).not.toBeNull()
    expect([item.level, item.source, item.source_ref]).toEqual(['digest', 'digest', '2026-10-25'])
    expect(item.body).toContain('任务：新建 2 个，完成 1 个，失败 1 个（t-failed）。')
    expect(item.body).toContain('策略自动放行记录 1 条')
    expect(item.body).toContain('现在在等你：收件箱里等你决定的提醒 1 条。')
    expect(item.body).toContain('raindown report show --date 2026-10-25')
    // 可能过时的知识条目是 0 时不写（只写有的事）。
    expect(item.body.includes('可能过时的知识条目')).toBe(false)
    // 策略记录写进日报后关闭
    expect(r.ledger.getInboxItem('pol.1')?.closed?.reason).toBe('digested')
    // 日报条目单独推送；Decide 在 18:00 前的时间点之前生成，也随之合并推送（09:00 之前不推）
    expect(r.channel.sentIds()).toContainEqual(['rpt.2026-10-25'])
    expect(r.channel.sentIds()).toContainEqual(['sup.d1'])

    // 26 日什么都没发生：27 日 08:30 只记日报，不进收件箱、不推送，前一份日报条目也不动。
    const sent = r.channel.sentIds().length
    await r.clock.advance(local(27, 8, 30) - r.clock.now())
    await r.settle()
    expect(r.ledger.dailyReport('2026-10-26')?.attention).toBe(false)
    expect(r.ledger.getInboxItem('rpt.2026-10-26')).toBeNull()
    expect(r.ledger.getInboxItem('rpt.2026-10-25')?.state).toBe('open')
    expect(r.channel.sentIds()).toHaveLength(sent)

    // 27 日又有一条策略记录：28 日的日报条目取代前一份。
    createItem(r.ledger, 'pol.2', 'digest', { source: 'policy' })
    await r.clock.advance(local(28, 8, 30) - r.clock.now())
    await r.settle()
    expect(r.ledger.getInboxItem('rpt.2026-10-25')?.closed?.reason).toBe('superseded')
    expect(r.ledger.getInboxItem('rpt.2026-10-27')?.state).toBe('open')
    // 已推送的旧日报消息改为"已被新的条目取代"
    const upd = r.channel.updates.find(
      (u) => u.message.kind === 'item' && u.message.item.id === 'rpt.2026-10-25',
    )
    expect(upd?.message.kind === 'item' && upd.message.item.closed?.label).toBe('已被新的条目取代')

    // 重复触发不会生成第二份
    const reports = () => r.ledger.eventsAfter(0).filter((e) => e.type === 'report.daily').length
    expect(reports()).toBe(3)
    await r.inbox.pusher.fireReport()
    await r.inbox.pusher.fireReport(local(28, 8, 30))
    expect(reports()).toBe(3)
    expect(r.ledger.listInboxItems({ source: 'digest', limit: 100 })).toHaveLength(2)
  })

  test('用户把 no_progress 调为 Digest：不单独推送，只出现在日报里；仍卡住的任务条目不被日报关掉', async () => {
    const r = await rig(local(26, 10))
    mkdirSync(join(r.home, 'config'), { recursive: true })
    writeFileSync(
      join(r.home, 'config', 'inbox.yaml'),
      'levels:\n  - reason: no_progress\n    level: digest\n',
    )
    await r.inbox.reloadConfig()
    const blocked = blockTask(r.ledger, 't-slow', 'no_progress')
    await r.settle()
    await r.inbox.pusher.tick()
    const id = `blk.${blocked.seq}`
    expect(r.ledger.getInboxItem(id)?.level).toBe('digest')
    expect(r.channel.sent).toHaveLength(0)

    await r.clock.advance(local(27, 8, 30) - r.clock.now())
    await r.settle()
    const item = r.ledger.getInboxItem('rpt.2026-10-26') as InboxItemView
    expect(item.body).toContain('只进日报的卡住任务 1 个')
    expect(r.channel.sentIds()).toEqual([['rpt.2026-10-26']])
    // 卡住的任务条目仍保持打开，直到任务恢复；第二天它还开着，但已经提醒过，日报不再为它提醒，也不关它。
    expect(r.ledger.getInboxItem(id)?.state).toBe('open')
    await r.clock.advance(local(28, 8, 30) - r.clock.now())
    await r.settle()
    expect(r.ledger.dailyReport('2026-10-27')?.attention).toBe(false)
    expect(r.ledger.dailyReport('2026-10-27')?.other.quiet_blocked).toBe(1)
    expect(r.ledger.getInboxItem('rpt.2026-10-27')).toBeNull()
    expect(r.ledger.getInboxItem(id)?.state).toBe('open')
  })

  test('升级当天：旧版已生成今天的 dig.<今天> 摘要条目，新版仍算出日报，rpt.<日报日期> 不与它重号，旧条目被取代、不重推', async () => {
    const r = await rig(local(26, 7))
    createItem(r.ledger, 'pol.1', 'digest', { source: 'policy' })
    // 旧版在 26 日 08:30 生成的每日摘要条目（来源"每日摘要"，编号按生成日）。
    must(
      r.ledger.append(
        {
          type: 'inbox.item_created',
          payload: {
            item_id: 'dig.2026-10-26',
            level: 'digest',
            source: 'digest',
            source_ref: '2026-10-26',
            title: '每日摘要 2026-10-26',
            body: '旧版摘要',
          },
        },
        { actor: 'hub' },
      ),
    )
    // 旧版当时已经推送过它。
    must(
      r.ledger.append(
        {
          type: 'inbox.pushed',
          payload: {
            channel: 'memory',
            ref: 'old-1',
            op: 'send',
            kind: 'item',
            item_ids: ['dig.2026-10-26'],
          },
        },
        { actor: 'hub' },
      ),
    )
    await r.settle()
    await r.inbox.stop()
    r.scheduler.stop()
    // 新版 26 日 10:00 启动：补算 25 日的日报。
    r.clock.time = local(26, 10)
    const { createScheduler, startInbox } = await import('../src/index.ts')
    const scheduler = await createScheduler({ ledger: r.ledger, clock: r.clock, home: r.home })
    const channel = new MemoryChannel()
    const inbox = await startInbox({
      ledger: r.ledger,
      home: r.home,
      clock: r.clock,
      watch: false,
      scheduler,
      channels: [specOf(channel)],
    })
    cleanups.unshift(async () => {
      await inbox.stop()
      scheduler.stop()
    })
    await r.clock.advance(0)
    await inbox.pusher.tick()
    expect(r.ledger.dailyReport('2026-10-25')?.attention_reasons).toEqual(['digest_items'])
    expect(r.ledger.getInboxItem('rpt.2026-10-25')?.state).toBe('open')
    expect(r.ledger.getInboxItem('dig.2026-10-26')?.closed?.reason).toBe('superseded')
    expect(r.ledger.getInboxItem('pol.1')?.closed?.reason).toBe('digested')
    expect(channel.sentIds()).toEqual([['rpt.2026-10-25']])
  })

  test('停机错过：摘要时间 08:30 中枢没运行、10:00 启动，补算前一天的日报；再重启不重复', async () => {
    const r = await rig(local(26, 7))
    createItem(r.ledger, 'sup.x', 'decide')
    await r.settle()
    await r.inbox.stop()
    r.scheduler.stop()
    const { createScheduler, startInbox } = await import('../src/index.ts')
    /** 中枢停到 at 才重启：用同一个账本重新起一套。 */
    const restart = async (at: number) => {
      r.clock.time = at
      const scheduler = await createScheduler({ ledger: r.ledger, clock: r.clock, home: r.home })
      const channel = new MemoryChannel()
      const inbox = await startInbox({
        ledger: r.ledger,
        home: r.home,
        clock: r.clock,
        watch: false,
        scheduler,
        channels: [specOf(channel)],
      })
      await r.clock.advance(0)
      await inbox.pusher.tick()
      return {
        channel,
        stop: async () => {
          await inbox.stop()
          scheduler.stop()
        },
      }
    }
    const first = await restart(local(26, 10))
    const reports = () => r.ledger.eventsAfter(0).filter((e) => e.type === 'report.daily')
    expect(reports().map((e) => [e.payload.date, e.payload.planned_at])).toEqual([
      ['2026-10-25', new Date(local(26, 8, 30)).toISOString()],
    ])
    // 那天没有要看一眼的事：只记日报，没有条目、没有推送。
    expect(r.ledger.getInboxItem('rpt.2026-10-25')).toBeNull()
    expect(first.channel.sentIds().filter((ids) => ids[0]?.startsWith('rpt.'))).toEqual([])
    await first.stop()
    const second = await restart(local(26, 11))
    cleanups.unshift(second.stop)
    expect(reports()).toHaveLength(1)
  })
})

describe('重试通知的推送与日报', () => {
  const retryBody = (initiator: string) =>
    `重试派工：已排队，等待下一次派工。\n发起者：${initiator}\n上次结局：failed\n理由：修复权限后重试`

  function retryItem(
    ledger: LedgerStore,
    id: string,
    initiator: 'user' | 'supervisor',
    config = must(parseInboxConfig({})),
  ) {
    must(
      ledger.append(
        {
          type: 'inbox.item_created',
          workspace: WS,
          payload: {
            item_id: id,
            source: 'task_retry',
            source_ref: id,
            reason: initiator,
            level: resolveInboxLevel(config, {
              source: 'task_retry',
              workspace: WS,
              reason: initiator,
            }),
            title: `任务重新排队 ${id}`,
            body: retryBody(initiator),
          },
        },
        { actor: 'hub' },
      ),
    )
  }

  test('user 不立即推送，日报条目包含重试全文并关闭；supervisor 立即推送且不被日报消费', async () => {
    const r = await rig(local(26, 10))
    mkdirSync(join(r.home, 'config'), { recursive: true })
    writeFileSync(join(r.home, 'config', 'inbox.yaml'), 'quiet_hours: false\n')
    await r.inbox.reloadConfig()
    retryItem(r.ledger, 'retry.user', 'user')
    retryItem(r.ledger, 'retry.supervisor', 'supervisor')
    await r.settle()
    await r.inbox.pusher.tick()
    expect(r.channel.sentIds()).toEqual([['retry.supervisor']])

    await r.clock.advance(local(27, 8, 30) - r.clock.now())
    await r.settle()
    const digest = r.ledger.getInboxItem('rpt.2026-10-26') as InboxItemView
    expect(digest.body).toContain('任务重新排队 retry.user')
    expect(digest.body).toContain(retryBody('user'))
    expect(digest.body).not.toContain('任务重新排队 retry.supervisor')
    expect(r.ledger.getInboxItem('retry.user')?.closed?.reason).toBe('digested')
    expect(r.ledger.getInboxItem('retry.supervisor')?.state).toBe('open')
    await r.inbox.pusher.fireReport()
    expect(r.ledger.getInboxItem('rpt.2026-10-26')?.body).toBe(digest.body)
    expect(r.channel.sentIds()).toEqual([['retry.supervisor'], ['rpt.2026-10-26']])
    expect(
      r.ledger
        .eventsAfter(0)
        .filter((e) => e.type === 'inbox.item_closed' && e.payload.item_id === 'retry.user'),
    ).toHaveLength(1)
  })

  test('分级覆盖可互换重试发起者的推送节奏', async () => {
    const r = await rig(local(26, 10))
    const config = must(
      parseInboxConfig({
        levels: [
          { source: 'task_retry', reason: 'user', level: 'interrupt' },
          { source: 'task_retry', reason: 'supervisor', workspace: WS, level: 'digest' },
        ],
      }),
    )
    retryItem(r.ledger, 'retry.promoted', 'user', config)
    retryItem(r.ledger, 'retry.demoted', 'supervisor', config)
    await r.settle()
    await r.inbox.pusher.tick()
    expect(r.channel.sentIds()).toEqual([['retry.promoted']])
    await r.inbox.pusher.fireReport()
    const digest = r.ledger.getInboxItem('rpt.2026-10-25') as InboxItemView
    expect(digest.body).toContain('任务重新排队 retry.demoted')
    expect(digest.body).toContain(retryBody('supervisor'))
    expect(r.ledger.getInboxItem('retry.demoted')?.closed?.reason).toBe('digested')
    expect(r.ledger.getInboxItem('retry.promoted')?.state).toBe('open')
  })
})

describe('静默时段覆盖所有推送', () => {
  test('渠道在凌晨恢复：Decide 合并消息与 Interrupt 都等到 08:00', async () => {
    const r = await rig(local(26, 17))
    r.channel.down = true
    for (const id of ['sup.n1', 'sup.n2']) createItem(r.ledger, id, 'decide')
    createItem(r.ledger, 'sup.i1', 'interrupt')
    await r.settle()
    // 18:00 到点时渠道不可用
    await r.clock.advance(local(26, 18) - r.clock.now())
    await r.settle()
    expect(r.channel.sent).toHaveLength(0)
    // 23:30 渠道恢复、凌晨 2 点仍在退避重试：静默时段内什么都不推
    await r.clock.advance(local(26, 23, 30) - r.clock.now())
    r.channel.down = false
    await r.clock.advance(local(27, 2) - r.clock.now())
    await r.settle()
    expect(r.channel.sent).toHaveLength(0)
    await r.clock.advance(local(27, 8) - r.clock.now())
    await r.settle()
    expect(r.channel.sentIds()).toEqual([['sup.i1'], ['sup.n1', 'sup.n2']])
  })

  test('静默时段内的阈值与时间点都不推送', () => {
    const c = { ...DEFAULT_INBOX_CADENCE, decide_times: ['01:00'], decide_threshold: 1 }
    const decide = {
      id: 'sup.q',
      short_id: '1',
      level: 'decide' as const,
      source: 'supervisor' as const,
      source_ref: 'q',
      reason: null,
      workspace: null,
      task_id: null,
      title: 't',
      body: '',
      actions: [],
      state: 'open' as const,
      created_at: new Date(local(26, 20)).toISOString(),
      created_by: 'hub',
      updated_at: new Date(local(26, 20)).toISOString(),
      deferred_until: null,
      pushed_at: null,
      channels: [],
      closed: null,
    }
    expect(planPushes([decide], 'a', local(27, 1, 30), c)).toEqual([])
    expect(planPushes([decide], 'a', local(27, 8), c)).toHaveLength(1)
  })
})

describe('补发日报按计划时刻', () => {
  test('跨过午夜才补：D 日 08:30 前停机、D+1 00:10 重启，补算的是 D-1 的日报并顺延到 08:00 推送；D+1 08:30 算 D 的', async () => {
    const r = await rig(local(26, 8))
    // 停机前最后一条事件在 08:29
    r.clock.time = local(26, 8, 29)
    createItem(r.ledger, 'sup.last', 'digest')
    await r.settle()
    await r.inbox.stop()
    r.scheduler.stop()

    r.clock.time = local(27, 0, 10)
    const { createScheduler, startInbox } = await import('../src/index.ts')
    const scheduler = await createScheduler({ ledger: r.ledger, clock: r.clock, home: r.home })
    const channel = new MemoryChannel()
    const inbox = await startInbox({
      ledger: r.ledger,
      home: r.home,
      clock: r.clock,
      watch: false,
      scheduler,
      channels: [specOf(channel)],
    })
    cleanups.unshift(async () => {
      await inbox.stop()
      scheduler.stop()
    })
    await r.clock.advance(0)
    await inbox.pusher.tick()
    // 计划时刻是 26 日 08:30，日报日期是它的前一天 25 日，不是重启当天的前一天 26 日。
    const digest = r.ledger.getInboxItem('rpt.2026-10-25') as InboxItemView
    expect(digest).not.toBeNull()
    expect(digest.body).toContain('raindown report show --date 2026-10-25')
    expect(r.ledger.dailyReport('2026-10-26')).toBeNull()
    expect(r.ledger.getInboxItem('rpt.2026-10-26')).toBeNull()
    expect(digest.deferred_until).toBe(new Date(local(27, 8)).toISOString())
    expect(channel.sent).toHaveLength(0)

    await r.clock.advance(local(27, 8) - r.clock.now())
    await r.settle()
    expect(channel.sentIds()).toEqual([['rpt.2026-10-25']])

    // sup.last 已经提醒过；又新出现一条只进日报的，26 日的日报才再提醒，并取代前一份。
    createItem(r.ledger, 'sup.next', 'digest')
    await r.clock.advance(local(27, 8, 30) - r.clock.now())
    await r.settle()
    expect(r.ledger.getInboxItem('rpt.2026-10-26')?.body).toContain('--date 2026-10-26')
    expect(r.ledger.getInboxItem('rpt.2026-10-25')?.closed?.reason).toBe('superseded')
    expect(channel.sentIds()).toEqual([['rpt.2026-10-25'], ['rpt.2026-10-26']])
  })
})

describe('可重建', () => {
  test('推送与同步记录在投影重建后一致', async () => {
    const r = await rig(local(26, 10))
    createItem(r.ledger, 'sup.r', 'interrupt')
    for (let i = 1; i <= 5; i++) createItem(r.ledger, `sup.b${i}`, 'decide')
    await r.settle()
    await r.inbox.pusher.tick()
    must(
      r.ledger.append(
        { type: 'inbox.item_closed', payload: { item_id: 'sup.b2', reason: 'answered' } },
        { actor: 'hub' },
      ),
    )
    await r.settle()
    await r.inbox.pusher.tick()
    expect(r.channel.updates).toHaveLength(1)
    const before = r.ledger.snapshot({ includeSoft: false })
    expect(before.channel_messages).toHaveLength(6)
    must(r.ledger.rebuild())
    const after = r.ledger.snapshot({ includeSoft: false })
    expect(after.inbox_items).toEqual(before.inbox_items)
    expect(after.channel_messages).toEqual(before.channel_messages)
    expect(r.ledger.getInboxItem('sup.b2')?.channels[0]?.synced_at).not.toBeNull()
    expect(r.ledger.channelMessageItems('memory', 'memory-2')).toEqual([
      'sup.b1',
      'sup.b2',
      'sup.b3',
      'sup.b4',
      'sup.b5',
    ])
  })
})

describe('推送记录（直接写事件）', () => {
  test('inbox.pushed 投影到 pushed_at、channels 与 channel_messages，重建后一致', async () => {
    const r = await rig(local(26, 10))
    for (const id of ['sup.a', 'sup.b']) createItem(r.ledger, id, 'decide')
    must(
      r.ledger.append(
        {
          type: 'inbox.pushed',
          payload: { channel: 'telegram', ref: '1:2', kind: 'batch', item_ids: ['sup.a', 'sup.b'] },
        },
        { actor: 'hub' },
      ),
    )
    must(
      r.ledger.append(
        { type: 'inbox.item_closed', payload: { item_id: 'sup.a', reason: 'answered' } },
        { actor: 'hub' },
      ),
    )
    expect(r.ledger.pendingChannelUpdates('telegram')).toEqual([
      { ref: '1:2', item_ids: ['sup.a'] },
    ])
    must(
      r.ledger.append(
        {
          type: 'inbox.pushed',
          payload: {
            channel: 'telegram',
            ref: '1:2',
            op: 'update',
            kind: 'batch',
            item_ids: ['sup.a'],
          },
        },
        { actor: 'hub' },
      ),
    )
    expect(r.ledger.pendingChannelUpdates('telegram')).toEqual([])
    const a = r.ledger.getInboxItem('sup.a') as InboxItemView
    expect(a.pushed_at).not.toBeNull()
    expect(a.channels).toMatchObject([{ channel: 'telegram', ref: '1:2', kind: 'batch' }])
    expect(a.channels[0]?.synced_at).not.toBeNull()
    expect(r.ledger.channelMessageItems('telegram', '1:2')).toEqual(['sup.a', 'sup.b'])
    expect(r.ledger.getInboxItemByShortId(a.short_id)?.id).toBe('sup.a')
    // 不在该消息里的条目不能记为同步
    const bad = r.ledger.append(
      {
        type: 'inbox.pushed',
        payload: { channel: 'telegram', ref: '9:9', op: 'update', item_ids: ['sup.b'] },
      },
      { actor: 'hub' },
    )
    expect(bad.ok).toBe(false)
    const before = r.ledger.snapshot({ includeSoft: false })
    must(r.ledger.rebuild())
    const after = r.ledger.snapshot({ includeSoft: false })
    expect(after.inbox_items).toEqual(before.inbox_items)
    expect(after.channel_messages).toEqual(before.channel_messages)
  })
})

test('昨天失败的任务今天重试，不会抹掉昨天的失败和日报提醒', async () => {
  const r = await rig(local(25, 15))
  const f = drafts('t-retry')
  must(r.ledger.append(f['task.created'] as EventInput, { actor: 'user' }))
  must(
    r.ledger.appendMany([f['task.started'], f['lease.granted']] as EventInput[], { actor: 'hub' }),
  )
  must(r.ledger.append(f['task.failed'] as EventInput, { actor: 'node:n1' }))
  await r.clock.advance(local(26, 7) - r.clock.now())
  must(r.ledger.append(f['task.requeued:manual'] as EventInput, { actor: 'hub' }))
  await r.clock.advance(local(26, 8, 30) - r.clock.now())
  await r.settle()
  expect(r.ledger.dailyReport('2026-10-25')?.tasks.failed).toEqual(['t-retry'])
  expect(r.ledger.getInboxItem('rpt.2026-10-25')?.state).toBe('open')
})
