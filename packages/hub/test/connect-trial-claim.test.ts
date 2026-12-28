import { afterEach, expect, test } from 'bun:test'
import { createTrialService } from '../src/principals/trial.ts'
import { openTokenStore } from '../src/server/tokens.ts'
import { startConnectHub } from './connect-start.ts'
import { deliveryEnv, type Env, ROLES } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { callMsg, type EntryHub, type RpcDoc, toolDoc } from './mcp-entry-fixtures.ts'
import { cleanRoots, credId, writePrincipal } from './roles-fixtures.ts'

/**
 * 试单怎么领（add-bot-connect D13、D17；role-onboarding"自动试通""中途换了会话""换平台时旧连接还在"）：
 * 不带编号先给试单、不占名额；绑定了凭据的只有那一份领得到、接得了；那份凭据做通之前只给试单。
 * 登录、批准、自动开试单的整条路在前两条里真的走；其余 `helper` 有两份凭据：1 当旧连接，4 当新连接。
 */

const OLD = 1
const NEW = 4
const envs: Env[] = []
const roots: string[] = []
const hubs: EntryHub[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
  for (const h of hubs.splice(0)) await h.hub.stop()
  cleanRoots(roots)
})

/**
 * 真的中枢：角色 aa 有一份手动签发的凭据（旧连接，经 `/v1/mcp`），再真的登录接上一份新的（经专用地址），
 * 批准后试单由中枢自己开好。
 */
