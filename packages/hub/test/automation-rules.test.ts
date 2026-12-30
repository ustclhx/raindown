import { afterEach, describe, expect, test } from 'bun:test'
import { loadPrincipal, localDate, snapshotOf, subjectKey } from '@raindown/core'
import { JUDGE_FAILED_NOTE } from '../src/automation/index.ts'
import { createDeliveryService } from '../src/delivery/service.ts'
import { createTaskService } from '../src/ledger/tasks.ts'
import {
  type AutoEnv,
  autoEnv,
  blockedItemId,
  failOnce,
  MIN,
  ROLE,
  T0,
  triageRule,
  WS,
} from './automation-fixtures.ts'
import { readPages, specPage, staleNote } from './brain-pages.ts'
import { must, platformAnswerOf, testApprovalUrl } from './ledger-helpers.ts'
import { cleanRoots, writePrincipal } from './roles-fixtures.ts'

/**
 * 自动化规则的求值（add-observations-and-triage 第 4 节；automation-rules、inbox、delivery-tasks）：
 * 真实账本与采样文件、假时钟，直接调用收数据口与探测共用的判定入口。
 */

const roots: string[] = []
const envs: AutoEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.shutdown()
  cleanRoots(roots)
})
const setup = async (o: Parameters<typeof autoEnv>[1] = {}) => {
  const e = await autoEnv(roots, o)
  envs.push(e)
  return e
}
const fail = (subject?: string) => ({ ...(subject ? { subject } : {}), status: 'fail' as const })
const good = (subject?: string) => ({ ...(subject ? { subject } : {}), status: 'ok' as const })
const step = (e: AutoEnv, ms = 5 * MIN) => {
  e.clock.t += ms
}
const nextDay = (e: AutoEnv) => {
  const d = new Date(e.clock.t)
  e.clock.t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 5).getTime()
}

