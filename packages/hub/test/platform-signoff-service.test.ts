import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  answersDigest,
  type BotRegistration,
  fail,
  ok,
  type PlatformAnswer,
  type PlatformRecord,
  type ProgressItem,
  type ReadBudget,
  type ReadRecords,
  type Result,
  SIGN_OFF_OPTIONS,
  type SignOffDecision,
  type SignOffQuestion,
} from '@raindown/core'
import { stringify } from 'yaml'
import { answersConfig } from '../../core/test/bot-progress-helpers.ts'
import type { HeldBot } from '../src/bot-progress/held.ts'
import type { PlatformSignOffOutcome, SignOffEvidence } from '../src/delivery/service.ts'
import { createPlatformSignOffService, enabledFor } from '../src/platform-signoff/service.ts'
import { item, MINUTE, progressConfig, T0 } from './bot-progress-fixtures.ts'

/**
 * 每轮怎么读（add-platform-signoff D5）：额度、次序、登记在中途变了、平台的钟不准。
 * 登记文件是真的，平台和交付服务是假的；从中枢里走一遍的在 `platform-signoff-e2e.test.ts`、`…-read.test.ts`。
 */

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

const at = (n: number) => new Date(T0 + n * 1000).toISOString()
const question = (n: number, role = 'aa'): SignOffQuestion => ({
  task_id: `t-${n}`,
  submission_id: `s-${n}`,
  role,
  submitted_at: at(0),
  prompt: `签收第 ${n} 件，可以通过吗？`,
  options: SIGN_OFF_OPTIONS,
})
const plain = (id: string, over: Partial<PlatformRecord> = {}): PlatformRecord => ({
  id,
  at: at(1),
  by_owner: false,
  questions: [],
  answers: null,
  text: null,
  ...over,
})
const ask = (id: string, q: SignOffQuestion): PlatformRecord =>
  plain(id, {
    questions: [{ prompt: q.prompt, options: q.options.map((label) => ({ label, extra: false })) }],
  })
const says = (id: string, to: string, text: string, when = at(2)): PlatformRecord =>
  plain(id, { at: when, by_owner: true, answers: to, text })

function world() {
  const home = mkdtempSync(join(tmpdir(), 'raindown-signoff-service-'))
  roots.push(home)
  mkdirSync(join(home, 'config', 'bots'), { recursive: true })
  const file = (id: string) => join(home, 'config', 'bots', `${id}.yaml`)
  const register = (id = 'demo-bot', roles = ['aa'], confirmed = true) => {
    const command = (...args: string[]) => ['/opt/demo/bot', ...args]
    const bot = {
      id,
      name: '示例 bot',
      roles,
      progress: { ...progressConfig(id), answers: answersConfig({ command }) },
    }
    const digest = answersDigest(bot as unknown as BotRegistration)
    if (confirmed) bot.progress.answers.confirmed = { digest, at: at(-60) }
    writeFileSync(file(id), stringify(bot, { aliasDuplicateObjects: false }))
  }
  const w = {
    home,
    register,
    remove: (id = 'demo-bot') => rmSync(file(id)),
    now: T0 + 5 * MINUTE,
    questions: [] as SignOffQuestion[],
    items: [] as ProgressItem[],
    /** 每个事项的全部记录，按先后；没有这个事项就报错退出。 */
    records: {} as Record<string, PlatformRecord[] | undefined>,
    pageSize: 50,
    /** 每条命令之前调用：扣额度、改登记、报错都在这里。 */
    before: (_item: string, _budget: ReadBudget): 'output_too_large' | undefined => undefined,
    calls: [] as string[],
    asked: 0,
    outcome: ok('applied') as Result<PlatformSignOffOutcome>,
    evidence: 'pass' as SignOffEvidence,
    applied: [] as [string, SignOffDecision, PlatformAnswer][],
    statePath: join(home, 'state', 'platform-signoff.json'),
  }
  const read: ReadRecords = async (_config, id, after, budget) => {
    if (budget.commands <= 0) return { ok: false, reason: 'too_many_pages' }
    w.calls.push(after === null ? id : `${id}>${after}`)
    budget.commands -= 1
    const reason = w.before(id, budget)
    if (reason) return { ok: false, reason }
    const all = w.records[id]
    if (!all) return { ok: false, reason: 'command_failed' }
    const from = after === null ? 0 : all.findIndex((r) => r.id === after) + 1
    return { ok: true, records: all.slice(from, from + w.pageSize) }
  }
  const create = () =>
    createPlatformSignOffService({
      home,
      delivery: {
        signOffQuestion: (id) => w.questions.find((q) => q.task_id === id) ?? 'not_waiting',
        signOffQuestions: () => {
          w.asked++
          return w.questions
        },
        signOffEvidence: () => w.evidence,
        applyPlatformSignOff: (q, decision, proof) => {
          w.applied.push([q.submission_id, decision, proof])
          if (w.outcome.ok && w.outcome.data === 'applied') {
            w.questions = w.questions.filter((x) => x !== q)
          }
          return w.outcome
        },
      },
      held: async () =>
        ({
          name: '示例 bot',
          platform: '示例平台',
          last_success_at: at(0),
          problem: null,
          failing_since: null,
          outage: null,
          items: w.items.map((i) => ({ ...i, closed_at: null, missed: false })),
        }) satisfies HeldBot,
      read,
      statePath: w.statePath,
      now: () => w.now,
      logger: { info() {}, warn() {} },
    })
  let service = create()
  return Object.assign(w, {
    service: () => service,
    restart() {
      service = create()
    },
    async round(minutes = 1) {
      w.now += minutes * MINUTE
      w.calls = []
      await service.readAll()
    },
  })
}
/** 一个登记并启用了的 bot，一张待签收的结果单，事项 i-1 写着它的编号。 */
function one() {
  const w = world()
  w.register()
  const q = question(1)
  w.questions = [q]
  w.items = [item('i-1', { updated_at: at(3), task_ids: [q.task_id] })]
  return { w, q }
}

