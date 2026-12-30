import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { specPage } from '../packages/hub/test/brain-pages.ts'
import { startTarget } from '../packages/hub/test/probe-target.ts'
import { BUN } from './bot-access-e2e-fixtures.ts'
import {
  addRole,
  claim,
  createWorld,
  type Json,
  local,
  newTask,
  noModelCalls,
  report,
  taskOf,
  tempFile,
  type World,
  WS,
  waitFor,
  webSession,
} from './observations-e2e-fixtures.ts'

/**
 * 监测与分诊不开模型的端到端测试（add-observations-and-triage 第 11 节）：补充 B（中枢取证）与 11.11（失败输出检查）。
 * 断言只比较计数、状态码、错误码和布尔值。
 */

/** 可以挂住"下一个请求"的靶子：之后的请求照常回；状态码在回的那一刻取。 */
async function holdingTarget() {
  let code = 503
  let gate: Promise<void> | null = null
  let open: () => void = () => {}
  let arrived = 0
  const t = await startTarget(async (_q, res) => {
    arrived++
    const g = gate
    gate = null
    if (g) await g
    res.statusCode = code
    res.end('状态')
  })
  return Object.assign(t, {
    status(n: number) {
      code = n
    },
    /** 挂住下一个请求，返回放行函数。 */
    holdNext() {
      gate = new Promise<void>((r) => {
        open = r
      })
      return () => open()
    },
    arrived: () => arrived,
  })
}

const deliverable = (source: string) =>
  [
    'title: 修好官网',
    'fields:',
    '  - { name: output, label: 产出, type: text }',
    'checks:',
    '  - { checker: required_fields, params: { fields: [output] } }',
    `  - { checker: hub_probe, params: { source: ${source} } }`,
    '',
  ].join('\n')

