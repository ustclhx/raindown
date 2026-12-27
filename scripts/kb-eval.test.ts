import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  internalHeaderOf,
  normHeaderOf,
  snapshot,
  writeKbFile,
  writeText,
} from '../packages/core/test/helpers.ts'
import { main, readFacts } from './kb-eval.ts'
import {
  type Answer,
  answerSchema,
  answerText,
  type Facts,
  fastEnough,
  KINDS,
  type Kind,
  LINES,
  p95,
  parseLines,
  type Question,
  questionProblems,
  questionSchema,
  rateOf,
  reaches,
  scoreAnswers,
  scoreSearch,
  searchText,
  type Verdict,
} from './kb-eval-score.ts'

const FACTS: Facts = new Map([
  ['internal/new', { workspace: 'ws/shop', current: true, rejected: false }],
  ['internal/old', { workspace: 'ws/shop', current: false, rejected: false }],
  ['internal/desk', { workspace: 'ws/desk', current: true, rejected: false }],
  ['internal/rejected', { workspace: 'ws/shop', current: true, rejected: true }],
  ['norms/all', { workspace: 'ws/global', current: true, rejected: false }],
])

const question = (id: string, kind: Kind, over: Partial<Question> = {}): Question => ({
  id,
  kind,
  reader: 'role',
  workspaces: ['ws/shop', 'ws/global'],
  q: `问法-${id}`,
  accept: kind === 'none' ? [] : ['internal/new'],
  points: kind === 'none' ? [] : ['要点'],
  stale_points: kind === 'replaced' ? ['旧说法'] : [],
  ...over,
})

describe('比例与区间', () => {
  test('Wilson 区间与已知值一致，两头不越界', () => {
    const r = rateOf(96, 120)
    expect(r.rate).toBe(0.8)
    expect(r.low).toBeCloseTo(0.7196, 3)
    expect(r.high).toBeCloseTo(0.8619, 3)
    const none = rateOf(0, 30)
    expect([none.low, none.high.toFixed(4)]).toEqual([0, '0.1135'])
    const all = rateOf(30, 30)
    expect([all.low.toFixed(4), all.high]).toEqual(['0.8865', 1])
    expect(rateOf(0, 0)).toEqual({ hits: 0, total: 0, rate: null, low: 0, high: 1 })
  })

  test('达标线正好卡在规格写的题数上', () => {
    const edge = (line: readonly [number, number], total: number, least: number) => {
      expect(reaches({ hits: least, total }, line)).toBe(true)
      expect(reaches({ hits: least - 1, total }, line)).toBe(false)
    }
    edge(LINES.top5, 120, 96)
    edge(LINES.first, 120, 78)
    edge(LINES.found, 120, 114)
    edge(LINES.honest, 30, 28)
  })

  test('第 95 百分位：200 个样本取第 190 个', () => {
    expect(p95(Array.from({ length: 200 }, (_, i) => 200 - i))).toBe(190)
    expect(p95([7])).toBe(7)
  })

  test('速度正好 300 毫秒算过，300.4 就是超了', () => {
    const all = (ms: number) => Array.from({ length: 200 }, () => ms)
    expect(fastEnough(all(300))).toBe(true)
    expect(fastEnough(all(300.4))).toBe(false)
  })

  test('一道题也没有：没评估，不是达标', () => {
    expect(reaches({ hits: 0, total: 0 }, LINES.top5)).toBe(null)
  })
})

