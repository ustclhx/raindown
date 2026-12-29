import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliverableVersion, policiesAtCreate, withDeliverableDefaults } from '@raindown/core'
import { oldSpecTask, specPage } from './brain-pages.ts'
import { deliveryEnv, type Env, OTHER_WS, REGISTERED, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'

/**
 * 建交付任务（add-delivery-tasks 第 4 节）：delivery-tasks "建交付任务""建任务防重"，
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

const writePage = (e: Env, name: string, yaml: string) =>
  specPage({ home: e.home, workspace: WS }, name, yaml)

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
    expect(task.deliverable.name).toBe('general')
    expect(task.deliverable.version).toBe('6584c6d6fc1d3184')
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

  test('agent 用本人已经用过的防重键建任务：照样 user_only，拿不到那张任务', async () => {
    const e = await setup()
    const task = await e.create({ idempotency_key: 'k-shared' })
    const r = await rejectedCreate(e, { idempotency_key: 'k-shared' }, 'claude')
    expect([r.status, r.body.error.code]).toEqual([403, 'user_only'])
    expect(JSON.stringify(r.body)).not.toContain(task.id)
  })

  test('请求里有不认识的字段（例如以前的 executor）：拒绝，不写事件；直接往账本写也被拒', async () => {
    const e = await setup()
    const r = await rejectedCreate(e, { executor: 'fake' })
    expect(r.body.error.code).toBe('invalid_arguments')
    expect(r.body.error.message).toContain('1 个不认识的字段')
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
    expect(e.store.seq()).toBe(seq)
  })

  test('调用方不能提供约定副本', async () => {
    const e = await setup()
    const task = await e.create()
    const r = await rejectedCreate(e, { deliverable: task.deliverable })
    expect(r.body.error.code).toBe('invalid_arguments')
  })

  test('role: 前缀不能用于交付任务，旧主管用过的前缀按普通键处理', async () => {
    const e = await setup()
    for (const key of ['role:bot:x', 'ROLE:bot:x']) {
      const r = await rejectedCreate(e, { idempotency_key: key })
      expect(r.body.error.code).toBe('reserved_idempotency_key')
    }
    for (const key of ['supervisor:x', 'merge:y', 'task-proposal:z']) {
      const r = await e.post('/v1/delivery-tasks', {
        goal: '整理反馈',
        workspace: WS,
        idempotency_key: key,
      })
      expect(r.body).toMatchObject({ ok: true, data: { created: true } })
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

describe('建任务防重', () => {
  test('重复建交付任务：做法页改坏后重试仍返回原任务，task.created 只有一条', async () => {
    const e = await setup()
    writePage(e, 'tidy', specYaml())
    const first = await e.post('/v1/delivery-tasks', {
      goal: '整理反馈',
      workspace: WS,
      playbook: 'tidy',
      idempotency_key: 'k-dup',
    })
    expect(first.status).toBe(201)
    writePage(e, 'tidy', specYaml({ checks: '  []' }))
    const again = await e.post('/v1/delivery-tasks', {
      goal: '整理反馈',
      workspace: WS,
      playbook: 'tidy',
      idempotency_key: 'k-dup',
    })
    expect(again.status).toBe(200)
    expect(again.body.data).toMatchObject({ created: false, task: { id: first.body.data.task.id } })
    expect(
      e.store.listTasks({ limit: -1 }).filter((t) => t.contract.idempotency_key === 'k-dup'),
    ).toHaveLength(1)
    expect(e.types(first.body.data.task.id)).toEqual(['task.created'])
    // 没有命中时才读那一页：换一个键就因页写坏了而失败。
    expect((await rejectedCreate(e, { idempotency_key: 'k-new', playbook: 'tidy' })).status).toBe(
      400,
    )
  })

  test('跨 workspace 重复：换项目用同一键得 idempotency_conflict，不带原任务内容、不新建', async () => {
    const e = await setup()
    const first = await e.create({ idempotency_key: 'k-ws', goal: '交付目标甲' })
    const seq = e.store.seq()
    const r = await e.post('/v1/delivery-tasks', {
      goal: '整理反馈',
      workspace: OTHER_WS,
      idempotency_key: 'k-ws',
    })
    expect(r.body.error.code).toBe('idempotency_conflict')
    expect(r.status).toBe(409)
    expect(JSON.stringify(r.body)).not.toContain(first.id)
    expect(JSON.stringify(r.body)).not.toContain('交付目标甲')
    expect(e.store.seq()).toBe(seq)
  })

  test('同一键并发争抢：只建出一张，另一次返回同一张', async () => {
    const e = await setup()
    const post = () =>
      e.post('/v1/delivery-tasks', { goal: '交付并发', workspace: WS, idempotency_key: 'race' })
    const results = await Promise.all([post(), post()])
    expect(results.map((r) => r.body.data.created).sort()).toEqual([false, true])
    expect(new Set(results.map((r) => r.body.data.task.id)).size).toBe(1)
    expect(e.store.listTasks({ limit: -1 })).toHaveLength(1)
  })
})

describe('建任务时记下授权依据', () => {
  const policies = (home: string) => join(home, 'config', 'policies.yaml')
  const RULE = '- scope: user\n  action: delivery.create\n  level: auto\n'

  test('记下谁建的、策略版本与命中的规则；重建投影后相同；幂等命中不改原来的依据', async () => {
    const e = await setup()
    writeFileSync(policies(e.home), RULE)
    const task = await e.create({ idempotency_key: 'k-m' })
    expect(task.mandate).toMatchObject({
      created_by: 'user',
      policy_version: policiesAtCreate(e.home).version,
      matched_rules: [{ rule: { scope: 'user', action: 'delivery.create', level: 'auto' } }],
    })
    expect(task.mandate?.matched_rules?.[0]?.rule_hash).toMatch(/^[0-9a-f]{64}$/)
    must(e.store.rebuild())
    expect(e.store.getTask(task.id)?.mandate).toEqual(task.mandate)
    writeFileSync(policies(e.home), RULE.replace('auto', 'notify'))
    const again = await e.create({ idempotency_key: 'k-m' })
    expect(again.id).toBe(task.id)
    expect(again.mandate).toEqual(task.mandate)
  })

  test('没有策略文件、策略文件损坏都不挡建任务，依据里没有规则；请求里不能夹带依据', async () => {
    const e = await setup()
    rmSync(policies(e.home), { force: true })
    expect((await e.create()).mandate).toMatchObject({ created_by: 'user', matched_rules: [] })
    writeFileSync(policies(e.home), '[invalid yaml')
    const task = await e.create()
    expect(task.mandate).toMatchObject({ created_by: 'user', matched_rules: [] })
    const r = await rejectedCreate(e, { mandate: task.mandate })
    expect([r.status, r.body.error.code]).toEqual([400, 'invalid_arguments'])
  })
})

describe('约定（deliverable-spec）在建任务时', () => {
  test('请求里不收 deliverable：自带的名字、没有的、和 playbook 一起写的都是 400，说改选做法，不写事件', async () => {
    const e = await setup()
    writePage(e, 'tidy', specYaml())
    for (const body of [
      { deliverable: 'general' },
      { deliverable: 'missing' },
      { deliverable: 'general', playbook: 'tidy' },
    ]) {
      const r = await rejectedCreate(e, body)
      expect([r.status, r.body.error.code]).toEqual([400, 'invalid_arguments'])
      expect(r.body.error.message).toContain('playbook')
    }
  })

  test('数据目录里改过的 general、指向别处的链接都不读：用自带的那份', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'raindown-outside-'))
    try {
      const e = await setup()
      const dir = join(e.home, 'config', 'deliverables')
      mkdirSync(dir)
      writeFileSync(join(dir, 'general.yaml'), specYaml())
      expect((await e.create()).deliverable?.version).toBe('6584c6d6fc1d3184')
      rmSync(dir, { recursive: true })
      writeFileSync(join(outside, 'general.yaml'), specYaml())
      symlinkSync(outside, dir)
      expect((await e.create()).deliverable?.version).toBe('6584c6d6fc1d3184')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('做法页里写了已登记的密钥：建不了，不回显', async () => {
    const e = await setup()
    writePage(
      e,
      'leaky',
      specYaml({
        fields: `  - name: output\n    label: 产出\n    help: 登录口令是 ${REGISTERED}\n    type: text`,
      }),
    )
    const r = await rejectedCreate(e, { playbook: 'leaky' })
    expect(JSON.stringify(r.body)).not.toContain(REGISTERED)
  })

  test('人工确认：同批 task.checked 有 needs_human 与约定里的原提示', async () => {
    const e = await setup()
    // 自己写提示语的只有升级前的约定；那时开的任务照自己固定的那份走，和数据目录无关。
    const task = oldSpecTask(e.store, 'with-link', specYaml(), WS)
    const claimId = await e.claim(task.id)
    const r = await e.submit(task.id, claimId)
    expect(r.body.ok).toBe(true)
    // 要本人点头的，回执照样写明在等谁、要看什么。
    expect(r.body.data.submission).toMatchObject({
      waiting: 'owner',
      checks: [{ outcome: 'pass' }, { outcome: 'needs_human', prompt: '看一眼链接能不能打开' }],
    })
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

  test('建任务后改了做法页：两张任务版本不同，交单判定各按自己的副本', async () => {
    const e = await setup()
    writePage(e, 'evolving', specYaml())
    const a = await e.create({ playbook: 'evolving' })
    writePage(
      e,
      'evolving',
      specYaml({
        checks:
          '  - checker: required_fields\n    params:\n      fields: [output, link]\n  - checker: human_confirm',
      }),
    )
    const b = await e.create({ playbook: 'evolving' })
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

  test('升级前按自定义约定开的任务：重建投影后副本与版本不变，照自己那份交单、签收', async () => {
    const e = await setup()
    const task = oldSpecTask(e.store, 'long-gone', specYaml(), WS)
    const claimId = await e.claim(task.id)
    must(e.store.rebuild({ actor: 'user' }))
    const after = e.store.getTask(task.id)
    expect(after?.deliverable).toEqual(task.deliverable)
    expect(deliverableVersion(withDeliverableDefaults(after?.deliverable?.spec as never))).toBe(
      task.deliverable?.version as string,
    )
    const missing = await e.submit(task.id, claimId, { fields: {} })
    expect(missing.body.error.code).toBe('submission_rejected')
    const submission_id = await e.submitted(task.id, claimId)
    const done = await e.post(`/v1/tasks/${task.id}/accept`, { submission_id })
    expect(done.body.data.task.status).toBe('done')
  })

  test('带观察期的约定：签收后立即 done，观察期只保存', async () => {
    const e = await setup()
    const observed = specYaml({ extra: 'observation:\n  days: 7' })
    const task = oldSpecTask(e.store, 'observed', observed, WS)
    const submissionId = await e.submitted(task.id, await e.claim(task.id))
    expect(task.deliverable?.spec.observation).toEqual({ days: 7 })
    const r = await e.post(`/v1/tasks/${task.id}/accept`, { submission_id: submissionId })
    expect(r.body.data.task.status).toBe('done')
    expect(e.store.getTask(task.id)?.status).toBe('done')
  })
})