describe('补充 B：中枢取证', () => {
  let w: World
  let ts: Awaited<ReturnType<typeof holdingTarget>>

  afterAll(async () => {
    await ts?.close()
    await w?.close()
  }, 60_000)

  test('回执先于探测；没通过时三个签收入口不带确认 409、带所见确认成功；恢复后再查一次通过、普通签收成功；真实乱序不改新结果单；入账后立即停机、重查中停机都作废且不补查；密钥缺失记没测成；取证不写采样、不触发规则', async () => {
    w = await createWorld(local(2031, 8, 1, 10))
    ts = await holdingTarget()
    await w.start()
    // 计划探测每天 00:00 一次，测试全程在 10 点之后、不跨零点：没有同一时刻的计划探测。
    for (const [id, extra] of [
      ['site', []],
      ['site-key', ['--probe-auth', 'secret://e2e/missing-key']],
    ] as const) {
      const r = await w.rd([
        'source',
        'add',
        id,
        '--name',
        id,
        '--workspace',
        WS,
        '--origin',
        'internal',
        `--probe-url=${ts.url()}`,
        '--every',
        '1440',
        ...extra,
      ])
      expect(r.code).toBe(0)
    }
    specPage({ home: w.home, workspace: WS }, 'probe-check', deliverable('site'))
    specPage({ home: w.home, workspace: WS }, 'probe-key', deliverable('site-key'))
    const aa = await addRole(w, 'aa', ['--kind', 'automated', '--workspace', WS])
    // 一条盯着 site 的分诊规则：取证不该触发它（最后有正向对照）。
    await addRole(w, 'triage-bot', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--automation-file',
      tempFile(
        w,
        'rules-b.yaml',
        [
          '- id: site-down',
          '  when: { on: data, source: site }',
          '  if: { check: consecutive_failures, n: 1 }',
          '  then: { open: triage, goal: "{source} 没探通" }',
          '',
        ].join('\n'),
      ),
    ])
    const seqStart = await w.seq()
    const rowsStart = (await w.sampleRows('SELECT id FROM samples')).length

    /** aa 领一张取证任务并交"已恢复"；返回任务、结果单编号与回执状态。 */
    const submit = async (
      name = 'probe-check',
      id?: string,
      claimId?: string,
      output = '改好了',
    ) => {
      let task = id
      let c = claimId
      if (!task) {
        const t = await newTask(w, { goal: '修好官网', playbook: name, assignee: 'aa' })
        expect(t.status).toBe(201)
        task = t.id
        const got = await claim(w, task, aa.token)
        c = got.claimId
        await w.api('POST', '/v1/kb/get', { id: `skills/${name}`, task }, aa.token)
      }
      const r = await report(
        w,
        task,
        { claim_id: c, status: 'ready', summary: '已恢复', fields: { output } },
        aa.token,
      )
      return {
        id: task as string,
        claimId: c as string,
        status: r.status,
        submission: String(r.body?.data?.submission?.submission_id ?? ''),
      }
    }
    const evidenceOf = async (id: string) => (await taskOf(w, id))?.delivery?.evidence as Json
    const finished = async (id: string) =>
      (await w.events()).filter(
        (e) =>
          e.type === 'task.evidence_checked' && e.task_id === id && e.payload.phase === 'finished',
      )

    // 1. 靶子挂住：交结果单先拿到回执，放行后才记下"没通过"。
    ts.status(503)
    const release1 = ts.holdNext()
    const T1 = await submit()
    expect([T1.status, (await finished(T1.id)).length]).toEqual([200, 0])
    await waitFor('靶子收到取证请求', () => (ts.arrived() >= 1 ? true : undefined))
    release1()
    await w.settle()
    expect(await evidenceOf(T1.id)).toMatchObject({ attempt: 1, state: 'fail' })

    // 2. 三个签收入口不带确认都 409 且账本不变；带所见的第几次与状态成功。
    const T2 = await submit()
    const T3 = await submit()
    await w.settle()
    const ack = { attempt: 1, outcome: 'fail' }
    const web = await webSession(w)
    const tries = {
      api: async (id: string, sub: string, withAck: boolean) => {
        const r = await w.api('POST', `/v1/tasks/${id}/accept`, {
          submission_id: sub,
          ...(withAck ? { evidence_ack: ack } : {}),
        })
        return [r.status, r.body?.error?.code ?? null]
      },
      cli: async (id: string, sub: string, withAck: boolean) => {
        const r = await w.rd([
          'task',
          'accept',
          id,
          '--submission-id',
          sub,
          ...(withAck
            ? ['--accept-unverified', '--evidence-attempt', '1', '--evidence-outcome', 'fail']
            : []),
        ])
        return [r.code, r.json?.error?.code ?? null]
      },
      web: async (id: string, sub: string, withAck: boolean) => {
        const r = await web.post(`/ui/tasks/${id}/accept`, {
          _submission: sub,
          ...(withAck
            ? { _evidence_ack: 'yes', _evidence_attempt: '1', _evidence_outcome: 'fail' }
            : {}),
        })
        // 网页不显示错误码：被拒时页面写"要签收请先勾选确认"。
        return [r.status, r.html.includes('要签收请先勾选确认') ? 'evidence_not_passed' : null]
      },
    }
    const entries: [keyof typeof tries, { id: string; submission: string }][] = [
      ['api', T1],
      ['cli', T2],
      ['web', T3],
    ]
    for (const [entry, t] of entries) {
      expect(await evidenceOf(t.id)).toMatchObject({ attempt: 1, state: 'fail' })
      const seq = await w.seq()
      const denied = await tries[entry](t.id, t.submission, false)
      expect([entry, ...denied, await w.seq()]).toEqual([
        entry,
        entry === 'cli' ? 1 : 409,
        'evidence_not_passed',
        seq,
      ])
      const okay = await tries[entry](t.id, t.submission, true)
      expect([entry, okay[0]]).toEqual([entry, entry === 'cli' ? 0 : entry === 'web' ? 303 : 200])
      const accepted = (await w.events(seq)).filter((e) => e.type === 'task.accepted')
      expect(accepted.map((e) => e.payload.evidence_ack)).toEqual([ack])
    }

    // 3. 恢复后再查一次通过，普通签收成功。
    const T4 = await submit()
    await w.settle()
    ts.status(200)
    const recheck = await w.api('POST', `/v1/tasks/${T4.id}/evidence`, {})
    expect(recheck.status).toBe(200)
    await w.settle()
    expect(await evidenceOf(T4.id)).toMatchObject({ attempt: 2, state: 'pass' })
    const plain = await w.api('POST', `/v1/tasks/${T4.id}/accept`, { submission_id: T4.submission })
    expect(plain.status).toBe(200)

    // 4. 真实乱序：S1 的取证挂住；退回后重交 S2，S2 查完通过；再放 S1（这时回 503），S2 的状态不变。
    ts.status(503)
    const releaseS1 = ts.holdNext()
    const before = ts.arrived()
    const S1 = await submit()
    await waitFor('S1 的取证请求到了靶子', () => (ts.arrived() > before ? true : undefined))
    const returned = await w.api('POST', `/v1/tasks/${S1.id}/return`, {
      submission_id: S1.submission,
      reason: '再看看',
    })
    expect(returned.status).toBe(200)
    ts.status(200)
    const S2 = await submit('probe-check', S1.id, S1.claimId, '按退回意见又改了一版')
    expect([S2.status, S2.submission !== S1.submission]).toEqual([200, true])
    await waitFor('S2 查完', async () =>
      (await finished(S1.id)).some((e) => e.payload.submission_id === S2.submission)
        ? true
        : undefined,
    )
    const s2Status = await evidenceOf(S1.id)
    expect(s2Status).toMatchObject({ state: 'pass', submission_id: S2.submission })
    ts.status(503)
    releaseS1()
    await w.settle()
    const late = (await finished(S1.id)).filter((e) => e.payload.submission_id === S1.submission)
    expect([late.map((e) => e.payload.outcome), await evidenceOf(S1.id)]).toEqual([
      ['fail'],
      s2Status,
    ])

    // 5. 密钥缺失：记没测成。
    const K = await submit('probe-key')
    await w.settle()
    expect(await evidenceOf(K.id)).toMatchObject({
      attempt: 1,
      state: 'unknown',
      code: 'secret_missing',
    })

    // 6. 结果单入账后立即停机（延后的第 1 次还没执行）：重启后第 1 次作废，不自动补查。
    await w.stop()
    await w.start({ holdEvidence: true })
    ts.status(503)
    const beforeP = ts.arrived()
    const P = await submit()
    expect([P.status, ts.arrived()]).toEqual([200, beforeP])
    await w.stop()
    const arrivedBefore = ts.arrived()
    await w.start()
    await w.settle()
    const interrupted = 'interrupted'
    expect(await evidenceOf(P.id)).toMatchObject({
      attempt: 1,
      state: 'unknown',
      code: interrupted,
    })
    expect([ts.arrived(), (await finished(P.id)).length]).toEqual([arrivedBefore, 0])
    const shownP = await w.rd(['task', 'show', P.id], { json: false })
    const pageP = await (await webSession(w)).get(`/ui/tasks/${P.id}`)
    expect([
      shownP.out.includes('没测成（中枢在查的时候停了）'),
      pageP.html.includes('没测成（Raindown 检查中途停了）'),
    ]).toEqual([true, true])

    // 7. 重查中停机：第 2 次在途时停机，重启后作废，不自动补查。
    const Q = await submit()
    await w.settle()
    expect(await evidenceOf(Q.id)).toMatchObject({ attempt: 1, state: 'fail' })
    const releaseQ = ts.holdNext()
    const beforeQ = ts.arrived()
    const pendingRecheck = w.api('POST', `/v1/tasks/${Q.id}/evidence`, {}).catch(() => null)
    await waitFor('第 2 次到了靶子', () => (ts.arrived() > beforeQ ? true : undefined))
    expect(await evidenceOf(Q.id)).toMatchObject({ attempt: 2, state: 'running' })
    await w.stop()
    releaseQ()
    await pendingRecheck
    const arrivedQ = ts.arrived()
    await w.start()
    await w.settle()
    expect(await evidenceOf(Q.id)).toMatchObject({
      attempt: 2,
      state: 'unknown',
      code: interrupted,
    })
    expect(ts.arrived()).toBe(arrivedQ)
    const shownQ = await w.rd(['task', 'show', Q.id], { json: false })
    const pageQ = await (await webSession(w)).get(`/ui/tasks/${Q.id}`)
    expect([
      shownQ.out.includes('没测成（中枢在查的时候停了）'),
      pageQ.html.includes('没测成（Raindown 检查中途停了）'),
    ]).toEqual([true, true])

    // 取证前后采样行数不变、没有观察事件；正向对照：本人"再探一次"写一条采样并触发规则。
    const all = await w.events(seqStart)
    expect([
      (await w.sampleRows('SELECT id FROM samples')).length,
      all.filter((e) => e.type.startsWith('observation.')).length,
    ]).toEqual([rowsStart, 0])
    const manual = await w.rd(['source', 'probe', 'site'])
    expect(manual.code).toBe(0)
    expect([
      (await w.sampleRows('SELECT id FROM samples')).length,
      (await w.events(seqStart)).filter((e) => e.type === 'observation.crossed').length,
    ]).toEqual([rowsStart + 1, 1])
    expect(noModelCalls(w)).toBe(true)
    await w.stop()
  }, 120_000)
})

