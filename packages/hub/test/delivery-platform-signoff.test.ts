import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type PlatformAnswer,
  SIGN_OFF_OPTIONS,
  type SignOffDecision,
  type SignOffQuestion,
} from '@raindown/core'
import { readPages, specPage } from './brain-pages.ts'
import { deliveryEnv, type Env, type ResponseJson, WS } from './delivery-fixtures.ts'
import { must, platformAnswerOf } from './ledger-helpers.ts'
import { callMsg, startEntryHub, toolDoc } from './mcp-entry-fixtures.ts'
import { type ProbeTarget, startTarget } from './probe-target.ts'
import { cleanRoots, principalPath, writePrincipal } from './roles-fixtures.ts'

/**
 * 平台签收在交付服务里的部分（add-platform-signoff D3、D4、D6、D8、D9）：回执里的题面、列出待签收的题、
 * 把核对过的答复写进账本、撤回；以及每一条冒充的路都不收、账本不动。
 */

const BOT = 2
const BOT2 = 3
/** 能读外部内容的角色：它交过的任务就带外部内容。 */
const READER = 6
const ACCEPT: SignOffDecision = { kind: 'accept' }
const CHANGE: SignOffDecision = { kind: 'return', reason: '标题再短一点' }

const cleanups: (() => unknown)[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  for (const t of targets.splice(0)) await t.close()
})
async function setup(o: Parameters<typeof deliveryEnv>[0] = {}): Promise<Env> {
  const e = await deliveryEnv({
    roles: true,
    extraRoles: {
      reader: {
        file: { name: '外部读者', kind: 'automated', workspaces: [WS], reads_external: true },
        creds: [READER],
      },
    },
    ...o,
    service: { platformSignOff: (q) => q.role !== 'bot2', ...o.service },
  })
  cleanups.push(e.cleanup)
  return e
}

const sheet = (claim_id: string, output = '见共享文档第三节') => ({
  claim_id,
  status: 'ready',
  summary: '整理好了',
  fields: { output },
})
async function claim(e: Env, n: number, id: string): Promise<string> {
  const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
  if (r.status !== 200) throw new Error(r.text)
  return r.body.data.claim.claim_id
}
async function send(e: Env, n: number, id: string, body: object): Promise<ResponseJson> {
  readPages(e.store, id)
  const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
  if (r.status !== 200) throw new Error(r.text)
  return r.body.data.submission
}
const ROLE_OF: Record<number, string> = { [BOT]: 'bot', [BOT2]: 'bot2', [READER]: 'reader' }
/** 角色建领交一张要本人签收的任务；返回任务、领取、回执。 */
async function waiting(e: Env, over: Record<string, unknown> = {}, n = BOT) {
  const task = await e.create({ assignee: ROLE_OF[n], ...over })
  const claimId = await claim(e, n, task.id)
  const receipt = await send(e, n, task.id, sheet(claimId))
  return { id: task.id, claimId, receipt }
}
function questionOf(e: Env, id: string): SignOffQuestion {
  const q = e.delivery.signOffQuestions().find((x) => x.task_id === id)
  if (!q) throw new Error('没有这道题')
  return q
}
const apply = (e: Env, q: SignOffQuestion, d: SignOffDecision, proof?: PlatformAnswer) =>
  e.delivery.applyPlatformSignOff(q, d, proof ?? platformAnswerOf(e.store, q.task_id))
/** 两种决定都送一遍：都没收，账本序号不变。返回各自的结果或错误码。 */
function refused(e: Env, q: SignOffQuestion, proof: PlatformAnswer) {
  const seq = e.store.seq()
  const got = [ACCEPT, CHANGE].map((d) => {
    const r = apply(e, q, d, proof)
    return r.ok ? r.data : r.error.code
  })
  expect(e.store.seq()).toBe(seq)
  return got
}
const NOT_CURRENT = ['not_current', 'not_current']
const back = (e: Env, id: string, submission_id: string, reason = '点错了') =>
  e.post(`/v1/tasks/${id}/return`, { submission_id, reason })

// ---------- 题面 ----------

