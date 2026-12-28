import { afterEach, describe, expect, test } from 'bun:test'
import { createPrincipalService } from '../src/index.ts'
import { deliveryEnv, type Env, OTHER_WS, ROLES, WS } from './delivery-fixtures.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 读完请求体之后重新认一次角色（add-role-claims D5，第 5 节验收退回第 1 项）。
 * 请求体由对方决定什么时候发完：测试在路由开始读请求体之后、交出请求体之前改角色文件或撤销凭据，
 * 写入必须按改过之后的角色裁决。凭据 1 是 helper（只能进 WS），2 是 bot（能建任务）。
 */

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup(opts: Parameters<typeof deliveryEnv>[0] = {}) {
  const e = await deliveryEnv({ roles: true, ...opts })
  envs.push(e)
  return e
}

const QUESTION = {
  question: '标题用哪个？',
  options: [
    { label: 'A', description: '短' },
    { label: 'B', description: '长' },
  ],
  recommended: 'A',
}
const sheet = (claimId: string) => ({
  claim_id: claimId,
  status: 'ready',
  summary: '整理好了',
  fields: { output: '见共享文档第三节' },
})

/** 发一个慢请求，在路由开始读请求体后执行 `during`，再交出请求体。 */
async function midBody(
  e: Env,
  n: number,
  path: string,
  body: unknown,
  during: () => void | Promise<void>,
) {
  const call = e.slowRoleCall(n, path, body)
  await call.opened
  await during()
  call.release()
  return call.response
}

/** helper 只剩 OTHER_WS：收回 WS。 */
const revokeProject = (e: Env) =>
  writePrincipal(e.home, 'helper', { ...ROLES.helper.file, workspaces: [OTHER_WS] })

describe('读请求体期间收回项目', () => {
  test('领取：404 not_found，账本不变', async () => {
    const e = await setup()
    const task = await e.create()
    const seq = e.store.seq()
    const r = await midBody(e, 1, `/v1/tasks/${task.id}/claim`, {}, () => revokeProject(e))
    expect([r.status, r.body.error.code]).toEqual([404, 'not_found'])
    expect(e.store.seq()).toBe(seq)
    expect(e.store.activeClaim(task.id)).toBeNull()
  })

  const reports: [string, (claimId: string) => Record<string, unknown>][] = [
    ['交结果', sheet],
    ['提问', (c) => ({ claim_id: c, status: 'question', summary: '要确认', ...QUESTION })],
    [
      '报卡住',
      (c) => ({ claim_id: c, status: 'blocked', summary: '卡住', missing: '数据', tried: '找过' }),
    ],
    ['报失败', (c) => ({ claim_id: c, status: 'failed', summary: '做不下去', reason: '缺权限' })],
  ]
  for (const [what, body] of reports) {
    test(`${what}：404 not_found，账本不变、领取仍有效`, async () => {
      const e = await setup()
      const task = await e.create()
      const c = (await e.roleCall(1, 'POST', `/v1/tasks/${task.id}/claim`, {})).body.data.claim
        .claim_id
      const seq = e.store.seq()
      const r = await midBody(e, 1, `/v1/tasks/${task.id}/report`, body(c), () => revokeProject(e))
      expect([r.status, r.body.error.code]).toEqual([404, 'not_found'])
      expect(e.store.seq()).toBe(seq)
      expect(e.store.getTask(task.id)?.status).toBe('running')
      expect(e.store.activeClaim(task.id)?.claim_id).toBe(c)
    })
  }

  test('建任务：unknown_workspace，不写', async () => {
    const e = await setup()
    const seq = e.store.seq()
    const r = await midBody(e, 2, '/v1/delivery-tasks', { goal: 'g', workspace: WS }, () =>
      writePrincipal(e.home, 'bot', { ...ROLES.bot.file, workspaces: [OTHER_WS] }),
    )
    expect([r.status, r.body.error.code]).toEqual([422, 'unknown_workspace'])
    expect(e.store.seq()).toBe(seq)
  })

  test('项目仍然有效（只改了显示名）：领取照常成功', async () => {
    const e = await setup()
    const task = await e.create()
    const r = await midBody(e, 1, `/v1/tasks/${task.id}/claim`, {}, () =>
      writePrincipal(e.home, 'helper', { ...ROLES.helper.file, name: '改过名的助手' }),
    )
    expect([r.status, r.body.data.kind]).toEqual([200, 'task'])
  })
})

describe('读请求体期间改能力、时长、凭据', () => {
  test('建任务期间清空能力：403 forbidden，不写', async () => {
    const e = await setup()
    const seq = e.store.seq()
    const r = await midBody(e, 2, '/v1/delivery-tasks', { goal: 'g', workspace: WS }, () =>
      writePrincipal(e.home, 'bot', { ...ROLES.bot.file, can: [] }),
    )
    expect([r.status, r.body.error.code]).toEqual([403, 'forbidden'])
    expect(e.store.seq()).toBe(seq)
  })

  test('领取期间领取时长从 60 改为 30 分钟：截止时间按 30 分钟算', async () => {
    const e = await setup()
    const task = await e.create()
    const r = await midBody(e, 2, `/v1/tasks/${task.id}/claim`, {}, () =>
      writePrincipal(e.home, 'bot', { ...ROLES.bot.file, claim_minutes: 30 }),
    )
    expect(r.status).toBe(200)
    const claimedAt = Date.parse(
      e.events(task.id).find((ev) => ev.type === 'task.claimed')?.ts ?? '',
    )
    expect(Date.parse(r.body.data.claim.due_at) - claimedAt).toBe(30 * 60_000)
  })

  test('读请求体期间凭据被撤销：401，账本不变；不换成同一角色的另一张凭据', async () => {
    const e = await setup()
    const task = await e.create()
    const seq = e.store.seq()
    const r = await midBody(e, 1, `/v1/tasks/${task.id}/claim`, {}, async () => {
      const revoked = await e.tokens?.revoke('tok_000000000001')
      expect(revoked?.ok).toBe(true)
    })
    expect([r.status, r.body.error.code]).toEqual([401, 'unauthorized'])
    expect(e.store.seq()).toBe(seq)
    // helper 的另一张凭据（4）仍有效，但这次请求不会借用它。
    expect((await e.roleCall(4, 'POST', `/v1/tasks/${task.id}/claim`, {})).status).toBe(200)
  })

  test('上报期间凭据被撤销：401，结果单不入账', async () => {
    const e = await setup()
    const task = await e.create()
    const c = (await e.roleCall(1, 'POST', `/v1/tasks/${task.id}/claim`, {})).body.data.claim
      .claim_id
    const seq = e.store.seq()
    const r = await midBody(e, 1, `/v1/tasks/${task.id}/report`, sheet(c), async () => {
      await e.tokens?.revoke('tok_000000000001')
    })
    expect([r.status, r.body.error.code]).toEqual([401, 'unauthorized'])
    expect(e.store.seq()).toBe(seq)
  })
})

