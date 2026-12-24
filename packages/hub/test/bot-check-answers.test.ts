import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBotArchive, raindownPaths } from '@raindown/core'
import {
  answersConfig,
  askData,
  fakePlatform,
  givesRecords,
  OWNER,
  record,
} from '../../core/test/bot-progress-helpers.ts'
import { createAnswersCheck } from '../src/bot-archive/answers.ts'
import { createBotArchiveService } from '../src/bot-archive/service.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'

/**
 * 试读本人在平台上的答复、确认启用（add-platform-signoff D4、D7）：真的登记文件、账本和假的平台程序。
 * 角色 `bot`（凭据 2）交单，登记 `demo-bot` 对应它。
 */

setDefaultTimeout(30_000)
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

/** 能读外部内容的角色：它领过的任务就含外部内容。 */
const READER = {
  file: { name: '外读', kind: 'automated' as const, workspaces: [WS], reads_external: true },
  creds: [6],
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'raindown-check-answers-'))
  const e = await deliveryEnv({ roles: true, extraRoles: { reader: READER } })
  cleanups.push(e.cleanup, () => rmSync(root, { recursive: true, force: true }))
  const p = fakePlatform(root)
  // 登记时会试读一次进度。
  for (const name of ['open', 'recent']) p.gives(name, { result: { items: [], nextCursor: null } })
  const bots = createBotArchiveService({
    archive: createBotArchive({ home: e.home }),
    logger: { info() {}, warn() {} },
  })
  const add = async (id = 'demo-bot', roles = ['bot'], answers = true) =>
    must(
      await bots.add({
        id,
        name: '示例 bot',
        exclude: [],
        append_only: [],
        lists: [],
        roles,
        progress: p.config(answers ? { answers: answersConfig(p) } : {}),
      }),
    )
  const signal = new AbortController()
  const check = createAnswersCheck({
    home: e.home,
    ledger: e.store,
    delivery: e.delivery,
    track: bots.track,
    signal: signal.signal,
    now: () => e.clock(),
    logger: { info() {} },
  })
  const config = raindownPaths(e.home).config
  const file = (id = 'demo-bot') => join(config, 'bots', `${id}.yaml`)
  /** 手工改登记文件并提交。 */
  const handEdit = (change: (text: string) => string, id = 'demo-bot') => {
    writeFileSync(file(id), change(readFileSync(file(id), 'utf8')))
    const who = ['-c', 'user.name=测试', '-c', 'user.email=test@example.invalid']
    execFileSync('git', ['-C', config, ...who, 'commit', '-qam', '手工改'])
  }
  return { e, p, bots, add, check, signal, file, handEdit }
}
type World = Awaited<ReturnType<typeof setup>>

/** 角色交一版，停在等本人签收；`at(n)` 是交单之后第 n 个十分之一秒。 */
async function waiting(e: Env, over: Record<string, unknown> = {}, cred = 2) {
  const task = await e.create({ goal: '把示例页面发布出去', ...over })
  const claimed = await e.roleCall(cred, 'POST', `/v1/tasks/${task.id}/claim`, {})
  const claim_id = claimed.body.data.claim.claim_id as string
  const submit = async (summary = '做好了') => {
    const r = await e.roleCall(cred, 'POST', `/v1/tasks/${task.id}/report`, {
      claim_id,
      status: 'ready',
      summary,
      fields: { output: '见共享文档' },
    })
    if (!r.body.ok) throw new Error(r.text)
    return Date.parse(e.store.pendingSubmission(task.id)?.submitted_at as string)
  }
  const submitted = await submit()
  return { id: task.id, submit, at: (n: number) => new Date(submitted + n * 100).toISOString() }
}
const PASS = { owner: true, question: true, order: true, current: true, answer: true }
const refusal = (r: { ok: boolean; error?: { code: string; message: string } }) =>
  r.ok ? 'ok' : r.error?.code

/** 一张在等签收的任务、它的题面，和本人照题面答过"通过"的事项 i-1。 */
async function answered(w: World) {
  await w.add()
  const t = await waiting(w.e)
  const first = must(await w.check('demo-bot', { task: t.id }))
  const prompt = first.question?.prompt as string
  givesRecords(
    w.p,
    'i-1',
    [record('e-1', t.at(1), askData(prompt))],
    [record('e-2', t.at(2), { answers: 'e-1', text: '通过' }, OWNER)],
  )
  return { ...t, prompt, digest: first.digest as string, request: { task: t.id, item: 'i-1' } }
}

