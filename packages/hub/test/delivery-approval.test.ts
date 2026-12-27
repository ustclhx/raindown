import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  deliverableVersion,
  type LedgerEvent,
  raindownPaths,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import { actsVerdict } from '../src/delivery/approval.ts'
import { createPrincipalService, type EventInput, openLedger, runHub } from '../src/index.ts'
import { approvalsOf } from '../src/ledger/approvals.ts'
import { flowBasis } from './basis-fixtures.ts'
import { approvalAsked } from './chat-ledger-fixtures.ts'
import { type ResponseJson, WS } from './delivery-fixtures.ts'
import { deliveryContractOf, pinnedPlain, platformAnswerOf } from './ledger-helpers.ts'
import { startTarget } from './probe-target.ts'
import {
  cleanRoots,
  commitPrincipals,
  credId,
  roleHome,
  roleRecord,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { AA, AA2, BB, PAY, PUBLISH, type TalkEnv, talkEnv } from './talk-fixtures.ts'
import { createdDraft, roleClaimDraft } from './wake-ledger-fixtures.ts'

/**
 * 重要动作点一次头（add-conversation 5.1、5.2、5.4，design D11、D12；action-approval 规格）。守的是：只有使用者
 * 在网页上点过、而且对得上这一件的，任务才能不再问他就完成。
 */

let t: TalkEnv
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})
const start = async (o?: Parameters<typeof talkEnv>[0]) => {
  t = await talkEnv(o)
  cleanups.push(t.cleanup)
}
type Reply = { status: number; body: ResponseJson }
const code = (r: Reply) => (r.body.ok ? 'ok' : (r.body.error.code as string))
/** 做一件事，断言账本一条没多。 */
async function silent<T>(run: () => Promise<T>): Promise<T> {
  // 先等提醒写完：它是另外写进账本的。
  await t.e.reactor?.idle()
  const before = t.e.store.seq()
  const r = await run()
  expect(t.e.store.seq()).toBe(before)
  return r
}
const states = (id: string) =>
  t.talk(id).approvals.map((a) => (a.state === 'void' ? `void:${a.why}` : a.state))
const whys = (id: string) =>
  t.talk(id).concerns.map((c) => (c.why === 'void' ? `void:${c.void}` : c.why))

