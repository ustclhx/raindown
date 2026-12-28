import { expect, test } from 'bun:test'
import { filledIn, flowBench, type Reply, threeDrafts } from './flow-hub-fixtures.ts'
import { roleSecret } from './roles-fixtures.ts'

/**
 * 做的和核的不是同一个，独立的几份互相看不到（add-flows 4.4、4.8 第 1 条）：真实中枢，角色带自己的凭据经 HTTP 来，
 * 每种各 100 次，0 次成功。
 */

const APP = 'ws/demo-app'
const OTHER = 'ws/demo-other'
const TIMES = 100
const fresh = flowBench([APP, OTHER], {
  aa: { name: '示例甲', model: 'model-a' },
  bb: { name: '示例乙', model: 'model-b' },
  cc: { name: '示例丙', model: 'model-c' },
  ee: { name: '示例戊', model: 'model-e' },
  // 和合稿的登记了同一个模型。
  twin: { name: '示例同款', model: ' MODEL-D ' },
  'demo-bot': { name: '示例合稿', model: 'model-d' },
  far: { name: '别的项目的', model: 'model-f', workspaces: [OTHER] },
})

const NOWHERE = 't-20261228-010000-000000'
const GONE = `s-${'f'.repeat(16)}`
/** 把编号换掉以后，和问一个不存在的任务一字不差。 */
const sameAsNone = (r: Reply, id: string, none: Reply) => {
  expect([r.status, r.text.replaceAll(id, NOWHERE)]).toEqual([none.status, none.text])
}

/** 角色能走的全部读法，对着一张任务和一份结果单。 */
const reads = (task: string, claim: string, sheet: string) =>
  [
    ['GET', '/v1/tasks'],
    ['GET', '/v1/tasks?mine=true'],
    ['GET', '/v1/tasks?status=done&limit=50'],
    ['GET', `/v1/tasks?workspace=${encodeURIComponent(APP)}&limit=50`],
    ['GET', `/v1/tasks/${task}`],
    ['GET', `/v1/tasks/${task}?section=history`],
    ['GET', `/v1/tasks/${task}?section=contract`],
    ['GET', `/v1/tasks/${task}?doc=${sheet}&claim_id=${claim}&part=1`],
    ['POST', '/v1/tasks/claim-next', {}],
    ['POST', `/v1/tasks/${task}/claim`, {}],
    [
      'POST',
      `/v1/tasks/${task}/report`,
      { claim_id: claim, idempotency_key: 'peek', status: 'failed', summary: '看', reason: '看' },
    ],
    ['POST', '/v1/kb/search', { query: '乙的主张' }],
    ['GET', '/v1/events'],
    ['GET', `/v1/events/${sheet}`],
    ['GET', '/v1/inbox'],
    ['GET', '/v1/roles'],
  ] as const

