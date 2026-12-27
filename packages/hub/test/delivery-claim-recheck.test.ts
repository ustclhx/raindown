import { afterEach, describe, expect, test } from 'bun:test'
import { deliveryEnv, type Env, OTHER_WS, ROLES, WS } from './delivery-fixtures.ts'
import { credId, writePrincipal } from './roles-fixtures.ts'

/**
 * 领取写成之后、返回之前权限变了（add-bot-connect D13、D17）：生成任务说明要现读文件，读完按此刻的身份再核一次。
 * 不能再拿这张任务的，直接得到那个错误，返回里没有任务、领取编号和数量；还能拿的，数量按刚确认的身份算。
 */

const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

/** 凭据 1 是 `helper`。`during` 在它领到之后、第一次为生成说明读账本时执行一次；`broken` 让说明生成失败。 */
async function setup(o: {
  during?: (e: Env) => void
  recheck?: (e: Env) => Promise<unknown>
  broken?: boolean
}) {
  let e: Env | undefined
  let fired = false
  const claimed = () => e?.store.listTasks().some((t) => e?.store.activeClaim(t.id)) === true
  e = await deliveryEnv({
    roles: true,
    routesLedger: (store) =>
      new Proxy(store, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target)
          if (typeof v !== 'function') return v
          return (...args: unknown[]) => {
            if (e && !fired && o.during && claimed()) {
              fired = true
              o.during(e)
            }
            if (o.broken && prop === 'taskEvents' && claimed()) return []
            return v.apply(target, args)
          }
        },
      }),
    afterPrincipalRead: async () => {
      if (!e || fired || !o.recheck || !claimed()) return
      fired = true
      await o.recheck(e)
    },
  })
  envs.push(e)
  return { e, fired: () => fired }
}

const WAYS: [string, (e: Env, id: string) => ReturnType<Env['roleCall']>][] = [
  ['领下一件', (e) => e.roleCall(1, 'POST', '/v1/tasks/claim-next')],
  ['带编号领取', (e, id) => e.roleCall(1, 'POST', `/v1/tasks/${id}/claim`, {})],
]

for (const [way, claim] of WAYS) {
  describe(way, () => {
    for (const broken of [false, true]) {
      test(`领到之后移出项目${broken ? '、说明也没生成出来' : ''}：只有错误，不带任务、领取编号和数量`, async () => {
        const { e, fired } = await setup({
          broken,
          during: (x) =>
            writePrincipal(x.home, 'helper', { ...ROLES.helper.file, workspaces: [OTHER_WS] }),
        })
        const task = await e.create({ assignee: 'helper' })
        await e.create({ assignee: 'helper' })
        const r = await claim(e, task.id)
        const claimId = e.store.activeClaim(task.id)?.claim_id
        // 正向前提：确实是写成之后才变的。
        expect([fired(), typeof claimId]).toEqual([true, 'string'])
        expect([r.status, r.body.ok, r.body.error?.code]).toEqual([403, false, 'role_unavailable'])
        expect(Object.keys(r.body).sort()).toEqual(['error', 'ok'])
        for (const hidden of [task.id, claimId as string, 'remaining', '整理上周的反馈']) {
          expect(r.text).not.toContain(hidden)
        }
      })
    }

    test('领到之后凭据被撤销：401，不带任务、领取编号和数量', async () => {
      const { e, fired } = await setup({ recheck: async (x) => x.tokens?.revoke(credId(1)) })
      const task = await e.create({ assignee: 'helper' })
      const r = await claim(e, task.id)
      const claimId = e.store.activeClaim(task.id)?.claim_id as string
      expect([fired(), r.status, r.body.error?.code]).toEqual([true, 401, 'unauthorized'])
      for (const hidden of [task.id, claimId, 'remaining']) expect(r.text).not.toContain(hidden)
    })

    test('领到之后移出另一个项目、这张还归它：领取照样给出，剩余数量不算移出的项目', async () => {
      const file = (workspaces: string[]) => ({ ...ROLES.helper.file, workspaces })
      const { e, fired } = await setup({
        during: (x) => writePrincipal(x.home, 'helper', file([WS])),
      })
      writePrincipal(e.home, 'helper', file([WS, OTHER_WS]))
      const task = await e.create({ assignee: 'helper' })
      await e.create({ assignee: 'helper', workspace: OTHER_WS })
      const r = await claim(e, task.id)
      expect([fired(), r.status, r.body.data?.kind, r.body.data?.remaining]).toEqual([
        true,
        200,
        'task',
        0,
      ])
      expect(r.body.data.claim.claim_id).toBe(e.store.activeClaim(task.id)?.claim_id as string)
    })
  })
}