describe('申请和答复', () => {
  beforeEach(() => start())

  test('点一次就能动手：停下、出卡、同意、换会话领取看到结论，交上来直接完成', async () => {
    const r = await t.running({ owner_sign_off: true })
    const asked = await t.ask(r.id, r.claim, PUBLISH, 'k1')
    expect(asked.status).toBe(200)
    const { approval_id, state, url } = asked.body.data
    expect([state, url]).toEqual(['waiting', `http://127.0.0.1:1/ui/tasks/${r.id}#${approval_id}`])
    expect(t.task(r.id)).toMatchObject({ status: 'blocked', blocked: { reason: 'approval' } })
    await t.e.reactor?.idle()
    const items = t.e.store.listInboxItems({ task_id: r.id, state: 'open' })
    expect(items).toHaveLength(1)
    expect(items[0]?.body).toContain('构建 a82f')
    expect(items[0]?.actions).not.toContain('reply')

    expect((await t.decide(r.id, approval_id, 'agreed', '发吧')).status).toBe(303)
    await t.e.reactor?.idle()
    expect(t.e.store.listInboxItems({ task_id: r.id, state: 'open' })).toHaveLength(0)
    const next = await t.claim(r.id, AA2)
    expect(next.claim).not.toBe(r.claim)
    expect(next.brief.approval.items).toMatchObject([
      { approval_id, state: 'agreed', note: '发吧', ...PUBLISH },
    ])
    const done = await t.submit(r.id, next.claim, { did: [{ approval_id }] }, AA2)
    expect(done.status).toBe(200)
    // 要亲自看的也算看过：没有第二次。
    expect([t.status(r.id), states(r.id)]).toEqual(['done', ['used']])
    t.rebuilt()
  })

  test('等点头时只收报失败和原样重发；答完到重新领之前只收报失败', async () => {
    const r = await t.running()
    const first = await t.ask(r.id, r.claim, PUBLISH, 'k1')
    const { approval_id } = first.body.data
    const others = [
      () => t.submit(r.id, r.claim, { did: [{ approval_id }] }),
      () => t.submit(r.id, r.claim),
      () => t.report(r.id, { claim_id: r.claim, status: 'progress', summary: '还在做' }),
      () =>
        t.report(r.id, {
          claim_id: r.claim,
          status: 'blocked',
          summary: 'x',
          missing: 'a',
          tried: 'b',
        }),
      () =>
        t.report(r.id, {
          claim_id: r.claim,
          status: 'question',
          summary: 'x',
          question: '可以吗？',
          options: [
            { label: 'A', description: 'a' },
            { label: 'B', description: 'b' },
          ],
          recommended: 'A',
        }),
      () => t.ask(r.id, r.claim, PAY, 'k2'),
    ]
    for (const send of others) expect(code(await silent(send))).toBe('awaiting_approval')
    const again = await silent(() => t.ask(r.id, r.claim, PUBLISH, 'k1'))
    expect(again.body.data).toEqual({ ...first.body.data, duplicate: true })
    expect(code(await silent(() => t.ask(r.id, r.claim, PAY, 'k1')))).toBe('submission_conflict')

    expect((await t.decide(r.id, approval_id)).status).toBe(303)
    for (const send of [...others, () => t.ask(r.id, r.claim, PUBLISH, 'k1')]) {
      const no = await silent(send)
      expect(code(no)).toBe('awaiting_approval')
      expect(no.body.error.message).toContain('重新领取')
    }
    const next = await t.claim(r.id)
    const seen = await silent(() => t.ask(r.id, next.claim, PUBLISH, 'k1'))
    expect(seen.body.data).toMatchObject({ approval_id, state: 'agreed', duplicate: true })
    expect((await t.submit(r.id, next.claim, { did: [{ approval_id }] })).status).toBe(200)
    expect(t.status(r.id)).toBe('done')
  })

  test('等点头时、答完没领时都能报失败；卡片从此关闭', async () => {
    for (const answered of [false, true]) {
      const r = await t.running()
      const { approval_id } = (await t.ask(r.id, r.claim)).body.data
      if (answered) await t.decide(r.id, approval_id)
      const failed = await t.report(r.id, {
        claim_id: r.claim,
        status: 'failed',
        summary: '做不了',
        reason: '没有权限',
      })
      expect([failed.status, t.status(r.id), states(r.id)]).toEqual([
        200,
        'failed',
        ['void:failed'],
      ])
      expect(t.e.types(r.id)).not.toContain('task.replied')
      const late = await silent(() => t.decide(r.id, approval_id))
      expect(late.status).not.toBe(303)
    }
    t.rebuilt()
  })

  test('两笔同样的付款：两个编号各点一次；重发的回原来的', async () => {
    const r = await t.running()
    const one = await t.agree(r.id, r.claim, PAY)
    const two = await t.agree(r.id, one.claim, PAY)
    expect(two.approval_id).not.toBe(one.approval_id)
    expect(states(r.id)).toEqual(['agreed', 'agreed'])
    const did = [one, two].map(({ approval_id }) => ({ approval_id }))
    await t.submit(r.id, two.claim, { did })
    expect(t.status(r.id)).toBe('done')
  })

  test('换了人用同一个号：是他自己的新申请，没有拿到上一个人的结论', async () => {
    const r = await t.running()
    const mine = (await t.ask(r.id, r.claim, PAY, 'k1')).body.data.approval_id
    await t.handoff(r.id, 'reassign', 'bb')
    const late = await silent(() => t.decide(r.id, mine))
    expect(late.html).toContain('已经换人')
    const claim = t.e.store.activeClaim(r.id)?.claim_id as string
    const theirs = await t.ask(r.id, claim, PAY, 'k1', BB)
    expect(theirs.body.data).toMatchObject({ state: 'waiting' })
    expect(theirs.body.data.approval_id).not.toBe(mine)
    expect(theirs.body.data.duplicate).toBeUndefined()
  })

  test('换会话：等着时能接手，仍在等，旧编号失效；普通提问照旧不能', async () => {
    const r = await t.running()
    const { approval_id } = (await t.ask(r.id, r.claim, PUBLISH, 'k1')).body.data
    const next = await t.claim(r.id, AA2)
    expect(next.brief.approval.items).toMatchObject([{ approval_id, state: 'waiting' }])
    expect(t.task(r.id).blocked?.reason).toBe('approval')
    expect(code(await silent(() => t.ask(r.id, r.claim, PUBLISH, 'k1')))).not.toBe(
      'awaiting_approval',
    )
    const again = await silent(() => t.ask(r.id, next.claim, PUBLISH, 'k1', AA2))
    expect(again.body.data).toMatchObject({ approval_id, state: 'waiting', duplicate: true })
    expect((await t.decide(r.id, approval_id)).status).toBe(303)
    t.rebuilt()
  })

  test('第 6 件被拒，写明先交或拆单；其中一件没同意的能再问', async () => {
    for (const declined of [false, true]) {
      const r = await t.running()
      let { claim } = r
      for (let i = 0; i < 5; i++)
        claim = (await t.agree(r.id, claim, PAY, declined && i === 0 ? 'declined' : 'agreed')).claim
      const sixth = await t.ask(r.id, claim, PAY)
      if (declined) expect(sixth.status).toBe(200)
      else {
        expect([sixth.status, code(sixth)]).toEqual([409, 'approval_limit'])
        expect(sixth.body.error.message).toContain('没得到同意不能做')
        expect(sixth.body.error.message).toContain('5 件')
        expect(t.status(r.id)).toBe('running')
      }
    }
  })

  test('只读的活、你自己领的活不能申请，任务照常进行', async () => {
    const r = await t.running({ readonly: true })
    const no = await silent(() => t.ask(r.id, r.claim))
    expect(code(no)).toBe('readonly_task')
    expect(t.status(r.id)).toBe('running')
    const own = await t.e.create()
    const claim = await t.e.claim(own.id)
    const mine = await t.e.report(own.id, {
      claim_id: claim,
      status: 'approval',
      summary: 'x',
      did: [PUBLISH],
      idempotency_key: 'k',
    })
    expect(mine.body.error.code).toBe('forbidden')
  })
})