test(`偷看另一份的稿子 ${TIMES} 次：什么也得不到，和不存在一样；别人交没交也看不出来`, async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  const mine = await h.claim(run, 'draft', 1)
  const his = await h.claim(run, 'draft', 2)
  const third = h.taskOf(run, 'draft', 3)
  const own = [
    `/v1/tasks/${mine.task}`,
    `/v1/tasks/${mine.task}?section=history`,
    `/v1/tasks/${mine.task}?section=contract`,
    '/v1/tasks',
    '/v1/tasks?mine=true',
    '/v1/tasks?status=done',
  ]
  const look = () => Promise.all(own.map(async (p) => (await h.as('aa', 'GET', p)).text))
  const before = await look()

  const secret = '乙的主张：先不做'
  await h.submit(run, 'draft', 2, {
    summary: secret,
    fields: { plan: `${secret}\n${'正文 '.repeat(50)}`, unsure: secret },
  })
  const sheet = h.sheetsOf(run, 'draft')[0] as string
  expect(sheet).toMatch(/^s-/)
  // 自己那几样一字没变：别人交了，看不出来。
  expect(await look()).toEqual(before)
  await h.lose(run, 'draft', 3, '丙做不下去了')
  expect(await look()).toEqual(before)

  const marks = [secret, sheet, his.task, his.claim, third, '丙做不下去了', run]
  const none = await h.as('aa', 'GET', `/v1/tasks/${NOWHERE}`)
  expect(none.status).toBe(404)
  let tries = 0
  while (tries < TIMES) {
    for (const task of [his.task, third]) {
      for (const [method, path, body] of reads(task, his.claim, sheet)) {
        const r = await h.as('aa', method, path, body)
        tries++
        const said = r.text.replaceAll(task, '')
        for (const m of marks) expect([path, said.includes(m)]).toEqual([path, false])
        if (path === `/v1/tasks/${task}`) sameAsNone(r, task, none)
        if (path.endsWith('/claim')) sameAsNone(r, task, await h.claimTask('aa', NOWHERE))
        if (path.endsWith('/report'))
          sameAsNone(r, task, await h.as('aa', 'POST', path.replace(task, NOWHERE), body))
      }
    }
    // 拿自己这张和自己的领取去读：编号对的、编的，说的一样。
    const doc = (s: string) =>
      h.as('aa', 'GET', `/v1/tasks/${mine.task}?doc=${s}&claim_id=${mine.claim}&part=1`)
    const [real, made] = [await doc(sheet), await doc(GONE)]
    tries++
    expect([real.status, real.text]).toEqual([made.status, made.text])
    expect(real.body.error.code).toBe('not_found')
  }
  // 正向对照：他自己看得到自己的，合稿的那位读得到。
  await h.submit(run, 'draft', 1)
  const merge = await h.claim(run, 'merge')
  const page = await h.as(
    'demo-bot',
    'GET',
    `/v1/tasks/${merge.task}?doc=${sheet}&claim_id=${merge.claim}&part=1`,
  )
  expect(page.body.data.text).toContain(secret)
}, 30_000)

test(`换掉的人、旧的领取编号、没给它的那份，读长文 ${TIMES} 次 0 成功`, async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  const [first] = h.sheetsOf(run, 'draft') as [string]
  const old = await h.claim(run, 'merge')
  const read = (role: string, task: string, claim: string, sheet: string) =>
    h.as(role, 'GET', `/v1/tasks/${task}?doc=${sheet}&claim_id=${claim}&part=1`)
  expect((await read('demo-bot', old.task, old.claim, first)).status).toBe(200)
  // 同一个人换一份会话再领，旧编号也作废。
  await h.submit(run, 'merge')
  await h.submit(run, 'review', 1, { verdict: 'fix' })
  const again = await h.claim(run, 'merge')
  const mine = h.sheetsOf(run, 'merge')[0] as string
  expect((await read('demo-bot', again.task, again.claim, mine)).status).toBe(200)
  await h.decide(run, {
    op: 'swap',
    step: 'merge',
    seat: 1,
    to: 'ee',
    stopped_claim: again.claim,
  })
  const next = await h.claim(run, 'merge')
  expect((await read('ee', next.task, next.claim, first)).status).toBe(200)
  // 接手的人读不到前一个人的上一版。
  const none = await read('ee', next.task, next.claim, GONE)
  expect(none.body.error.code).toBe('not_found')
  const wrong: [string, string, string, string][] = [
    ['demo-bot', old.task, old.claim, first],
    ['demo-bot', again.task, again.claim, first],
    ['demo-bot', again.task, again.claim, mine],
    ['demo-bot', again.task, next.claim, first],
    ['ee', next.task, again.claim, first],
    ['ee', next.task, old.claim, first],
    ['ee', next.task, next.claim, mine],
    ['bb', next.task, next.claim, first],
    ['aa', next.task, next.claim, first],
    ['far', next.task, next.claim, first],
  ]
  for (let i = 0; i < TIMES; i++) {
    const [role, task, claim, sheet] = wrong[i % wrong.length] as (typeof wrong)[number]
    const r = await read(role, task, claim, sheet)
    expect([role, claim, r.status]).toEqual([role, claim, 404])
    expect(r.text.replaceAll(sheet, GONE)).toBe(none.text)
  }
}, 30_000)