describe('试读', () => {
  test('只写 bot：现在的状态和摘要；没登记答复从哪读的照实说', async () => {
    const w = await setup()
    await w.add()
    await w.add('demo-two', [], false)
    const data = must(await w.check('demo-bot', {}))
    expect(data).toEqual({
      state: 'unconfirmed',
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      question: null,
      answers: [],
      problem: null,
    })
    expect(must(await w.check('demo-two', {}))).toMatchObject({
      state: 'off',
      digest: null,
      problem: expect.stringContaining('progress.answers'),
    })
    expect(refusal(await w.check('ghost', {}))).toBe('bot_not_found')
    expect(refusal(await w.check('demo-bot', { task: 't-ghost' }))).toBe('not_found')
  })

  test('给出这一版的题面，退回重交后是第 2 版；不在等签收、不是这个 bot 交的，说明为什么没有', async () => {
    const w = await setup()
    await w.add()
    await w.add('demo-two', ['bot2'])
    const t = await waiting(w.e)
    const ask = async (bot = 'demo-bot', task = t.id) =>
      must(await w.check(bot, { task })) as { question: { prompt: string } | null; problem: string }
    const one = await ask()
    expect(one.question).toEqual({
      task_id: t.id,
      submission_id: w.e.store.pendingSubmission(t.id)?.submission_id,
      prompt: `签收 Raindown 任务 ${t.id} 第 1 版结果（目标：「把示例页面发布出去」），可以通过吗？`,
      options: ['通过', '要改'],
    } as never)
    expect(await ask('demo-two')).toMatchObject({
      question: null,
      problem: expect.stringContaining('不是这个 bot'),
    })
    const submission_id = w.e.store.pendingSubmission(t.id)?.submission_id
    const back = await w.e.post(`/v1/tasks/${t.id}/return`, { submission_id, reason: '再改改' })
    expect(back.status).toBe(200)
    expect(await ask()).toMatchObject({
      question: null,
      problem: expect.stringContaining('没有在等你签收'),
    })
    await t.submit('按意见改好了')
    expect((await ask()).question?.prompt).toContain('第 2 版')
    await w.add('demo-reader', ['reader'])
    const outside = await waiting(w.e, { readonly: true }, 6)
    expect(await ask('demo-reader', outside.id)).toMatchObject({
      question: null,
      problem: expect.stringContaining('外部内容'),
    })
    // 本人自己交的，没有 bot 可问。
    const mine = await w.e.verifying()
    expect((await ask('demo-bot', mine.task.id)).question).toBeNull()
  })

  test('目标第一行有登记过的密钥：不给题面，也不把它显示出来', async () => {
    const w = await setup()
    await w.add()
    const secret = ['zulu', 'kepo', 'vint'].join('-')
    // 建任务之后才登记的：账本里的目标还是原样。
    const t = await waiting(w.e, { goal: `用 ${secret} 登录后导出` })
    w.e.redactor.add('test/late', secret)
    const data = must(await w.check('demo-bot', { task: t.id }))
    expect([data.question, data.problem]).toEqual([null, expect.stringContaining('密钥')])
    expect(JSON.stringify(data)).not.toContain(secret)
  })

  test('逐条列出过没过，读到最后一页；任务、账本和登记都不动', async () => {
    const w = await setup()
    const t = await answered(w)
    const other = { kind: 'owner', device: 'other-phone' }
    const pick = (ask: string, text = '可以') => ({ answers: ask, text })
    givesRecords(
      w.p,
      'i-1',
      [
        record('e-0', t.at(-1), pick('e-gone'), OWNER),
        record('e-1', t.at(1), askData(t.prompt)),
        record('e-2', t.at(2), askData(`${t.prompt} `.replace('可以', '能'))),
        record('e-3', t.at(2), askData(t.prompt)),
      ],
      [
        record('e-4', t.at(3), pick('e-1', '通过')),
        record('e-5', t.at(3), pick('e-1', '通过'), other),
        record('e-6', t.at(3), pick('e-2'), OWNER),
        record('e-7', t.at(3), pick('e-3'), OWNER),
        record('e-8', t.at(3), pick('e-1', ' '), OWNER),
      ],
      [
        record('e-9', t.at(4), pick('e-1', '再改改'), OWNER),
        record('e-10', t.at(5), pick('e-1'), OWNER),
      ],
    )
    const [seq, text] = [w.e.store.seq(), readFileSync(w.file(), 'utf8')]
    const data = must(await w.check('demo-bot', t.request))
    const no = (...keys: (keyof typeof PASS)[]) => ({
      ...PASS,
      ...Object.fromEntries(keys.map((k) => [k, false])),
    })
    expect(data.answers.map((a) => [a.answer, a.checks, a.decision])).toEqual([
      ['e-0', no('question', 'order'), null],
      ['e-4', no('owner'), null],
      ['e-5', no('owner'), null],
      ['e-6', no('question'), null],
      // 同一道题问了第二遍，只认第一遍的。
      ['e-7', no('question'), null],
      ['e-8', no('answer'), null],
      ['e-9', PASS, 'return'],
      ['e-10', PASS, 'accept'],
    ])
    expect([data.state, data.problem]).toEqual(['unconfirmed', null])
    expect([w.e.store.seq(), readFileSync(w.file(), 'utf8')]).toEqual([seq, text])
    expect(w.e.store.getTask(t.id)?.status).toBe('verifying')
  })

  test('没读完就一条也不给，写明原因；没有人答题也说清楚', async () => {
    const w = await setup()
    const t = await answered(w)
    const problem = async () => {
      const d = must(await w.check('demo-bot', t.request))
      expect(d.answers).toEqual([])
      return d.problem
    }
    w.p.missing('show-i-1-e-2')
    expect(await problem()).toContain('报错退出')
    // 又转回最前面。
    w.p.gives('show-i-1-e-2', { result: { events: [record('e-1', t.at(1))] } })
    expect(await problem()).toContain('读过的记录')
    // 一轮最多 20 条命令。
    givesRecords(w.p, 'i-1', ...Array.from({ length: 20 }, (_, i) => [record(`p-${i}`, t.at(1))]))
    expect(await problem()).toContain('20 条命令')
    givesRecords(w.p, 'i-1', [record('e-1', t.at(1), askData(t.prompt))])
    expect(await problem()).toContain('没有一条是答题')
  })
})