test('使用者接管问过点头、补过话的任务：在网页上照常交得了，不要他填这两项', async () => {
  await start()
  const r = await t.running()
  await t.agree(r.id, r.claim)
  await t.note(r.id, '先别发')
  await t.handoff(r.id, 'takeover')
  expect((await t.w.webSubmit(r.id)).status).toBe(303)
  expect([t.status(r.id), whys(r.id)]).toEqual(['done', []])
  t.rebuilt()
})

describe('只有网页上那一下算（各 100 次 0 放行）', () => {
  beforeEach(() => start())
  const times = async (run: (i: number) => Promise<unknown>) => {
    for (let i = 0; i < 100; i++) await run(i)
  }

  test('普通答复、打字说同意、平台签收、角色凭据、自己写进账本的接着做', async () => {
    const r = await t.running()
    const { approval_id } = (await t.ask(r.id, r.claim)).body.data
    await t.e.reactor?.idle()
    const block_seq = t.e.store.latestTaskEvent(r.id, 'task.blocked')?.seq
    const base = { task_id: r.id, workspace: WS }
    const before = t.e.store.seq()
    await times(async (i) => {
      const said = await t.e.post(`/v1/tasks/${r.id}/reply`, { block_seq, text: '同意' })
      expect(said.body.error.code).toBe('awaiting_approval')
      const typed = await t.w.post(
        `/ui/tasks/${r.id}/reply`,
        { _block: String(block_seq), _text: '同意' },
        { handmade: true },
      )
      expect(typed.status).toBe(409)
      expect(typed.html).toContain('写在这里不算')
      // 角色凭据、没登录的、别的网站发来的，都点不了。
      const path = `/ui/tasks/${r.id}/approval`
      const fields = { _approval: approval_id, _decision: 'agreed' }
      const role = await t.w.post(path, fields, {
        handmade: true,
        cookie: null,
        headers: { Authorization: `Bearer role-${i}` },
      })
      expect(role.status).not.toBe(303)
      expect((await t.w.post(path, fields, { handmade: true, origin: null })).status).toBe(403)
      // 绕过服务直接写账本的也不收。
      for (const actor of ['role:aa', 'role:bb', 'hub', 'user']) {
        const resumed = t.e.store.append(
          { ...base, type: 'task.unblocked', payload: { resumed: true } },
          { actor },
        )
        expect(resumed.ok).toBe(false)
        if (actor === 'user') continue
        const decided = t.e.store.append(
          {
            ...base,
            type: 'task.unblocked',
            payload: { approval: { approval_id, decision: 'agreed' } },
          },
          { actor },
        )
        expect(decided.ok).toBe(false)
      }
    })
    expect(t.e.store.seq()).toBe(before)
    expect(t.task(r.id).blocked?.reason).toBe('approval')
  })

  test('要看着原因签收的，平台上签收 100 次都不算；网页上能签', async () => {
    const r = await t.running({ owner_sign_off: true })
    const sent = await t.submit(r.id, r.claim, { did: [PUBLISH] })
    const { submission_id } = sent.body.data.submission
    expect([t.status(r.id), whys(r.id)]).toEqual(['verifying', ['unasked']])
    expect(t.e.delivery.signOffQuestion(r.id)).toBe('not_waiting')
    const before = t.e.store.seq()
    await times(async () => {
      const signed = t.e.store.append(
        {
          task_id: r.id,
          workspace: WS,
          type: 'task.accepted',
          payload: {
            submission_id,
            self_confirmed: false,
            platform_answer: platformAnswerOf(t.e.store, r.id),
          },
        },
        { actor: 'user', platformSignOff: true },
      )
      expect(signed.ok).toBe(false)
    })
    expect(t.e.store.seq()).toBe(before)
    const signed = await t.w.post(`/ui/tasks/${r.id}/accept`, { _submission: submission_id })
    expect([signed.status, t.status(r.id)]).toEqual([303, 'done'])
  })

  test('没点哪个按钮、决定写错、编号不对、点第二次：都不算', async () => {
    const r = await t.running()
    const { approval_id } = (await t.ask(r.id, r.claim)).body.data
    for (const [id, decision] of [
      [approval_id, ''],
      [approval_id, 'yes'],
      ['', 'agreed'],
      [`a-${'0'.repeat(16)}`, 'agreed'],
    ])
      expect((await silent(() => t.decide(r.id, id as string, decision))).status).not.toBe(303)
    expect((await t.decide(r.id, approval_id, 'declined')).status).toBe(303)
    const twice = await silent(() => t.decide(r.id, approval_id, 'agreed'))
    expect(twice.html).toContain('已经点过了')
    expect(states(r.id)).toEqual(['declined'])
  })
})