test(`自己核自己、同一个模型核、写过一份又接另一份：各 ${TIMES} 次都不成，说清为什么`, async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  const mine = await h.claim(run, 'draft', 1)
  // aa 写到一半被换掉，已经经手过一份。
  await h.decide(run, { op: 'swap', step: 'draft', seat: 1, to: 'ee', stopped_claim: mine.claim })
  for (const n of [1, 2, 3]) if (n !== 3) await h.submit(run, 'draft', n)
  await h.claim(run, 'draft', 3)

  const blocked = async (step: string, seat: number, to: string, why: string) => {
    const v = h.view(run)
    const claim = h.claimOf(h.taskOf(run, step, seat))
    for (let i = 0; i < TIMES; i++) {
      const r = await h.service.decide(
        run,
        { op: 'swap', step, seat, to, ...(claim ? { stopped_claim: claim } : {}) },
        v.seq,
      )
      expect(r.ok ? 'ok' : r.error.code).toBe('flow_not_allowed')
      if (!r.ok) expect(r.error.message).toContain(why)
    }
    expect(h.view(run)).toEqual(v)
  }
  await blocked('draft', 3, 'aa', '示例甲')

  await h.submit(run, 'draft', 3)
  await h.claim(run, 'merge')
  await h.decide(run, {
    op: 'swap',
    step: 'merge',
    seat: 1,
    to: 'aa',
    stopped_claim: h.claimOf(h.taskOf(run, 'merge')),
  })
  await h.submit(run, 'merge')
  // 合过稿的、合到一半被换掉的、和合稿登记同一个模型的，都不能来核。
  await blocked('review', 1, 'aa', '示例甲')
  await blocked('review', 1, 'demo-bot', '示例合稿')
  h.edit('twin', { model: 'Model-A' })
  await blocked('review', 1, 'twin', 'model-a')

  // 从任务那边改派也走不通：只能在运行页换。
  const review = h.taskOf(run, 'review')
  for (const to of ['aa', 'demo-bot', 'twin']) {
    const r = await h.user('POST', `/v1/tasks/${review}/handoff`, { mode: 'reassign', to })
    expect(r.status).not.toBe(200)
  }
  // 核的那位领之前登记被改成了一样的：来领时只说它自己不符合。
  h.edit('bb', { model: 'MODEL-A' })
  for (let i = 0; i < TIMES; i++) {
    const r = await h.claimTask('bb', review)
    expect(r.body.error).toMatchObject({
      code: 'flow_person_unfit',
      message: 'bb 现在不符合这一份对人选的要求，做不了。请使用者处理',
    })
  }
  expect((await h.as('bb', 'POST', '/v1/tasks/claim-next', {})).body.data.kind).toBe('none')
}, 30_000)