describe('越线与恢复', () => {
  test('凭据暂停期间的恢复仍分隔两次故障', async () => {
    let active = true
    const e = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })],
      credential: () => active,
    })
    await e.put([fail()])
    e.close(e.tasks()[0] as string)
    active = false
    step(e)
    await e.put([good()])
    active = true
    step(e)
    await e.put([fail()])
    expect(e.flips()).toEqual(['opened', 'recovered', 'opened'])
  })

  test('时钟回拨后仍按收到时间取最近的样本', async () => {
    const e = await setup({ rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })] })
    await e.put([good()])
    e.clock.t -= 1000
    await e.put([fail()])
    expect(e.tasks()).toHaveLength(0)
    step(e)
    await e.put([fail()])
    expect(e.tasks()).toHaveLength(1)
  })

  test('跨过一整页没有状态的样本，遇到未知状态才截断', async () => {
    const e = await setup({ rules: [triageRule({ if: { check: 'consecutive_failures', n: 2 } })] })
    await e.put([fail('a'), fail('b'), { subject: 'b', status: 'unknown' }])
    for (let i = 0; i < 10; i++)
      await e.put(Array.from({ length: 40 }, (_, j) => ({ subject: j % 2 ? 'a' : 'b', value: 1 })))
    await e.put([fail('a'), fail('b')])
    expect(e.flips()).toEqual(['opened'])
    await e.put([fail('b')])
    expect(e.flips()).toEqual(['opened', 'attached'])
  })

  test('重复 100 次只有 1 张，跨一次重启：只在第 3 次越线一次，没有恢复，数据里有 100 条', async () => {
    const e = await setup({ source: { expect_every_minutes: 5 } })
    let crossedAt = 0
    for (let i = 1; i <= 100; i++) {
      step(e)
      const r = await e.put([fail()])
      expect(r.judged).toBe(true)
      if (crossedAt === 0 && e.flips().length > 0) crossedAt = i
      if (i === 50) {
        // 停机 10 分钟再启动（少于 2.5 倍间隔，不算中断）。
        e.clock.t += 10 * MIN
        await e.restart()
      }
    }
    expect(crossedAt).toBe(3)
    expect(e.flips()).toEqual(['opened'])
    expect(e.tasks().length).toBe(1)
    expect(e.fired()).toEqual([])
    const src = { id: 'site', workspace: WS, origin: 'internal' as const }
    expect(e.obs.read(src).length).toBe(100)
    const crossed = e.events().find((x) => x.type === 'observation.crossed')
    expect(crossed?.payload.samples.total).toBe(3)
  })

  test('恢复：前两次成功不写事件，第 3 次写一条恢复并给任务加观察，任务不关闭', async () => {
    const e = await setup()
    for (let i = 0; i < 3; i++) {
      step(e)
      await e.put([fail()])
    }
    const [task] = e.tasks()
    const seq = e.ledger.seq()
    step(e)
    await e.put([good()])
    step(e)
    await e.put([good()])
    expect(e.ledger.seq()).toBe(seq)
    step(e)
    await e.put([good()])
    expect(e.flips()).toEqual(['opened', 'recovered'])
    const after = e.events().filter((x) => x.seq > seq)
    expect(after.map((x) => x.type)).toEqual(['observation.recovered', 'task.observed'])
    expect(after[0]?.payload.task).toBe(task)
    expect(after[1]?.payload).toMatchObject({ task, kind: 'recovered', ref_seq: after[0]?.seq })
    expect(e.ledger.getTask(task as string)?.status).toBe('queued')
  })

  test('一批里先坏后好：整批只按最后的状态判，不写观察；正向对照：分两批写一次越线一次恢复', async () => {
    const e = await setup()
    step(e)
    await e.put([fail(), fail(), fail(), good(), good(), good()])
    expect(e.flips()).toEqual([])
    const c = await setup()
    step(c)
    await c.put([fail(), fail(), fail()])
    step(c)
    await c.put([good(), good(), good()])
    expect(c.flips()).toEqual(['opened', 'recovered'])
  })

  test('迟到的旧失败：观测时间早于上次翻转的不参与；正向对照：之后观测到的让状态越线', async () => {
    const e = await setup({ rules: [triageRule({ per_day: 5 })] })
    step(e)
    await e.put([fail(), fail(), fail()])
    step(e)
    await e.put([good(), good(), good()])
    const recoveredAt = e.clock.t
    expect(e.flips()).toEqual(['opened', 'recovered'])
    step(e)
    const late = { status: 'fail' as const, observed_at: recoveredAt - 10 * MIN }
    await e.put([late, late, late])
    expect(e.flips()).toEqual(['opened', 'recovered'])
    const src = { id: 'site', workspace: WS, origin: 'internal' as const }
    expect(e.obs.read(src).length).toBe(9)
    step(e)
    const fresh = { status: 'fail' as const, observed_at: e.clock.t - MIN }
    await e.put([fresh, fresh, fresh])
    expect(e.flips()).toEqual(['opened', 'recovered', 'attached'])
  })

  test('同时到达：两批都写进采样后才各自判定，也只越线一次、一张任务', async () => {
    const e = await setup({ rules: [triageRule({ if: { check: 'consecutive_failures', n: 2 } })] })
    step(e)
    const first = await e.write([fail()])
    const second = await e.write([fail()])
    expect(first().judged).toBe(true)
    expect(second().judged).toBe(true)
    expect(e.flips()).toEqual(['opened'])
    expect(e.tasks().length).toBe(1)
  })

  test('同一毫秒两批按行号推进：n=1 先失败后成功，越线、恢复各一次', async () => {
    const e = await setup({ rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })] })
    step(e)
    await e.put([fail()])
    await e.put([good()])
    expect(e.flips()).toEqual(['opened', 'recovered'])
  })

  test('改条件后：新条件从正常开始并合用之前的失败；改回旧条件沿用原来的越线状态', async () => {
    const e = await setup({ rules: [triageRule({ per_day: 5 })] })
    for (let i = 0; i < 3; i++) {
      step(e)
      await e.put([fail()])
    }
    expect(e.flips()).toEqual(['opened'])
    e.setRules([triageRule({ per_day: 5, if: { check: 'consecutive_failures', n: 2 } })])
    step(e)
    await e.put([fail()])
    const crossed = e.events().filter((x) => x.type === 'observation.crossed')
    expect(crossed.length).toBe(2)
    expect(crossed[1]?.payload.key.cond === crossed[0]?.payload.key.cond).toBe(false)
    expect(crossed[1]?.payload.samples.total).toBe(2)
    // 改回 n=3：旧条件还是越线，不重复越线。
    e.setRules([triageRule({ per_day: 5 })])
    step(e)
    await e.put([fail()])
    expect(e.events().filter((x) => x.type === 'observation.crossed').length).toBe(2)
  })

  test('写账本失败：返回"判定没有完成"，数据已收下；该对象下一次有采样时照常判定，别的对象不被扫', async () => {
    const e = await setup({ rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })] })
    e.wrap(failOnce)
    step(e)
    const r = await e.put([fail('a'), fail('b')])
    expect(r).toEqual({ judged: false, note: JUDGE_FAILED_NOTE })
    expect(e.flips()).toEqual([])
    step(e)
    expect((await e.put([fail('a')])).judged).toBe(true)
    const crossed = e.events().filter((x) => x.type === 'observation.crossed')
    expect(crossed.map((x) => x.payload.key.subject_key)).toEqual([subjectKey('a')])
  })

  test('判定出了意外（读窗口时抛错）也按"判定没有完成"返回，不让收数据失败', async () => {
    const e = await setup({ rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })] })
    e.wrap(() => ({
      monitorState: () => {
        throw new Error('读状态失败')
      },
    }))
    step(e)
    expect(await e.put([fail()])).toEqual({ judged: false, note: JUDGE_FAILED_NOTE })
  })
})