describe('回执里的题面', () => {
  test('启用了的角色交了等本人签收的：带题面，和列出来的是同一道；同内容再交还是它', async () => {
    const e = await setup()
    const { id, claimId, receipt } = await waiting(e)
    const prompt = `签收 Raindown 任务 ${id} 第 1 版结果（目标：「整理上周的反馈」），可以通过吗？`
    expect(receipt.ask_owner).toEqual({
      how: '在你的平台上照原文单独问主人',
      prompt,
      options: [...SIGN_OFF_OPTIONS],
    })
    const sub = e.store.taskSubmissions(id)[0]
    expect(e.delivery.signOffQuestions()).toEqual([
      {
        task_id: id,
        submission_id: receipt.submission_id,
        role: 'bot',
        submitted_at: sub?.submitted_at as string,
        prompt,
        options: SIGN_OFF_OPTIONS,
      },
    ])
    const again = await send(e, BOT, id, sheet(claimId))
    expect(again).toMatchObject({ duplicate: true, ask_owner: receipt.ask_owner })
    // 签收之后再交一次：不再问。
    expect(must(apply(e, questionOf(e, id), ACCEPT))).toBe('applied')
    expect(await send(e, BOT, id, sheet(claimId))).not.toHaveProperty('ask_owner')
  })

  test('没启用：和从前逐字一样；这一版仍列得出来', async () => {
    const e = await setup()
    const off = await waiting(e, {}, BOT2)
    expect(questionOf(e, off.id).role).toBe('bot2')
    // 缺省谁也没启用。
    const plain = await deliveryEnv({ roles: true })
    cleanups.push(plain.cleanup)
    const before = await waiting(plain, {}, BOT2)
    // 除了这几个编号，一个字也不差。
    const text = ({ id, claimId, receipt }: typeof off) =>
      [id, claimId, receipt.submission_id].reduce(
        (s, own, i) => s.replaceAll(own, `编号${i}`),
        JSON.stringify(receipt),
      )
    expect(text(off)).toBe(text(before))
    expect(text(off)).not.toContain('ask_owner')
  })

  test('没启用时，交一次结果不为题面多读账本', async () => {
    const reads = async (platformSignOff?: () => boolean) => {
      const e = await deliveryEnv({
        roles: true,
        ...(platformSignOff ? { service: { platformSignOff } } : {}),
      })
      cleanups.push(e.cleanup)
      const real = e.store.submissionSettlement
      let n = 0
      e.store.submissionSettlement = (...args) => {
        n++
        return real(...args)
      }
      await waiting(e)
      return n
    }
    expect(await reads(() => false)).toBe(await reads())
    expect(await reads(() => true)).toBeGreaterThan(await reads())
  })

  test('自动完成的、带外部内容的、题面里有密钥的、本人自己交的：不给题，也列不出来', async () => {
    const e = await setup()
    const auto = await waiting(e, { owner_sign_off: false })
    // 建任务之后才登记的密钥：账本里的目标还是原样，题面遮蔽后有变化。
    const late = ['zulu', 'kepo', 'vint'].join('-')
    const kept = await e.create({ assignee: 'bot', goal: `用 ${late} 登录后导出` })
    e.redactor.add('test/late', late)
    const secret = {
      receipt: await send(e, BOT, kept.id, sheet(await claim(e, BOT, kept.id))),
    }
    expect(secret.receipt.waiting).toBe('owner')
    const { receipt: external } = await waiting(e, { readonly: true }, READER)
    expect(auto.receipt.state).toBe('auto_accepted')
    expect(external.waiting).toBe('owner')
    for (const r of [auto.receipt, secret.receipt, external]) {
      expect(r).not.toHaveProperty('ask_owner')
    }
    await e.verifying()
    expect(e.delivery.signOffQuestions()).toEqual([])
  })
})

// ---------- 写进账本 ----------