describe('采用哪一条', () => {
  test('读到末尾才采用，用本人最后一次答的；最后一次是空的就不采用', async () => {
    const { w, q } = one()
    w.pageSize = 2
    w.records['i-1'] = [ask('e-1', q), says('e-2', 'e-1', '通过'), says('e-3', 'e-1', '再改改')]
    await w.round()
    expect(w.applied.map(([, d]) => d)).toEqual([{ kind: 'return', reason: '再改改' }])
    const two = one()
    two.w.records['i-1'] = [ask('e-1', two.q), says('e-2', 'e-1', '通过'), says('e-3', 'e-1', ' ')]
    await two.w.round()
    expect(two.w.applied).toEqual([])
    expect(two.w.service().status('t-1')).toMatchObject({ state: 'asked', problem: null })
  })

  test('平台的钟比这里快：那一条留到时间过了再收，不漏', async () => {
    const { w, q } = one()
    const later = new Date(w.now + 90_000).toISOString()
    w.records['i-1'] = [ask('e-1', q), says('e-2', 'e-1', '通过', later)]
    await w.round()
    expect(w.applied).toEqual([])
    // 写明在等什么；没读到末尾，不算读到过。
    expect(w.service().status('t-1')).toMatchObject({ problem: 'clock_ahead', last_read_at: null })
    await w.round()
    expect(w.applied).toHaveLength(1)
  })

  test('重启：文件里没有本人答了什么，从那条提问之后重新读一遍再定', async () => {
    const { w, q } = one()
    const opinion = '标题换成蓝色'
    w.pageSize = 1
    w.records['i-1'] = [ask('e-1', q), says('e-2', 'e-1', opinion), plain('e-3')]
    let broken = true
    w.before = () => (broken && w.calls.at(-1) === 'i-1>e-3' ? 'output_too_large' : undefined)
    await w.round()
    expect(w.applied).toEqual([])
    const file = readFileSync(w.statePath, 'utf8')
    for (const hidden of [opinion, 'e-2', 'decision', 'accept']) expect(file).not.toContain(hidden)
    broken = false
    w.restart()
    await w.round()
    expect(w.calls).toEqual(['i-1>e-1', 'i-1>e-2', 'i-1>e-3'])
    expect(w.applied.map(([, d]) => d)).toEqual([{ kind: 'return', reason: opinion }])
  })

  test('写账本出错：下一轮再试，不用重新找', async () => {
    const { w, q } = one()
    w.records['i-1'] = [ask('e-1', q), says('e-2', 'e-1', '通过')]
    w.outcome = fail('retryable', 'hub_busy', '注入的失败')
    await w.round()
    w.outcome = ok('applied')
    await w.round()
    expect(w.calls).toEqual(['i-1>e-2'])
    expect(w.applied).toHaveLength(2)
    expect(w.applied[1]).toEqual(w.applied[0] as never)
  })

  test('取证还没过时又改口：按最后一次的', async () => {
    const { w, q } = one()
    w.records['i-1'] = [ask('e-1', q), says('e-2', 'e-1', '通过')]
    w.outcome = ok('waiting_evidence')
    await w.round()
    // 写的是此刻查的结论，不是上次读的时候的。
    for (const [evidence, state] of [
      ['waiting_evidence', 'waiting_evidence'],
      ['evidence_failed', 'evidence_failed'],
      ['pass', 'confirming'],
    ] as const) {
      w.evidence = evidence
      expect(w.service().status('t-1')?.state).toBe(state)
    }
    w.records['i-1'].push(says('e-3', 'e-1', '要改', at(4)))
    w.outcome = ok('applied')
    await w.round()
    expect(w.applied.at(-1)?.[1].kind).toBe('return')
  })
})

