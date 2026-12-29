import { describe, expect, test } from 'bun:test'
import {
  DECISION_TEXT_MAX,
  judgeSignOff,
  type PlatformRecord,
  SIGN_OFF_CHECKS,
  type SignOffQuestion,
  signOffPrompt,
} from '../src/index.ts'
import { fakeStripeKey } from './helpers.ts'

/** 平台签收的题面与核对（add-platform-signoff D3、D4）：纯函数。 */

const TASK = 't-0123456789ab'
const prompt = (goal: string, version = 1) => signOffPrompt({ task_id: TASK, goal, version })

describe('题面', () => {
  test('短目标原样写，写明第几版', () => {
    expect(prompt('整理一份对比表', 2)).toBe(
      `签收 Raindown 任务 ${TASK} 第 2 版结果（目标：「整理一份对比表」），可以通过吗？`,
    )
  })

  test('有规范没核过：写明几条，说不出几条的写读不到；都核过的一个字不变', () => {
    const base = { task_id: TASK, goal: '整理一份对比表', version: 2 }
    const plain = `签收 Raindown 任务 ${TASK} 第 2 版结果（目标：「整理一份对比表」），可以通过吗？`
    expect(signOffPrompt({ ...base, unchecked: 0 })).toBe(plain)
    expect(signOffPrompt({ ...base, unchecked: 2 })).toBe(
      plain.replace('，可以', '，有 2 条规范没核过，可以'),
    )
    expect(signOffPrompt({ ...base, unchecked: null })).toBe(
      plain.replace('，可以', '，建任务时读不到知识库，规范没核过，可以'),
    )
  })

  test('第一行正好 40 个字不算截断，多一个字就截断；表情按一个字算', () => {
    const full = `${'字'.repeat(39)}🙂`
    expect(prompt(full)).toContain(`（目标：「${full}」）`)
    expect(prompt(`${full}尾`)).toContain(`（目标开头：「${full}」）`)
  })

  test('只取第一行；后面还有内容就写"目标开头"，首尾空行不算', () => {
    expect(prompt('第一行  \n第二行')).toContain('（目标开头：「第一行」）')
    expect(prompt('\n\n第一行\r\n')).toContain('（目标：「第一行」）')
  })

  test('各种换行都只取第一行', () => {
    for (const br of ['\r\n', '\r', '\n', '\u2028', '\u2029']) {
      const text = prompt(`第一行${br}第二行`)
      expect([br, text?.includes('（目标开头：「第一行」）')]).toEqual([br, true])
    }
  })

  test('同一个字的两种编码给出同一道题；平台换了编码也认得', () => {
    const [split, whole] = ['整理 Cafe\u0301 数据', '整理 Caf\u00e9 数据']
    expect(prompt(split)).toContain(`（目标：「${whole}」）`)
    expect(prompt(split)).toBe(prompt(whole))
    const q = { ...Q, prompt: prompt(whole) as string }
    const a = ask({
      questions: [{ prompt: q.prompt.normalize('NFD'), options: [option('通过'), option('要改')] }],
    })
    expect(judgeSignOff(q, a, reply(), NOW).decision).toEqual({ kind: 'accept' })
  })

  test('第一行像有密钥、带不可见字符时不给；密钥在截断处之后也不给，在第二行不影响', () => {
    const key = fakeStripeKey()
    expect(prompt(`用 ${key} 测一遍`)).toBeNull()
    expect(prompt(`${'字'.repeat(35)} ${key}`)).toBeNull()
    expect(prompt('整理\u200b对比表')).toBeNull()
    expect(prompt(`整理对比表\n${key}`)).not.toBeNull()
  })
})

const Q: SignOffQuestion = {
  task_id: TASK,
  submission_id: 's-0000000000000001',
  role: 'demo-role',
  submitted_at: '2026-12-20T08:00:00.000Z',
  prompt: prompt('整理一份对比表') as string,
  options: ['通过', '要改'],
}
const option = (label: string, extra = false) => ({ label, extra })
const ask = (over: Partial<PlatformRecord> = {}): PlatformRecord => ({
  id: 'e-1',
  at: '2026-12-20T08:01:00.000Z',
  by_owner: false,
  questions: [{ prompt: Q.prompt, options: [option('通过'), option('要改')] }],
  answers: null,
  text: null,
  ...over,
})
const reply = (over: Partial<PlatformRecord> = {}): PlatformRecord => ({
  id: 'e-2',
  at: '2026-12-20T08:02:00.000Z',
  by_owner: true,
  questions: [],
  answers: 'e-1',
  text: '通过',
  ...over,
})
const NOW = { current: true, now: Date.parse('2026-12-20T09:00:00.000Z') }
const judge = (a = ask(), r = reply(), o = NOW) => judgeSignOff(Q, a, r, o)
/** 没过的那几项。 */
const failed = (j: ReturnType<typeof judge>) => SIGN_OFF_CHECKS.filter((c) => !j.checks[c])