describe('11.11 失败输出检查', () => {
  test('读取器真的收到了响应体标记；改坏验收 3 与验收 6 的一个断言在子进程里跑：非零退出，全部输出里没有接入密钥、采样标记串和响应体标记', async () => {
    const w = await createWorld(local(2031, 8, 3, 10))
    try {
      const leak = join(w.sb.root, 'leak.txt')
      writeFileSync(leak, '')
      const r = await w.sb.run(
        [
          BUN,
          'test',
          'scripts/observations-e2e-fault.test.ts',
          '-t',
          '验收 3|验收 6',
          '--timeout=120000',
        ],
        { ...w.sb.env({ RAINDOWN_E2E_BREAK: '1', RAINDOWN_E2E_LEAK_FILE: leak }) },
      )
      const secrets = readFileSync(leak, 'utf8').split('\n').filter(Boolean)
      const output = `${r.stdout}\n${r.stderr}`
      const kinds = new Set(secrets.map((s) => s.split(' ')[0]))
      expect([
        r.code !== 0,
        // 两个被改坏的断言都失败了（输出里各有一条 fail）。
        (output.match(/\(fail\)/g) ?? []).length,
        // 子进程交出了它用过的三类值：接入密钥、采样标记串、响应体标记（且读取器确认收到过响应体标记）。
        [...kinds].sort(),
      ]).toEqual([true, 2, ['body', 'key', 'sample']])
      expect(
        secrets.length === 3 && secrets.every((s) => s.slice(s.indexOf(' ') + 1).length >= 8),
      ).toBe(true)
      const leaked = secrets.some((s) => {
        const value = s.slice(s.indexOf(' ') + 1)
        return value.length >= 8 && output.includes(value)
      })
      expect(leaked).toBe(false)
      expect(existsSync(leak)).toBe(true)
    } finally {
      await w.close()
    }
  }, 120_000)
})
