import { afterEach, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type LedgerEvent, openDatabase, raindownPaths, writeKnowledge } from '@raindown/core'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { BOOK, bookText, noteText, TERMS } from './playbook-fixtures.ts'

/** 读取记录在并发、写失败时的样子，和账本自己拦住的写法（add-playbook-pages P5、P8）。 */

const BOT = 2
const BOT2 = 3
const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

type Hook = (id: string) => Promise<void>
async function start() {
  const hook: { run: Hook | null } = { run: null }
  const e = await deliveryEnv({
    roles: true,
    afterPrincipalRead: async (id) => {
      await hook.run?.(id)
    },
  })
  envs.push(e)
  const save = async (id: string, content: string) =>
    e.must(await writeKnowledge(e.home, { id, content }, { actor: 'user' }))
  await save(TERMS, noteText('活跃：七天内登录过', { workspace: WS }))
  await save(BOOK, bookText({ workspace: WS }))
  const open = async (over = {}) =>
    (await e.create({ playbook: 'weekly-report', owner_sign_off: false, ...over })).id
  const claim = async (n: number, id: string): Promise<string> => {
    const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
    if (!r.body.ok) throw new Error(r.text)
    return r.body.data.claim.claim_id
  }
  const read = (n: number, id: string, task: string) =>
    e.roleCall(n, 'POST', '/v1/kb/get', { id, task })
  const send = (n: number, id: string, claim_id: string) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, {
      claim_id,
      status: 'ready',
      summary: '写好了',
      fields: { report: '上线了两项' },
      idempotency_key: `k-${claim_id}`,
    })
  const reads = (id: string) =>
    e.events(id).flatMap((ev) => (ev.type === 'task.page_read' ? [ev.payload] : []))
  return { e, hook, open, claim, read, send, reads }
}

// 一次读取认两次身份：进来时，和取好内容、返回之前；两次都可能正好换了领取。
test.each([1, 2])(
  '第 %i 次认身份时换了领取：内容照常返回，不记在新领取上；新会话没读就交被退回',
  async (when) => {
    const b = await start()
    const task = await b.open()
    const first = await b.claim(BOT2, task)
    let next = ''
    let seen = 0
    b.hook.run = async (id) => {
      if (id !== 'bot2' || ++seen !== when) return
      b.hook.run = null
      const freed = await b.e.post(`/v1/tasks/${task}/handoff`, {
        mode: 'release',
        seen_claim_id: first,
        stop_confirmed: true,
      })
      expect(freed.body.ok).toBe(true)
      next = await b.claim(BOT2, task)
    }
    const got = await b.read(BOT2, TERMS, task)
    expect([got.status, got.body.data?.version]).toEqual([200, 1])
    expect([next !== '', next !== first]).toEqual([true, true])
    expect(b.reads(task)).toEqual([])
    const refused = await b.send(BOT2, task, next)
    expect(refused.body.error.code).toBe('submission_rejected')
    expect(refused.body.error.message).toContain(TERMS)
    // 新会话自己读的照记。
    await b.read(BOT2, TERMS, task)
    expect(b.reads(task).map((r) => r.claim_id)).toEqual([next])
  },
)

test('读到一半权限没了：不给内容，也不记', async () => {
  const b = await start()
  const task = await b.open()
  await b.claim(BOT2, task)
  let seen = 0
  const real = b.e.store.roleTaskLookup
  b.hook.run = async (id) => {
    if (id === 'bot2' && ++seen === 2) b.e.store.roleTaskLookup = () => null
  }
  const got = await b.read(BOT2, TERMS, task)
  b.e.store.roleTaskLookup = real
  expect([got.status, got.body.error?.code]).toEqual([404, 'not_found'])
  expect(b.reads(task)).toEqual([])
})

test('没能记下：返回可重试的错误、不给内容；原样再读就记下', async () => {
  const b = await start()
  const task = await b.open()
  const claim_id = await b.claim(BOT2, task)
  const real = b.e.store.append
  b.e.store.append = () => ({
    ok: false,
    error: { kind: 'failure', code: 'ledger_io', message: '写不进' },
  })
  const got = await b.read(BOT2, TERMS, task)
  b.e.store.append = real
  expect([got.status, got.body.error]).toEqual([
    503,
    expect.objectContaining({ code: 'hub_busy', retryable: true }),
  ])
  expect(got.text).not.toContain('七天内')
  expect(b.reads(task)).toEqual([])
  expect((await b.read(BOT2, TERMS, task)).status).toBe(200)
  expect(b.reads(task).map((r) => [r.claim_id, r.id])).toEqual([[claim_id, TERMS]])
})

const find = <T extends LedgerEvent['type']>(events: readonly LedgerEvent[], type: T) => {
  const e = events.find((x) => x.type === type)
  if (e === undefined) throw new Error(`没有 ${type}`)
  return e as Extract<LedgerEvent, { type: T }>
}