describe('同类同时只开一张', () => {
  const n1 = [triageRule({ if: { check: 'consecutive_failures', n: 1 }, per_day: 5 })]

  test('恢复后又坏了：任务还开着时加"又出现了"的观察；任务结束后再越线才开新的', async () => {
    const e = await setup({ rules: n1 })
    step(e)
    await e.put([fail()])
    const [t] = e.tasks()
    step(e)
    await e.put([good()])
    step(e)
    await e.put([fail()])
    expect(e.flips()).toEqual(['opened', 'recovered', 'attached'])
    const observed = e.events().filter((x) => x.type === 'task.observed')
    expect(observed.map((x) => [x.payload.task, x.payload.kind])).toEqual([
      [t, 'recovered'],
      [t, 'crossed'],
    ])
    e.close(t as string)
    step(e)
    await e.put([good()])
    step(e)
    await e.put([fail()])
    expect(e.flips()).toEqual(['opened', 'recovered', 'attached', 'recovered', 'opened'])
    expect(e.tasks().length).toBe(2)
    // 任务结束后的恢复不带任务、不加观察。
    const lastRecovered = e
      .events()
      .filter((x) => x.type === 'observation.recovered')
      .at(-1)
    expect(lastRecovered?.payload.task).toBeUndefined()
  })

  test('一条规则管几个对象：a 越线开了任务，随后 b 越线加到同一张任务上', async () => {
    const e = await setup({ rules: n1 })
    step(e)
    await e.put([fail('a')])
    step(e)
    await e.put([fail('b')])
    expect(e.flips()).toEqual(['opened', 'attached'])
    expect(e.tasks().length).toBe(1)
  })

  test('同一批 a、b 都越线：按首次出现的顺序，第一个开单、第二个附加；只开一张', async () => {
    const e = await setup({ rules: n1 })
    step(e)
    await e.put([fail('b'), fail('a')])
    const crossed = e.events().filter((x) => x.type === 'observation.crossed')
    expect(crossed.map((x) => [x.payload.key.subject_key, x.payload.outcome])).toEqual([
      [subjectKey('b'), 'opened'],
      [subjectKey('a'), 'attached'],
    ])
    expect(e.tasks().length).toBe(1)
  })

  test('改坏夹具：账本查不到分组里的任务（只剩本批内的分组占用）时同批仍只开一张', async () => {
    // 这一例只靠本批内存里的分组占用挡住第二张：去掉"每判一个就更新本批分组占用"，这里就会开两张。
    const e = await setup({ rules: n1 })
    e.wrap(() => ({ openAutomationTask: () => null }))
    step(e)
    await e.put([fail('a'), fail('b')])
    expect(e.tasks().length).toBe(1)
    expect(e.flips()).toEqual(['opened', 'attached'])
  })

  test('重试撞上同一故障：T1 失败后复发开了 T2，重试 T1 返回 409 group_busy 写出 T2，账本不变', async () => {
    const e = await setup({ rules: n1 })
    step(e)
    await e.put([fail()])
    const [t1] = e.tasks() as [string]
    const claim = e.ledger.appendMany(
      [
        {
          task_id: t1,
          workspace: WS,
          type: 'task.claimed',
          payload: {
            claim_id: 'c-0000000000000001',
            claimant: 'user',
            credential: { kind: 'user' },
            due_at: null,
          },
        },
        { task_id: t1, workspace: WS, type: 'task.failed', payload: { message: '做不下去了' } },
      ],
      { actor: 'user' },
    )
    expect(claim.ok).toBe(true)
    step(e)
    await e.put([good()])
    step(e)
    await e.put([fail()])
    const t2 = e.tasks()[1] as string
    expect(typeof t2).toBe('string')
    const tasks = createTaskService({ ledger: e.ledger, home: e.home })
    const seq = e.ledger.seq()
    const r = await tasks.retryTask(t1, { actor: 'user', caller: { kind: 'user' } })
    expect(r.ok ? null : [r.error.code, r.error.message.includes(t2)]).toEqual(['group_busy', true])
    expect(e.ledger.seq()).toBe(seq)
    expect(e.ledger.getTask(t1)?.status).toBe('failed')
    // 正向对照：T2 结束后重试 T1 成功。
    e.close(t2)
    const again = await tasks.retryTask(t1, { actor: 'user', caller: { kind: 'user' } })
    expect(again.ok).toBe(true)
  })
})