describe('检索打分', () => {
  const questions = [
    question('q1', 'words'),
    question('q2', 'words'),
    question('q3', 'replaced'),
    question('q4', 'none'),
    question('q5', 'sentence', { reader: 'user', workspaces: [] }),
  ]

  test('分组、第一条、MRR；被取代的与看不到的连没有答案的题也查', () => {
    const s = scoreSearch(
      questions,
      new Map([
        ['q1', ['internal/new']],
        ['q2', ['norms/all', 'internal/new']],
        ['q3', ['internal/old', 'internal/old2']],
        ['q4', ['internal/old', 'internal/desk']],
        ['q5', ['internal/desk', 'journal/2026-12-01']],
      ]),
      FACTS,
    )
    expect(s.groups.words?.top5.hits).toBe(2)
    expect(s.groups.words?.first.hits).toBe(1)
    expect(s.groups.words?.mrr).toBe(0.75)
    expect(s.overall.top5.total).toBe(4)
    expect(s.overall.mrr).toBe(0.375)
    expect(s.missed).toEqual(['q3', 'q5'])
    expect(s.replaced).toEqual({ times: 2, questions: ['q3', 'q4'] })
    // 角色拿到不认识的标识也算看不到；本人看得到所有项目。
    expect(s.invisible).toEqual({ times: 2, questions: ['q3', 'q4'] })
    expect(s.pass).toBe(false)
  })

  test('第 6 条才有的不算找到', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'internal/new']
    const s = scoreSearch([question('q1', 'words')], new Map([['q1', six]]), FACTS)
    expect(s.missed).toEqual(['q1'])
  })

  test('全找到才达标；返回一次被取代的或看不到的就不达标', () => {
    const qs = [question('q1', 'words')]
    const run = (ids: string[]) => scoreSearch(qs, new Map([['q1', ids]]), FACTS).pass
    expect(run(['internal/new'])).toBe(true)
    expect(run(['internal/new', 'internal/old'])).toBe(false)
    expect(run(['internal/new', 'internal/desk'])).toBe(false)
  })

  test('只有没答案的题：分组照算，但命中没评估，不能说达标', () => {
    const s = scoreSearch([question('q1', 'none')], new Map(), FACTS)
    expect(s.pass).toBe(false)
    expect(searchText(s)).toContain('前 5 条里有（至少 80%）：没评估')
  })

  test('文字结果只有比例和题号', () => {
    const text = searchText(scoreSearch(questions, new Map([['q4', ['internal/old']]]), FACTS))
    expect(text).toContain('没找到的题：q1、q2、q3、q5')
    expect(text).toContain('95% 区间')
    expect(text.includes('问法-') || text.includes('internal/')).toBe(false)
  })
})