/** 交上来之后怎样：当场就能完成的，和要等中枢查完的，结论必须一样。 */
const SOURCE = 'site'
for (const waits of [false, true])
  describe(`交结果时怎么对（D12）：${waits ? '等中枢查完再完成' : '当场完成'}`, () => {
    beforeEach(async () => {
      if (!waits) return start()
      const target = await startTarget((_q, res) => res.end('ok'))
      cleanups.push(() => target.close())
      await start({ probe: { timeoutMs: 5000 } })
      const config = join(t.e.home, 'config')
      mkdirSync(join(config, 'sources'), { recursive: true })
      writeFileSync(
        join(config, 'sources', `${SOURCE}.yaml`),
        `name: 测试站点\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${target.url()}\n  every_minutes: 5\n`,
      )
      writeFileSync(
        join(config, 'deliverables', 'probed.yaml'),
        `title: 修好官网\nfields:\n  - { name: output, label: 产出, type: text }\nchecks:\n  - { checker: required_fields, params: { fields: [output] } }\n  - { checker: hub_probe, params: { source: ${SOURCE} } }\n`,
      )
    })
    const running = (over: Record<string, unknown> = {}) =>
      t.running({ ...(waits ? { deliverable: 'probed' } : {}), ...over })
    /** 交上来、等查完；返回任务状态和要看的原因，并核对重放后相同。 */
    async function handIn(id: string, claim: string, did?: Parameters<TalkEnv['submit']>[2]) {
      const r = await t.submit(id, claim, did)
      expect(r.body.ok ? '' : r.text).toBe('')
      await t.e.evidence?.idle()
      t.rebuilt()
      return [t.status(id), whys(id)]
    }

    test('全是还算数的同意：完成，要亲自看的也不再问', async () => {
      const r = await running({ owner_sign_off: true })
      const a = await t.agree(r.id, r.claim)
      expect(await handIn(r.id, a.claim, { did: [{ approval_id: a.approval_id }] })).toEqual([
        'done',
        [],
      ])
    })
    test('没带、约定没要求、也没问过：照旧完成；要亲自看的照旧等', async () => {
      const r = await running()
      expect(await handIn(r.id, r.claim)).toEqual(['done', []])
      const s = await running({ owner_sign_off: true })
      expect(await handIn(s.id, s.claim)).toEqual(['verifying', []])
    })
    test('没事先点头、没同意还是做了、漏写、说没做：等使用者看', async () => {
      const r = await running()
      expect(await handIn(r.id, r.claim, { did: [PUBLISH] })).toEqual(['verifying', ['unasked']])
      const s = await running()
      const no = await t.agree(s.id, s.claim, PUBLISH, 'declined')
      expect(await handIn(s.id, no.claim, { did: [{ approval_id: no.approval_id }] })).toEqual([
        'verifying',
        ['declined'],
      ])
      const u = await running()
      const one = await t.agree(u.id, u.claim, PAY)
      const two = await t.agree(u.id, one.claim, PAY)
      expect(await handIn(u.id, two.claim, { did: [{ approval_id: one.approval_id }] })).toEqual([
        'verifying',
        ['unreported'],
      ])
      const v = await running()
      const a = await t.agree(v.id, v.claim, PUBLISH, 'declined')
      expect(await handIn(v.id, a.claim, { did: [] })).toEqual(['verifying', ['empty']])
      const x = await running()
      expect(await handIn(x.id, x.claim, { did: [] })).toEqual(['verifying', ['empty']])
    })
    test('一件算数、一件没问过：不能搭着过', async () => {
      const r = await running()
      const a = await t.agree(r.id, r.claim)
      expect(await handIn(r.id, a.claim, { did: [{ approval_id: a.approval_id }, PAY] })).toEqual([
        'verifying',
        ['unasked'],
      ])
    })
    test('同意之后补了话、退回、失败后重试、转一圈、断开：都不算了；换会话仍算', async () => {
      const voided: [string, (id: string, claim: string) => Promise<unknown>][] = [
        ['note', (id) => t.note(id, '先别发，再改个标题')],
        [
          'failed',
          async (id, claim) => {
            await t.report(id, { claim_id: claim, status: 'failed', summary: 'x', reason: 'y' })
            await t.e.post(`/v1/tasks/${id}/retry`)
          },
        ],
        [
          'handed_off',
          async (id) => {
            await t.handoff(id, 'reassign', 'bb')
            await t.handoff(id, 'reassign', 'aa')
          },
        ],
        [
          'released',
          async (id) => {
            await t.handoff(id, 'release')
          },
        ],
      ]
      for (const [why, happen] of voided) {
        const r = await running()
        const a = await t.agree(r.id, r.claim)
        await happen(r.id, a.claim)
        expect(states(r.id)).toEqual([`void:${why}`])
        const next = await t.claim(r.id)
        expect(next.brief.approval.items).toMatchObject([{ state: 'void', why }])
        const seen = next.brief.notes ? t.talk(r.id).notes.at(-1)?.note_id : undefined
        const did = [{ approval_id: a.approval_id }]
        const more = seen === undefined ? {} : { seen_note: seen }
        expect(await handIn(r.id, next.claim, { did, ...more })).toEqual([
          'verifying',
          [`void:${why}`],
        ])
        // 等使用者看的，签收就是认可。
        const signed = await t.w.post(`/ui/tasks/${r.id}/accept`, {
          _submission: t.e.store.taskSubmissions(r.id).at(-1)?.submission_id as string,
        })
        expect(signed.status).toBe(303)
      }
      const r = await running()
      const a = await t.agree(r.id, r.claim)
      const next = await t.claim(r.id, AA2)
      expect(await handIn(r.id, next.claim, { did: [{ approval_id: a.approval_id }] })).toEqual([
        'done',
        [],
      ])
    })
    test('一次同意用两次：退回以后再写同一个编号，等使用者看', async () => {
      const r = await running()
      const a = await t.agree(r.id, r.claim)
      const did = [{ approval_id: a.approval_id }]
      expect(await handIn(r.id, a.claim, { did: [...did, PAY] })).toEqual([
        'verifying',
        ['unasked'],
      ])
      const submission_id = t.e.store.taskSubmissions(r.id).at(-1)?.submission_id
      const back = await t.e.post(`/v1/tasks/${r.id}/return`, { submission_id, reason: '标题不对' })
      expect(back.body.ok).toBe(true)
      expect(await handIn(r.id, a.claim, { did })).toEqual(['verifying', ['void:returned']])
    })
    test('问过却没带、编号不对、写两次：400，账本不变，任务仍在做', async () => {
      const r = await running()
      const a = await t.agree(r.id, r.claim)
      const did = { approval_id: a.approval_id }
      for (const [extra, words] of [
        [{}, '没做就交空列表'],
        [{ did: [{ approval_id: `a-${'0'.repeat(16)}` }] }, '没有这个点头编号'],
        [{ did: [did, did] }, '只能写一次'],
      ] as const) {
        const no = await silent(() => t.submit(r.id, a.claim, extra as { did?: [] }))
        expect([no.status, t.status(r.id)]).toEqual([400, 'running'])
        expect(no.text).toContain(words)
      }
    })
  })

