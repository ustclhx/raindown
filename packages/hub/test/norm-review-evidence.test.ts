import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { taskShowOp } from '@raindown/core'
import type { EventInput } from '../src/index.ts'
import { readPages, specPage } from './brain-pages.ts'
import { type Env, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { DOER, EDITOR, normBench } from './norm-review-fixtures.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'

/** 中枢取证和规范复核都有的（add-playbook-pages P7）：哪一样先过都行，都过了恰好完成一次。 */

setDefaultTimeout(60_000)
const envs: Env[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
})
const MET = ['做到了', '写得清楚'] as const
const UNMET = ['没做到', '没写数字从哪来'] as const

/** 交了一份，取证挂在半路，复核开着。 */
async function sent() {
  let code = 200
  const t = await startTarget((_q, res) => {
    res.statusCode = code
    res.end('ok')
  })
  targets.push(t)
  const b = await normBench(envs, { tidy: 'editor' }, { probe: { timeoutMs: 20_000 } })
  const config = join(b.e.home, 'config')
  mkdirSync(join(config, 'sources'), { recursive: true })
  writeFileSync(
    join(config, 'sources', 'site.yaml'),
    `name: 站点\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${t.url()}\n  every_minutes: 5\n`,
  )
  specPage(
    { home: b.e.home, workspace: WS },
    'probed',
    `title: 测试约定
fields:
  - { name: output, label: 产出, type: text }
checks:
  - { checker: required_fields, params: { fields: [output] } }
  - { checker: hub_probe, params: { source: site } }
`,
  )
  t.hold()
  const { task, receipt } = await b.sent({ playbook: 'probed' })
  await t.waitRequests(1)
  return {
    ...b,
    task,
    receipt,
    review: b.open(task).editor as string,
    async probed(status = 200) {
      code = status
      t.release()
      await b.e.evidence?.idle()
    },
    /** 中枢重启的账本痕迹：在途的取证随之作废。 */
    restarted: () =>
      must(
        b.e.store.append(
          { type: 'hub.started', payload: { version: '0', pid: 1, port: 1, runtime: 'bun' } },
          { actor: 'hub' },
        ),
      ),
    done: () => b.e.types(task).filter((x) => x === 'task.auto_accepted').length,
  }
}

describe('都通过的恰好完成一次', () => {
  test('取证先过：还在等复核；复核过了同批完成，写明第几次取证', async () => {
    const b = await sent()
    expect(await b.stage(b.task)).toBe('working')
    await b.probed()
    expect([b.status(b.task), await b.stage(b.task)]).toEqual(['verifying', 'working'])
    b.must(await b.judge(EDITOR, b.review, [MET]))
    expect([b.status(b.task), b.done()]).toEqual(['done', 1])
    expect(b.e.events(b.task).at(-1)?.payload).toEqual({
      submission_id: b.receipt.submission_id,
      evidence_attempt: 1,
    })
  })

  test('复核先过：等取证，仍算工作中；取证过了完成', async () => {
    const b = await sent()
    b.must(await b.judge(EDITOR, b.review, [MET]))
    expect([b.status(b.task), await b.stage(b.task)]).toEqual(['verifying', 'working'])
    await b.probed()
    expect([b.status(b.task), b.done()]).toEqual(['done', 1])
  })
})

describe('重启', () => {
  test('取证中重启：复核没完先等复核，都做到了也按"没测成"等使用者；再查一次通过后完成一次', async () => {
    const b = await sent()
    b.restarted()
    expect(await b.stage(b.task)).toBe('working')
    b.must(await b.judge(EDITOR, b.review, [MET]))
    expect([b.status(b.task), await b.stage(b.task)]).toEqual(['verifying', 'waiting-human-review'])
    await b.probed()
    expect(b.done()).toBe(0)
    b.must(await b.e.post(`/v1/tasks/${b.task}/evidence`))
    expect([b.status(b.task), b.done()]).toEqual(['done', 1])
  })

  test('复核先过后重启：等使用者，复核的结论还在；再查一次通过后完成一次', async () => {
    const b = await sent()
    b.must(await b.judge(EDITOR, b.review, [MET]))
    b.restarted()
    expect(await b.stage(b.task)).toBe('waiting-human-review')
    must(b.e.store.rebuild())
    expect(b.settle(b.task)?.norms).toMatchObject([{ verdict: 'met' }])
    await b.probed()
    b.must(await b.e.post(`/v1/tasks/${b.task}/evidence`))
    expect([b.status(b.task), b.done()]).toEqual(['done', 1])
  })
})