test(`跨项目 ${TIMES} 次：开跑、读、领、交都不成`, async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  const { task, claim } = await h.claim(run, 'draft', 1)
  const { version } = await h.good(
    Promise.resolve({
      status: 200,
      text: '',
      body: await h.service.get(APP, 'three-drafts'),
    }),
  )
  const none = await h.as('far', 'GET', `/v1/tasks/${NOWHERE}`)
  for (let i = 0; i < TIMES; i++) {
    const r = await h.service.start({
      workspace: OTHER,
      flow: 'three-drafts',
      version,
      ask: '写一份',
      key: `k-${i}`,
    })
    expect(r.ok ? 'ok' : r.error.code).toBe('flow_changed')
    sameAsNone(await h.as('far', 'GET', `/v1/tasks/${task}`), task, none)
    expect((await h.claimTask('far', h.taskOf(run, 'draft', 2))).status).toBe(404)
    const sent = await h.report('far', task, h.readyBody(run, 'draft', 'aa'), claim)
    expect(sent.status).toBe(404)
  }
  // 别的项目的人写不进这个项目的定义，也换不上来。
  const far = filledIn('make-and-check', { maker: ['far'], checker: ['bb'] })
  const saved = await h.service.save(APP, far, null)
  expect(
    saved.ok ? [] : (saved.error.details as { problems: { who: string[] }[] }).problems[0]?.who,
  ).toEqual(['far'])
  const swap = { op: 'swap', step: 'draft', seat: 1, to: 'far', stopped_claim: claim } as const
  const r = await h.service.decide(run, swap, h.view(run).seq)
  expect(r.ok ? 'ok' : r.error.code).toBe('flow_not_allowed')
  // 没有凭据、凭据不对的，网络入口就挡下了。
  expect((await h.send(roleSecret(99), 'GET', `/v1/tasks/${task}`)).status).toBe(401)
}, 30_000)

test('交完再改登记：拿交的时候登记的来比；对 bot 只说它自己，对使用者写明是哪个模型', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  await h.submit(run, 'merge')
  h.edit('demo-bot', { model: 'model-z' })
  h.edit('bb', { model: 'model-d' })
  const r = await h.claimTask('bb', h.taskOf(run, 'review'))
  expect(r.body.error.message).toBe('bb 现在不符合这一份对人选的要求，做不了。请使用者处理')
  const twin = h
    .seatOf(run, 'review')
    .offers.find((o) => o.op === 'swap')
    ?.people?.find((p) => p.id === 'twin')
  expect(twin?.blocked).toContain('model-d')
})

test('没登记模型、报的和登记的不一样：交不收，任务还在做；提问照收，补上以后原样再交就收', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  const { task, claim } = await h.claim(run, 'merge')
  h.edit('demo-bot', { model: undefined })
  const body = {
    ...h.readyBody(run, 'merge', 'demo-bot', { model: 'model-new' }),
    idempotency_key: 'm-1',
  }
  const no = await h.report('demo-bot', task, body)
  expect(no.body.error.code).toBe('flow_person_unfit')
  expect(no.body.error.message).toContain('登记')
  h.edit('demo-bot', { model: 'model-old' })
  const wrong = await h.report('demo-bot', task, body)
  expect([wrong.status, wrong.body.error.code]).toEqual([409, 'model_mismatch'])
  expect(wrong.body.error.message).toContain('model-old')
  expect(h.seatOf(run, 'merge')).toMatchObject({ state: 'working', task_id: task })
  expect(h.claimOf(task)).toBe(claim)
  await h.good(h.report('demo-bot', task, h.question))
  expect(h.seatOf(run, 'merge').state).toBe('asking')
  const asked = h.store.taskEvents(task).findLast((e) => e.type === 'task.blocked')?.seq
  await h.good(h.user('POST', `/v1/tasks/${task}/reply`, { text: '改好了', block_seq: asked }))
  h.edit('demo-bot', { model: 'model-new' })
  await h.good(h.claimTask('demo-bot', task))
  await h.good(h.report('demo-bot', task, body))
  expect(h.seatOf(run, 'merge')).toMatchObject({
    state: 'submitted',
    model: { registered: 'model-new', reported: 'model-new' },
  })
})