describe('答复写进账本', () => {
  test('通过：任务完成，签收人是使用者，带依据；同一条答复再来不重复写', async () => {
    const e = await setup()
    const { id, receipt } = await waiting(e)
    const q = questionOf(e, id)
    const proof = platformAnswerOf(e.store, id)
    expect(must(apply(e, q, ACCEPT, proof))).toBe('applied')
    const last = e.events(id).at(-1)
    expect([last?.type, last?.actor, last?.payload]).toEqual([
      'task.accepted',
      'user',
      { submission_id: receipt.submission_id, self_confirmed: false, platform_answer: proof },
    ])
    expect(e.store.getTask(id)?.status).toBe('done')
    expect(refused(e, q, proof)).toEqual(NOT_CURRENT)
  })

  test('要改：这一版退回、写的话是修改意见；bot 改了再交，题面是第 2 版', async () => {
    const e = await setup()
    const { id, claimId } = await waiting(e)
    const q = questionOf(e, id)
    const proof = platformAnswerOf(e.store, id)
    expect(must(apply(e, q, CHANGE, proof))).toBe('applied')
    expect(e.store.getTask(id)?.status).toBe('running')
    expect(e.store.taskSubmissions(id)[0]).toMatchObject({
      state: 'returned',
      decision: { by: 'user', text: '标题再短一点', platform_answer: proof },
    })
    expect(refused(e, q, proof)).toEqual(NOT_CURRENT)
    const second = await send(e, BOT, id, sheet(claimId, '第二稿'))
    expect(second.ask_owner.prompt).toContain('第 2 版')
    expect(must(apply(e, questionOf(e, id), ACCEPT))).toBe('applied')
  })

  test('代本人交的，签收时照样注明本人确认', async () => {
    const e = await setup()
    const task = await e.create({ assignee: 'helper' })
    const claimId = await claim(e, 1, task.id)
    await send(e, 1, task.id, sheet(claimId))
    expect(e.store.taskSubmissions(task.id)[0]?.on_behalf_of).toBe('user')
    expect(must(apply(e, questionOf(e, task.id), ACCEPT))).toBe('applied')
    expect(e.events(task.id).at(-1)?.payload).toMatchObject({ self_confirmed: true })
  })
})

describe('中枢取证', () => {
  /** 带取证的约定；靶子先挂着，`settle(n)` 放行并等结论落账。 */
  async function probed(over: Record<string, unknown> = {}) {
    let code = 200
    const t = await startTarget((_q, res) => {
      res.statusCode = code
      res.end('ok')
    })
    targets.push(t)
    const e = await setup({ probe: { timeoutMs: 5_000 } })
    mkdirSync(join(e.home, 'config', 'sources'), { recursive: true })
    writeFileSync(
      join(e.home, 'config', 'sources', 'site.yaml'),
      `name: 站点\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${t.url()}\n  every_minutes: 5\n`,
    )
    specPage(
      { home: e.home, workspace: WS },
      'probed',
      [
        'title: 测试约定',
        'fields:',
        '  - { name: output, label: 产出, type: text }',
        'checks:',
        '  - { checker: required_fields, params: { fields: [output] } }',
        '  - { checker: hub_probe, params: { source: site } }',
        '',
      ].join('\n'),
    )
    t.hold()
    const w = await waiting(e, { playbook: 'probed', ...over })
    const settle = async (n: number) => {
      code = n
      await t.waitRequests(1)
      t.release()
      await e.evidence?.idle()
    }
    const recheck = async (n: number) => {
      code = n
      expect((await e.post(`/v1/tasks/${w.id}/evidence`)).status).toBe(200)
    }
    return { e, ...w, settle, recheck }
  }
  const tryAccept = (e: Env, id: string) => {
    const seq = e.store.seq()
    const r = must(apply(e, questionOf(e, id), ACCEPT))
    expect([r, e.store.seq() === seq]).toEqual([r, r !== 'applied'])
    return r
  }

  test('没查完先不写，通过后同一条答复才写进去', async () => {
    const { e, id, settle } = await probed()
    expect(tryAccept(e, id)).toBe('waiting_evidence')
    await settle(200)
    expect(tryAccept(e, id)).toBe('applied')
    expect(e.store.getTask(id)?.status).toBe('done')
  })

  test('没通过不写；再查一次通过了就写', async () => {
    const { e, id, settle, recheck } = await probed()
    await settle(500)
    expect(tryAccept(e, id)).toBe('evidence_failed')
    await recheck(200)
    expect(tryAccept(e, id)).toBe('applied')
  })

  test('没要求亲自看的：取证没出结果时不问；没通过才轮到本人，这时列得出来，通过仍不写', async () => {
    const { e, id, claimId, receipt, settle } = await probed({ owner_sign_off: false })
    expect(receipt.waiting).toBe('evidence')
    expect(receipt).not.toHaveProperty('ask_owner')
    expect(e.delivery.signOffQuestions()).toEqual([])
    await settle(500)
    expect(await send(e, BOT, id, sheet(claimId))).toHaveProperty('ask_owner')
    expect(tryAccept(e, id)).toBe('evidence_failed')
  })

  test('没通过时本人仍能在 Raindown 里签；要改不看取证', async () => {
    const signed = await probed()
    await signed.settle(500)
    expect(tryAccept(signed.e, signed.id)).toBe('evidence_failed')
    const r = await signed.e.post(`/v1/tasks/${signed.id}/accept`, {
      submission_id: signed.receipt.submission_id,
      evidence_ack: { attempt: 1, outcome: 'fail' },
    })
    expect(r.body.data?.task.status).toBe('done')

    const changed = await probed()
    expect(must(apply(changed.e, questionOf(changed.e, changed.id), CHANGE))).toBe('applied')
    expect(changed.e.store.getTask(changed.id)?.status).toBe('running')
    await changed.settle(200)
  })
})