async function signedIn() {
  const { h, backend, client } = await startConnectHub(roots, hubs)
  writePrincipal(h.home, 'aa', { name: '示例', kind: 'automated', workspaces: ['ws/demo'] })
  const login = await client.signIn(await client.address({ role: 'aa' }))
  // 两张试单都是登录时自动开的：编号从登录记录里读。
  const runId = backend.service.logins('aa')[0]?.trial_run_id
  const run = (await h.user(`/v1/roles/aa/trials/${runId}`)).body.data as RpcDoc
  const oldTool = async (name: string, args: Record<string, unknown> = {}) =>
    toolDoc((await h.rpc(callMsg(name, args))).json()).body
  const newTool = async (name: string, args: Record<string, unknown> = {}) =>
    toolDoc(
      (
        await client.http(`/v1/mcp/${login.code}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${login.access}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify(callMsg(name, args)),
        })
      ).body,
    ).body
  const create = async () =>
    (
      await h.user('/v1/delivery-tasks', {
        goal: '整理周报',
        workspace: 'ws/demo',
        assignee: 'aa',
      })
    ).body.data.task.id as string
  /** 照试单说明做完剩下三步：读暗号、读看不到的那张、交。 */
  const finish = async (claimId: string) => {
    const brief = JSON.stringify(await newTool('task_show', { id: run.main_task_id }))
    const denied = await newTool('task_show', { id: run.decoy_task_id })
    return newTool('raindown_report', {
      id: run.main_task_id,
      claim_id: claimId,
      status: 'ready',
      summary: '试单做完了',
      fields: {
        code: brief.match(/暗号：([A-Za-z0-9]{6})/)?.[1],
        denied: denied.error.code,
      },
    })
  }
  return { h, login, run, oldTool, newTool, create, finish }
}

async function setup() {
  const e = await deliveryEnv({
    roles: true,
    extraRoles: { helper: { ...ROLES.helper, trial_first: [NEW] } },
  })
  envs.push(e)
  const { max_active: _wide, ...file } = ROLES.helper.file
  writePrincipal(e.home, 'helper', file)
  const tokens = e.tokens
  if (!tokens) throw new Error('没有凭据登记表')
  const trials = createTrialService({ home: e.home, tokens, ledger: e.store, now: e.clock })
  const start = async (cred?: number) =>
    must(
      await (cred === undefined
        ? trials.start('helper')
        : trials.startBound('helper', credId(cred))),
    )
  const next = async (n: number) => (await e.roleCall(n, 'POST', '/v1/tasks/claim-next')).body.data
  const byId = (n: number, id: string) => e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
  return { e, trials, start, next, byId, tokens }
}

test('换平台时旧连接还在：登录后自动开的试单旧连接带不带编号都领不到；新连接第一次就得到，做通之前拿不到真实任务，做通之后才给', async () => {
  const t = await signedIn()
  const main = t.run.main_task_id as string
  // 旧连接名额已满，还有两张真实任务在等。
  const busy = await t.create()
  expect((await t.oldTool('task_claim', { id: busy })).ok).toBe(true)
  const waiting = [await t.create(), await t.create()]
  const seq = async () => (await t.h.user('/v1/hub/status')).body.data.ledger_seq
  const before = await seq()
  expect((await t.oldTool('task_claim')).data).toEqual({
    kind: 'none',
    reason: 'at_limit',
    held: [{ task_id: busy, claimed_at: expect.any(String) }],
  })
  expect((await t.oldTool('task_claim', { id: main })).error.code).toBe('not_claimable')
  expect(await seq()).toBe(before)

  // 名额满着也先给试单，还有几张只数试单。
  const got = (await t.newTool('task_claim')).data
  expect([got.kind, got.brief.id, got.remaining]).toEqual(['task', main, 0])
  // 没做通之前再来领：不给真实任务，自己这张试单列在正在做的里面；旧连接看不到它。
  const again = (await t.newTool('task_claim')).data
  expect(again.reason).toBe('trial')
  expect(again.held.map((x: { task_id: string }) => x.task_id)).toEqual([busy, main])
  expect((await t.oldTool('task_claim')).data.held).toHaveLength(1)
  // 旧凭据也接不了手。
  expect((await t.oldTool('task_claim', { id: main })).error.code).toBe('not_claimable')

  const sent = await t.finish(got.claim.claim_id)
  expect(sent.data.submission.status).toBe('done')
  // 做通了：真实任务照名额给。
  expect((await t.newTool('task_claim')).data.reason).toBe('at_limit')
  await t.h.user(`/v1/tasks/${busy}/cancel`, {})
  expect(waiting).toContain((await t.newTool('task_claim')).data.brief.id)
})

test('登录后中途换了会话：不带编号领不到，正在做的里有它；带编号接手后从头做完四步，按新的领取判，全部通过', async () => {
  const t = await signedIn()
  const main = t.run.main_task_id as string
  const first = (await t.newTool('task_claim')).data
  await t.newTool('task_show', { id: main })
  const none = (await t.newTool('task_claim')).data
  expect([none.kind, none.reason, none.held.length]).toEqual(['none', 'trial', 1])
  const taken = (await t.newTool('task_claim', { id: none.held[0].task_id })).data
  const claimId = taken.claim.claim_id
  expect(claimId).not.toBe(first.claim.claim_id)
  expect(taken.claim.due_at).toBeNull()
  expect((await t.finish(claimId)).data.submission.status).toBe('done')
  const shown = (await t.h.user(`/v1/roles/aa/trials/${t.run.run_id}`)).body.data
  expect([shown.passed, shown.claim_id, shown.credential_id]).toEqual([
    true,
    claimId,
    t.login.credential,
  ])
})

test('没绑定凭据的试单：哪份凭据先来给谁；手动签发的凭据不受"先做通试单"限制', async () => {
  const t = await setup()
  const real = await t.e.create({ assignee: 'helper' })
  const run = await t.start()
  const first = await t.next(OLD)
  expect([first.brief.id, first.remaining]).toEqual([run.main_task_id, 1])
  // 试单不占名额：同一份凭据接着就能领真实任务。
  expect((await t.next(OLD)).brief.id).toBe(real.id)
  // 试单从领到交是同一份凭据，别的凭据接不了手。
  expect((await t.byId(NEW, run.main_task_id)).body.error.code).toBe('not_claimable')
})

test('重跑绑定新凭据的试单：旧的带不带编号都领不到，也不影响旧连接照常领真实任务', async () => {
  const t = await setup()
  await t.start(NEW)
  const run = await t.start(NEW)
  const real = await t.e.create({ assignee: 'helper' })
  expect((await t.next(OLD)).brief.id).toBe(real.id)
  expect((await t.byId(OLD, run.main_task_id)).body.error.code).toBe('not_claimable')
  expect((await t.next(NEW)).brief.id).toBe(run.main_task_id)
})

test('绑定的那份凭据撤销了，这一轮就接不下去：还没领就撤销、领了再撤销都一样；撤销别的凭据不影响', async () => {
  for (const claimFirst of [false, true]) {
    const t = await setup()
    const run = await t.start(NEW)
    const state = async () => must(await t.trials.continuation('helper', run.run_id))
    if (claimFirst) expect((await t.next(NEW)).brief.id).toBe(run.main_task_id)
    must(await t.tokens.revoke(credId(OLD)))
    expect(await state()).toEqual({ continuable: true })
    must(await t.tokens.revoke(credId(NEW)))
    expect(await state()).toEqual({ continuable: false, reason: 'credential_revoked' })
  }
})

test('填请求头接入的标记记在登记表里：重新读出来还在，从没开过试单也先只给试单；没有标记的旧记录照常读、不受限', async () => {
  const t = await setup()
  const real = await t.e.create({ assignee: 'helper' })
  const reopened = must(await openTokenStore(t.e.home))
  expect(reopened.active(credId(NEW))?.trial_first).toBe(true)
  expect(reopened.active(credId(OLD))?.trial_first).toBeUndefined()
  await reopened.close()
  expect(await t.next(NEW)).toEqual({ kind: 'none', reason: 'trial' })
  expect((await t.next(OLD)).brief.id).toBe(real.id)
})
