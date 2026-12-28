import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { reportShowOp, taskReplyOp } from '@raindown/core'
import { createSourceService } from '../src/data/sources.ts'
import { createInboxReactor, type EventInput } from '../src/index.ts'
import { askedSeq } from './asked-seq.ts'
import { type Env, QUESTION_OPTIONS, REGISTERED, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { cliShow } from './no-sign-off-wording.ts'
import { testToken } from './server-fixtures.ts'
import { type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 提问后接着交单（add-platform-signoff D1）：持有人提问或报卡住之后，没等回答又来上报，就是它接着做了。
 * 同批先恢复再处理；拒收整批不写、原样重发不写；不算使用者回答过；收件箱、任务详情与日报照实写。
 */

const BOT = 2
const READER = 6
const PLAIN = { owner_sign_off: false, assignee: 'bot' }
/** 日报里一问最多多长（`reports/daily.ts` 的 `QUESTION_TEXT_MAX`）。 */
const QUESTION_MAX = 200
const NOTE = 'bot 提过问，没在 Raindown 等到回答'
const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await uiEnv({
    roles: true,
    extraRoles: {
      reader: {
        file: { name: '外部读者', kind: 'automated', workspaces: [WS], reads_external: true },
        creds: [READER],
      },
    },
    // 日报页要用的：这组测试没有数据源，也不经网页建项目、上传。
    ui: (x) => {
      const unused = () => {
        throw new Error('这组测试用不到')
      }
      const tokens = x.tokens as NonNullable<typeof x.tokens>
      const sources = createSourceService({
        home: x.home,
        tokens,
        store: unused,
        readsExternal: () => false,
        now: x.clock,
      })
      return {
        now: () => x.clock.peek(),
        sources: {
          sources,
          createProject: unused,
          store: unused,
          prepareWrite: unused,
          keyFile: () => join(x.home, 'no-key'),
          reports: x.reports,
        },
      }
    },
  })
  envs.push(e)
  return e
}
type Body = Record<string, unknown>

const question = (text = '标题用哪个？'): Body => ({
  status: 'question',
  summary: '需要选定标题',
  question: text,
  options: QUESTION_OPTIONS,
  recommended: 'A',
})
const blocked: Body = { status: 'blocked', summary: '登录不了', missing: '账号', tried: '重试' }
const ready: Body = { status: 'ready', summary: '整理好了', fields: { output: '见文档第三节' } }
const failed: Body = { status: 'failed', summary: '做不了', reason: '没有权限' }

/** bot 领一张任务，返回用这次领取上报的函数。 */
async function held(e: UiEnv, over: Body = PLAIN, n = BOT) {
  const task = await e.create(over)
  const c = await e.roleCall(n, 'POST', `/v1/tasks/${task.id}/claim`, {})
  const claimId = c.body.data.claim.claim_id as string
  const report = (body: Body) =>
    e.roleCall(n, 'POST', `/v1/tasks/${task.id}/report`, { claim_id: claimId, ...body })
  const say = async (body: Body) => {
    const r = await report(body)
    if (r.status !== 200) throw new Error(r.text)
    return r.body.data
  }
  return { id: task.id, claimId, report, say }
}
const answer = async ({ e }: UiEnv, id: string) =>
  expect(
    (
      await e.post(`/v1/tasks/${id}/reply`, {
        block_seq: askedSeq(e.store.taskEvents(id)),
        text: 'A',
      })
    ).status,
  ).toBe(200)
/** 任务自己的事件；收件箱条目的开关是反应器随后写的。 */
const taskEvents = (e: Pick<Env, 'store'>, id: string) =>
  e.store.taskEvents(id).filter((x) => x.type.startsWith('task.'))
const status = (e: Pick<Env, 'store'>, id: string) => e.store.getTask(id)?.status
/** 执行期间账本一条都没多。 */
async function unwritten<T>(e: Pick<Env, 'store'>, fn: () => Promise<T>): Promise<T> {
  const seq = e.store.seq()
  const r = await fn()
  expect(e.store.seq()).toBe(seq)
  return r
}
const page = async (e: UiEnv, path: string) => {
  const r = await e.get(path)
  expect(r.status).toBe(200)
  expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
  return { html: r.html, text: visibleText(unescapeHtml(r.html)) }
}

describe('没等回答又来上报', () => {
  test('交单：同批先恢复，普通任务照样自动完成；回执的序号是结果单那条；不算回答过；重建一致', async () => {
    const e = await setup()
    const t = await held(e)
    await t.say(question())
    const r = await t.say(ready)
    expect(r.submission).toMatchObject({ state: 'auto_accepted', status: 'done', waiting: null })
    const tail = taskEvents(e, t.id).slice(-4)
    expect(tail.map((x) => [x.type, x.actor])).toEqual([
      ['task.unblocked', 'role:bot'],
      ['task.submitted', 'role:bot'],
      ['task.checked', 'hub'],
      ['task.auto_accepted', 'hub'],
    ])
    expect(tail[0]?.payload).toEqual({ resumed: true })
    expect(r.seq).toBe(tail[1]?.seq)
    expect(e.store.taskReplies(t.id)).toEqual([])
    const before = e.store.snapshot()
    must(e.store.rebuild())
    expect(e.store.snapshot()).toEqual(before)
  })

  test('要本人签收的任务交了就等签收；报卡住之后交单同样', async () => {
    const e = await setup()
    const t = await held(e, { assignee: 'bot' })
    await t.say(blocked)
    expect((await t.say(ready)).submission.status).toBe('verifying')
    expect(status(e, t.id)).toBe('verifying')
  })

  test('再提问、报卡住、报失败：都先恢复再处理，序号是这次上报的那条', async () => {
    const e = await setup()
    const t = await held(e)
    await t.say(question())
    for (const [body, type, after] of [
      [question('配图用哪张？'), 'task.blocked', 'blocked'],
      [blocked, 'task.blocked', 'blocked'],
      [failed, 'task.failed', 'failed'],
    ] as const) {
      const r = await t.say(body)
      const [first, second] = taskEvents(e, t.id).slice(-2)
      expect([first?.type, second?.type, second?.seq]).toEqual(['task.unblocked', type, r.seq])
      expect(status(e, t.id)).toBe(after)
    }
  })

  test('本人自己领的：提问后网页仍能交结果，记为接着做，不记成回答；被拒时保留写好的内容', async () => {
    const e = await setup()
    const task = await e.create({ owner_sign_off: false })
    const claim_id = await e.claim(task.id)
    await e.report(task.id, { claim_id, ...question() })
    const asking = await page(e, `/ui/tasks/${task.id}`)
    for (const form of ['reply', 'submit']) expect(asking.html).toContain(`data-form="${form}"`)
    expect(asking.text).toContain('或者不等回答，直接交结果')
    // 必填项没写：不写账本，仍卡住，写好的摘要还在表单里。
    const missing = await unwritten(e, () =>
      e.webSubmit(task.id, { _summary: '写到一半的摘要', 'field.output': '' }),
    )
    expect(missing.status).toBeGreaterThanOrEqual(400)
    expect(missing.html).toContain('写到一半的摘要')
    expect(missing.html).toContain('data-form="submit"')
    expect(status(e, task.id)).toBe('blocked')

    expect((await e.webSubmit(task.id)).status).toBe(303)
    expect(status(e, task.id)).toBe('done')
    const resumed = e.events(task.id).find((x) => x.type === 'task.unblocked')
    expect([resumed?.actor, resumed?.payload]).toEqual(['user', { resumed: true }])
    expect(e.store.taskReplies(task.id)).toEqual([])
    expect((await page(e, `/ui/tasks/${task.id}`)).text).toContain('你没有回答，自己接着做了')
    // 日报只注明 bot 提的问。
    expect((await e.reports.today()).tasks.auto_accepted).not.toHaveProperty('unanswered')
  })

  test('计时：等的那段不算，恢复后截止时间顺延', async () => {
    const e = await setup()
    const t = await held(e)
    const due = Date.parse(e.store.activeClaim(t.id)?.due_at ?? '')
    await t.say(question())
    e.clock.advance(3 * 3_600_000)
    await t.say(question('配图用哪张？'))
    expect(Date.parse(e.store.activeClaim(t.id)?.due_at ?? '')).toBeGreaterThanOrEqual(
      due + 3 * 3_600_000,
    )
  })
})

describe('不写账本的几种', () => {
  test('结果单缺必填项：拒收，仍卡住，提问仍在等；之后交齐照常', async () => {
    const e = await setup()
    const t = await held(e)
    await t.say(question())
    await e.reactor?.idle()
    const r = await unwritten(e, () => t.report({ ...ready, fields: {} }))
    expect(r.body.error.code).toBe('submission_rejected')
    expect(status(e, t.id)).toBe('blocked')
    expect(e.store.listInboxItems({ task_id: t.id, state: 'open' })).toHaveLength(1)
    expect((await t.say(ready)).submission.status).toBe('done')
  })

  test('原样重发当前的提问、报卡住：返回原来的序号；含已登记的密钥值时也认得出', async () => {
    const e = await setup()
    const t = await held(e)
    for (const body of [question(), blocked, question(`用 ${REGISTERED} 吗？`)]) {
      const first = await t.say(body)
      expect(await unwritten(e, () => t.say(body))).toEqual({ seq: first.seq })
      expect(status(e, t.id)).toBe('blocked')
    }
  })

  test('重发以前交过的结果单：返回原回执，仍卡住', async () => {
    const e = await setup()
    const t = await held(e, { assignee: 'bot' })
    const first = await t.say(ready)
    const submission_id = first.submission.submission_id
    await e.e.post(`/v1/tasks/${t.id}/return`, { submission_id, reason: '缺截图' })
    await t.say(question())
    const again = await unwritten(e, () => t.say(ready))
    expect(again).toMatchObject({ seq: null, submission: { submission_id, duplicate: true } })
    expect(status(e, t.id)).toBe('blocked')
    // 换了内容就是接着做了。
    const next = await t.say({ ...ready, summary: '补了截图' })
    expect(next.submission.status).toBe('verifying')
  })
})

test('试单提问后不能接着做：上报接口拒绝，直接写账本的批次也拒绝', async () => {
  const e = await setup()
  const started = await e.trials?.start('bot')
  if (!started?.ok) throw new Error('试单没有开始')
  const id = e.store
    .listTasks({})
    .find((x) => x.contract.kind === 'delivery' && x.contract.trial?.part === 'main')?.id as string
  const c = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/claim`, {})
  const claim_id = c.body.data.claim.claim_id
  const say = (body: Body) =>
    e.roleCall(BOT, 'POST', `/v1/tasks/${id}/report`, { claim_id, ...body })
  expect((await say(question())).status).toBe(200)
  for (const body of [ready, failed]) {
    const r = await unwritten(e, () => say(body))
    expect(r.body.error.code).toBe('not_running')
  }
  const base = { task_id: id, workspace: e.store.getTask(id)?.workspace as string }
  const direct = await unwritten(e, async () =>
    e.store.appendMany(
      [
        { ...base, type: 'task.unblocked', payload: { resumed: true } },
        { ...base, type: 'task.failed', payload: { message: '算了' } },
      ],
      { actor: 'role:bot' },
    ),
  )
  expect(direct.ok ? null : direct.error.code).toBe('invalid_transition')
  expect(status(e, id)).toBe('blocked')
})

describe('回答只算给看到的那一问', () => {
  const STALE = '它又问了新的问题'
  /** 使用者看着第一问时，bot 又问了一问。 */
  async function askedTwice(second: Body) {
    const e = await setup()
    const t = await held(e)
    const first = await t.say(question())
    await e.reactor?.idle()
    const old = await e.get(`/ui/tasks/${t.id}`)
    return { e, t, first: first.seq as number, old, again: () => t.say(second) }
  }

  test('网页：旧页面上的回答不发出去，写的字还在，显示现在这一问；看过再答就行', async () => {
    const { e, t, old, again } = await askedTwice(question('配图用哪张？'))
    await again()
    const _block = e.hidden(old.html, '_block')
    const path = `/ui/tasks/${t.id}/reply`
    for (const form of [
      { _block, _text: '就用短的那个' },
      { _block, _option: 'A', _text: '就用短的那个' },
      { _text: '就用短的那个', _block: null },
    ]) {
      const r = await unwritten(e, () => e.post(path, form, { handmade: '_option' in form }))
      expect(r.status).toBe(409)
      const text = visibleText(unescapeHtml(r.html))
      for (const s of [STALE, '配图用哪张？']) expect(text).toContain(s)
      // 写的字给他复制，不填进现在这一问。
      expect(/<textarea[^>]*id="f-reply"[^>]*>([^<]*)</.exec(r.html)?.[1]).toBe('')
      expect(/data-undelivered[^>]*>[\s\S]*?<\/pre>/.exec(r.html)?.[0]).toContain('就用短的那个')
      expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
    }
    const now = await e.get(`/ui/tasks/${t.id}`)
    expect(
      (await e.post(path, { _block: e.hidden(now.html, '_block'), _option: 'B' })).status,
    ).toBe(303)
    expect(e.store.taskReplies(t.id)).toMatchObject([{ text: 'B' }])
  })

  test('收件箱、接口、命令行：题面和选项一字不差、只换了推荐项也认得出，拒绝时给出现在这一问的序号', async () => {
    const { e, t, first, again } = await askedTwice({ ...question(), recommended: 'B' })
    // 新提问刚入账、收件箱还没来得及关掉旧条目的那一刻。
    e.reactor?.stop()
    const second = (await again()).seq as number
    const path = `/v1/tasks/${t.id}/reply`
    const text = 'A'
    const cli = {
      home: e.home,
      actor: 'user',
      via: 'cli' as const,
      token: testToken,
      fetch: async (req: Request) => e.app.fetch(req),
    }
    await unwritten(e, async () => {
      const acted = await e.e.post(`/v1/inbox/blk.${first}/act`, { action: 'reply', text })
      const api = await e.e.post(path, { text, block_seq: first })
      for (const r of [acted, api]) {
        expect([r.status, r.body.error.code]).toEqual([409, 'stale_question'])
        expect(r.body.error.message).toContain('现在问的是：标题用哪个？')
        expect(r.body.error.details).toEqual({ block_seq: second })
      }
      const run = await taskReplyOp.run({ id: t.id, text, block_seq: first }, cli)
      expect(run.ok ? null : run.error.code).toBe('stale_question')
      expect((await e.e.post(path, { text })).status).toBe(400)
    })
    expect(cliShow(await e.show(t.id))).toContain(
      `raindown task reply ${t.id} <回答> --block-seq ${second}`,
    )
    expect((await taskReplyOp.run({ id: t.id, text, block_seq: second }, cli)).ok).toBe(true)
  })

  test('现在这一问带外部内容：报错里不带原文，只说到任务页看', async () => {
    const e = await setup()
    const t = await held(e, { owner_sign_off: false, assignee: 'reader', readonly: true }, READER)
    const { seq } = await t.say(question())
    await t.say(question('外部原文？'))
    const r = await e.e.post(`/v1/tasks/${t.id}/reply`, { text: 'A', block_seq: seq })
    expect(r.body.error.code).toBe('stale_question')
    expect(r.body.error.message).toContain('到任务页看')
    expect(JSON.stringify(r.body)).not.toContain('外部原文')
  })
})

describe('账本核对', () => {
  test('不能单独恢复，不能由别人写，不能夹带回复，后面必须紧跟同一人的上报', async () => {
    const e = await setup()
    const t = await held(e)
    await t.say(question())
    const base = { task_id: t.id, workspace: WS }
    const resume: EventInput = { ...base, type: 'task.unblocked', payload: { resumed: true } }
    const fail: EventInput = { ...base, type: 'task.failed', payload: { message: '算了' } }
    const role = 'role:bot'
    const refuse = (drafts: EventInput[], actor: string, code: string, actors?: string[]) => {
      const seq = e.store.seq()
      const r = e.store.appendMany(drafts, { actor, ...(actors ? { actors } : {}) })
      expect(r.ok ? null : r.error.code).toBe(code)
      expect([e.store.seq(), status(e, t.id)]).toEqual([seq, 'blocked'])
    }
    refuse([resume], role, 'invalid_event')
    for (const other of ['user', 'role:bot2', 'hub'])
      refuse([resume, fail], other, 'actor_mismatch')
    const extra = { ...resume, payload: { resumed: true, note: '说明' } } as EventInput
    refuse([extra, fail], role, 'invalid_event')
    const cancel: EventInput = { ...base, type: 'task.cancelled', payload: {} }
    refuse([resume, cancel], role, 'invalid_event', [role, 'user'])
    must(e.store.appendMany([resume, fail], { actor: role }))
    expect(status(e, t.id)).toBe('failed')
  })
})

describe('收件箱', () => {
  test('提问的条目关闭，重启补偿后不重开；新提问开着，不被误关', async () => {
    const e = await setup()
    const t = await held(e)
    const first = await t.say(question())
    await e.reactor?.idle()
    const second = await t.say(question('配图用哪张？'))
    await e.reactor?.idle()
    const items = () => [first.seq, second.seq].map((s) => e.store.getInboxItem(`blk.${s}`)?.state)
    expect(items()).toEqual(['closed', 'open'])
    // 停机期间接着交了单：重启后从头补处理，再核对一次。
    e.reactor?.stop()
    await t.say(ready)
    for (let i = 0; i < 2; i++) {
      const again = createInboxReactor({ ledger: e.store })
      again.start()
      again.reconcile()
      await again.idle()
      again.stop()
      expect(items()).toEqual(['closed', 'closed'])
      expect(e.store.listInboxItems({ task_id: t.id })).toHaveLength(2)
    }
  })
})

describe('任务详情', () => {
  test('网页与命令行写明没等到回答就接着做了，附上那一问；答过的不写', async () => {
    const e = await setup()
    const t = await held(e)
    await t.say(question('第一问？'))
    await t.say(question('第二问？'))
    await t.say(ready)
    const shown = await page(e, `/ui/tasks/${t.id}`)
    expect(shown.text).toContain('没等到你在 Raindown 回答就接着做了')
    expect(shown.text).toContain('第二问？')
    expect(shown.text).toContain('一共 2 次，这是最后一次')
    expect(cliShow(await e.show(t.id))).toContain('- 没等到你在 Raindown 回答就接着做了（')

    const other = await held(e)
    await other.say(question())
    await answer(e, other.id)
    await other.say(ready)
    expect((await page(e, `/ui/tasks/${other.id}`)).html).not.toContain('data-section="resumed"')
    expect(cliShow(await e.show(other.id))).not.toContain('接着做了')
  })

  test('退回之后只算新一轮的；角色读到的历史写明没等到回答', async () => {
    const e = await setup()
    const t = await held(e, { assignee: 'bot' })
    await t.say(question())
    const sub = (await t.say(ready)).submission.submission_id
    const seen = await e.roleCall(BOT, 'GET', `/v1/tasks/${t.id}`)
    expect(seen.text).toContain('没等到回答，接着做了')
    await e.e.post(`/v1/tasks/${t.id}/return`, { submission_id: sub, reason: '缺截图' })
    expect((await page(e, `/ui/tasks/${t.id}`)).html).not.toContain('data-section="resumed"')
  })
})

describe('日报', () => {
  const cli = async (e: UiEnv) => {
    const r = await e.call('GET', '/v1/reports/daily?today=true')
    return reportShowOp.human?.(r.body.data) ?? ''
  }

  test('没等回答就完成的注明并附上最后一问；事件只记编号与序号；网页能点进去', async () => {
    const e = await setup()
    const t = await held(e, { ...PLAIN, goal: '写标题' })
    await t.say(question('第一问？'))
    const last = await t.say(question('第二问？\n带换行'))
    await t.say(ready)
    const report = await e.reports.today()
    expect(report.tasks.auto_accepted).toEqual({
      count: 1,
      tasks: [t.id],
      unanswered: [{ task: t.id, seq: last.seq }],
    })
    expect(JSON.stringify(report)).not.toContain('第二问')
    const asked = '一共 2 问，最后一问：“第二问？ 带换行”'
    expect(await cli(e)).toContain(`写标题（${t.id}）（${NOTE}：${asked}）`)
    const { html, text } = await page(e, `/ui/reports/${report.date}`)
    expect(html).toContain(`href="/ui/tasks/${t.id}"`)
    expect(text).toContain(NOTE)
    expect(text).toContain(asked)
  })

  test('带外部内容的那一问：先清掉控制字符，网页上折叠', async () => {
    const e = await setup()
    const t = await held(e, { owner_sign_off: false, assignee: 'reader', readonly: true }, READER)
    await t.say(question('照这个\u202e做吗？'))
    await t.say(ready)
    const asked = e.reports.taskQuestions(await e.reports.today())[t.id]
    expect(asked).toMatchObject({ count: 1, external: true })
    expect(asked?.text).not.toContain('\u202e')
    const daily = (await page(e, `/ui/reports/${(await e.reports.today()).date}`)).html
    const folded = /<div data-external="true"><details[\s\S]*?<\/details><\/div>/.exec(daily)?.[0]
    expect(folded).toContain('照这个做吗？')
    expect(daily.replace(folded ?? '', '')).not.toContain('照这个做吗？')
    const { html } = await page(e, `/ui/tasks/${t.id}`)
    const section = html.split('data-section="resumed"')[1]?.split('</section>')[0]
    expect(section).toContain('<div data-external="true"><details')
  })

  test('标题和那一问显示前再遮一遍：藏着零宽字符的、提问之后才登记的、正好在截断处的都不露', async () => {
    const e = await setup()
    const late = ['late', 'vexu', 'grib', 'nolt'].join('-')
    const split = `${REGISTERED.slice(0, 6)}\u200b${REGISTERED.slice(6)}`
    const reader = { owner_sign_off: false, assignee: 'reader', readonly: true }
    const asks: [Body, number, string][] = [
      [reader, READER, `用 ${split} 吗？`],
      [{ ...PLAIN, goal: `标题带 ${late}` }, BOT, `用 ${late} 吗？`],
      // 截断处正好落在值的中间。
      [PLAIN, BOT, `${'长'.repeat(QUESTION_MAX - 8)}${late}`],
    ]
    for (const [over, n, text] of asks) {
      const t = await held(e, over, n)
      await t.say(question(text))
      await t.say(ready)
    }
    e.redactor.add('test/late', late)
    const { date } = await e.reports.today()
    const today = [
      JSON.stringify((await e.call('GET', '/v1/reports/daily?today=true')).body),
      await cli(e),
      (await page(e, `/ui/reports/${date}`)).html,
    ]
    // 第二天出日报之后，看已存的那一份。
    e.clock.advance(24 * 3_600_000)
    expect(await e.reports.fire(e.clock.peek())).toBe(true)
    const stored = e.reports.latest()?.date
    const saved = await e.call('GET', `/v1/reports/daily?date=${stored}`)
    expect(saved.body.data.report.tasks.auto_accepted.count).toBe(3)
    const shown = await reportShowOp.human?.(saved.body.data)
    const all = [
      ...today,
      JSON.stringify(saved.body),
      shown ?? '',
      (await page(e, `/ui/reports/${stored}`)).html,
    ]
    for (const out of all) {
      expect(out).toContain('吗？')
      for (const leaked of [REGISTERED, split, late, late.slice(0, 6)])
        expect(out).not.toContain(leaked)
    }
  })

  test('答过才交的、只报过卡住的：和原来的写法相同', async () => {
    const e = await setup()
    const t = await held(e, { ...PLAIN, goal: '写标题' })
    await t.say(question())
    await answer(e, t.id)
    await t.say(blocked)
    await t.say(ready)
    expect((await e.reports.today()).tasks.auto_accepted).toEqual({ count: 1, tasks: [t.id] })
    const text = await cli(e)
    expect(text).toContain(`自动完成 1 张：写标题（${t.id}）。没有经过你确认。`)
    expect(text).not.toContain(NOTE)
  })
})