test('账本拦住：缺读取记录的提交，伪造、对不上、重复的读取记录', async () => {
  const b = await start()
  const { store } = b.e
  const done = await b.open()
  const doneClaim = await b.claim(BOT2, done)
  for (const id of [BOOK, TERMS]) await b.read(BOT2, id, done)
  expect((await b.send(BOT2, done, doneClaim)).body.data?.submission.status).toBe('done')
  const sent = find(b.e.events(done), 'task.submitted')

  const task = await b.open()
  const claim_id = await b.claim(BOT2, task)
  const submit = () =>
    store.append(
      {
        ...{ type: 'task.submitted', task_id: task, workspace: WS },
        payload: {
          ...sent.payload,
          claim_id,
          submission_id: `s-${'1'.repeat(16)}`,
          submit_key: `d:${'2'.repeat(64)}`,
        },
      },
      { actor: 'role:bot2' },
    )
  const [book, terms] = b.reads(done)
  if (book === undefined || terms === undefined) throw new Error('没记下')
  const record = (over: object, actor = 'hub', from = terms) =>
    store.append(
      {
        ...{ type: 'task.page_read', task_id: task, workspace: WS },
        payload: { ...from, claim_id, ...over },
      },
      { actor },
    )
  const size = () => b.e.events(task).length
  const before = size()
  const wrong = [
    record({ claim_id: doneClaim }),
    record({ version: 2 }),
    record({ content: book.content }),
    record({ id: 'internal/other' }),
    record({}, 'role:bot2'),
    record({}, 'user'),
    submit(),
  ]
  expect(wrong.map((r) => r.ok)).toEqual(wrong.map(() => false))
  expect(size()).toBe(before)

  expect(record({}).ok).toBe(true)
  expect(record({}).ok).toBe(false)
  // 还差做法页：照样写不进；补上就写得进，说明拦的正是读取记录。
  expect(submit().ok).toBe(false)
  expect(record({}, 'hub', book).ok).toBe(true)
  expect(submit()).toMatchObject({ ok: true })
  // 本人领的没有读取记录这回事。
  const mine = await b.open()
  const own = await b.e.claim(mine)
  const forged = store.append(
    {
      ...{ type: 'task.page_read', task_id: mine, workspace: WS },
      payload: { ...terms, claim_id: own },
    },
    { actor: 'hub' },
  )
  expect(forged.ok).toBe(false)
})

test('还没人核对的新写法一律写不进：规范复核的来源、中枢写的退回', async () => {
  const b = await start()
  const { store } = b.e
  const task = await b.open({ owner_sign_off: true })
  const claim_id = await b.claim(BOT, task)
  for (const id of [BOOK, TERMS]) await b.read(BOT, id, task)
  const { submission_id } = (await b.send(BOT, task, claim_id)).body.data.submission
  const { payload } = find(b.e.events(task), 'task.created')
  const all = () => [b.e.events(task).length, store.listTasks().length]
  const seq = all()
  const review = store.append(
    {
      type: 'task.created',
      task_id: 't-20261229-000000-abcdef',
      workspace: WS,
      payload: { ...payload, basis: { kind: 'norm_review', task, submission_id } },
    },
    { actor: 'hub' },
  )
  const returned = store.append(
    {
      type: 'task.returned',
      task_id: task,
      workspace: WS,
      payload: { submission_id, reason: '规范没做到' },
    },
    { actor: 'hub' },
  )
  expect([review.ok, returned.ok]).toEqual([false, false])
  expect(all()).toEqual(seq)
})

test('从账本重建：技能版本是文字、为空、是数字的任务和读取记录都与重建前相同', async () => {
  const b = await start()
  const { store } = b.e
  const task = await b.open()
  const claim_id = await b.claim(BOT2, task)
  for (const id of [BOOK, TERMS]) await b.read(BOT2, id, task)
  await b.send(BOT2, task, claim_id)
  const { payload } = find(b.e.events(task), 'task.created')
  const ids = [task]
  for (const [i, version] of ['3', null, 4].entries()) {
    const id = `t-20261229-00000${i}-abcdef`
    const { playbook: _, ...contract } = payload.contract as { playbook?: string }
    const made = store.append(
      {
        type: 'task.created',
        task_id: id,
        workspace: WS,
        payload: {
          ...payload,
          contract: { ...contract, skills: ['hello'], idempotency_key: `old-${i}` },
          knowledge: {
            state: 'ok',
            commit: 'a'.repeat(40),
            norms: [],
            norms_omitted: 0,
            skills: [
              {
                id: 'skills/hello',
                tree: 'b'.repeat(40),
                version,
                description: '打招呼',
                workspace: WS,
              },
            ],
          },
        },
      } as unknown as Parameters<typeof store.append>[0],
      { actor: 'user' },
    )
    expect(made.ok ? null : made.error).toBeNull()
    ids.push(id)
  }
  // 升级前的事件里技能没有所属项目：现在写不进，直接改账本文件造出来。
  const db = await openDatabase(b.e.ledgerPath)
  db.exec('DROP TRIGGER events_no_update')
  db.exec(
    "UPDATE events SET payload_json = json_remove(payload_json, '$.knowledge.skills[0].workspace') WHERE type = 'task.created'",
  )
  db.close()
  const all = () => ids.map((id) => [store.getTask(id), store.taskEvents(id)])
  const before = JSON.stringify(all())
  b.e.must(store.rebuild())
  expect(JSON.stringify(all())).toBe(before)
})