describe('登记变了', () => {
  test('命令在跑的时候改了、移除了：读到的不要，不写账本，后面的也不读', async () => {
    for (const change of [
      (w: ReturnType<typeof world>) => w.register('demo-bot', ['aa', 'cc'], false),
      (w: ReturnType<typeof world>) => w.remove(),
      // 手工改出两个 bot 对应同一个角色。
      (w: ReturnType<typeof world>) => w.register('demo-two', ['aa']),
    ]) {
      const { w, q } = one()
      const other = question(2)
      w.questions.push(other)
      w.items.push(item('i-2', { updated_at: at(3), task_ids: ['t-2'] }))
      w.records = { 'i-1': [ask('e-1', q), says('e-2', 'e-1', '通过')], 'i-2': [] }
      w.before = () => {
        change(w)
        return undefined
      }
      await w.round()
      expect([w.applied, w.calls]).toEqual([[], ['i-1']])
      expect(w.service().status('t-1')).toBeNull()
      await w.round()
      expect(w.calls).toEqual([])
      expect(JSON.parse(readFileSync(w.statePath, 'utf8')).bots).toEqual({})
    }
  })

  test('命令没跑成、登记也变了：后面的不再读', async () => {
    const { w } = one()
    w.items.push(item('i-2', { updated_at: at(3) }))
    w.before = () => {
      w.remove()
      return 'output_too_large'
    }
    await w.round()
    expect(w.calls).toEqual(['i-1'])
  })

  test('启用之前交的结果单：不读，也没有可显示的', async () => {
    const { w, q } = one()
    // 确认是在 at(-60)；同一毫秒交的也不算。
    for (const [submitted_at, counts] of [
      [at(-61), false],
      [at(-60), false],
      [at(-59), true],
    ] as const) {
      expect(enabledFor(w.home, { role: 'aa', submitted_at })).toBe(counts)
      if (counts) continue
      w.questions = [{ ...q, submitted_at }]
      await w.round()
      expect([w.calls, w.service().status('t-1')]).toEqual([[], null])
    }
    expect(enabledFor(w.home, { role: 'bb', submitted_at: at(0) })).toBe(false)
  })

  test('停机：在途的读不算数，不写账本', async () => {
    const { w, q } = one()
    w.records['i-1'] = [ask('e-1', q), says('e-2', 'e-1', '通过')]
    let stopping: Promise<void> | undefined
    w.before = () => {
      stopping = w.service().stop()
      return undefined
    }
    await w.round()
    await stopping
    expect(w.applied).toEqual([])
    await w.round()
    expect(w.calls).toEqual([])
  })

  test('一个都没启用：不查有没有在等签收的，不写文件', async () => {
    const w = world()
    w.register('demo-bot', ['aa'], false)
    w.questions = [question(1)]
    w.items = [item('i-1', { updated_at: at(3) })]
    await w.round()
    expect([w.asked, w.calls, existsSync(w.statePath)]).toEqual([0, [], false])
    // 启用了、但没有在等签收的：一条命令也不跑，也不写文件。
    w.register()
    w.questions = []
    await w.round()
    expect([w.calls, existsSync(w.statePath)]).toEqual([[], false])
  })
})