describe('读请求体之前就拒绝的请求不读请求体', () => {
  test('没有建任务能力的角色建任务、看不到的任务上领取与上报：请求体读了 0 次', async () => {
    const e = await setup()
    const hidden = await e.create({ workspace: OTHER_WS })
    const cases = [
      e.slowRoleCall(1, '/v1/delivery-tasks', { goal: 'g', workspace: WS }),
      e.slowRoleCall(1, `/v1/tasks/${hidden.id}/claim`, {}),
      e.slowRoleCall(1, `/v1/tasks/${hidden.id}/report`, sheet('c-0123456789abcdef')),
    ]
    const results = await Promise.all(cases.map((x) => x.response))
    expect(results.map((r) => [r.status, r.body.error.code])).toEqual([
      [403, 'forbidden'],
      [404, 'not_found'],
      [404, 'not_found'],
    ])
    expect(cases.map((x) => x.reads())).toEqual([0, 0, 0])
  })
})

describe('本人建任务的指派目标', () => {
  test('核对项目期间收回目标角色的项目：role_not_authorized，不建任务', async () => {
    let onLoad = () => {}
    const e = await setup({
      service: {
        workspaceExists: async (ws: string) => {
          onLoad()
          return ws === WS || ws === OTHER_WS
        },
      },
    })
    onLoad = () => writePrincipal(e.home, 'bot2', { ...ROLES.bot2.file, workspaces: [OTHER_WS] })
    const seq = e.store.seq()
    const r = await e.post('/v1/delivery-tasks', { goal: 'g', workspace: WS, assignee: 'bot2' })
    expect([r.status, r.body.error.code]).toEqual([409, 'role_not_authorized'])
    expect(e.store.seq()).toBe(seq)
    // 目标仍能进项目时照常建成。
    onLoad = () => {}
    const fine = await e.post('/v1/delivery-tasks', { goal: 'g', workspace: WS, assignee: 'bot' })
    expect(fine.status).toBe(201)
  })
})

describe('撤销最后一份凭据与在途的写（受影响任务清单不漏）', () => {
  /** 角色管理服务（与中枢共用登记表和账本），撤销 bot 唯一的凭据。 */
  const revokeBot = async (e: Env) => {
    if (!e.tokens) throw new Error('没有登记表')
    const svc = createPrincipalService({
      home: e.home,
      tokens: e.tokens,
      ledger: e.store,
      entryOf: () => [],
    })
    const r = await svc.revokeToken('tok_000000000002')
    if (!r.ok) throw new Error(r.error.message)
    return r.data.affected ?? []
  }

  test('领取的重新认证读角色文件期间撤销完成、清单为空：这次领取 401，不产生领取事件', async () => {
    let armed = 0
    let affected: unknown = null
    let e!: Env
    e = await setup({
      afterPrincipalRead: async () => {
        // 第 1 次是请求开始时的认证，第 2 次是读完请求体后的重新认证。
        if (armed > 0 && ++armed === 3) affected = await revokeBot(e)
      },
    })
    const task = await e.create()
    armed = 1
    const r = await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})
    expect(affected).toEqual([])
    expect([r.status, r.body.error.code]).toEqual([401, 'unauthorized'])
    expect(e.types(task.id)).not.toContain('task.claimed')
    expect(e.store.getTask(task.id)?.status).toBe('queued')
  })

  test('相反次序：领取先完成再撤销，清单里有这张任务', async () => {
    const e = await setup()
    const task = await e.create()
    expect((await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})).status).toBe(200)
    const affected = await revokeBot(e)
    expect(JSON.stringify(affected)).toContain(task.id)
  })

  test('建任务的内部读取期间撤销完成、清单为空：401，不建任务', async () => {
    let revoking = false
    let affected: unknown = null
    let e!: Env
    e = await setup({
      service: {
        workspaceExists: async (ws: string) => {
          if (revoking) {
            revoking = false
            affected = await revokeBot(e)
          }
          return ws === WS || ws === OTHER_WS
        },
      },
    })
    e.must(await e.setEntry('bot'))
    const seq = e.store.seq()
    revoking = true
    const r = await e.roleCall(2, 'POST', '/v1/delivery-tasks', {
      goal: 'g',
      workspace: WS,
      assignee: 'bot2',
      idempotency_key: 'k1',
    })
    expect(affected).toEqual([])
    expect([r.status, r.body.error.code]).toEqual([401, 'unauthorized'])
    expect(e.store.seq()).toBe(seq)
  })
})