describe('退回自动完成的分诊任务撞上同一故障', () => {
  test('T1 自动完成后复发开了 T2：退回 T1 返回 group_busy 指向 T2，T1 仍是自动完成；T2 结束后能退回', async () => {
    const e = await setup({
      rules: [
        triageRule({
          if: { check: 'consecutive_failures', n: 1 },
          per_day: 5,
          // 分诊约定自带人工确认，不会自动完成；换成一页只查必填项的做法。
          // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
          then: { open: 'triage', goal: '看一下 {source}', playbook: 'plain' },
        }),
      ],
    })
    specPage(
      { home: e.home, workspace: WS },
      'plain',
      'fields:\n  - { name: output, label: 产出, type: text }\nchecks:\n  - { checker: required_fields, params: { fields: [output] } }\n',
    )
    const delivery = createDeliveryService({
      approvalUrl: testApprovalUrl,
      entry: null,
      ledger: e.ledger,
      home: e.home,
      workspaceExists: () => true,
      now: () => e.clock.t,
    })
    const caller = { caller: { kind: 'user' as const } }
    step(e)
    await e.put([fail()])
    const [t1] = e.tasks() as [string]
    const claim = must(delivery.claimTask(t1, {}, caller)).claim
    must(
      await delivery.report(
        t1,
        {
          claim_id: claim.claim_id,
          status: 'ready',
          summary: '查清了',
          fields: { output: '见记录' },
        },
        caller,
      ),
    )
    expect(e.ledger.getTask(t1)?.status).toBe('done')
    const submission_id = e.ledger.taskSubmissions(t1)[0]?.submission_id as string
    step(e)
    await e.put([good()])
    step(e)
    await e.put([fail()])
    const t2 = e.tasks()[1] as string
    expect(typeof t2).toBe('string')
    const seq = e.ledger.seq()
    const back = () => delivery.returnTask(t1, { submission_id, reason: '没查对' }, caller)
    const r = await back()
    expect(r.ok ? null : [r.error.code, r.error.details]).toEqual(['group_busy', { task: t2 }])
    expect(e.ledger.seq()).toBe(seq)
    expect(e.ledger.taskSubmissions(t1)[0]?.state).toBe('auto_accepted')
    e.close(t2)
    expect(must(await back()).task.status).toBe('queued')
  })

  test('T1 在平台上签收后复发开了 T2：撤回 T1 同样返回 group_busy，T2 结束后能撤回', async () => {
    const e = await setup({
      rules: [
        triageRule({
          if: { check: 'consecutive_failures', n: 1 },
          per_day: 5,
          // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
          then: { open: 'triage', goal: '看一下 {source}', playbook: 'signed' },
        }),
      ],
    })
    specPage(
      { home: e.home, workspace: WS },
      'signed',
      'title: 要签收\nfields:\n  - { name: output, label: 产出, type: text }\nchecks:\n  - { checker: human_confirm }\n',
    )
    const delivery = createDeliveryService({
      approvalUrl: testApprovalUrl,
      entry: null,
      ledger: e.ledger,
      home: e.home,
      workspaceExists: () => true,
      now: () => e.clock.t,
    })
    const role = {
      caller: {
        kind: 'role' as const,
        principal: must(await loadPrincipal(e.home, ROLE)),
        credential: { id: `tok_${'0'.repeat(12)}`, kind: 'automated' as const, delegate: false },
      },
    }
    step(e)
    await e.put([fail()])
    const [t1] = e.tasks() as [string]
    const { claim } = must(delivery.claimTask(t1, {}, role))
    readPages(e.ledger, t1, e.clock.t)
    must(
      await delivery.report(
        t1,
        {
          claim_id: claim.claim_id,
          status: 'ready',
          summary: '查清了',
          fields: { output: '见记录' },
        },
        role,
      ),
    )
    const [question] = delivery.signOffQuestions()
    if (!question) throw new Error('没有待签收的题')
    const at = (ms: number) => new Date(Date.parse(question.submitted_at) + ms).toISOString()
    const proof = platformAnswerOf(e.ledger, t1, { asked_at: at(1), answered_at: at(2) })
    // 账本按真实时间核对先后：答复不能在以后。
    await Bun.sleep(5)
    expect(must(delivery.applyPlatformSignOff(question, { kind: 'accept' }, proof))).toBe('applied')
    step(e)
    await e.put([good()])
    step(e)
    await e.put([fail()])
    const t2 = e.tasks()[1] as string
    const seq = e.ledger.seq()
    const back = () =>
      delivery.returnTask(
        t1,
        { submission_id: question.submission_id, reason: '点错了' },
        { caller: { kind: 'user' } },
      )
    const r = await back()
    expect(r.ok ? null : [r.error.code, r.error.details]).toEqual(['group_busy', { task: t2 }])
    expect(e.ledger.seq()).toBe(seq)
    e.close(t2)
    expect(must(await back()).task.status).toBe('queued')
  })
})