describe('读哪些、先读谁', () => {
  test('只在交单之后有变化的事项里找，先找写着任务编号的；没再变就先不读，变了接着读', async () => {
    const { w } = one()
    const masked = `sha256:${'a'.repeat(64)}`
    w.items = [
      item('old', { updated_at: at(-3600) }),
      item(masked, { updated_at: at(3) }),
      item('other', { updated_at: at(2) }),
      item('i-1', { updated_at: at(3), task_ids: ['t-1'] }),
    ]
    w.records = { other: [], 'i-1': [plain('e-1')] }
    await w.round()
    expect(w.calls).toEqual(['i-1', 'i-1>e-1', 'other'])
    const read = new Date(w.now).toISOString()
    await w.round()
    expect(w.calls).toEqual([])
    // 这一轮没读记录，最后读到的时间不跟着走。
    expect(w.service().status('t-1')).toEqual({
      platform: '示例平台',
      last_read_at: read,
      problem: null,
      state: 'looking',
    })
    w.items[3] = item('i-1', { updated_at: new Date(w.now).toISOString() })
    await w.round()
    expect(w.calls).toEqual(['i-1>e-1'])
  })

  test('更新时间一直没变：过 10 分钟再从原位置读，后来问的不会漏', async () => {
    const { w, q } = one()
    w.records['i-1'] = [plain('e-0')]
    await w.round()
    w.records['i-1'].push(ask('e-1', q), says('e-2', 'e-1', '通过'))
    await w.round(9)
    expect(w.calls).toEqual([])
    // 到时间了却没读成：不再跳过，下一轮接着试。
    w.before = () => 'output_too_large'
    await w.round()
    expect(w.calls).toEqual(['i-1>e-0'])
    w.before = () => undefined
    await w.round()
    expect(w.calls).toEqual(['i-1>e-0', 'i-1>e-2'])
    expect(w.applied).toHaveLength(1)
  })

  test('更新时间只写到分：刚变过的下一轮再看一次，同一分钟里后来问的不会漏', async () => {
    const { w, q } = one()
    w.now = T0 - MINUTE + 10_000
    w.items = [item('i-1', { updated_at: at(0) })]
    w.records['i-1'] = []
    await w.round()
    w.records['i-1'] = [ask('e-1', q), says('e-2', 'e-1', '通过')]
    await w.round()
    expect(w.applied).toHaveLength(1)
  })

  test('额度不够时轮着来：前面用掉的不算后面的失败，下一轮先读没轮到的', async () => {
    const w = world()
    w.register()
    w.questions = [question(1), question(2)]
    w.items = [
      item('i-1', { updated_at: at(3), task_ids: ['t-1'] }),
      item('i-2', { updated_at: at(4), task_ids: ['t-2'] }),
    ]
    w.records = {
      'i-1': Array.from({ length: 30 }, (_, i) => plain(`e-${i}`)),
      'i-2': [ask('e-1', question(2)), says('e-2', 'e-1', '通过')],
    }
    w.pageSize = 1
    await w.round()
    expect(w.calls).toHaveLength(20)
    for (const id of ['t-1', 't-2']) {
      const status = { last_read_at: null, problem: 'too_many_pages' }
      expect(w.service().status(id)).toMatchObject(status)
    }
    await w.round()
    expect(w.calls.slice(0, 3)).toEqual(['i-2', 'i-2>e-1', 'i-2>e-2'])
    // 第一件没读完的，从记着的地方接着。
    expect(w.calls).toContain('i-1>e-19')
    expect(w.calls).not.toContain('i-1>e-0')
    expect(w.applied.map(([id]) => id)).toEqual(['s-2'])
    // 读到末尾，原因就去掉。
    expect(w.service().status('t-1')).toMatchObject({
      last_read_at: new Date(w.now).toISOString(),
      problem: null,
    })
  })

  test('找到了题、后面的一轮读不完：写明原因，下一轮接着，不当成失败', async () => {
    const { w, q } = one()
    w.pageSize = 1
    w.records['i-1'] = [ask('e-0', q), ...Array.from({ length: 30 }, (_, i) => plain(`m-${i}`))]
    await w.round()
    expect(w.service().status('t-1')).toMatchObject({ state: 'asked', problem: 'too_many_pages' })
    await w.round()
    expect(w.calls[0]).toBe('i-1>m-18')
    expect(w.service().status('t-1')).toMatchObject({ state: 'asked', problem: null })
  })

  test('一个事项自己就把额度用光：算它失败、往后排，别的照样读', async () => {
    const w = world()
    w.register()
    w.questions = [question(1), question(2)]
    w.items = [
      item('i-1', { updated_at: at(3), task_ids: ['t-1'] }),
      item('i-2', { updated_at: at(4), task_ids: ['t-2'] }),
    ]
    w.records = { 'i-2': [ask('e-1', question(2)), says('e-2', 'e-1', '通过')] }
    w.before = (id, budget) => {
      if (id !== 'i-1') return undefined
      budget.bytes = -1
      return 'output_too_large'
    }
    await w.round()
    expect(w.calls).toEqual(['i-1'])
    expect(w.service().status('t-1')?.problem).toBe('output_too_large')
    await w.round()
    // 第一件的题也可能问在 i-2 里，所以各找一遍。
    expect(w.calls).toEqual(['i-2', 'i-2>e-2', 'i-2', 'i-2>e-2', 'i-1'])
    expect(w.applied.map(([id]) => id)).toEqual(['s-2'])
  })

  test('一直失败的往后排，等得一样久也不先读它', async () => {
    const { w } = one()
    w.items = [item('i-1', { updated_at: at(3) })]
    w.records['i-2'] = []
    for (const calls of [
      ['i-1', 'i-2'],
      ['i-2', 'i-1'],
      ['i-2', 'i-1'],
    ]) {
      const changed = new Date(w.now).toISOString()
      w.items = [w.items[0] as ProgressItem, item('i-2', { updated_at: changed })]
      await w.round()
      expect(w.calls).toEqual(calls)
    }
  })

  // 每轮的额度正好被 20 个新事项用完；`rounds` 是恢复后最多再等几轮。
  for (const [name, mine, theirs, oldTime, rounds] of [
    ['平台时间很旧', ['t-1'], [], true, 1],
    ['都写着任务编号', ['t-1'], ['t-1'], false, 11],
    ['都写着任务编号，原事项没写', [], ['t-1'], false, 21],
  ] as const) {
    test(`失败过一次就恢复了，每轮又有 20 个新事项（${name}）：${rounds} 轮内读到并签收`, async () => {
      const { w, q } = one()
      const old = item('i-1', { updated_at: at(3), task_ids: [...mine] })
      w.items = [old]
      w.before = () => 'output_too_large'
      await w.round()
      w.before = () => undefined
      w.records['i-1'] = [ask('e-1', q), says('e-2', 'e-1', '通过')]
      let n = 0
      for (; n < 30 && w.applied.length === 0; n++) {
        const updated_at = oldTime ? at(0) : new Date(w.now).toISOString()
        const added = Array.from({ length: 20 }, (_, i) =>
          item(`n-${n}-${i}`, { updated_at, task_ids: [...theirs] }),
        )
        for (const i of added) w.records[i.id] = []
        w.items = [old, ...added]
        await w.round()
      }
      expect(w.applied).toHaveLength(1)
      expect(n).toBeLessThanOrEqual(rounds)
    })
  }

  test('又给出读过的记录：算没读成，不会一直读下去', async () => {
    const { w } = one()
    w.pageSize = 1
    w.records['i-1'] = [plain('e-1'), plain('e-2'), plain('e-1')]
    await w.round()
    expect(w.calls).toHaveLength(3)
    expect(w.service().status('t-1')?.problem).toBe('cursor_invalid')
  })
})