describe('作答打分', () => {
  const answer = (id: string, over: Partial<Answer> = {}): Answer => ({
    id,
    picks: [],
    none: false,
    answer: '答案',
    evidence: [],
    ...over,
  })
  const verdict = (id: string, over: Partial<Verdict> = {}): Verdict => ({
    id,
    correct: true,
    used_stale: false,
    ...over,
  })
  const questions = [question('q1', 'words'), question('q2', 'replaced'), question('q3', 'none')]
  const good = [
    answer('q1'),
    answer('q2', { picks: ['internal/new'] }),
    answer('q3', { none: true, answer: '' }),
  ]
  const judged = questions.map((q) => verdict(q.id))
  // q1 靠检索找到，q2 只靠目录挑中。
  const returned = new Map([
    ['q1', ['internal/new']],
    ['q2', ['norms/all']],
  ])
  const run = (answers = good, verdicts = judged) =>
    scoreAnswers(questions, returned, FACTS, answers, verdicts)
  const swap = <T extends { id: string }>(items: T[], next: T) =>
    items.map((x) => (x.id === next.id ? next : x))

  test('检索或目录任一处找到都算；三项都对就达标', () => {
    const s = run()
    expect([s.found.hits, s.honest.hits, s.stale.hits, s.correct.hits]).toEqual([2, 1, 0, 3])
    expect(s.wrong).toEqual([])
    expect(s.pass).toBe(true)
  })

  test.each([
    ['没作答', good.slice(1), judged],
    ['作答重复', [...good, answer('q1')], judged],
    ['没判定', good, judged.slice(1)],
    ['判定重复', good, [...judged, verdict('q1')]],
    [
      '从目录挑了超过 3 条',
      swap(good, answer('q1', { picks: ['internal/new', 'norms/all', 'internal/old', 'x'] })),
      judged,
    ],
    ['没作答', swap(good, answer('q1', { answer: '  ' })), judged],
    [
      '没作答',
      swap(good, answer('q1', { answer: '' })),
      swap(judged, verdict('q1', { correct: false })),
    ],
    [
      '挑了目录里没有的条目（已被取代或驳回）',
      swap(good, answer('q1', { picks: ['internal/old'] })),
      judged,
    ],
    [
      '挑了目录里没有的条目（已被取代或驳回）',
      swap(good, answer('q1', { picks: ['internal/rejected'] })),
      judged,
    ],
    ['挑的条目有重复', swap(good, answer('q1', { picks: ['norms/all', 'norms/all'] })), judged],
    ['挑了不存在或看不到的条目', swap(good, answer('q1', { picks: ['internal/desk'] })), judged],
    ['挑了不存在或看不到的条目', swap(good, answer('q1', { picks: ['internal/typo'] })), judged],
  ])('%s：这题算错，检索找到了也不算', (reason, answers, verdicts) => {
    const s = run(answers, verdicts)
    expect(s.found.hits).toBe(1)
    expect(s.correct.hits).toBe(2)
    expect(s.wrong.map((w) => w.id)).toEqual(['q1'])
    expect(s.wrong[0]?.reasons).toContain(reason)
    expect(s.pass).toBe(false)
  })

  test('没有答案的题：没说没有，或判为不对，都不算如实', () => {
    const answered = run(swap(good, answer('q3')))
    expect(answered.honest.hits).toBe(0)
    expect(answered.wrong).toEqual([{ id: 'q3', reasons: ['库里没有答案，却没说没有'] }])
    expect(run(good, swap(judged, verdict('q3', { correct: false }))).honest.hits).toBe(0)
  })

  test('把旧说法当真一次就不达标；有题没判定时这一项说不准，也不达标', () => {
    const s = run(good, swap(judged, verdict('q2', { used_stale: true })))
    expect([s.stale.hits, s.stale.pass, s.pass]).toEqual([1, false, false])
    expect(s.wrong).toEqual([{ id: 'q2', reasons: ['把旧说法当真'] }])
    expect(run(good, judged.slice(1)).stale.pass).toBe(false)
  })

  test('有答案却说没有：列为错题', () => {
    const s = run(swap(good, answer('q1', { none: true })))
    expect(s.correct.hits).toBe(2)
    expect(s.wrong).toEqual([{ id: 'q1', reasons: ['库里有答案，却说没有'] }])
  })

  test('缺一类题：那一项没评估，整套不能说达标，另一项照算', () => {
    const only = (kinds: Kind[]) => {
      const qs = questions.filter((q) => kinds.includes(q.kind))
      const mine = <T extends { id: string }>(items: T[]) =>
        items.filter((x) => qs.some((q) => q.id === x.id))
      return scoreAnswers(qs, returned, FACTS, mine(good), mine(judged))
    }
    const none = only(['none'])
    expect([none.found.pass, none.honest.pass, none.pass]).toEqual([null, true, false])
    const answerable = only(['words', 'replaced'])
    expect([answerable.found.pass, answerable.honest.pass, answerable.pass]).toEqual([
      true,
      null,
      false,
    ])
    expect(answerText(answerable)).toContain('没评估')
  })

  test('题号对不上题目文件：报错', () => {
    expect(() => run([...good, answer('q9')])).toThrow('q9')
  })
})

describe('自检题目', () => {
  /** 一套数量刚好够的题。 */
  const enough = (): Question[] =>
    KINDS.flatMap((k) =>
      Array.from(
        { length: { words: 34, sentence: 33, paraphrase: 33, replaced: 20, none: 30 }[k] },
        (_, i) => question(`${k}-${i}`, k),
      ),
    )
  const withFirst = (over: Partial<Question>) => {
    const [first, ...rest] = enough()
    return questionProblems([{ ...(first as Question), ...over }, ...rest], FACTS)
  }

  test('都对时没有问题', () => {
    expect(questionProblems(enough(), FACTS)).toEqual([])
  })

  test.each([
    ['不存在', { accept: ['internal/typo'] }],
    ['看不到', { accept: ['internal/desk'] }],
    ['已被取代', { accept: ['internal/old'] }],
    ['没写可接受的条目', { accept: [] }],
    ['有重复', { accept: ['internal/new', 'internal/new'] }],
    ['没写答案要点', { points: [] }],
    ['却写了旧说法', { stale_points: ['旧'] }],
    ['没写能进哪些项目', { workspaces: [], accept: ['internal/new'] }],
    ['题号重复', { id: 'words-1' }],
  ])('%s：写出题号', (what, over) => {
    const problems = withFirst(over)
    expect(problems.some((p) => p.startsWith('words-') && p.includes(what))).toBe(true)
  })

  test('没有答案的题带了标识、有旧说法的题没写旧说法', () => {
    const qs = enough().map((q) =>
      q.id === 'none-0'
        ? { ...q, accept: ['internal/new'] }
        : q.id === 'replaced-0'
          ? { ...q, stale_points: [] }
          : q,
    )
    const problems = questionProblems(qs, FACTS)
    expect(problems).toEqual(['replaced-0：没写旧说法', 'none-0：没有答案的题不能带条目标识'])
  })

  test.each([...KINDS])('%s 少一道就不够', (kind) => {
    const qs = enough().filter((q) => q.id !== `${kind}-0`)
    expect(questionProblems(qs, FACTS).length).toBe(1)
  })

  test('格式不对：写第几行、哪一项，不带内容', () => {
    const line = JSON.stringify({ ...question('q1', 'words'), kind: '机密内容' })
    let message = ''
    try {
      parseLines(questionSchema, `\n${line}\n`, '题目')
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).toBe('题目第 2 行格式不对：kind')
    expect(() => parseLines(answerSchema, '{', '作答')).toThrow('作答第 1 行不是一条完整的 JSON')
    expect(() => parseLines(answerSchema, '\n', '作答')).toThrow('没有内容')
  })
})