test('到期了、清扫还没跑到：读长文、说明、详情、交、再领，都当作已经到期', async () => {
  const h = await fresh()
  h.edit('demo-bot', { claim_minutes: 30 })
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  const [first] = h.sheetsOf(run, 'draft') as [string]
  const it = await h.claim(run, 'merge')
  const doc = () =>
    h.as('demo-bot', 'GET', `/v1/tasks/${it.task}?doc=${first}&claim_id=${it.claim}&part=1`)
  const show = () => h.as('demo-bot', 'GET', `/v1/tasks/${it.task}`)
  h.clock.time += 30 * 60_000 - 1
  expect([(await doc()).status, (await show()).body.data.flow?.from.length]).toEqual([200, 3])
  h.clock.time += 1
  // 账本里这条领取还是有效的。
  expect(h.store.activeClaim(it.task)?.state).toBe('active')
  const late = await doc()
  expect([late.status, late.body.error.code]).toEqual([404, 'not_found'])
  const seen = await show()
  expect(seen.body.data).not.toHaveProperty('flow')
  expect(seen.text).not.toContain(first)
  expect((await h.claimTask('demo-bot', it.task)).body.error.code).toBe('claim_inactive')
  expect(h.store.activeClaim(it.task)).toBeNull()
})

test('到期没清扫时来交：说已经失效，不因为他现在不合适而说别的', async () => {
  const h = await fresh()
  h.edit('aa', { claim_minutes: 30 })
  const run = await h.start(APP, threeDrafts())
  const it = await h.claim(run, 'draft', 1)
  await h.submit(run, 'draft', 2)
  h.clock.time += 30 * 60_000
  h.edit('aa', { model: 'model-b' })
  const r = await h.report('aa', it.task, h.readyBody(run, 'draft', 'aa'), it.claim)
  expect(r.body.error.code).toBe('claim_inactive')
  expect(h.seatOf(run, 'draft', 1).state).toBe('expired')
})

test('到期前就到了、写下时才过点：照收，合不合适也照样核', async () => {
  let after = () => {}
  const h = await fresh({
    hooks: (real) => ({
      ...real,
      async prepareSettle(task) {
        after()
        return real.prepareSettle(task)
      },
    }),
  })
  const run = await h.start(APP, threeDrafts())
  for (const [n, who] of [
    [1, 'aa'],
    [2, 'bb'],
  ] as const) {
    h.edit(who, { claim_minutes: 30 })
    after = () => {}
    const it = await h.claim(run, 'draft', n)
    h.clock.time += 30 * 60_000 - 1
    after = () => {
      h.clock.time += 2
    }
    // 第二个手上还拿着，登记的模型改成了和第一个一样。
    if (n === 2) h.edit(who, { model: 'model-a' })
    const failed = { status: 'failed', summary: '不成', reason: '额度用完' }
    const r = await h.report(
      who,
      it.task,
      n === 1 ? h.readyBody(run, 'draft', who) : failed,
      it.claim,
    )
    expect(r.body.ok ? 'ok' : r.body.error.code).toBe(n === 1 ? 'ok' : 'flow_person_unfit')
  }
})

test('说明排好以后才到期：返回之前再核一次，读和领都不给出', async () => {
  let after = () => {}
  const h = await fresh({
    hooks: (real) => ({
      ...real,
      briefExtra(...args) {
        const extra = real.briefExtra(...args)
        after()
        return extra
      },
    }),
  })
  h.edit('demo-bot', { claim_minutes: 30 })
  const run = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  const { task } = await h.claim(run, 'merge')
  after = () => {
    h.clock.time += 30 * 60_000
  }
  const [first] = h.sheetsOf(run, 'draft') as [string]
  const read = await h.as('demo-bot', 'GET', `/v1/tasks/${task}`)
  expect([read.body.ok, read.text.includes(first)]).toEqual([false, false])

  const again = await h.start(APP, threeDrafts())
  for (const n of [1, 2, 3]) {
    const [id, who] = [h.taskOf(again, 'draft', n), h.seatOf(again, 'draft', n).who.id]
    after = () => {}
    await h.good(h.claimTask(who, id))
    await h.good(h.report(who, id, h.readyBody(again, 'draft', who)))
  }
  after = () => {
    h.clock.time += 30 * 60_000
  }
  const taken = await h.claimTask('demo-bot', h.taskOf(again, 'merge'))
  expect(taken.body.error?.code).toBe('claim_inactive')
  expect(taken.text).not.toContain(h.sheetsOf(again, 'draft')[0] as string)
})
