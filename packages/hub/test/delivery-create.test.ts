import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliverableVersion, withDeliverableDefaults } from '@raindown/core'
import { deliveryEnv, type Env, OTHER_WS, REGISTERED, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'

/**
 * 建交付任务（add-delivery-tasks 第 4 节）：delivery-tasks "建交付任务""建任务防重区分种类"，
 * deliverable-spec 建任务层面的场景，task-ledger 交付入口的场景。全部经真实路由。
 */

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup(opts?: Parameters<typeof deliveryEnv>[0]) {
  const e = await deliveryEnv(opts)
  envs.push(e)
  return e
}

const deliverablesDir = (home: string) => join(home, 'config', 'deliverables')
const writeDeliverable = (home: string, name: string, yaml: string) =>
  writeFileSync(join(deliverablesDir(home), `${name}.yaml`), yaml)

/** 一份合法约定，可替换片段。 */
const specYaml = (o: { fields?: string; checks?: string; extra?: string } = {}) =>
  [
    'title: 测试约定',
    'fields:',
    o.fields ??
      [
        '  - name: output',
        '    label: 产出在哪',
        '    type: text',
        '  - name: link',
        '    label: 链接',
        '    type: evidence',
      ].join('\n'),
    'checks:',
    o.checks ??
      [
        '  - checker: required_fields',
        '    params:',
        '      fields: [output]',
        '  - checker: human_confirm',
        '    params:',
        '      prompt: 看一眼链接能不能打开',
      ].join('\n'),
    o.extra ?? '',
  ].join('\n')

/** 建任务被拒：返回错误体，并断言账本最大序号不变。 */
async function rejectedCreate(e: Env, body: Record<string, unknown>, actor?: string) {
  const seq = e.store.seq()
  const r = await e.post('/v1/delivery-tasks', { goal: '整理反馈', workspace: WS, ...body }, actor)
  expect(r.body.ok).toBe(false)
  expect(e.store.seq()).toBe(seq)
  return r
}

describe('建交付任务', () => {
  test('使用者建任务：新数据目录里不指定约定，固定 general 及其版本，状态 queued', async () => {
    const e = await setup()
    const r = await e.post('/v1/delivery-tasks', { goal: '整理上周的反馈', workspace: WS })
    expect(r.status).toBe(201)
    const task = r.body.data.task
    expect(task.status).toBe('queued')
    expect(task.contract).toMatchObject({ kind: 'delivery', owner: 'user', deliverable: 'general' })
    expect(e.types(task.id)).toEqual(['task.created'])
    // 默认约定的版本按补齐缺省值后的内容计算，与 raindown init 写入的文件一致。
    const general = readFileSync(join(deliverablesDir(e.home), 'general.yaml'), 'utf8')
    expect(general).toContain('通用交付')
    expect(task.deliverable.name).toBe('general')
    expect(task.deliverable.version).toBe('9346826a13aaf556')
    expect(deliverableVersion(task.deliverable.spec)).toBe(task.deliverable.version)
    // 首次初始化后直接建任务：交结果表单有"产出在哪"（必填）和"证据线索"两项。
    const spec = task.deliverable.spec
    expect(spec.fields.map((f: { name: string; label: string }) => [f.name, f.label])).toEqual([
      ['output', '产出在哪'],
      ['evidence', '证据线索'],
    ])
    expect(spec.checks[0]).toEqual({ checker: 'required_fields', params: { fields: ['output'] } })
    expect(task.mandate).toMatchObject({ created_by: 'user', origin: 'user' })
  })

  test('负责人不是本人：owner_not_allowed，不创建任务', async () => {
    const e = await setup()
    const r = await rejectedCreate(e, { owner: 'claude' })
    expect(r.status).toBe(403)
    expect(r.body.error.code).toBe('owner_not_allowed')
  })

  test('项目不存在：unknown_workspace，账本不新增事件', async () => {
    const e = await setup()
    const r = await rejectedCreate(e, { workspace: 'ws/unknown' })
    expect(r.body.error.code).toBe('unknown_workspace')
  })

  test('缺少 workspace：交付入口指出 workspace 缺失，不写事件', async () => {
    const e = await setup()
    const seq = e.store.seq()
    const r = await e.post('/v1/delivery-tasks', { goal: '整理反馈' })
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('invalid_arguments')
    expect(JSON.stringify(r.body.error.details)).toContain('workspace')
    expect(e.store.seq()).toBe(seq)
  })

  test('agent 建任务（直连 HTTP 降级身份）：user_only，不写事件', async () => {
    const e = await setup()
    const r = await rejectedCreate(e, {}, 'claude')
    expect(r.status).toBe(403)
    expect(r.body.error.code).toBe('user_only')
  })

  test('交付任务带执行器：请求被拒并指出 executor；真实账本追加带 executor 的交付 task.created 也被拒', async () => {
    const e = await setup()
    const r = await rejectedCreate(e, { executor: 'fake' })
    expect(r.body.error.code).toBe('invalid_arguments')
    expect(JSON.stringify(r.body.error)).toContain('executor')
    const task = await e.create()
    const seq = e.store.seq()
    const forged = e.store.append(
      {
        type: 'task.created',
        task_id: 't-forged',
        workspace: WS,
        payload: {
          contract: { ...task.contract, executor: 'fake' } as never,
          deliverable: task.deliverable as never,
        },
      },
      { actor: 'user' },
    )
    expect(forged.ok).toBe(false)
    if (!forged.ok) expect(JSON.stringify(forged.error)).toContain('executor')
    expect(e.store.seq()).toBe(seq)
  })

  test('调用方不能提供约定副本', async () => {
    const e = await setup()
    const task = await e.create()
    const r = await rejectedCreate(e, { deliverable: task.deliverable })
    expect(r.body.error.code).toBe('invalid_arguments')
  })

  test('保留给中枢的幂等键前缀不能用于交付任务', async () => {
    const e = await setup()
    for (const key of ['supervisor:x', 'merge:y', 'task-proposal:z']) {
      const r = await rejectedCreate(e, { idempotency_key: key })
      expect(r.body.error.code).toBe('reserved_idempotency_key')
    }
  })

  test('上下文、幂等键里出现已登记的密钥值时拒绝，且不回显', async () => {
    const e = await setup()
    for (const body of [
      { context: ['brain/ok', `note-${REGISTERED}`] },
      { idempotency_key: `k-${REGISTERED}` },
    ]) {
      const r = await rejectedCreate(e, body)
      expect(r.body.error.code).toBe('secret_suspected')
      expect(JSON.stringify(r.body)).not.toContain(REGISTERED)
    }
  })

  test('父任务必须存在且同项目', async () => {
    const e = await setup()
    expect((await rejectedCreate(e, { parent: 't-20261024-000000-abcdef' })).body.error.code).toBe(
      'parent_not_found',
    )
    const other = await e.create({ workspace: OTHER_WS })
    expect((await rejectedCreate(e, { parent: other.id })).body.error.code).toBe(
      'workspace_mismatch',
    )
    const parent = await e.create()
    const child = await e.create({ parent: parent.id })
    expect(child.contract.parent).toBe(parent.id)
  })
})

describe('reply 唤醒不能建交付任务（直连 HTTP）', () => {
  test('reply_only_wake 先于 user_only；普通唤醒得 user_only；唤醒绑定的项目不符得 workspace_mismatch', async () => {
    const e = await setup()
    const create = async (token: string, workspace = WS) => {
      const seq = e.store.seq()
      const res = await e.app.request('/v1/delivery-tasks', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: '建一张交付任务', workspace }),
      })
      expect(e.store.seq()).toBe(seq)
      return { status: res.status, body: (await res.json()) as { error: { code: string } } }
    }
    const reply = await e.wakeToken('reply')
    const r1 = await create(reply.token)
    expect(r1.body.error.code).toBe('reply_only_wake')
    const normal = await e.wakeToken('instruction')
    expect((await create(normal.token, OTHER_WS)).body.error.code).toBe('workspace_mismatch')
    const r2 = await create(normal.token)
    expect(r2.status).toBe(403)
    expect(r2.body.error.code).toBe('user_only')
  })
})