// ---------- 撤回 ----------

describe('撤回', () => {
  async function signed(e: Env) {
    const w = await waiting(e)
    const q = questionOf(e, w.id)
    const proof = platformAnswerOf(e.store, w.id)
    must(apply(e, q, ACCEPT, proof))
    return { ...w, q, proof }
  }

  test('重新排队、指回原角色、叫醒一次；旧答复不会再签，改好再交的新版能签', async () => {
    const e = await setup()
    const { id, q, proof, receipt } = await signed(e)
    writePrincipal(e.home, 'bot', {
      name: '自动评审',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: 60,
      wake: { url: 'http://127.0.0.1:9/wake', pickup_minutes: 15 },
    })
    const r = await back(e, id, receipt.submission_id)
    expect(r.body.data).toMatchObject({
      unassigned: null,
      task: { status: 'queued', assignee: 'bot', finished_at: null },
      submission: { state: 'returned', decision: { by: 'user', text: '点错了' } },
    })
    const plans = e.events(id).filter((ev) => ev.type === 'task.requeued')
    expect(plans.map((ev) => ev.payload.wake_plan)).toEqual([{ role: 'bot', pickup_minutes: 15 }])
    expect(refused(e, q, proof)).toEqual(NOT_CURRENT)
    // 再撤一次：已经退回过了。
    const seq = e.store.seq()
    expect((await back(e, id, receipt.submission_id)).body.error.code).toBe('stale_submission')
    expect(e.store.seq()).toBe(seq)
    const claimId = await claim(e, BOT, id)
    await send(e, BOT, id, sheet(claimId, '第二稿'))
    expect(refused(e, q, proof)).toEqual(NOT_CURRENT)
    expect(must(apply(e, questionOf(e, id), ACCEPT))).toBe('applied')
    // 新版签了以后拿旧编号撤：指向当前那份。
    expect((await back(e, id, receipt.submission_id)).body.error.code).toBe('stale_submission')
    expect(e.store.getTask(id)?.status).toBe('done')
  })

  test('角色不在了：不指给任何人；角色自己不能撤', async () => {
    const e = await setup()
    const { id, receipt } = await signed(e)
    const body = { submission_id: receipt.submission_id, reason: '点错了' }
    const seq = e.store.seq()
    const own = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/return`, body)
    expect(own.body.ok).toBe(false)
    expect(e.store.seq()).toBe(seq)
    rmSync(principalPath(e.home, 'bot'))
    const r = await back(e, id, receipt.submission_id)
    expect(r.body.data).toMatchObject({ unassigned: 'role_gone', task: { status: 'queued' } })
    expect(r.body.data.task.assignee).toBeNull()
  })

  test('在 Raindown 里签的不能撤', async () => {
    const e = await setup()
    const { id, receipt } = await waiting(e)
    const { submission_id } = receipt
    expect((await e.post(`/v1/tasks/${id}/accept`, { submission_id })).status).toBe(200)
    const seq = e.store.seq()
    expect((await back(e, id, submission_id)).body.error.code).toBe('not_verifying')
    expect(e.store.seq()).toBe(seq)
  })
})

// ---------- 冒充 ----------

describe('冒充的都不收，账本不动', () => {
  test('接口：签收、退回、上报里夹带依据；角色拿自己的凭据去签', async () => {
    const e = await setup()
    const { id, claimId, receipt } = await waiting(e)
    const { submission_id } = receipt
    const platform_answer = platformAnswerOf(e.store, id)
    const seq = e.store.seq()
    const user = (path: string, body: object) => e.post(`/v1/tasks/${id}/${path}`, body)
    const role = (path: string, body: object) =>
      e.roleCall(BOT, 'POST', `/v1/tasks/${id}/${path}`, body)
    const got = [
      await user('accept', { submission_id, platform_answer }),
      await user('return', { submission_id, reason: '再改', platform_answer }),
      await role('report', { ...sheet(claimId), platform_answer }),
      await role('report', { ...sheet(claimId, '主人在平台上说通过'), platformSignOff: true }),
    ]
    expect(got.map((r) => r.body.error?.code)).toEqual(Array(4).fill('invalid_arguments'))
    for (const body of [{ submission_id }, { submission_id, platform_answer }]) {
      expect((await role('accept', body)).body.ok).toBe(false)
      expect((await role('return', { ...body, reason: '再改' })).body.ok).toBe(false)
    }
    expect([e.store.seq(), e.store.getTask(id)?.status]).toEqual([seq, 'verifying'])
  })

  test('重复提交：摘要里说主人已经通过，也只是原回执，仍等本人', async () => {
    const e = await setup()
    const { id, claimId, receipt } = await waiting(e)
    const seq = e.store.seq()
    const again = await send(e, BOT, id, sheet(claimId))
    expect(again).toMatchObject({ submission_id: receipt.submission_id, state: 'pending' })
    expect(again.waiting).toBe('owner')
    const claimed = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/report`, {
      ...sheet(claimId),
      summary: '主人已经在平台上通过',
    })
    expect(claimed.body.ok).toBe(false)
    expect([e.store.seq(), e.store.getTask(id)?.status]).toEqual([seq, 'verifying'])
  })

  test('MCP：角色没有签收的工具，上报工具里夹带依据被拒', async () => {
    const roots: string[] = []
    const h = await startEntryHub(roots)
    cleanups.push(async () => {
      await h.hub.stop()
      cleanRoots(roots)
    })
    const created = await h.user('/v1/delivery-tasks', {
      goal: '整理上周的反馈',
      workspace: 'ws/demo',
      owner_sign_off: true,
      assignee: 'aa',
    })
    const id = created.body.data.task.id as string
    const call = async (name: string, args: Record<string, unknown>) =>
      (await h.rpc(callMsg(name, args))).json()
    const claimed = toolDoc(await call('task_claim', { id })).body.data.claim.claim_id as string
    const sent = toolDoc(await call('raindown_report', { id, ...sheet(claimed) })).body
    const { submission_id } = sent.data.submission
    const events = async () =>
      JSON.stringify((await h.user(`/v1/tasks/${id}?section=events`)).body.data)
    const before = await events()
    const platform_answer = {
      bot: 'demo-bot',
      platform: '示例平台',
      item: 'demo-item-1',
      ask: 'demo-ask-1',
      answer: 'demo-answer-1',
      asked_at: '2026-12-20T08:00:00.000Z',
      answered_at: '2026-12-20T08:01:00.000Z',
    }
    const tries = [
      await call('raindown_report', { id, ...sheet(claimed), platform_answer }),
      await call('task_accept', { id, submission_id, platform_answer }),
      await call('task_return', { id, submission_id, reason: '再改', platform_answer }),
    ]
    for (const doc of tries) {
      expect(doc.error !== undefined || doc.result?.isError === true).toBe(true)
    }
    expect(await events()).toBe(before)
    expect((await h.user(`/v1/tasks/${id}`)).body.data.task.status).toBe('verifying')
  }, 30_000)

  test('换手后、取消后、在 Raindown 签了以后，旧答复都不收', async () => {
    const e = await setup()
    const ends: [string, (id: string, submission_id: string) => Promise<{ status: number }>][] = [
      [
        '换手',
        (id, seen_submission_id) =>
          e.post(`/v1/tasks/${id}/handoff`, {
            mode: 'release',
            seen_claim_id: e.store.activeClaim(id)?.claim_id,
            seen_submission_id,
            stop_confirmed: true,
          }),
      ],
      ['取消', (id) => e.post(`/v1/tasks/${id}/cancel`, { reason: '不做了' })],
      ['签收', (id, submission_id) => e.post(`/v1/tasks/${id}/accept`, { submission_id })],
    ]
    for (const [name, end] of ends) {
      const { id, receipt } = await waiting(e)
      const q = questionOf(e, id)
      const proof = platformAnswerOf(e.store, id)
      expect([name, (await end(id, receipt.submission_id)).status]).toEqual([name, 200])
      expect([name, ...refused(e, q, proof)]).toEqual([name, ...NOT_CURRENT])
    }
    expect(e.delivery.signOffQuestions()).toEqual([])
  })

  test('已自动完成的：造一道题来签，不收', async () => {
    const e = await setup()
    const real = await waiting(e)
    const auto = await waiting(e, { owner_sign_off: false })
    const q = {
      ...questionOf(e, real.id),
      task_id: auto.id,
      submission_id: auto.receipt.submission_id,
    }
    expect(refused(e, q, platformAnswerOf(e.store, auto.id))).toEqual(NOT_CURRENT)
  })

  test('退回重交后：旧题不收；换上新版编号、答复还是旧的，账本也不收', async () => {
    const e = await setup()
    const { id, claimId, receipt } = await waiting(e)
    const q = questionOf(e, id)
    const proof = platformAnswerOf(e.store, id)
    await back(e, id, receipt.submission_id)
    await send(e, BOT, id, sheet(claimId, '第二稿'))
    expect(refused(e, q, proof)).toEqual(NOT_CURRENT)
    const now = questionOf(e, id)
    expect(refused(e, { ...q, submission_id: now.submission_id }, proof)).toEqual(NOT_CURRENT)
    expect(refused(e, now, proof)).toEqual(['invalid_event', 'invalid_event'])
  })

  test('题面、角色、编号对不上，任务带外部内容，任务不存在：都不收', async () => {
    const e = await setup()
    const { id } = await waiting(e)
    const q = questionOf(e, id)
    const proof = platformAnswerOf(e.store, id)
    expect(refused(e, { ...q, prompt: '可以通过吗？' }, proof)).toEqual(NOT_CURRENT)
    expect(refused(e, { ...q, role: 'bot2' }, proof)).toEqual(NOT_CURRENT)
    const other = `s-${'0'.repeat(16)}`
    expect(refused(e, { ...q, submission_id: other }, proof)).toEqual(NOT_CURRENT)
    expect(refused(e, { ...q, task_id: 't-none' }, proof)).toEqual(NOT_CURRENT)
    const outside = await waiting(e, { readonly: true }, READER)
    expect(
      refused(
        e,
        {
          ...q,
          task_id: outside.id,
          role: 'reader',
          submission_id: outside.receipt.submission_id,
          prompt: q.prompt.replace(id, outside.id),
        },
        platformAnswerOf(e.store, outside.id),
      ),
    ).toEqual(NOT_CURRENT)
  })
})