describe('上限与配置不当', () => {
  test('抖动的数据源：每天 3 张，第 4 次只记一条 limit_reached、不写越线，第 5 次什么也不写；收件箱 1 条；第二天照常', async () => {
    const e = await setup({ rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })] })
    for (let round = 1; round <= 5; round++) {
      step(e)
      await e.put([fail()])
      step(e)
      await e.put([good()])
      const open = e.tasks().at(-1)
      if (round <= 3 && open) e.close(open)
    }
    expect(e.tasks().length).toBe(3)
    expect(e.fired()).toEqual(['limit_reached'])
    expect(e.flips()).toEqual(['opened', 'recovered', 'opened', 'recovered', 'opened', 'recovered'])
    // 状态仍是正常（第 4、5 次没写越线）。
    const key = e.events().find((x) => x.type === 'observation.crossed')?.payload.key
    expect(e.ledger.monitorState(key)?.state).toBe('normal')
    const items = e.events().filter((x) => x.type === 'inbox.item_created')
    expect(items.map((x) => x.payload.item_id)).toEqual([blockedItemId(e.clock.t)])
    const item = items[0]?.payload
    expect([item.level, item.source]).toEqual(['decide', 'automation'])
    expect(item.title.includes('到上限')).toBe(true)
    expect(item.body).toContain('替换整组规则')
    expect(item.body).toContain('per_day')
    expect(item.body).toContain(`raindown role edit ${ROLE} --automation-file`)
    expect(item.body.endsWith(`角色页：/ui/roles/${ROLE}#automation`)).toBe(true)
    expect(
      item.body.includes('site-down') && item.body.includes('3 张') && item.body.includes('明天'),
    ).toBe(true)
    // 第二天下一批失败照常越线开任务。
    nextDay(e)
    await e.put([fail()])
    expect(e.tasks().length).toBe(4)
  })

  test('另一个角色把能力写成了对象，不影响有效角色的判定', async () => {
    const e = await setup()
    writePrincipal(e.home, 'broken', { can: [{ toString: '写错了' }] })
    expect((await e.put([fail(), fail(), fail()])).judged).toBe(true)
    expect(e.tasks()).toHaveLength(1)
  })

  test('先缺凭据后到上限，更新条目仍保留原来的具体原因', async () => {
    let active = false
    const e = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 }, per_day: 1 })],
      credential: () => active,
    })
    await e.put([fail()])
    active = true
    await e.put([fail()])
    e.close(e.tasks()[0] as string)
    await e.put([good()])
    await e.put([fail()])
    expect(e.fired()).toEqual(['misconfigured', 'limit_reached'])
    expect(e.events().find((x) => x.type === 'inbox.item_updated')?.payload.body).toContain('凭据')
  })

  test('同一天两种受阻原因：上午到上限，下午手改成配置不当，同一个条目被更新为两种原因；忽略之后再受阻只记原因', async () => {
    const e = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 }, per_day: 1 })],
    })
    step(e)
    await e.put([fail()])
    e.close(e.tasks()[0] as string)
    step(e)
    await e.put([good()])
    step(e)
    await e.put([fail()])
    expect(e.fired()).toEqual(['limit_reached'])
    // 下午：数据源被手改成外部的，规则主人不能读外部内容。
    e.setSource({ origin: 'external' })
    step(e, 4 * 60 * MIN)
    await e.put([fail()])
    expect(e.fired()).toEqual(['limit_reached', 'misconfigured'])
    const inbox = e.events().filter((x) => x.type.startsWith('inbox.'))
    expect(inbox.map((x) => x.type)).toEqual(['inbox.item_created', 'inbox.item_updated'])
    const body: string = inbox[1]?.payload.body
    expect(body.includes('上限') && body.includes('配置有问题')).toBe(true)
    // 忽略这个条目之后再受阻（另一种原因）：只记原因事件，条目不动，判定照常写进账本。
    const dismissed = e.ledger.appendMany(
      [
        {
          type: 'inbox.item_closed',
          workspace: WS,
          payload: { item_id: blockedItemId(e.clock.t), reason: 'dismissed' },
        },
      ],
      { actor: 'user' },
    )
    expect(dismissed.ok).toBe(true)
    e.setSource({ origin: 'internal' })
    e.setRules([triageRule({ if: { check: 'consecutive_failures', n: 1 }, per_day: 2 })])
    const seq = e.ledger.seq()
    // 前面已有两次翻转。换一个对象再翻转 48 次，用满余额，下一次才真正遇到第三种原因。
    for (let i = 0; i < 49; i++) {
      step(e, 1000)
      await e.put([i % 2 === 0 ? fail('b') : good('b')])
    }
    expect(e.fired()).toEqual(['limit_reached', 'misconfigured', 'observation_limit'])
    expect(e.events().filter((x) => x.seq > seq && x.type.startsWith('inbox.'))).toEqual([])
    // 次日零点：关掉前一天仍开着的条目，已关的不再关。
    nextDay(e)
    expect(e.auto.closeDayOver()).toBe(0)
  })

  test('手改出配置不当的规则：不开任务、不写越线，状态仍是正常；当天一条 misconfigured 与一个收件箱条目；修好后照常开任务', async () => {
    const e = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })],
      source: { origin: 'external' },
    })
    step(e)
    await e.put([fail()])
    step(e)
    await e.put([fail()])
    expect(e.flips()).toEqual([])
    expect(e.tasks()).toEqual([])
    const fired = e.events().filter((x) => x.type === 'automation.fired')
    expect(fired.map((x) => [x.payload.outcome, x.payload.detail_code])).toEqual([
      ['misconfigured', 'external_reader_required'],
    ])
    const item = e.events().find((x) => x.type === 'inbox.item_created')?.payload
    expect(item.title).toMatch(/的自动化规则 site-down：配置有问题$/)
    expect(item.body.endsWith(`\n\n角色页：/ui/roles/${ROLE}#automation`)).toBe(true)
    expect(item.body.includes('raindown doctor')).toBe(true)
    const src = await import('@raindown/core').then((c) => c.loadSource(e.home, 'site'))
    if (!src.ok) throw new Error('数据源')
    // 修好：数据源改回内部的，下一批照常开任务。
    e.setSource({ origin: 'internal' })
    step(e)
    await e.put([fail()])
    expect(e.flips()).toEqual(['opened'])
    expect(snapshotOf(src.data).origin).toBe('external')
  })

  test('没有有效凭据、读外部内容与首次签发不一致：都只记"配置有问题"，状态不变', async () => {
    const noCred = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })],
      credential: () => false,
    })
    step(noCred)
    await noCred.put([fail()])
    const a = noCred.events().filter((x) => x.type === 'automation.fired')
    expect(a.map((x) => x.payload.detail_code)).toEqual(['no_credential'])
    expect(noCred.flips()).toEqual([])

    const mismatch = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })],
      principal: { reads_external: true },
      evidence: { kind: 'automated', reads_external: false },
    })
    step(mismatch)
    await mismatch.put([fail()])
    const b = mismatch.events().filter((x) => x.type === 'automation.fired')
    expect(b.map((x) => x.payload.detail_code)).toEqual(['reads_external_mismatch'])

    // 正向对照：还没签发过（证据为空）不算不一致。
    const fresh = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })],
      principal: { reads_external: true },
      evidence: null,
    })
    step(fresh)
    await fresh.put([fail()])
    expect(fresh.flips()).toEqual(['opened'])
  })

  test('来回抖：n=1 每分钟交替一整段，当天恰好 50 次翻转与 1 条上限；第二天满足条件时才写', async () => {
    const e = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 }, per_day: 20 })],
    })
    for (let i = 0; i < 120; i++) {
      step(e, MIN)
      await e.put([i % 2 === 0 ? fail() : good()])
    }
    expect(e.flips().length).toBe(50)
    expect(e.fired()).toEqual(['observation_limit'])
    const item = e.events().find((x) => x.type === 'inbox.item_created')?.payload
    expect(item.body.includes('来回变化太频繁')).toBe(true)
    // 第 50 次是恢复：状态正常。第二天成功不写，失败才写越线。
    nextDay(e)
    await e.put([good()])
    expect(e.flips().length).toBe(50)
    step(e, MIN)
    await e.put([fail()])
    expect(e.flips().length).toBe(51)
  })

  test('第 49 次之后同一批两个对象：只有第一个能翻转，第二个记上限', async () => {
    const e = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 }, per_day: 20 })],
    })
    for (let i = 0; i < 49; i++) {
      step(e, MIN)
      await e.put([i % 2 === 0 ? fail('a') : good('a')])
    }
    expect(e.flips().length).toBe(49)
    step(e, MIN)
    await e.put([fail('b'), fail('c')])
    const crossed = e.events().filter((x) => x.type === 'observation.crossed')
    expect(crossed.at(-1)?.payload.key.subject_key).toBe(subjectKey('b'))
    expect(e.flips().length).toBe(50)
    expect(e.fired()).toEqual(['observation_limit'])
  })
})