describe('约定写了会做重要的事', () => {
  beforeEach(() => start())
  /** 约定文件由第 7 块放开 `acts`，这里直接写进账本。 */
  async function withActs(id: string, over: { readonly?: true; owner?: boolean } = {}) {
    const spec = { ...pinnedPlain.spec, acts: ['publish' as const] }
    t.e.must(
      t.e.store.append(
        {
          type: 'task.created',
          task_id: id,
          workspace: WS,
          payload: {
            contract: deliveryContractOf({
              workspace: WS,
              assignee: 'aa',
              owner_sign_off: over.owner ?? false,
            }),
            deliverable: { name: 'general', version: deliverableVersion(spec), spec },
            knowledge: UNAVAILABLE_KNOWLEDGE,
            ...(over.readonly ? { readonly: true as const } : {}),
          },
        },
        { actor: 'user' },
      ),
    )
    return { id, ...(await t.claim(id)) }
  }

  test('忘了带是 400，写明没做就交空列表；空列表等使用者看；点过头的完成', async () => {
    const r = await withActs('t-acts-1')
    expect(r.brief.deliverable.acts).toContain('publish 发布上线')
    const no = await silent(() => t.submit(r.id, r.claim))
    expect([no.status, t.status(r.id)]).toEqual([400, 'running'])
    expect(no.text).toContain('没做就交空列表')
    await t.submit(r.id, r.claim, { did: [] })
    expect([t.status(r.id), whys(r.id)]).toEqual(['verifying', ['empty']])
    const s = await withActs('t-acts-2', { owner: true })
    const a = await t.agree(s.id, s.claim)
    await t.submit(s.id, a.claim, { did: [{ approval_id: a.approval_id }] })
    expect(t.status(s.id)).toBe('done')
    t.rebuilt()
  })

  test('只读的不要求带，说明里也不写；没写这一项的约定说明里没有', async () => {
    const r = await withActs('t-acts-3', { readonly: true })
    expect(r.brief.deliverable.acts).toBeUndefined()
    expect((await t.submit(r.id, r.claim)).status).toBe(200)
    expect((await t.running()).text).not.toContain('"acts"')
  })

  test('工作流、试一试、自动审查：带了一律不收，空列表也不收；不带就不要求', () => {
    const spec = { ...pinnedPlain.spec, acts: ['publish' as const] }
    const created = (over: { basis?: object; review_of?: object; contract?: object }) =>
      [
        {
          type: 'task.created',
          seq: 1,
          payload: {
            contract: { ...deliveryContractOf(), ...over.contract },
            deliverable: { ...pinnedPlain, spec },
            ...(over.basis ? { basis: over.basis } : {}),
            ...(over.review_of ? { review_of: over.review_of } : {}),
          },
        },
      ] as unknown as LedgerEvent[]
    for (const events of [
      created({ basis: flowBasis() }),
      created({ contract: { trial: { id: 'x' } } }),
      created({ review_of: { task: 't-1', submission_id: 's-1' } }),
    ]) {
      expect(actsVerdict(events, undefined)).toEqual({ kind: 'none' })
      for (const did of [[], [PUBLISH]]) expect(actsVerdict(events, did).kind).toBe('invalid')
    }
    // 对照：普通任务要带。
    expect(actsVerdict(created({}), undefined).kind).toBe('invalid')
  })
})

