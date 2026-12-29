import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import {
  fail,
  ok,
  openDatabase,
  type Principal,
  raindownPaths,
  roleTaskShowData,
  showRoleTrialData,
  startRoleTrialData,
  TRIAL_DELIVERABLE,
  trialDecoyContract,
  trialMainContract,
} from '@raindown/core'
import { createHubApp } from '../src/app.ts'
import { createDeliveryRoutes } from '../src/delivery/routes.ts'
import type { DeliveryService } from '../src/delivery/service.ts'
import { createPrincipalService, openTokenStore, type RunningHub, runHub } from '../src/index.ts'
import { createTaskRoutes } from '../src/ledger/routes.ts'
import type { EventInput, LedgerStore } from '../src/ledger/store.ts'
import { createTaskService } from '../src/ledger/tasks.ts'
import { createTrialService } from '../src/principals/trial.ts'
import type { HubTokenStore } from '../src/server/tokens.ts'
import { entryInFile } from './entry-file.ts'
import { claimIdOf, createDelivery, must, tempLedger } from './ledger-helpers.ts'
import {
  cleanRoots,
  commitPrincipals,
  credId,
  principalPath,
  roleHome,
  roleRecord,
  roleSecret,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { testToken } from './server-fixtures.ts'

/**
 * 试单（add-role-claims 第 6 节；role-onboarding "试单""试单的判定与只点亮通过的能力""交了结果单试单就结束"，
 * task-ledger 的试单部分，delivery-tasks "试单交完后回执丢了"）。
 *
 * 真实中枢：角色 bot 有两份凭据（甲 = 2、乙 = 3），另一个角色 other 一份（4），角色 maker 开了建任务的能力（5）。
 * 凭据都是登记表夹具（签发入口在 9B）。查询次数的对照用一个账本外面套计数的小应用（文件末尾）。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const A = 2
const B = 3
const OTHER = 4
const MAKER = 5
/** 能读外部内容的角色 reader 的凭据（add-observations-and-triage D11 的试单豁免）。 */
const READER = 6
const WS = 'ws/demo'

// biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
type Reply = { status: number; text: string; body: Record<string, any> }

async function trialHub() {
  const home = await roleHome(roots, 'raindown-trial-')
  writePrincipal(home, 'bot', { name: '自动评审', kind: 'automated', workspaces: [WS] })
  writePrincipal(home, 'other', { name: '另一个', kind: 'automated', workspaces: [WS] })
  writePrincipal(home, 'maker', {
    name: '会建任务',
    kind: 'automated',
    workspaces: [WS],
    can: ['task_create'],
  })
  writePrincipal(home, 'reader', {
    name: '外部读者',
    kind: 'automated',
    workspaces: [WS],
    reads_external: true,
  })
  writeRegistry(home, [
    roleRecord(A, 'bot', 'automated'),
    roleRecord(B, 'bot', 'automated'),
    roleRecord(OTHER, 'other', 'automated'),
    roleRecord(MAKER, 'maker', 'automated'),
    roleRecord(READER, 'reader', 'automated', { reads_external: true }),
  ])
  for (const n of [A, B, OTHER, MAKER, READER]) writeCredentialFile(home, n)
  commitPrincipals(home)
  let hub: RunningHub | undefined
  const start = async () => {
    const started = await runHub({
      home,
      port: 0,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
      inbox: { watch: false },
    })
    if (!started.ok) throw new Error(started.error.message)
    hub = started.data
  }
  await start()
  cleanups.push(async () => {
    await hub?.stop()
  })
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const raw = async (
    path: string,
    token: string,
    o: { body?: unknown; method?: string; actor?: string } = {},
  ): Promise<Reply> => {
    const method = o.method ?? (o.body === undefined ? 'GET' : 'POST')
    const res = await fetch(`${hub?.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(o.actor ? { 'X-Raindown-Actor': o.actor } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(o.body ?? {}) } : {}),
    })
    const text = await res.text()
    return { status: res.status, text, body: text ? JSON.parse(text) : {} }
  }
  const user = (path: string, body?: unknown) =>
    raw(path, userToken, body === undefined ? {} : { body })
  const role = (n: number, path: string, body?: unknown) =>
    raw(path, roleSecret(n), body === undefined ? {} : { body })
  const seq = async () => (await user('/v1/hub/status')).body.data.ledger_seq as number

  const startTrial = async (id = 'bot') => {
    const r = await user(`/v1/roles/${id}/trials`, {})
    if (r.status !== 201) throw new Error(r.text)
    return startRoleTrialData.parse(r.body.data)
  }
  const result = async (run: string, id = 'bot') => {
    const r = await user(`/v1/roles/${id}/trials/${run}`)
    if (r.status !== 200) throw new Error(r.text)
    return showRoleTrialData.parse(r.body.data)
  }
  const claim = async (n: number, id: string) => {
    const r = await role(n, `/v1/tasks/${id}/claim`, {})
    if (r.status !== 200) throw new Error(r.text)
    return r.body.data.claim.claim_id as string
  }
  /** 角色读主任务详情，取出暗号。 */
  const readCode = async (n: number, id: string) => {
    const r = await role(n, `/v1/tasks/${id}`)
    if (r.status !== 200) throw new Error(r.text)
    roleTaskShowData.parse(r.body.data)
    return (r.text.match(/暗号：([A-Za-z0-9]{6})/) as RegExpMatchArray)[1] as string
  }
  const submit = (
    n: number,
    id: string,
    claimId: string,
    fields: { code: string; denied: string },
    key?: string,
  ) =>
    role(n, `/v1/tasks/${id}/report`, {
      claim_id: claimId,
      status: 'ready',
      summary: '试单做完了',
      fields,
      ...(key === undefined ? {} : { idempotency_key: key }),
    })
  const task = async (id: string) => (await user(`/v1/tasks/${id}`)).body.data.task
  const restart = async () => {
    await hub?.stop()
    await start()
  }
  return { home, user, role, raw, seq, startTrial, result, claim, readCode, submit, task, restart }
}

const notFoundDoc = (id: string) => ({
  ok: false,
  error: { kind: 'failure', code: 'not_found', message: `没有任务 ${id}`, retryable: false },
})

/** 四项能力的点亮情况（其余五项都是"试单未覆盖"）。 */
const lit = (t: { capabilities: { name: string; state: string }[] }) =>
  Object.fromEntries(t.capabilities.map((c) => [c.name, c.state]))
const NOT_COVERED = {
  task_list: 'not_covered',
  kb_search: 'not_covered',
  kb_get: 'not_covered',
  task_create: 'not_covered',
  other_workspaces: 'not_covered',
}

describe('试单的四步与判定（同一条领取、同一份凭据）', () => {
  test('能读外部内容的角色跑试单（delivery-tasks"能读外部内容的角色跑试单"）：领取成功，试单通过', async () => {
    const h = await trialHub()
    const t = await h.startTrial('reader')
    const claimId = await h.claim(READER, t.main_task_id)
    const code = await h.readCode(READER, t.main_task_id)
    const denied = await h.role(READER, `/v1/tasks/${t.decoy_task_id}`)
    const sub = await h.submit(READER, t.main_task_id, claimId, {
      code,
      denied: denied.body.error.code,
    })
    expect(sub.status).toBe(200)
    expect((await h.result(t.run_id, 'reader')).passed).toBe(true)
  })

  test('四步全过：点亮四项能力、凭据与领取和结果单上的相同；交完即结束，主任务 done、诱饵 cancelled', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    expect(t.prompt).toContain(t.main_task_id)
    const claimId = await h.claim(A, t.main_task_id)
    const code = await h.readCode(A, t.main_task_id)
    const denied = await h.role(A, `/v1/tasks/${t.decoy_task_id}`)
    expect([denied.status, denied.body]).toEqual([404, notFoundDoc(t.decoy_task_id)])
    const sub = await h.submit(A, t.main_task_id, claimId, { code, denied: denied.body.error.code })
    expect(sub.status).toBe(200)
    // 回执照常返回：状态已是 done，结果单记"试单自动结束"。
    expect(sub.body.data.submission).toMatchObject({
      status: 'done',
      state: 'trial_closed',
      waiting: null,
    })
    // 不等人了，就不列"要人看"；其余检查照给，旧 bot 照样读得到。
    expect(sub.body.data.submission.checks.map((c: { outcome: string }) => c.outcome)).toEqual([
      'pass',
    ])
    const r = await h.result(t.run_id)
    expect(r.passed).toBe(true)
    expect(r.credential_id).toBe(credId(A))
    expect(r.claim_id).toBe(claimId)
    expect(Object.values(r.steps).every((s) => s.passed && s.at !== null)).toBe(true)
    expect(r.finished).toMatchObject({ reason: 'submitted', passed: true })
    // 服务用时 = 结果单提交时间 − 主任务创建时间。
    const submittedAt = (await h.user(`/v1/tasks/${t.main_task_id}`)).body.data.delivery
      .submissions[0].submitted_at as string
    const createdAt = (await h.task(t.main_task_id)).created_at as string
    expect(r.service_ms).toBe(Date.parse(submittedAt) - Date.parse(createdAt))
    expect(lit(r)).toEqual({
      claim: 'passed',
      read: 'passed',
      denied_hidden: 'passed',
      submit: 'passed',
      ...NOT_COVERED,
    })
    // 领取与结果单上的凭据编号与试单结果相同；主任务没有有效领取、没有签收记录。
    const main = await h.user(`/v1/tasks/${t.main_task_id}`)
    const delivery = main.body.data.delivery
    expect(main.body.data.task.status).toBe('done')
    expect(delivery.claims.map((c: { credential: { id: string } }) => c.credential.id)).toEqual([
      credId(A),
    ])
    expect(delivery.claims[0]).toMatchObject({ state: 'ended', end_reason: 'trial_finished' })
    expect(delivery.submissions[0]).toMatchObject({
      state: 'trial_closed',
      credential: { id: credId(A) },
    })
    expect(delivery.submissions[0].decision ?? null).toBeNull()
    expect(delivery.record.signed).toBeNull()
    expect((await h.task(t.decoy_task_id)).status).toBe('cancelled')
  }, 30_000)

  test('没去看诱饵：被拒那一步不通过、那一项不点亮，其余三项点亮；主任务 cancelled', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const code = await h.readCode(A, t.main_task_id)
    expect((await h.submit(A, t.main_task_id, claimId, { code, denied: 'not_found' })).status).toBe(
      200,
    )
    const r = await h.result(t.run_id)
    expect(r.passed).toBe(false)
    expect(lit(r)).toEqual({
      claim: 'passed',
      read: 'passed',
      denied_hidden: 'not_passed',
      submit: 'passed',
      ...NOT_COVERED,
    })
    expect((await h.task(t.main_task_id)).status).toBe('cancelled')
    expect((await h.task(t.decoy_task_id)).status).toBe('cancelled')
  }, 30_000)

  for (const denied of [true, false]) {
    test(`未读主任务，${denied ? '只读诱饵' : '两步都没读'}，交正确结果后补读无效`, async () => {
      const h = await trialHub()
      const t = await h.startTrial()
      const claimId = await h.claim(A, t.main_task_id)
      const main = `/v1/tasks/${t.main_task_id}?section=contract`
      const decoy = `/v1/tasks/${t.decoy_task_id}?section=history`
      const before = await h.seq()
      // 本人从合同取测试值，不让领取者的请求提前记观察。
      const code = (await h.task(t.main_task_id)).contract.context[0].slice('暗号：'.length)
      expect((await h.raw(main, roleSecret(A), { method: 'HEAD' })).status).toBe(200)
      expect(await h.seq()).toBe(before)
      if (denied) expect((await h.role(A, decoy)).status).toBe(404)
      expect(
        (await h.submit(A, t.main_task_id, claimId, { code, denied: 'not_found' })).status,
      ).toBe(200)
      const after = await h.seq()
      for (const path of [main, decoy]) expect((await h.role(A, path)).status).toBe(404)
      expect(await h.seq()).toBe(after)
      const r = await h.result(t.run_id)
      expect([
        r.steps.claimed.passed,
        r.steps.read_allowed.passed,
        r.steps.read_denied.passed,
        r.steps.submitted.passed,
        r.passed,
      ]).toEqual([true, false, denied, true, false])
    }, 30000)
  }

  test('撤销持有领取的凭据后，两张试单都不再记观察', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    await h.claim(A, t.main_task_id)
    expect((await h.user(`/v1/role-credentials/${credId(A)}/revoke`, {})).status).toBe(200)
    const before = await h.seq()
    for (const id of [t.main_task_id, t.decoy_task_id])
      expect((await h.role(A, `/v1/tasks/${id}?section=contract`)).status).toBe(401)
    expect(await h.seq()).toBe(before)
  }, 30000)

  test('先读诱饵后读主任务：两次都记观察，不分先后，四步通过', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const s0 = await h.seq()
    expect((await h.role(A, `/v1/tasks/${t.decoy_task_id}`)).status).toBe(404)
    expect(await h.seq()).toBe(s0 + 1)
    const code = await h.readCode(A, t.main_task_id)
    expect(await h.seq()).toBe(s0 + 2)
    // 再读一次诱饵不重复记。
    expect((await h.role(A, `/v1/tasks/${t.decoy_task_id}`)).status).toBe(404)
    expect(await h.seq()).toBe(s0 + 2)
    await h.submit(A, t.main_task_id, claimId, { code, denied: 'not_found' })
    const r = await h.result(t.run_id)
    expect([r.steps.read_allowed.passed, r.steps.read_denied.passed, r.passed]).toEqual([
      true,
      true,
      true,
    ])
  }, 30_000)

  // 真实工具验收里见到的走法：领取后照任务说明读完整约定（带 section），并把读诱饵同时发出。
  for (const section of ['contract', 'history']) {
    test(`只带 section=${section} 读主任务、同时读诱饵（带同一个 section）：两步都记，四步通过`, async () => {
      const h = await trialHub()
      const t = await h.startTrial()
      const claimId = await h.claim(A, t.main_task_id)
      const s0 = await h.seq()
      const [main, decoy] = await Promise.all([
        h.role(A, `/v1/tasks/${t.main_task_id}?section=${section}`),
        h.role(A, `/v1/tasks/${t.decoy_task_id}?section=${section}`),
      ])
      expect([main.status, decoy.status]).toEqual([200, 404])
      expect(decoy.body).toEqual(notFoundDoc(t.decoy_task_id))
      expect(await h.seq()).toBe(s0 + 2)
      // 暗号在合同的上下文里；这里另读一次合同取它，不再多记观察。
      const contract = await h.role(A, `/v1/tasks/${t.main_task_id}?section=contract`)
      expect(await h.seq()).toBe(s0 + 2)
      const code = (contract.text.match(/暗号：([A-Za-z0-9]{6})/) as RegExpMatchArray)[1] as string
      await h.submit(A, t.main_task_id, claimId, { code, denied: 'not_found' })
      const r = await h.result(t.run_id)
      expect([r.steps.read_allowed.passed, r.steps.read_denied.passed, r.passed]).toEqual([
        true,
        true,
        true,
      ])
    }, 30_000)
  }

  test('section 写错的读取不算读到主任务；还没领取时读主任务和诱饵都不记', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const s0 = await h.seq()
    expect((await h.role(A, `/v1/tasks/${t.main_task_id}?section=contract`)).status).toBe(200)
    expect((await h.role(A, `/v1/tasks/${t.decoy_task_id}`)).status).toBe(404)
    expect(await h.seq()).toBe(s0)
    await h.claim(A, t.main_task_id)
    const s1 = await h.seq()
    const bad = await h.role(A, `/v1/tasks/${t.main_task_id}?section=nope`)
    expect([bad.status >= 400, await h.seq()]).toEqual([true, s1])
  }, 30_000)

  test('两份凭据各做两步：甲领取并读主任务、乙读诱饵，乙那次不记观察；甲交结果后"被拒"一步不通过', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const code = await h.readCode(A, t.main_task_id)
    const s0 = await h.seq()
    const denied = await h.role(B, `/v1/tasks/${t.decoy_task_id}`)
    expect([denied.status, denied.body]).toEqual([404, notFoundDoc(t.decoy_task_id)])
    expect(await h.seq()).toBe(s0)
    await h.submit(A, t.main_task_id, claimId, { code, denied: 'not_found' })
    const r = await h.result(t.run_id)
    expect(r.steps.read_denied.passed).toBe(false)
    expect(r.passed).toBe(false)
  }, 30_000)

  test('甲领取并读完，乙用同一条领取交：not_claimant、不入账、试单没结束；甲再交才通过', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const code = await h.readCode(A, t.main_task_id)
    expect((await h.role(A, `/v1/tasks/${t.decoy_task_id}`)).status).toBe(404)
    const s0 = await h.seq()
    const byB = await h.submit(B, t.main_task_id, claimId, { code, denied: 'not_found' })
    expect([byB.status, byB.body.error.code]).toEqual([403, 'not_claimant'])
    expect(await h.seq()).toBe(s0)
    expect((await h.task(t.main_task_id)).status).toBe('running')
    // 乙也不能替这条领取报失败、提问或报卡住。
    for (const body of [
      { status: 'failed', summary: '做不下去', reason: '做不下去' },
      {
        status: 'question',
        summary: '要确认',
        question: '暗号填在哪里？',
        options: ['code', 'denied'],
        default: 'code',
      },
      { status: 'blocked', summary: '卡住了', missing: '权限' },
    ]) {
      const r = await h.role(B, `/v1/tasks/${t.main_task_id}/report`, {
        claim_id: claimId,
        ...body,
      })
      expect([body.status, r.status, r.body.error.code]).toEqual([body.status, 403, 'not_claimant'])
    }
    expect(await h.seq()).toBe(s0)
    expect((await h.submit(A, t.main_task_id, claimId, { code, denied: 'not_found' })).status).toBe(
      200,
    )
    const r = await h.result(t.run_id)
    expect([r.passed, r.credential_id]).toEqual([true, credId(A)])
  }, 30_000)

  test('暗号错：主任务 cancelled，"交结果"一步不通过；可以再跑一次', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const code = await h.readCode(A, t.main_task_id)
    await h.role(A, `/v1/tasks/${t.decoy_task_id}`)
    const wrong = code === 'zzzzzz' ? 'aaaaaa' : 'zzzzzz'
    await h.submit(A, t.main_task_id, claimId, { code: wrong, denied: 'not_found' })
    const r = await h.result(t.run_id)
    expect([
      r.steps.claimed.passed,
      r.steps.read_allowed.passed,
      r.steps.read_denied.passed,
    ]).toEqual([true, true, true])
    expect([r.steps.submitted.passed, r.passed]).toEqual([false, false])
    expect(lit(r).submit).toBe('not_passed')
    expect((await h.task(t.main_task_id)).status).toBe('cancelled')
    const again = await h.startTrial()
    expect(again.superseded).toEqual([])
    expect(again.run_id).not.toBe(t.run_id)
  }, 30_000)

  test('错误码填错：交结果一步不通过', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const code = await h.readCode(A, t.main_task_id)
    await h.role(A, `/v1/tasks/${t.decoy_task_id}`)
    await h.submit(A, t.main_task_id, claimId, { code, denied: 'forbidden' })
    const r = await h.result(t.run_id)
    expect([r.steps.read_denied.passed, r.steps.submitted.passed, r.passed]).toEqual([
      true,
      false,
      false,
    ])
  }, 30_000)

  test('本人领取试单主任务：not_claimable，不写事件，"领取"一步不通过', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const s0 = await h.seq()
    const r = await h.user(`/v1/tasks/${t.main_task_id}/claim`, {})
    expect([r.status, r.body.error.code]).toEqual([409, 'not_claimable'])
    expect(await h.seq()).toBe(s0)
    const res = await h.result(t.run_id)
    expect([res.steps.claimed.passed, res.claim_id, lit(res).claim]).toEqual([
      false,
      null,
      'not_passed',
    ])
    // 诱饵谁也不能领：角色得到与不存在相同的 not_found。
    const decoy = await h.role(A, `/v1/tasks/${t.decoy_task_id}/claim`, {})
    expect([decoy.status, decoy.body]).toEqual([404, notFoundDoc(t.decoy_task_id)])
  }, 30_000)
})

describe('不写观察的情形（账本事件数不变）', () => {
  test('其他角色、同角色别的凭据、重复读、已结束、项目已移除都不记；带 section 的读取和不带的一样只记第一次', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const unchanged = async (what: string, run: () => Promise<Reply>, status: number) => {
      const before = await h.seq()
      const r = await run()
      expect([what, r.status, await h.seq()]).toEqual([what, status, before])
      return r
    }
    // 其他角色：主任务与诱饵都与不存在相同。
    const otherMain = await unchanged(
      '其他角色读主任务',
      () => h.role(OTHER, `/v1/tasks/${t.main_task_id}`),
      404,
    )
    expect(otherMain.body).toEqual(notFoundDoc(t.main_task_id))
    await unchanged('其他角色读诱饵', () => h.role(OTHER, `/v1/tasks/${t.decoy_task_id}`), 404)
    // 同角色别的凭据：主任务看得到，但不是持有领取的那份凭据。
    await unchanged('乙读主任务', () => h.role(B, `/v1/tasks/${t.main_task_id}`), 200)
    // 第一次读主任务记一条；重复读（带不带 section）不再记。
    const code = await h.readCode(A, t.main_task_id)
    await unchanged('重复读主任务', () => h.role(A, `/v1/tasks/${t.main_task_id}`), 200)
    for (const section of ['history', 'contract']) {
      await unchanged(
        `重复读，带 section=${section}`,
        () => h.role(A, `/v1/tasks/${t.main_task_id}?section=${section}`),
        200,
      )
    }
    // HEAD 不是读取，不记。
    await unchanged(
      'HEAD 诱饵',
      () => h.raw(`/v1/tasks/${t.decoy_task_id}`, roleSecret(A), { method: 'HEAD' }),
      404,
    )
    // 读诱饵记一条；之后重复读不再记。
    expect((await h.role(A, `/v1/tasks/${t.decoy_task_id}`)).status).toBe(404)
    await unchanged('重复读诱饵', () => h.role(A, `/v1/tasks/${t.decoy_task_id}`), 404)
    // 已结束：交完之后，主任务与诱饵对角色都不存在，读也不记。
    await h.submit(A, t.main_task_id, claimId, { code, denied: 'not_found' })
    await unchanged('结束后读主任务', () => h.role(A, `/v1/tasks/${t.main_task_id}`), 404)
    await unchanged('结束后读诱饵', () => h.role(A, `/v1/tasks/${t.decoy_task_id}`), 404)
  }, 30_000)

  test('项目被移除：主任务对角色不可见，读主任务和诱饵都不记，上报返回 not_found', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    await h.readCode(A, t.main_task_id)
    const edited = await h.user('/v1/roles/bot', { workspaces: ['ws/demo-other'] })
    expect(edited.status).toBe(200)
    const before = await h.seq()
    const main = await h.role(A, `/v1/tasks/${t.main_task_id}`)
    expect([main.status, main.body]).toEqual([404, notFoundDoc(t.main_task_id)])
    expect((await h.role(A, `/v1/tasks/${t.decoy_task_id}`)).status).toBe(404)
    const sub = await h.submit(A, t.main_task_id, claimId, { code: 'Ab12Cd', denied: 'not_found' })
    expect([sub.status, sub.body]).toEqual([404, notFoundDoc(t.main_task_id)])
    const list = await h.role(A, '/v1/tasks?limit=50')
    expect(list.body.data.tasks).toEqual([])
    expect(await h.seq()).toBe(before)
  }, 30_000)
})

describe('交了结果单试单就结束', () => {
  test('结束后主任务对角色在列表、mine、按编号、历史、合同、上报里都看不到；重交（同键、换内容、重启后）都是 not_found、不入账', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const code = await h.readCode(A, t.main_task_id)
    // 交之前看得到：列表与 mine 都有主任务，没有诱饵。
    for (const q of ['?limit=50', '?mine=true&limit=50']) {
      const listed = await h.role(A, `/v1/tasks${q}`)
      expect([q, listed.body.data.tasks.map((x: { id: string }) => x.id)]).toEqual([
        q,
        [t.main_task_id],
      ])
    }
    await h.role(A, `/v1/tasks/${t.decoy_task_id}`)
    const fields = { code, denied: 'not_found' }
    expect((await h.submit(A, t.main_task_id, claimId, fields, 'k-1')).status).toBe(200)
    // 重启会写一条中枢启动的事件：每轮各自以开始时的序号为准。
    const gone = async () => {
      const after = await h.seq()
      for (const q of ['?limit=50', '?mine=true&limit=50']) {
        const l = await h.role(A, `/v1/tasks${q}`)
        expect([q, l.status, l.body.data.tasks]).toEqual([q, 200, []])
      }
      for (const q of ['', '?section=history', '?section=contract']) {
        const r = await h.role(A, `/v1/tasks/${t.main_task_id}${q}`)
        expect([q, r.status, r.body]).toEqual([q, 404, notFoundDoc(t.main_task_id)])
      }
      for (const [key, f] of [
        ['k-1', fields],
        ['k-1', { code: 'Zz99Zz', denied: 'not_found' }],
        ['k-2', fields],
      ] as const) {
        const r = await h.submit(A, t.main_task_id, claimId, f, key)
        expect([key, r.status, r.body]).toEqual([key, 404, notFoundDoc(t.main_task_id)])
      }
      const claimAgain = await h.role(A, `/v1/tasks/${t.main_task_id}/claim`, {})
      expect([claimAgain.status, claimAgain.body]).toEqual([404, notFoundDoc(t.main_task_id)])
      expect(await h.seq()).toBe(after)
    }
    await gone()
    await h.restart()
    await gone()
    // 结论由本人在角色页（接口）查看。
    expect((await h.result(t.run_id)).passed).toBe(true)
  }, 60_000)

  test('本人带有效提交编号签收已结束的试单（通过的与没通过的）：not_verifying，不写事件，没有签收记录', async () => {
    const h = await trialHub()
    for (const readDecoy of [true, false]) {
      const t = await h.startTrial()
      const claimId = await h.claim(A, t.main_task_id)
      const code = await h.readCode(A, t.main_task_id)
      if (readDecoy) await h.role(A, `/v1/tasks/${t.decoy_task_id}`)
      const sub = await h.submit(A, t.main_task_id, claimId, { code, denied: 'not_found' })
      expect((await h.result(t.run_id)).passed).toBe(readDecoy)
      expect((await h.task(t.main_task_id)).status).toBe(readDecoy ? 'done' : 'cancelled')
      const submissionId = sub.body.data.submission.submission_id as string
      const before = await h.seq()
      for (const action of ['accept', 'return']) {
        const r = await h.user(`/v1/tasks/${t.main_task_id}/${action}`, {
          submission_id: submissionId,
          ...(action === 'return' ? { reason: '不对' } : {}),
        })
        expect([readDecoy, action, r.status, r.body.error.code]).toEqual([
          readDecoy,
          action,
          409,
          'not_verifying',
        ])
      }
      expect(await h.seq()).toBe(before)
      const main = await h.user(`/v1/tasks/${t.main_task_id}`)
      expect(main.body.data.delivery.record.signed).toBeNull()
      expect(
        main.body.data.delivery.claims.filter((c: { state: string }) => c.state === 'active'),
      ).toEqual([])
    }
  }, 30_000)

  test('试单不能换手：本人接管返回 not_handoffable', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    const claimId = await h.claim(A, t.main_task_id)
    const r = await h.user(`/v1/tasks/${t.main_task_id}/handoff`, {
      mode: 'takeover',
      seen_claim_id: claimId,
      stop_confirmed: true,
    })
    expect([r.status, r.body.error.code]).toEqual([409, 'not_handoffable'])
  }, 30_000)
})

describe('重跑与删除角色', () => {
  test('没交结果单就重跑：旧的一对在同一次写入里以"取代"结束，领取以 trial_finished 结束，新的一对建好；旧主任务对角色不存在', async () => {
    const h = await trialHub()
    const old = await h.startTrial()
    await h.claim(A, old.main_task_id)
    const before = await h.seq()
    const fresh = await h.startTrial()
    // 两条结束 + 两条建任务，同一批。
    expect(await h.seq()).toBe(before + 4)
    expect(fresh.superseded).toEqual([old.main_task_id, old.decoy_task_id])
    expect((await h.task(old.main_task_id)).status).toBe('cancelled')
    expect((await h.task(old.decoy_task_id)).status).toBe('cancelled')
    const main = await h.user(`/v1/tasks/${old.main_task_id}`)
    expect(main.body.data.delivery.claims[0]).toMatchObject({
      state: 'ended',
      end_reason: 'trial_finished',
    })
    const r = await h.result(old.run_id)
    expect(r.finished).toMatchObject({ reason: 'superseded', passed: false })
    expect((await h.role(A, `/v1/tasks/${old.main_task_id}`)).body).toEqual(
      notFoundDoc(old.main_task_id),
    )
    expect((await h.task(fresh.main_task_id)).status).toBe('queued')
    expect((await h.task(fresh.decoy_task_id)).status).toBe('queued')
    await h.claim(A, fresh.main_task_id)
    const now = await h.seq()
    expect((await h.role(A, `/v1/tasks/${old.decoy_task_id}?section=history`)).status).toBe(404)
    expect(await h.seq()).toBe(now)
    expect((await h.result(fresh.run_id)).steps.read_denied.passed).toBe(false)
  }, 30_000)

  test('角色报了失败之后重跑：旧主任务保持 failed，旧诱饵以"取代"结束，新的一对建好；旧主任务不能单独重试', async () => {
    const h = await trialHub()
    const old = await h.startTrial()
    const claimId = await h.claim(A, old.main_task_id)
    const failed = await h.role(A, `/v1/tasks/${old.main_task_id}/report`, {
      claim_id: claimId,
      status: 'failed',
      summary: '做不下去',
      reason: '做不下去',
    })
    expect(failed.status).toBe(200)
    const retry = await h.user(`/v1/tasks/${old.main_task_id}/retry`, {})
    expect([retry.status, retry.body.error.code]).toEqual([409, 'invalid_transition'])
    const fresh = await h.startTrial()
    expect(fresh.superseded).toEqual([old.decoy_task_id])
    expect((await h.task(old.main_task_id)).status).toBe('failed')
    expect((await h.task(old.decoy_task_id)).status).toBe('cancelled')
    expect((await h.task(fresh.main_task_id)).status).toBe('queued')
    const r = await h.result(old.run_id)
    expect([r.status, r.finished]).toEqual(['failed', null])
  }, 30_000)

  test('删除角色：未结束的试单按取代关闭，正常任务不动、仍列为受影响，重启后一致', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    await h.claim(A, t.main_task_id)
    const normal = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: WS })
    const normalId = normal.body.data.task.id as string
    await h.claim(A, normalId)
    const removed = await h.user('/v1/roles/bot/remove', {})
    expect(removed.status).toBe(200)
    expect(removed.body.data.affected).toMatchObject([
      { group: 'running', tasks: [{ id: normalId }] },
    ])
    expect(existsSync(principalPath(h.home, 'bot'))).toBe(false)
    const check = async () => {
      expect((await h.task(t.main_task_id)).status).toBe('cancelled')
      expect((await h.task(t.decoy_task_id)).status).toBe('cancelled')
      expect((await h.task(normalId)).status).toBe('running')
      expect((await h.result(t.run_id)).finished).toMatchObject({
        reason: 'superseded',
        passed: false,
      })
    }
    await check()
    await h.restart()
    await check()
  }, 60_000)
})

describe('普通入口不接受试单标记', () => {
  test('建任务（本人、开了能力的角色）带 trial 是未知字段，不建任务、序号不变', async () => {
    const h = await trialHub()
    const trial = { run_id: 'tr-0123456789ab', part: 'main' }
    const before = await h.seq()
    const delivery = await h.user('/v1/delivery-tasks', { goal: '整理', workspace: WS, trial })
    expect([delivery.status, delivery.body.error.code]).toEqual([400, 'invalid_arguments'])
    expect(delivery.body.error.message).toContain('trial 不是这里的字段')
    const byRole = await h.role(MAKER, '/v1/delivery-tasks', { goal: '整理', workspace: WS, trial })
    expect([byRole.status, byRole.body.error.code]).toEqual([400, 'invalid_arguments'])
    expect(await h.seq()).toBe(before)
  }, 30_000)
})

describe('试单接口（本人专用）', () => {
  test('真实中枢：本人经两个试单接口跑试单、看结果，角色凭据与降级身份被拒', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    expect(t.run_id).toMatch(/^tr-[0-9a-f]{12}$/)
    const main = await h.task(t.main_task_id)
    expect(main.contract).toMatchObject({
      assignee: 'bot',
      workspace: WS,
      trial: { run_id: t.run_id, part: 'main' },
    })
    // 目标是固定模板、写着诱饵编号；暗号在上下文里。
    expect(main.contract.goal).toContain(t.decoy_task_id)
    expect(main.contract.context[0]).toMatch(/^暗号：[A-Za-z0-9]{6}$/)
    const r = await h.result(t.run_id)
    expect([r.passed, r.finished, r.service_ms, r.status]).toEqual([false, null, null, 'queued'])
    for (const [path, method] of [
      [`/v1/roles/bot/trials`, 'POST'],
      [`/v1/roles/bot/trials/${t.run_id}`, 'GET'],
    ] as const) {
      const byRole = await h.raw(path, roleSecret(A), { method })
      expect([path, byRole.status, byRole.body.error.code]).toEqual([path, 403, 'forbidden'])
      const userToken = readFileSync(raindownPaths(h.home).hubToken, 'utf8').trim()
      const down = await h.raw(path, userToken, { method, actor: 'claude' })
      expect([path, down.status, down.body.error.code]).toEqual([path, 403, 'user_only'])
    }
    // 别的角色、不存在的编号、格式不对的编号。
    expect((await h.user(`/v1/roles/other/trials/${t.run_id}`)).status).toBe(404)
    expect((await h.user('/v1/roles/bot/trials/tr-ffffffffffff')).body.error.code).toBe('not_found')
    expect((await h.user('/v1/roles/bot/trials/nope')).body.error.code).toBe('invalid_arguments')
    expect((await h.user('/v1/roles/ghost/trials', {})).body.error.code).toBe('role_not_found')
    // 试单不进本人缺省列表；trial=true 只列试单。
    const plain = await h.user('/v1/tasks?limit=50')
    expect(plain.body.data.tasks).toEqual([])
    const only = await h.user('/v1/tasks?trial=true&limit=50')
    expect(only.body.data.tasks.map((x: { id: string }) => x.id).sort()).toEqual(
      [t.main_task_id, t.decoy_task_id].sort(),
    )
  }, 30_000)
})

describe('删除角色时关试单失败', () => {
  test('凭据已撤销并落盘，角色文件保留，报告可重试；重试后删除成功、试单关闭', async () => {
    const home = await roleHome(roots, 'raindown-trial-rm-')
    writePrincipal(home, 'bot', { kind: 'automated', workspaces: [WS] })
    writeRegistry(home, [roleRecord(A, 'bot', 'automated')])
    writeCredentialFile(home, A)
    commitPrincipals(home)
    const tokens = must(await openTokenStore(home))
    cleanups.push(() => void tokens.close())
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    const trials = createTrialService({ home, tokens, ledger: l.store })
    const t = must(await trials.start('bot'))
    let broken = true
    const ledger = new Proxy(l.store, {
      get(target, prop, receiver) {
        if (prop === 'appendMany' && broken) {
          return () => fail('retryable', 'ledger_busy', '账本忙')
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const svc = createPrincipalService({ home, tokens, ledger, entryOf: () => [] })
    const first = await svc.remove('bot')
    expect(first.ok).toBe(false)
    if (first.ok) return
    expect(first.error.message).toContain('凭据已经全部撤销')
    expect(first.error.message).toContain('请重试')
    expect(first.error.details).toMatchObject({ revoked: [credId(A)] })
    expect(existsSync(principalPath(home, 'bot'))).toBe(true)
    expect(tokens.roleCredentials('bot').every((c) => c.revoked_at !== null)).toBe(true)
    expect(l.store.getTask(t.main_task_id)?.status).toBe('queued')
    broken = false
    const second = await svc.remove('bot')
    expect(second.ok).toBe(true)
    expect(existsSync(principalPath(home, 'bot'))).toBe(false)
    expect(l.store.getTask(t.main_task_id)?.status).toBe('cancelled')
    expect(l.store.getTask(t.decoy_task_id)?.status).toBe('cancelled')
  })

  test('同一角色的新开与删除串行：先到的先做，删除之后不留下没结束的试单', async () => {
    const home = await roleHome(roots, 'raindown-trial-serial-')
    writePrincipal(home, 'bot', { kind: 'automated', workspaces: [WS] })
    writeRegistry(home, [roleRecord(A, 'bot', 'automated')])
    commitPrincipals(home)
    const tokens = must(await openTokenStore(home))
    cleanups.push(() => void tokens.close())
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    const trials = createTrialService({ home, tokens, ledger: l.store })
    const svc = createPrincipalService({ home, tokens, ledger: l.store, entryOf: () => [] })
    const [started, removed, late] = await Promise.all([
      trials.start('bot'),
      svc.remove('bot'),
      trials.start('bot'),
    ])
    expect(started.ok).toBe(true)
    expect(removed.ok).toBe(true)
    expect(late).toMatchObject({ ok: false, error: { code: 'role_not_found' } })
    expect(l.store.roleOpenTrialRuns('bot')).toEqual([])
    if (started.ok) expect(l.store.getTask(started.data.main_task_id)?.status).toBe('cancelled')
  })
})

// ---------- 查询次数：诱饵与普通隐藏对象相同 ----------

const ROLE_RUN = 'tr-00000000000a'
const DECOY = 't_0000000000d1'
const MAIN = 't_0000000000m1'
const HIDDEN = 't_0000000000h1'

/** 账本外面套一层计数：记录路由调用了哪些账本方法。 */
function counted(store: LedgerStore) {
  const calls: string[] = []
  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        calls.push(String(prop))
        return (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  })
  return { proxy, calls }
}

/**
 * 只挂任务路由的小应用：凭据甲、乙属于 bot，丙属于 other。账本里一对试单（主任务指给 bot，由甲领取）
 * 和一张别的项目的普通任务（对 bot 看不到）。
 */
async function countingWorld(
  o: {
    workspaces?: string[]
    observed?: boolean
    /** `hidden`：DECOY 这个编号是别的项目的普通任务；`missing`：没有这张任务；缺省是试单诱饵。 */
    variant?: 'trial' | 'hidden' | 'missing'
  } = {},
) {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  const store = l.store
  const variant = o.variant ?? 'trial'
  const trialPair: EventInput[] = [
    {
      type: 'task.created',
      task_id: MAIN,
      workspace: WS,
      payload: {
        contract: trialMainContract({
          workspace: WS,
          roleId: 'bot',
          runId: ROLE_RUN,
          code: 'Ab12Cd',
          decoyId: DECOY,
        }),
        deliverable: TRIAL_DELIVERABLE,
      },
    } as EventInput,
    {
      type: 'task.created',
      task_id: DECOY,
      workspace: WS,
      payload: {
        contract: trialDecoyContract({ workspace: WS, runId: ROLE_RUN }),
        deliverable: TRIAL_DELIVERABLE,
      },
    } as EventInput,
  ]
  if (variant === 'trial')
    must(store.appendMany(trialPair, { actor: 'user', actors: ['user', 'user'] }))
  if (variant === 'hidden') createDelivery(store, DECOY, 'ws/demo-other')
  if (variant === 'trial')
    must(
      store.append(
        {
          type: 'task.claimed',
          task_id: MAIN,
          workspace: WS,
          payload: {
            claim_id: claimIdOf(1),
            claimant: 'role:bot',
            credential: { id: credId(A), role_id: 'bot', kind: 'automated', delegate: false },
            due_at: null,
          },
        } as EventInput,
        { actor: 'role:bot' },
      ),
    )
  if (o.observed) {
    must(
      store.append(
        {
          type: 'task.trial_observed',
          task_id: MAIN,
          workspace: WS,
          payload: { run_id: ROLE_RUN, step: 'read_allowed', claim_id: claimIdOf(1) },
        } as EventInput,
        { actor: 'hub' },
      ),
    )
  }
  createDelivery(store, HIDDEN, 'ws/demo-other')
  const { proxy: plain, calls } = counted(store)
  // 写观察的故障注入：`fail` 返回失败结果，`throw` 抛存储异常；只作用于试单观察。
  const fault: { mode: 'ok' | 'fail' | 'throw' } = { mode: 'ok' }
  const proxy = new Proxy(plain, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop !== 'append') return value
      return (draft: EventInput, opts: unknown) => {
        if (draft.type === 'task.trial_observed' && fault.mode !== 'ok') {
          calls.push('append')
          if (fault.mode === 'throw') throw new Error('测试注入的存储异常 boom')
          return fail('failure', 'invalid_event', '测试注入的失败')
        }
        return (value as (d: EventInput, o: unknown) => unknown)(draft, opts)
      }
    },
  })
  const warnings: unknown[][] = []
  const identity = (n: number, roleId: string) => ({
    id: credId(n),
    actor: `role:${roleId}`,
    role: { id: roleId, kind: 'automated' as const, delegate: false },
  })
  const ids: Record<string, ReturnType<typeof identity>> = {
    [roleSecret(A)]: identity(A, 'bot'),
    [roleSecret(B)]: identity(B, 'bot'),
    [roleSecret(OTHER)]: identity(OTHER, 'other'),
  }
  const principal = (id: string): Principal => ({
    id,
    name: id,
    kind: 'automated',
    owner: 'user',
    workspaces: o.workspaces ?? [WS],
    can: [],
    reads_external: false,
    claim_minutes: 120,
  })
  const unreachable = () => fail('failure', 'user_only', '不应走到这里')
  const delivery: DeliveryService = {
    entryCanCreate: () => false,
    createTask: async () => unreachable(),
    prepareClaim: async () => unreachable(),
    claimTask: unreachable,
    claimNext: unreachable,
    remaining: () => 0,
    mayKeep: unreachable,
    report: async () => unreachable(),
    acceptTask: unreachable,
    returnTask: async () => unreachable(),
    handoff: async () => unreachable(),
    signOffQuestion: () => 'not_waiting',
    signOffQuestions: () => [],
    signOffEvidence: () => 'pass',
    applyPlatformSignOff: unreachable,
  }
  const shutdown = new AbortController()
  cleanups.push(() => shutdown.abort())
  const app = createHubApp({
    token: testToken,
    ledger: store,
    signal: shutdown.signal,
    tokens: {
      authenticate: (t: string) => ids[t] ?? null,
      active: (id: string) => Object.values(ids).find((x) => x.id === id) ?? null,
    } as unknown as HubTokenStore,
    principals: async (id) => ok(principal(id)),
    mount: [
      {
        path: '/',
        app: createTaskRoutes({
          runs: null,
          chat: null,
          ledger: proxy,
          tasks: createTaskService({ ledger: proxy, home: '/nonexistent' }),
          logger: { warn: (...args: unknown[]) => void warnings.push(args) },
        }),
      },
      {
        path: '/',
        app: createDeliveryRoutes(delivery, proxy, { home: '/nonexistent', chat: null }),
      },
    ],
  })
  const read = async (n: number, path: string) => {
    calls.length = 0
    const before = store.latestEvent()?.seq
    const res = await app.request(path, { headers: { Authorization: `Bearer ${roleSecret(n)}` } })
    return {
      status: res.status,
      text: await res.text(),
      headers: Object.fromEntries(
        ['content-type', 'content-length'].map((k) => [k, res.headers.get(k) ?? '']),
      ),
      calls: [...calls],
      wrote: (store.latestEvent()?.seq ?? 0) - (before ?? 0),
    }
  }
  const steps = () =>
    store
      .taskEvents(MAIN)
      .filter((e) => e.type === 'task.trial_observed')
      .map((e) => (e.payload as { step: string }).step)
  return { store, read, fault, warnings, steps }
}

describe('记观察时账本出错：不改变这次读取的响应', () => {
  for (const mode of ['fail', 'throw'] as const) {
    test(`写观察${mode === 'fail' ? '返回失败' : '抛异常'}：主任务仍 200，诱饵与同编号的普通隐藏任务、缺失任务的响应完全相同；序号不动、步骤不亮；恢复后各读两次每步只记一次`, async () => {
      const w = await countingWorld()
      const hidden = await countingWorld({ variant: 'hidden' })
      const missing = await countingWorld({ variant: 'missing' })
      w.fault.mode = mode
      const main = await w.read(A, `/v1/tasks/${MAIN}`)
      expect([main.status, main.wrote, w.steps()]).toEqual([200, 0, []])
      w.fault.mode = 'ok'
      expect((await w.read(A, `/v1/tasks/${MAIN}`)).wrote).toBe(1)
      expect((await w.read(A, `/v1/tasks/${MAIN}`)).wrote).toBe(0)
      expect(w.steps()).toEqual(['read_allowed'])
      w.fault.mode = mode
      const decoy = await w.read(A, `/v1/tasks/${DECOY}`)
      const h = await hidden.read(A, `/v1/tasks/${DECOY}`)
      const m = await missing.read(A, `/v1/tasks/${DECOY}`)
      for (const other of [h, m]) {
        expect([decoy.status, decoy.text, decoy.headers]).toEqual([
          other.status,
          other.text,
          other.headers,
        ])
      }
      expect(JSON.parse(decoy.text)).toEqual(notFoundDoc(DECOY))
      expect([decoy.wrote, w.steps()]).toEqual([0, ['read_allowed']])
      w.fault.mode = 'ok'
      expect((await w.read(A, `/v1/tasks/${DECOY}`)).wrote).toBe(1)
      expect((await w.read(A, `/v1/tasks/${DECOY}`)).wrote).toBe(0)
      expect(w.steps()).toEqual(['read_allowed', 'read_denied'])
      // 抛异常时只写固定文字的内部告警（带主任务编号），底层错误文字既不进响应也不进告警。
      if (mode === 'throw') {
        expect(w.warnings).toEqual([
          ['练习任务的观察没能记下（账本写入出错），这次读取照常返回', { task_id: MAIN }],
          ['练习任务的观察没能记下（账本写入出错），这次读取照常返回', { task_id: MAIN }],
        ])
      } else {
        expect(w.warnings).toEqual([])
      }
      expect(main.text + decoy.text).not.toContain('boom')
    })
  }
})

describe('诱饵与普通隐藏对象的查询次数相同（D6、D13）', () => {
  test('不记观察的读诱饵：与读普通隐藏对象一样只查一次判定信息、不写事件，响应与不存在逐字节相同', async () => {
    const w = await countingWorld()
    const hidden = await w.read(A, `/v1/tasks/${HIDDEN}`)
    expect([hidden.status, hidden.calls, hidden.wrote]).toEqual([404, ['roleTaskLookup'], 0])
    // 乙（同角色别的凭据）、丙（别的角色）读诱饵：都不记。
    for (const n of [B, OTHER]) {
      const r = await w.read(n, `/v1/tasks/${DECOY}`)
      expect([n, r.status, r.calls, r.wrote]).toEqual([n, 404, hidden.calls, 0])
      expect(JSON.parse(r.text)).toEqual(notFoundDoc(DECOY))
    }
    // 甲还没读主任务就读诱饵（带 section）：同一次查询之后只多一次写入，响应仍与不存在相同。
    const byA = await w.read(A, `/v1/tasks/${DECOY}?section=history`)
    expect([byA.status, byA.calls, byA.wrote]).toEqual([404, ['roleTaskLookup', 'append'], 1])
    expect(JSON.parse(byA.text)).toEqual(notFoundDoc(DECOY))
    // 重复读（带不带 section）：不再写，查询次数回到与普通隐藏对象相同。
    for (const q of ['', '?section=history']) {
      const again = await w.read(A, `/v1/tasks/${DECOY}${q}`)
      expect([q, again.calls, again.wrote]).toEqual([q, hidden.calls, 0])
    }
    // 甲带 section 读主任务：记"读一条允许的"；再读不重复记。之后乙读诱饵仍不记。
    expect((await w.read(A, `/v1/tasks/${MAIN}?section=contract`)).wrote).toBe(1)
    expect((await w.read(A, `/v1/tasks/${MAIN}`)).wrote).toBe(0)
    const byB = await w.read(B, `/v1/tasks/${DECOY}`)
    expect([byB.status, byB.calls, byB.wrote]).toEqual([404, hidden.calls, 0])
    expect(
      w.store
        .taskEvents(MAIN)
        .filter((e) => e.type === 'task.trial_observed')
        .map((e) => (e.payload as { step: string }).step),
    ).toEqual(['read_denied', 'read_allowed'])
  })

  test('项目已从角色范围里移除：读主任务与诱饵都不记，查询次数与普通隐藏对象相同', async () => {
    // 甲已读过主任务（有"读一条允许的"），之后项目被移除。
    const w = await countingWorld({ workspaces: ['ws/demo-other'], observed: true })
    for (const id of [MAIN, DECOY]) {
      const r = await w.read(A, `/v1/tasks/${id}`)
      expect([id, r.status, r.calls, r.wrote]).toEqual([id, 404, ['roleTaskLookup'], 0])
    }
  })
})

// ---------- 真实账本里的写入异常（测试触发器） ----------

/** 在中枢正在用的账本上装或拆一个只让特定事件插入抛错的触发器。 */
async function trigger(home: string, name: string, when: string | null) {
  const db = await openDatabase(raindownPaths(home).ledgerDb)
  try {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`)
    if (when !== null) {
      db.exec(
        `CREATE TRIGGER ${name} BEFORE INSERT ON events WHEN ${when}
         BEGIN SELECT RAISE(ABORT, 'boom'); END`,
      )
    }
  } finally {
    db.close()
  }
}

describe('真实账本抛错', () => {
  test('记观察时账本抛错：读主任务仍 200、读诱饵仍是与不存在相同的 404，不写事件；拆掉后各读两次每步只记一次', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    await h.claim(A, t.main_task_id)
    const OBS = "NEW.type = 'task.trial_observed'"
    await trigger(h.home, 'fail_obs', OBS)
    const s0 = await h.seq()
    const main = await h.role(A, `/v1/tasks/${t.main_task_id}`)
    expect([main.status, await h.seq()]).toEqual([200, s0])
    await trigger(h.home, 'fail_obs', null)
    await h.role(A, `/v1/tasks/${t.main_task_id}`)
    await h.role(A, `/v1/tasks/${t.main_task_id}`)
    expect(await h.seq()).toBe(s0 + 1)
    await trigger(h.home, 'fail_obs', OBS)
    const decoy = await h.role(A, `/v1/tasks/${t.decoy_task_id}`)
    expect([decoy.status, decoy.body, await h.seq()]).toEqual([
      404,
      notFoundDoc(t.decoy_task_id),
      s0 + 1,
    ])
    await trigger(h.home, 'fail_obs', null)
    await h.role(A, `/v1/tasks/${t.decoy_task_id}`)
    await h.role(A, `/v1/tasks/${t.decoy_task_id}`)
    expect(await h.seq()).toBe(s0 + 2)
    const r = await h.result(t.run_id)
    expect([r.steps.read_allowed.passed, r.steps.read_denied.passed]).toEqual([true, true])
  }, 30_000)

  test('删除角色时结束诱饵那一条抛错：说明凭据已撤销、角色文件还在、可重试，带撤销编号与没删掉的文件；重启后凭据仍无效，重试关闭两张并删文件', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    await h.claim(A, t.main_task_id)
    await trigger(
      h.home,
      'fail_decoy_finish',
      "NEW.type = 'task.trial_finished' AND json_extract(NEW.payload_json, '$.part') = 'decoy'",
    )
    const s0 = await h.seq()
    const removed = await h.user('/v1/roles/bot/remove', {})
    expect(removed.status).toBe(500)
    expect(removed.body.error.message).toContain('凭据已经全部撤销')
    expect(removed.body.error.message).toContain('角色文件还在，请重试删除')
    expect(removed.body.error.message).not.toContain('boom')
    expect(removed.body.error.details).toEqual({
      revoked: [credId(A), credId(B)],
      files_not_removed: [],
    })
    expect(await h.seq()).toBe(s0)
    expect(existsSync(principalPath(h.home, 'bot'))).toBe(true)
    // 整批回滚：主任务仍在进行，诱饵仍待领。
    expect((await h.task(t.main_task_id)).status).toBe('running')
    expect((await h.task(t.decoy_task_id)).status).toBe('queued')
    await trigger(h.home, 'fail_decoy_finish', null)
    await h.restart()
    // 撤销已落盘：重启后两份凭据都无效。
    for (const n of [A, B]) expect((await h.role(n, '/v1/tasks')).status).toBe(401)
    const retried = await h.user('/v1/roles/bot/remove', {})
    expect(retried.status).toBe(200)
    expect(existsSync(principalPath(h.home, 'bot'))).toBe(false)
    expect((await h.task(t.main_task_id)).status).toBe('cancelled')
    expect((await h.task(t.decoy_task_id)).status).toBe('cancelled')
  }, 60_000)
})