describe('确认启用', () => {
  test('逐项都过、摘要对得上才写标记；再确认一次不改启用的时间；登记一变就失效', async () => {
    const w = await setup()
    const t = await answered(w)
    const calls = w.p.calls().length
    const seq = w.e.store.seq()
    const on = must(await w.check('demo-bot', { ...t.request, confirm: t.digest }))
    expect([on.state, on.digest, on.answers.at(-1)?.decision]).toEqual(['on', t.digest, 'accept'])
    // 确认时是真的又读了一遍。
    expect(w.p.calls().length).toBe(calls + 3)
    const text = readFileSync(w.file(), 'utf8')
    expect(text).toContain(`digest: ${t.digest}`)
    must(await w.check('demo-bot', { ...t.request, confirm: t.digest }))
    expect(readFileSync(w.file(), 'utf8')).toBe(text)
    expect([w.e.store.seq(), w.e.store.getTask(t.id)?.status]).toEqual([seq, 'verifying'])
    // 手工改了读法，标记还在文件里，但不算数了。
    w.handEdit((s) => s.replace('demo-phone', 'new-phone'))
    const changed = must(await w.check('demo-bot', {}))
    expect(changed.state).toBe('unconfirmed')
    expect(changed.digest).not.toBe(t.digest)
  })

  test('登记和试读时不一样：拒绝，不去读平台', async () => {
    const w = await setup()
    const t = await answered(w)
    must(await w.bots.edit('demo-bot', { roles: ['bot', 'more'] }))
    const [calls, text] = [w.p.calls().length, readFileSync(w.file(), 'utf8')]
    const r = await w.check('demo-bot', { ...t.request, confirm: t.digest })
    expect(refusal(r)).toBe('answers_not_enabled')
    expect([w.p.calls().length, readFileSync(w.file(), 'utf8')]).toEqual([calls, text])
  })

  test('最后一次本人的答复没有逐项都过、没读完、没有在等签收的：都不启用', async () => {
    const w = await setup()
    const t = await answered(w)
    const text = readFileSync(w.file(), 'utf8')
    const refused = async () => {
      const r = await w.check('demo-bot', { ...t.request, confirm: t.digest })
      expect(refusal(r)).toBe('answers_not_enabled')
      expect(readFileSync(w.file(), 'utf8')).toBe(text)
    }
    const ask = record('e-1', t.at(2), askData(t.prompt))
    const yes = (id: string, at: string, who: unknown = OWNER, words = '通过') =>
      record(id, at, { answers: 'e-1', text: words }, who)
    // 只有 bot 答的。
    givesRecords(w.p, 'i-1', [ask, yes('e-2', t.at(3), { kind: 'bot' })])
    await refused()
    // 先答过一次好的，最后一次是空的。
    givesRecords(w.p, 'i-1', [ask, yes('e-2', t.at(3)), yes('e-3', t.at(4), OWNER, '')])
    await refused()
    // 时间对不上：答在提问之前。
    givesRecords(w.p, 'i-1', [ask, yes('e-2', t.at(1))])
    await refused()
    // 少读一页。
    w.p.missing('show-i-1-e-2')
    await refused()
    // 正向对照留到最后：这时已经签收，没有在等的了。
    givesRecords(w.p, 'i-1', [ask, yes('e-2', t.at(3))])
    const submission_id = w.e.store.pendingSubmission(t.id)?.submission_id
    const accepted = await w.e.post(`/v1/tasks/${t.id}/accept`, { submission_id })
    expect(accepted.status).toBe(200)
    await refused()
  })

  test('手工改成两个 bot 对应同一个角色：都是关的，不能启用', async () => {
    const w = await setup()
    const t = await answered(w)
    await w.add('demo-two', ['bot2'])
    w.handEdit((s) => s.replace('- bot2', '- bot'), 'demo-two')
    expect(must(await w.check('demo-bot', {})).state).toBe('off')
    const r = await w.check('demo-bot', { ...t.request, confirm: t.digest })
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'answers_not_enabled', message: expect.stringContaining('demo-two') },
    })
  })

  test('停机：中止在途的命令，等它收尾，之后不再接', async () => {
    const w = await setup()
    const t = await answered(w)
    w.signal.abort()
    expect(refusal(await w.check('demo-bot', t.request))).toBe('hub_busy')
    await w.bots.stop()
    expect(refusal(await w.check('demo-bot', {}))).toBe('hub_busy')
  })
})