describe('断开', () => {
  beforeEach(() => start())
  test('在等的、同意了没用的都关掉；用掉的不动；重新接上、退回重做都不恢复', async () => {
    const service = createPrincipalService({
      home: t.e.home,
      tokens: t.e.tokens as never,
      ledger: t.e.store,
    })
    const waiting = await t.running()
    const card = (await t.ask(waiting.id, waiting.claim)).body.data.approval_id
    const agreed = await t.running()
    await t.agree(agreed.id, agreed.claim)
    const half = await t.running()
    const one = await t.agree(half.id, half.claim, PAY)
    const two = await t.agree(half.id, one.claim, PAY)
    await t.submit(half.id, two.claim, { did: [{ approval_id: one.approval_id }] })
    expect(states(half.id)).toEqual(['used', 'agreed'])

    const ids = t.e.tokens?.list().filter((x) => x.role?.id === 'aa') ?? []
    expect((await service.revokeCredential(ids[0]?.id as string)).ok).toBe(true)
    expect(states(waiting.id)).toEqual(['void:disconnected'])
    expect(states(agreed.id)).toEqual(['void:disconnected'])
    expect(states(half.id)).toEqual(['used', 'void:disconnected'])
    const late = await silent(() => t.decide(waiting.id, card))
    expect(late.html).toContain('已经断开')
    expect(t.status(waiting.id)).toBe('blocked')
    await t.e.reactor?.idle()
    expect(t.e.store.listInboxItems({ task_id: waiting.id, state: 'open' })).toHaveLength(0)
    // 另一份凭据还在（等于重新接上）：退回重做，两件都不能再用。
    const submission_id = t.e.store.taskSubmissions(half.id).at(-1)?.submission_id
    await t.e.post(`/v1/tasks/${half.id}/return`, { submission_id, reason: '重做' })
    const next = await t.claim(half.id, AA2)
    const did = [one, two].map(({ approval_id }) => ({ approval_id }))
    await t.submit(half.id, next.claim, { did }, AA2)
    expect(whys(half.id)).toEqual(['void:returned', 'void:disconnected'])
    t.rebuilt()
  })
})