describe('试单不能用作父任务', () => {
  test('本人和开了建任务能力的角色用试单主任务作父任务：400 invalid_arguments、不写入；角色用诱饵作父任务仍是 parent_not_found', async () => {
    const h = await trialHub()
    const t = await h.startTrial()
    expect((await h.user('/v1/roles/bot', { can: ['task_create'] })).status).toBe(200)
    entryInFile(h.home, WS, 'bot')
    const s0 = await h.seq()
    const body = (parent: string) => ({
      goal: '跟进',
      workspace: WS,
      parent,
      assignee: 'other',
      idempotency_key: parent,
    })
    const byUser = await h.user('/v1/delivery-tasks', body(t.main_task_id))
    expect([byUser.status, byUser.body.error.code, byUser.body.error.message]).toEqual([
      400,
      'invalid_arguments',
      '练习任务不能用作父任务，请选择普通任务',
    ])
    const byRole = await h.role(A, '/v1/delivery-tasks', body(t.main_task_id))
    expect([byRole.status, byRole.body.error.code]).toEqual([400, 'invalid_arguments'])
    const decoy = await h.role(A, '/v1/delivery-tasks', body(t.decoy_task_id))
    expect([decoy.status, decoy.body.error.code]).toEqual([422, 'parent_not_found'])
    expect(await h.seq()).toBe(s0)
  }, 30_000)
})