test('到了截止时刻，账本不再收读取记录；还没到的、等它来取暂停着的照收', async () => {
  const b = await start()
  const { store } = b.e
  const page = async () => {
    const task = await b.open()
    const claim_id = await b.claim(BOT2, task)
    const { knowledge } = find(b.e.events(task), 'task.created').payload
    if (knowledge?.state !== 'ok' || knowledge.playbook === undefined) throw new Error('没有做法')
    const { id, version, content } = knowledge.playbook
    const due = Date.parse(store.activeClaim(task)?.due_at as string)
    const record = (at: number) =>
      store.append(
        {
          type: 'task.page_read',
          task_id: task,
          workspace: WS,
          payload: { claim_id, id, version, content },
        },
        { actor: 'hub', at },
      ).ok
    return { task, claim_id, due, record }
  }
  const late = await page()
  expect([late.record(late.due), late.record(late.due + 1000)]).toEqual([false, false])
  expect(late.record(late.due - 1)).toBe(true)

  const waiting = await page()
  const asked = await b.e.roleCall(BOT2, 'POST', `/v1/tasks/${waiting.task}/report`, {
    claim_id: waiting.claim_id,
    status: 'question',
    summary: '问一句',
    question: '用哪个标题？',
    options: [
      { label: '甲', description: '短的' },
      { label: '乙', description: '长的' },
    ],
    recommended: '甲',
  })
  expect(asked.body.ok).toBe(true)
  expect(store.activeClaim(waiting.task)?.paused_at).not.toBeNull()
  expect(waiting.record(waiting.due + 1000)).toBe(true)
})

test('没记所属项目的旧技能：只看它现在属于哪个项目；页面删了就读不到、领不到', async () => {
  const b = await start()
  const save = async (id: string, content: string | null) =>
    b.e.must(await writeKnowledge(b.e.home, { id, content }, { actor: 'user' }))
  const skill = (workspace: string, text: string) =>
    `---\nname: hello\ndescription: 打招呼\nmetadata:\n  workspace: ${workspace}\n---\n${text}\n`
  await save('skills/hello', skill(WS, '第一版'))
  const make = () => b.open({ playbook: undefined, skills: ['hello'] })
  const [task, other] = [await make(), await make()]
  const db = await openDatabase(b.e.ledgerPath)
  db.exec('DROP TRIGGER events_no_update')
  db.exec(
    "UPDATE events SET payload_json = json_remove(payload_json, '$.knowledge.skills[0].workspace') WHERE type = 'task.created'",
  )
  db.close()
  await save('skills/hello', skill(WS, '第二版'))
  await b.claim(BOT2, task)
  const got = await b.read(BOT2, 'skills/hello', task)
  expect([got.status, got.body.data?.body]).toEqual([200, '第一版\n'])

  const blocked = async () => {
    const claim = await b.e.roleCall(BOT2, 'POST', `/v1/tasks/${other}/claim`, {})
    return [(await b.read(BOT2, 'skills/hello', task)).status, claim.body.error?.code]
  }
  writeFileSync(
    join(raindownPaths(b.e.home).brain, 'skills/hello/SKILL.md'),
    skill('ws/website-saas', '挪走了'),
  )
  expect(await blocked()).toEqual([404, 'pages_unreadable'])
  rmSync(join(raindownPaths(b.e.home).brain, 'skills/hello'), { recursive: true })
  expect(await blocked()).toEqual([404, 'pages_unreadable'])
})

test('先认领取归属、重发和权限，才去查固定的页还在不在', async () => {
  const b = await start()
  const task = await b.open({ owner_sign_off: true })
  const claim_id = await b.claim(BOT2, task)
  for (const id of [BOOK, TERMS]) await b.read(BOT2, id, task)
  // 查过历史要再认一次身份，从认了几次看得出查没查。
  let seen = 0
  b.hook.run = async () => {
    seen += 1
  }
  const count = async (n: number, claim: string) => {
    seen = 0
    const r = await b.send(n, task, claim)
    return [r.status, seen]
  }
  const [, fresh] = await count(BOT2, claim_id)
  expect(b.e.types(task)).toContain('task.submitted')
  const [again, resent] = await count(BOT2, claim_id)
  const [, stranger] = await count(BOT, claim_id)
  expect(again).toBe(200)
  expect([resent, stranger]).toEqual([(fresh as number) - 1, (fresh as number) - 1])
})