describe('核对一条答复', () => {
  test('全过才采用', () => {
    const j = judge()
    expect(failed(j)).toEqual([])
    expect(j.decision).toEqual({ kind: 'accept' })
  })

  test('每一项不过都不采用，只指出那一项', () => {
    const question = (over: Partial<PlatformRecord['questions'][number]>) =>
      ask({
        questions: [{ ...(ask().questions[0] as PlatformRecord['questions'][number]), ...over }],
      })
    const cases: [string, ReturnType<typeof judge>, string][] = [
      ['不是本人写的', judge(ask(), reply({ by_owner: false })), 'owner'],
      ['答的是另一条提问', judge(ask(), reply({ answers: 'e-9' })), 'question'],
      ['不是答题，只是评论', judge(ask(), reply({ answers: null })), 'question'],
      ['那条记录没有提问', judge(ask({ questions: [] })), 'question'],
      [
        '两题一起问',
        judge(ask({ questions: [...ask().questions, ...ask().questions] })),
        'question',
      ],
      ['题面改了一个字', judge(question({ prompt: Q.prompt.replace('可以', '能') })), 'question'],
      [
        '上一版的题面',
        judge(question({ prompt: Q.prompt.replace('第 1 版', '第 2 版') })),
        'question',
      ],
      [
        '选项加了说明',
        judge(question({ options: [option('通过', true), option('要改')] })),
        'question',
      ],
      ['选项换了先后', judge(question({ options: [option('要改'), option('通过')] })), 'question'],
      [
        '多一个选项',
        judge(question({ options: [option('通过'), option('要改'), option('再说')] })),
        'question',
      ],
      ['和交单同一时刻问的', judge(ask({ at: Q.submitted_at })), 'order'],
      ['和提问同一时刻答的', judge(ask(), reply({ at: ask().at })), 'order'],
      ['答复在以后', judge(ask(), reply({ at: '2026-12-20T09:00:00.001Z' })), 'order'],
      ['时间没写到秒，账本不收', judge(ask(), reply({ at: '2026-12-20T08:02Z' })), 'order'],
      [
        '在同一毫秒',
        judge(ask({ at: '2026-12-20T08:01:00.0001Z' }), reply({ at: '2026-12-20T08:01:00.0002Z' })),
        'order',
      ],
      ['时间读不懂', judge(ask(), reply({ at: '昨天' })), 'order'],
      ['不是当前那一版', judge(ask(), reply(), { ...NOW, current: false }), 'current'],
      ['空答复', judge(ask(), reply({ text: ' \n' })), 'answer'],
      ['没有答复文字', judge(ask(), reply({ text: null })), 'answer'],
    ]
    for (const [name, j, check] of cases) {
      expect([name, failed(j) as string[], j.decision]).toEqual([name, [check], null])
    }
  })

  test('题面只去首尾空白；时间按时刻比，不按写法', () => {
    const spaced = ask({
      at: '2026-12-20T16:01:00.000+08:00',
      questions: [{ ...ask().questions[0], prompt: ` ${Q.prompt}\n` } as never],
    })
    expect(judge(spaced).decision).toEqual({ kind: 'accept' })
  })

  test('整句同意的几种说法算通过，至多带一个句号或叹号', () => {
    for (const text of [
      '通过',
      '同意',
      '可以',
      '没问题',
      '好的',
      'OK',
      'ok',
      '可以。',
      '好的！',
      ' 通过 ',
    ]) {
      expect([text, judge(ask(), reply({ text })).decision]).toEqual([text, { kind: 'accept' }])
    }
    for (const text of ['可以吗', '可以，但标题要改', '通过？', '通过。。', '不可以', '好']) {
      expect([text, judge(ask(), reply({ text })).decision]).toEqual([
        text,
        { kind: 'return', reason: text },
      ])
    }
  })

  test('选要改有固定的原因；其他文字原样当意见，密钥遮住、超长截短', () => {
    expect(judge(ask(), reply({ text: '要改' })).decision).toEqual({
      kind: 'return',
      reason: '在平台上选了要改，具体意见见平台',
    })
    const key = fakeStripeKey()
    const secret = judge(ask(), reply({ text: `换成 ${key}` })).decision
    expect(secret?.kind).toBe('return')
    expect(JSON.stringify(secret)).not.toContain(key)
    const long = judge(ask(), reply({ text: '改'.repeat(DECISION_TEXT_MAX + 50) })).decision
    if (long?.kind !== 'return') throw new Error('应当是退回')
    expect(long.reason.length).toBeLessThanOrEqual(DECISION_TEXT_MAX)
  })
})