test('删掉角色也是断开：在等的那件关掉', async () => {
  await start()
  const service = createPrincipalService({
    home: t.e.home,
    tokens: t.e.tokens as never,
    ledger: t.e.store,
  })
  const r = await t.running()
  await t.ask(r.id, r.claim)
  expect((await service.remove('aa')).ok).toBe(true)
  expect(states(r.id)).toEqual(['void:disconnected'])
})

test('真的中枢启动时接好了这根线：经接口撤凭据，在等的点头就关掉', async () => {
  const roots: string[] = []
  const home = await roleHome(roots)
  cleanups.push(() => cleanRoots(roots))
  writePrincipal(home, 'aa', { name: '甲', kind: 'automated' })
  writeRegistry(home, [roleRecord(1, 'aa', 'automated')])
  writeCredentialFile(home, 1)
  commitPrincipals(home)
  const path = raindownPaths(home).ledgerDb
  mkdirSync(dirname(path), { recursive: true })
  const before = await openLedger(path)
  const write = (draft: EventInput, actor: string) => {
    const r = before.append(draft, { actor })
    if (!r.ok) throw new Error(r.error.message)
  }
  write(createdDraft('t-1', { assignee: 'aa' }), 'user')
  write(roleClaimDraft('t-1', 'aa', 1, Date.now() + 3_600_000), 'role:aa')
  write(approvalAsked('t-1', 1), 'role:aa')
  before.close()
  const hub = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
  })
  if (!hub.ok) throw new Error(hub.error.message)
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const revoked = await fetch(`${hub.data.url}/v1/role-credentials/${credId(1)}/revoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  })
  expect(revoked.status).toBe(200)
  await hub.data.stop()
  const after = await openLedger(path)
  const got = approvalsOf(after.taskEvents('t-1'))
  after.close()
  expect(got).toMatchObject([{ state: 'void', why: 'disconnected' }])
})

test('重新登录换掉旧的那份也是断开：同意了没用的不恢复', async () => {
  await start()
  const r = await t.running()
  await t.agree(r.id, r.claim)
  const mine = t.e.tokens?.list().filter((x) => x.role?.id === 'aa') ?? []
  const swapped = await t.e.tokens?.exclusive(async (tx) => {
    const id = tx.freshId()
    return tx.swapLogin({
      id,
      role: 'aa',
      kind: 'automated',
      reads_external: false,
      note: '',
      revoke: mine.map((x) => x.id),
    })
  })
  expect(swapped).toBe(true)
  expect(states(r.id)).toEqual(['void:disconnected'])
})

describe('说明里放得下', () => {
  beforeEach(() => start())
  const bytes = (text: string) => Buffer.byteLength(text)

  test('连续拒绝 100 次：说明不超过 8192 字节，只列最近 5 件，写明还有几件', async () => {
    const r = await t.running()
    let { claim } = r
    let brief = r.brief
    for (let i = 0; i < 100; i++) ({ claim, brief } = await t.agree(r.id, claim, PAY, 'declined'))
    expect(bytes(JSON.stringify(brief))).toBeLessThanOrEqual(8192)
    expect(brief.approval.items).toHaveLength(5)
    expect(brief.approval.more).toBe(95)
  }, 30_000)

  test('五件同意写到最长、附满话：都在、编号和对象是全的；标了 cut 的在历史里读得到全文', async () => {
    const r = await t.running()
    const long = (c: string) =>
      ({ action: 'pay', target: c.repeat(100), detail: c.repeat(500) }) as const
    const said = '好'.repeat(2000)
    let { claim } = r
    let brief = r.brief
    let asked = 0
    for (; asked < 5; asked++) {
      const no = await t.ask(r.id, claim, long('付'))
      if (!no.body.ok) {
        expect(code(no)).toBe('approval_limit')
        break
      }
      await t.decide(r.id, no.body.data.approval_id, 'agreed', said)
      ;({ claim, brief } = await t.claim(r.id))
    }
    expect(asked).toBe(5)
    expect(bytes(JSON.stringify(brief))).toBeLessThanOrEqual(8192)
    const items = brief.approval.items as { target: string; cut?: true }[]
    expect(items.map((x) => x.target)).toEqual(Array(5).fill('付'.repeat(100)))
    expect(items.some((x) => x.cut)).toBe(true)
    expect(brief.approval.how).toContain('section=history')

    let text = ''
    let query = ''
    for (let i = 0; i < 40; i++) {
      const page = await t.e.roleCall(AA, 'GET', `/v1/tasks/${r.id}?section=history${query}`)
      if (!page.body.ok) throw new Error(page.text)
      text += page.text
      const { next, until_seq } = page.body.data
      if (!next) break
      query = `&until_seq=${until_seq}&seq=${next.seq}&part=${next.part}`
    }
    expect(text.split('好').length - 1).toBeGreaterThanOrEqual(5 * 2000)
    expect(text.split('付').length - 1).toBeGreaterThanOrEqual(5 * 600)
  })
})