describe('取证还挂着，结论已经是等使用者：不再算工作中', () => {
  test('最后一张复核说核不了', async () => {
    const b = await sent()
    expect([b.receipt.waiting, await b.stage(b.task)]).toEqual(['review', 'working'])
    b.must(await b.judge(EDITOR, b.review, [['核不了', '看不到原始数据']]))
    expect([b.settle(b.task)?.outcome, await b.stage(b.task)]).toEqual([
      'owner',
      'waiting-human-review',
    ])
  })

  test('退回用完了', async () => {
    const b = await sent()
    for (const version of ['第二版', '第三版']) {
      b.must(await b.judge(EDITOR, b.open(b.task).editor as string, [UNMET]))
      const claim = await b.claim(DOER, b.task)
      readPages(b.e.store, b.task)
      b.must(await b.submit(DOER, b.task, claim, version))
    }
    b.must(await b.judge(EDITOR, b.open(b.task).editor as string, [UNMET]))
    expect([b.status(b.task), await b.stage(b.task)]).toEqual(['verifying', 'waiting-human-review'])
  })

  test('开单时有规范说不清', async () => {
    const b = await sent()
    const [created] = b.e.events(b.task)
    const { knowledge, ...payload } = (created as { payload: object }).payload as {
      knowledge: object
    }
    const id = 't-20261024-000000-abcdef'
    must(
      b.e.store.append(
        {
          type: 'task.created',
          task_id: id,
          workspace: WS,
          payload: {
            ...payload,
            knowledge: {
              ...knowledge,
              norms: [],
              norms_broken: [{ id: 'norms/tidy', problem: '怎么核读不出来' }],
            },
          },
        } as unknown as EventInput,
        { actor: 'user' },
      ),
    )
    const claim = await b.claim(DOER, id)
    readPages(b.e.store, id)
    const r = b.must(await b.submit(DOER, id, claim))
    expect([r.submission.waiting, await b.stage(id)]).toEqual(['owner', 'waiting-human-review'])
  })
})

test('取证没过、复核都做到了：等使用者', async () => {
  const b = await sent()
  await b.probed(500)
  expect(await b.stage(b.task)).toBe('working')
  b.must(await b.judge(EDITOR, b.review, [MET]))
  expect([b.status(b.task), await b.stage(b.task)]).toEqual(['verifying', 'waiting-human-review'])
})

test('没做到、取证还在路上：先退回；迟到的取证结果只记下来，不完成这一版', async () => {
  const b = await sent()
  b.must(await b.judge(EDITOR, b.review, [UNMET]))
  expect(b.status(b.task)).toBe('running')
  await b.probed()
  expect([b.status(b.task), b.done()]).toEqual(['running', 0])
  b.must(await b.e.roleCall(DOER, 'POST', `/v1/tasks/${b.task}/claim`, {}))
})

test('命令行：只差取证时才说通过就自动完成；还在核规范、有规范核不了的照实写', async () => {
  const b = await sent()
  const auto = '通过就自动完成'
  const said = async () => {
    const text = taskShowOp.human?.((await b.e.show(b.task)) as never) ?? ''
    // “交了之后”那一行是约定，不算。
    return text.slice(text.indexOf('中枢取证'), text.indexOf('让中枢再查一次'))
  }
  const reviewing = await said()
  expect(reviewing).toContain('指定的角色还在核规范')
  expect(reviewing).not.toContain(auto)
  b.must(await b.judge(EDITOR, b.review, [['核不了', '看不到原始数据']]))
  const mine = await said()
  expect(mine).toContain('通过了也不会自动完成，要你签收')
  expect(mine).not.toContain(auto)

  const c = await sent()
  c.must(await c.judge(EDITOR, c.review, [MET]))
  const waiting = taskShowOp.human?.((await c.e.show(c.task)) as never) ?? ''
  expect(waiting).toContain('通过就自动完成，不用你签收')
})