describe('建任务防重区分种类', () => {
  test('重复建交付任务：约定文件删掉后重试仍返回原任务，task.created 只有一条', async () => {
    const e = await setup()
    const first = await e.post('/v1/delivery-tasks', {
      goal: '整理反馈',
      workspace: WS,
      idempotency_key: 'k-dup',
    })
    expect(first.status).toBe(201)
    unlinkSync(join(deliverablesDir(e.home), 'general.yaml'))
    const again = await e.post('/v1/delivery-tasks', {
      goal: '整理反馈',
      workspace: WS,
      idempotency_key: 'k-dup',
    })
    expect(again.status).toBe(200)
    expect(again.body.data).toMatchObject({ created: false, task: { id: first.body.data.task.id } })
    expect(
      e.store.listTasks({ limit: -1 }).filter((t) => t.contract.idempotency_key === 'k-dup'),
    ).toHaveLength(1)
    expect(e.types(first.body.data.task.id)).toEqual(['task.created'])
    // 没有命中时才读约定：换一个键就因约定不存在而失败。
    expect((await rejectedCreate(e, { idempotency_key: 'k-new' })).body.error.code).toBe(
      'unknown_deliverable',
    )
  })

  test('跨种类重复：两个方向都 idempotency_conflict，不返回原任务、不新建', async () => {
    const e = await setup()
    const delivery = await e.create({ idempotency_key: 'k1', goal: '交付目标甲' })
    const seq = e.store.seq()
    const managed = await e.post('/v1/tasks', {
      goal: '托管目标',
      workspace: WS,
      role: 'dev',
      executor: 'fake',
      idempotency_key: 'k1',
    })
    expect(managed.status).toBe(409)
    expect(managed.body.error.code).toBe('idempotency_conflict')
    expect(JSON.stringify(managed.body)).not.toContain(delivery.id)
    expect(JSON.stringify(managed.body)).not.toContain('交付目标甲')
    expect(e.store.seq()).toBe(seq)

    const m = await e.post('/v1/tasks', {
      goal: '托管目标乙',
      workspace: WS,
      role: 'dev',
      executor: 'fake',
      idempotency_key: 'k2',
    })
    expect(m.status).toBe(201)
    const seq2 = e.store.seq()
    const d = await e.post('/v1/delivery-tasks', {
      goal: '交付',
      workspace: WS,
      idempotency_key: 'k2',
    })
    expect(d.status).toBe(409)
    expect(d.body.error.code).toBe('idempotency_conflict')
    expect(JSON.stringify(d.body)).not.toContain(m.body.data.task.id)
    expect(JSON.stringify(d.body)).not.toContain('托管目标乙')
    expect(e.store.seq()).toBe(seq2)
  })

  test('两个入口用同一键并发争抢：只建出一张，另一个冲突且不带原任务内容', async () => {
    for (const order of ['delivery-first', 'managed-first'] as const) {
      const e = await setup()
      const delivery = () =>
        e.post('/v1/delivery-tasks', { goal: '交付并发', workspace: WS, idempotency_key: 'race' })
      const managed = () =>
        e.post('/v1/tasks', {
          goal: '托管并发',
          workspace: WS,
          role: 'dev',
          executor: 'fake',
          idempotency_key: 'race',
        })
      const results = await Promise.all(
        order === 'delivery-first' ? [delivery(), managed()] : [managed(), delivery()],
      )
      const created = results.filter((r) => r.status === 201)
      const conflicts = results.filter((r) => r.body.error?.code === 'idempotency_conflict')
      expect(created).toHaveLength(1)
      expect(conflicts).toHaveLength(1)
      expect(conflicts[0]?.body.data).toBeUndefined()
      expect(JSON.stringify(conflicts[0]?.body)).not.toContain(created[0]?.body.data.task.id)
      expect(
        e.store.listTasks({ limit: -1 }).filter((t) => t.contract.idempotency_key === 'race'),
      ).toHaveLength(1)
    }
  })

  test('跨 workspace 重复：同种任务换项目用同一键得 idempotency_conflict（交付与托管都是）', async () => {
    const e = await setup()
    await e.create({ idempotency_key: 'k-ws' })
    const seq = e.store.seq()
    const r = await e.post('/v1/delivery-tasks', {
      goal: '整理反馈',
      workspace: OTHER_WS,
      idempotency_key: 'k-ws',
    })
    expect(r.body.error.code).toBe('idempotency_conflict')
    const base = { goal: '托管', role: 'dev', executor: 'fake', idempotency_key: 'k-ws-m' }
    expect((await e.post('/v1/tasks', { ...base, workspace: WS })).status).toBe(201)
    const m = await e.post('/v1/tasks', { ...base, workspace: OTHER_WS })
    expect(m.body.error.code).toBe('idempotency_conflict')
    expect(e.store.seq()).toBe(seq + 1)
  })

  test('托管入口同键同项目照旧返回原任务（重复提交）', async () => {
    const e = await setup()
    const base = {
      goal: '托管',
      workspace: WS,
      role: 'dev',
      executor: 'fake',
      idempotency_key: 'm1',
    }
    const a = await e.post('/v1/tasks', base)
    const b = await e.post('/v1/tasks', base)
    expect(b.status).toBe(200)
    expect(b.body.data).toMatchObject({ created: false, task: { id: a.body.data.task.id } })
  })
})