describe('一跳', () => {
  test('角色写的采样不判定、不写账本', async () => {
    const e = await setup({ rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })] })
    step(e)
    const seq = e.ledger.seq()
    expect((await e.put([fail()], 'role')).judged).toBe(false)
    expect(e.ledger.seq()).toBe(seq)
  })
})

describe('定时规则', () => {
  const morning = {
    id: 'morning',
    when: { on: 'schedule', daily_at: '09:00', workspace: WS },
    if: { check: 'knowledge_signals' },
    // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
    then: { open: 'task', goal: '整理昨天的情况' },
  }

  test('改了时间，旧的回调即使先于调度器刷新也不开任务', async () => {
    const e = await setup({ rules: [morning] })
    const fire = e.auto.rules.read().find((r) => r.id === `auto:${ROLE}:morning`)
    if (!fire) throw new Error('没有登记')
    staleNote(e.home, 'old', WS)
    e.setRules([{ ...morning, when: { ...morning.when, daily_at: '11:00' } }])
    await fire.onFire(new Date(T0), false)
    expect(e.tasks()).toHaveLength(0)
  })

  test('每天早上的汇总任务：前一张没结束时到点不开、不写账本；结束后下一次到点开新的；停机错过的不补', async () => {
    const e = await setup({ rules: [morning] })
    const rules = e.auto.rules.read()
    expect(rules.map((r) => [r.id, r.cron])).toEqual([
      ['auto:day-over', '0 0 * * *'],
      [`auto:${ROLE}:morning`, '0 9 * * *'],
    ])
    const fire = rules.find((r) => r.id === `auto:${ROLE}:morning`)
    if (!fire) throw new Error('没有登记')
    staleNote(e.home, 'old', WS)
    const planned = new Date(T0)
    await fire.onFire(planned, false)
    expect(e.tasks().length).toBe(1)
    const opened = e.events().filter((x) => x.type === 'automation.fired')
    expect(opened.map((x) => [x.payload.trigger, x.payload.outcome, x.payload.target])).toEqual([
      ['schedule', 'opened', { workspace: WS }],
    ])
    const created = e.events().find((x) => x.type === 'task.created')?.payload
    expect([created.readonly, created.automation.open, created.contract.goal]).toEqual([
      true,
      'task',
      '整理昨天的情况',
    ])
    // 第二天到点：前一张还没结束，不写账本。
    staleNote(e.home, 'older', WS)
    const seq = e.ledger.seq()
    nextDay(e)
    await fire.onFire(new Date(e.clock.t), false)
    expect(e.ledger.seq()).toBe(seq)
    // 停机错过的不补。
    e.close(e.tasks()[0] as string)
    const afterClose = e.ledger.seq()
    await fire.onFire(new Date(e.clock.t), true)
    expect(e.ledger.seq()).toBe(afterClose)
    // 下一次到点开新的。
    nextDay(e)
    await fire.onFire(new Date(e.clock.t), false)
    expect(e.tasks().length).toBe(2)
  })

  test('定时规则到点现读规则：只改了目标，开出的任务用新目标；规则删了就不开', async () => {
    const e = await setup({ rules: [morning] })
    const fire = e.auto.rules.read().find((r) => r.id === `auto:${ROLE}:morning`)
    staleNote(e.home, 'old', WS)
    // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
    e.setRules([{ ...morning, then: { open: 'task', goal: '整理新的情况' } }])
    await fire?.onFire(new Date(T0), false)
    expect(e.events().find((x) => x.type === 'task.created')?.payload.contract.goal).toBe(
      '整理新的情况',
    )
    e.close(e.tasks()[0] as string)
    staleNote(e.home, 'older', WS)
    e.setRules([])
    const seq = e.ledger.seq()
    await fire?.onFire(new Date(T0 + MIN), false)
    expect(e.ledger.seq()).toBe(seq)
  })

  test('受阻条目第二天零点关闭（原因 day_over），当天的不关', async () => {
    const e = await setup({
      rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })],
      credential: () => false,
    })
    step(e)
    await e.put([fail()])
    expect(e.auto.closeDayOver()).toBe(0)
    nextDay(e)
    expect(e.auto.closeDayOver()).toBe(1)
    const closed = e.events().filter((x) => x.type === 'inbox.item_closed')
    expect(closed.map((x) => [x.payload.item_id, x.payload.reason])).toEqual([
      [blockedItemId(T0), 'day_over'],
    ])
    expect(e.auto.closeDayOver()).toBe(0)
    expect(localDate(new Date(e.clock.t)) > localDate(new Date(T0))).toBe(true)
  })
})

test('已经达到规则允许的最高额度，不再建议调高', async () => {
  const e = await setup({
    rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 }, per_day: 20 })],
  })
  for (let n = 0; n <= 20; n++) {
    step(e)
    await e.put([fail()])
    if (n < 20) {
      e.close(e.tasks()[n] as string)
      step(e)
      await e.put([good()])
    }
  }
  const item = e.events().find((x) => x.type === 'inbox.item_created')?.payload
  expect(item.body).toContain('不能再调高')
  expect(item.body).not.toContain('--automation-file')
})