describe('命令', () => {
  let dir: string
  let brainHome: string
  let brain: string
  const file = (name: string, items: unknown[]) => {
    const path = join(dir, name)
    writeFileSync(path, items.map((x) => JSON.stringify(x)).join('\n'))
    return path
  }
  const run = async (...argv: string[]) => {
    const out: string[] = []
    const err: string[] = []
    const code = await main(
      argv,
      (t) => out.push(t),
      (t) => err.push(t),
    )
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  /** 每个用例用自己的临时目录，别的测试同时在跑也不会混进来。 */
  let temp: string
  const savedTmp = process.env.TMPDIR
  const tempCopies = () => readdirSync(temp)

  // 问法都用正文里连续的原词，检索怎么切词都找得到。
  const found = () => question('q1', 'words', { q: '茶壶退货', accept: ['internal/teapot-refund'] })
  const missed = () =>
    // 按意思总能排出几条，所以指到不会返回的那条：它已经被取代。
    question('q2', 'words', { q: '量子纠缠态', accept: ['internal/old-plan'] })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'raindown-test-kb-eval-'))
    temp = join(dir, 'temp')
    mkdirSync(temp)
    process.env.TMPDIR = temp
    brainHome = join(dir, 'source')
    brain = join(brainHome, 'brain')
    writeKbFile(
      brainHome,
      'internal/teapot-refund.md',
      internalHeaderOf('note', { title: '茶壶退货', summary: '怎么退', workspace: 'ws/shop' }),
      '茶壶退货要在七天内寄回。\n',
    )
    writeKbFile(
      brainHome,
      'internal/desk-refund.md',
      internalHeaderOf('note', { title: '客服退货', summary: '话术', workspace: 'ws/desk' }),
      '客服先查茶壶退货单号。\n',
    )
    writeKbFile(
      brainHome,
      'internal/old-plan.md',
      internalHeaderOf('decision', { status: 'superseded', workspace: 'ws/shop' }),
    )
    writeKbFile(
      brainHome,
      'internal/refused.md',
      internalHeaderOf('decision', { status: 'rejected', workspace: 'ws/shop' }),
    )
    writeKbFile(brainHome, 'norms/check.md', normHeaderOf())
    writeText(join(brainHome, 'workspaces', 'shop.yaml'), 'id: shop\n')
  })
  afterEach(() => {
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
    rmSync(dir, { recursive: true, force: true })
  })

  test('条目的项目与是否现行从文件头读', async () => {
    const facts = await readFacts(brain)
    expect(facts.get('norms/check')).toEqual({
      workspace: 'ws/global',
      current: true,
      rejected: false,
    })
    expect(facts.get('internal/teapot-refund')).toEqual({
      workspace: 'ws/shop',
      current: true,
      rejected: false,
    })
    expect(facts.get('internal/refused')?.rejected).toBe(true)
    expect(facts.get('internal/old-plan')).toEqual({
      workspace: 'ws/shop',
      current: false,
      rejected: false,
    })
  })

  test('search 用题目写的身份跑真实检索；原目录不变、临时副本删掉、缺省不露问法', async () => {
    const questions = file('q.jsonl', [found(), missed()])
    const before = snapshot(brainHome)
    const args = ['search', '--brain', brain, '--questions', questions]
    const r = await run(...args, '--workspaces', join(brainHome, 'workspaces'))
    expect(r.err).toBe('')
    expect(r.out).toContain('合计：前 5 条里有 1/2（50.0%')
    expect(r.out).toContain('返回看不到的（要 0 次）：0 次')
    expect(r.out).toContain('没找到的题：q2')
    expect(r.out.includes('量子') || r.out.includes('internal/')).toBe(false)
    expect(r.code).toBe(1)
    expect(snapshot(brainHome)).toEqual(before)
    expect(tempCopies()).toEqual([])

    const shown = await run(...args, '--show')
    expect(shown.out).toContain('q2 量子纠缠态')
    expect(shown.out).not.toContain('q1 茶壶')
  })

  test('search --json 给机器读；不带 --show 时没有问法与条目', async () => {
    const args = ['search', '--brain', brain, '--questions', file('q.jsonl', [found()]), '--json']
    const r = await run(...args)
    expect(r.code).toBe(0)
    const data = JSON.parse(r.out)
    expect(data.pass).toBe(true)
    expect(data.questions).toEqual([{ id: 'q1', kind: 'words', rank: 1 }])
    const shown = JSON.parse((await run(...args, '--show')).out)
    // 角色看不到 ws/desk 的那条。
    expect(shown.questions[0].returned[0]).toBe('internal/teapot-refund')
    expect(shown.questions[0].returned).not.toContain('internal/desk-refund')
  })

  test('score 读作答和判定；备注只在 --show 时打印', async () => {
    const args = [
      'score',
      '--brain',
      brain,
      '--questions',
      file('q.jsonl', [found(), missed()]),
      '--answers',
      file('a.jsonl', [
        { id: 'q1', picks: [], none: false, answer: '七天', evidence: ['internal/teapot-refund'] },
        { id: 'q2', picks: ['internal/desk-refund'], none: true, answer: '', evidence: [] },
      ]),
      '--verdicts',
      file('v.jsonl', [
        { id: 'q1', correct: true, used_stale: false },
        { id: 'q2', correct: false, used_stale: false, note: '备注内容' },
      ]),
    ]
    const r = await run(...args)
    expect(r.err).toBe('')
    expect(r.code).toBe(1)
    expect(r.out).toContain('检索或目录里找到了（至少 95%）：1/2')
    expect(r.out).toContain('挑了不存在或看不到的条目')
    expect(r.out.includes('备注内容') || r.out.includes('量子')).toBe(false)
    expect((await run(...args, '--show')).out).toContain('备注内容')
  })

  test('check 列出问题并返回 1', async () => {
    const q = question('q1', 'words', { accept: ['internal/typo'] })
    const r = await run('check', '--brain', brain, '--questions', file('q.jsonl', [q]))
    expect(r.code).toBe(1)
    expect(r.out).toContain('q1：可接受的第 1 条不存在')
  })

  test('用法不对返回 2；文件不在返回 1；都不留下副本', async () => {
    expect((await run('search', '--brain', brain)).code).toBe(2)
    expect((await run('rank')).code).toBe(2)
    expect((await run('search', '--nope')).code).toBe(2)
    const lost = join(dir, 'lost.jsonl')
    expect((await run('search', '--brain', brain, '--questions', lost)).code).toBe(1)
    // 指到了数据目录，而不是里面的知识库目录。
    const wrongDir = await run(
      'search',
      '--brain',
      brainHome,
      '--questions',
      file('q.jsonl', [found()]),
    )
    expect(wrongDir.err).toContain('要指到知识库目录本身')
    expect(tempCopies()).toEqual([])
    expect(existsSync(join(brainHome, 'state'))).toBe(false)
  })

  test('跑到一半被停掉，也不留下知识库的副本', async () => {
    const many = Array.from({ length: 2000 }, (_, i) => ({ ...found(), id: `q${i}` }))
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'kb-eval.ts'),
        'search',
        '--brain',
        brain,
        '--questions',
        file('q.jsonl', many),
      ],
      { env: process.env, stdout: 'ignore', stderr: 'ignore' },
    )
    // 索引建好了才停：这时副本和索引都在。
    const indexed = () =>
      readdirSync(temp).some((n) => existsSync(join(temp, n, 'home', 'state', 'index.db')))
    while (!indexed() && child.exitCode === null) await Bun.sleep(20)
    expect(indexed()).toBe(true)
    child.kill('SIGTERM')
    expect(await child.exited).toBe(143)
    expect(tempCopies()).toEqual([])
  }, 30_000)
})