describe('两种任务同一账本', () => {
  test('列表标明种类；按种类过滤只列出对应的一张', async () => {
    const e = await setup()
    const managed = must(
      await e.client().createTask({ goal: '托管', workspace: WS, role: 'dev', executor: 'fake' }),
    ).task
    const delivery = await e.create()
    const all = must(await e.client().listTasks({}))
    expect(new Map(all.tasks.map((t) => [t.id, t.contract.kind]))).toEqual(
      new Map([
        [managed.id, 'managed'],
        [delivery.id, 'delivery'],
      ]),
    )
    const onlyDelivery = must(await e.client().listTasks({ kind: 'delivery' }))
    expect(onlyDelivery.tasks.map((t) => t.id)).toEqual([delivery.id])
    const onlyManaged = must(await e.client().listTasks({ kind: 'managed' }))
    expect(onlyManaged.tasks.map((t) => t.id)).toEqual([managed.id])
  })
})

describe('约定（deliverable-spec）在建任务时', () => {
  const invalid = async (e: Env, name: string, yaml: string) => {
    writeDeliverable(e.home, name, yaml)
    const r = await rejectedCreate(e, { deliverable: name })
    expect(r.status).toBe(422)
    expect(r.body.error.code).toBe('invalid_deliverable')
    return r.body.error.details.problems as { path: string; message: string }[]
  }

  test('字段类型不在允许范围内：invalid_deliverable，问题含字段路径，不写事件', async () => {
    const e = await setup()
    const problems = await invalid(
      e,
      'bad-type',
      specYaml({ fields: '  - name: output\n    label: 产出\n    type: script' }),
    )
    expect(problems.some((p) => p.path.startsWith('fields.0'))).toBe(true)
  })

  test('约定不存在：unknown_deliverable，不写事件', async () => {
    const e = await setup()
    const r = await rejectedCreate(e, { deliverable: 'missing' })
    expect(r.status).toBe(404)
    expect(r.body.error.code).toBe('unknown_deliverable')
  })

  test('引用未登记的检查器、对象自带的属性名都被拒', async () => {
    const e = await setup()
    for (const checker of ['run_shell', 'constructor']) {
      const problems = await invalid(
        e,
        `c-${checker.replace('_', '-')}`,
        specYaml({
          checks: `  - checker: ${checker}\n  - checker: human_confirm`,
        }),
      )
      expect(JSON.stringify(problems)).toContain(checker)
    }
  })

  test('必填字段引用不存在的字段', async () => {
    const e = await setup()
    const problems = await invalid(
      e,
      'bad-ref',
      specYaml({
        checks:
          '  - checker: required_fields\n    params:\n      fields: [report]\n  - checker: human_confirm',
      }),
    )
    expect(JSON.stringify(problems)).toContain('report')
  })

  test('没有任何验收检查', async () => {
    const e = await setup()
    const problems = await invalid(
      e,
      'no-review',
      specYaml({ checks: '  - checker: required_fields\n    params:\n      fields: [output]' }),
    )
    expect(problems.some((p) => p.message.includes('验收'))).toBe(true)
  })

  test('约定是指向别处的链接：文件链接与目录链接都返回 unknown_deliverable，不用链接目标', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'raindown-outside-'))
    try {
      // 链接目标是一份合法约定：如果读了目标，任务就会建成。
      writeFileSync(join(outside, 'general.yaml'), specYaml())
      const e = await setup()
      const general = join(deliverablesDir(e.home), 'general.yaml')
      unlinkSync(general)
      symlinkSync(join(outside, 'general.yaml'), general)
      let r = await rejectedCreate(e, {})
      expect(r.body.error.code).toBe('unknown_deliverable')

      const e2 = await setup()
      rmSync(deliverablesDir(e2.home), { recursive: true })
      symlinkSync(outside, deliverablesDir(e2.home))
      r = await rejectedCreate(e2, {})
      expect(r.body.error.code).toBe('unknown_deliverable')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('约定里写了已登记的密钥：invalid_deliverable，给出路径，不回显', async () => {
    const e = await setup()
    writeDeliverable(
      e.home,
      'leaky',
      specYaml({
        fields: `  - name: output\n    label: 产出\n    help: 登录口令是 ${REGISTERED}\n    type: text`,
      }),
    )
    const r = await rejectedCreate(e, { deliverable: 'leaky' })
    expect(r.body.error.code).toBe('invalid_deliverable')
    expect(
      r.body.error.details.problems.some((p: { path: string }) => p.path === 'fields.0.help'),
    ).toBe(true)
    expect(JSON.stringify(r.body)).not.toContain(REGISTERED)
  })

  test('人工确认：同批 task.checked 有 needs_human 与约定里的原提示', async () => {
    const e = await setup()
    writeDeliverable(e.home, 'with-link', specYaml())
    const task = await e.create({ deliverable: 'with-link' })
    const claimId = await e.claim(task.id)
    const r = await e.submit(task.id, claimId)
    expect(r.body.ok).toBe(true)
    const [submitted, checked] = e.events(task.id).slice(-2)
    expect(submitted?.type).toBe('task.submitted')
    expect(checked?.type).toBe('task.checked')
    expect(checked?.seq).toBe((submitted?.seq ?? 0) + 1)
    expect(checked?.actor).toBe('hub')
    expect(checked?.payload).toMatchObject({
      results: [
        { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
        {
          index: 1,
          checker: 'human_confirm',
          phase: 'review',
          outcome: 'needs_human',
          prompt: '看一眼链接能不能打开',
        },
      ],
    })
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
  })

  test('建任务后修改约定：两张任务版本不同，交单判定各按自己的副本', async () => {
    const e = await setup()
    writeDeliverable(e.home, 'evolving', specYaml())
    const a = await e.create({ deliverable: 'evolving' })
    writeDeliverable(
      e.home,
      'evolving',
      specYaml({
        checks:
          '  - checker: required_fields\n    params:\n      fields: [output, link]\n  - checker: human_confirm',
      }),
    )
    const b = await e.create({ deliverable: 'evolving' })
    expect(a.deliverable?.version).not.toBe(b.deliverable?.version)
    const ca = await e.claim(a.id)
    const cb = await e.claim(b.id)
    expect((await e.submit(a.id, ca)).body.ok).toBe(true)
    const rb = await e.submit(b.id, cb)
    expect(rb.body.error.code).toBe('submission_rejected')
    expect(rb.body.error.details.problems).toEqual([
      expect.objectContaining({ field: 'link', code: 'missing' }),
    ])
  })

  test('重放后副本不变：约定文件移走后重建投影，副本与版本不变，仍能按副本交单', async () => {
    const e = await setup()
    writeDeliverable(e.home, 'moving', specYaml())
    const task = await e.create({ deliverable: 'moving' })
    const claimId = await e.claim(task.id)
    const outside = mkdtempSync(join(tmpdir(), 'raindown-moved-'))
    try {
      renameSync(join(deliverablesDir(e.home), 'moving.yaml'), join(outside, 'moving.yaml'))
      must(e.store.rebuild({ actor: 'user' }))
      const after = e.store.getTask(task.id)
      expect(after?.deliverable).toEqual(task.deliverable)
      expect(deliverableVersion(withDeliverableDefaults(after?.deliverable?.spec as never))).toBe(
        task.deliverable?.version as string,
      )
      expect((await e.submit(task.id, claimId)).body.ok).toBe(true)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('带观察期的约定：签收后立即 done，观察期只保存', async () => {
    const e = await setup()
    writeDeliverable(e.home, 'observed', specYaml({ extra: 'observation:\n  days: 7' }))
    const { task, submissionId } = await e.verifying({ deliverable: 'observed' })
    expect(task.deliverable?.spec.observation).toEqual({ days: 7 })
    const r = await e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId })
    expect(r.body.data.task.status).toBe('done')
    expect(e.store.getTask(task.id)?.status).toBe('done')
  })
})
