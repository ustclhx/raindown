import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { copyFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ask, askAll, factOf, tempCopy } from '../../../scripts/kb-eval.ts'
import {
  type Facts,
  fastEnough,
  type Identity,
  p95,
  parseLines,
  type Question,
  questionProblems,
  questionSchema,
  SPEED_LIMIT_MS,
  scoreSearch,
  searchText,
  visibleTo,
} from '../../../scripts/kb-eval-score.ts'
import { scanBrain, type TrustedEntry } from '../src/entries.ts'

/**
 * 知识检索的考题（add-knowledge-finding 5.4）：不达标合不进来。
 *
 * 失败说明只列比例和题号，写检索的人不看问法。没达标先改切词和打分，不改题；题目确有错由出题的人改。
 */
const EVALS = join(import.meta.dir, '..', '..', '..', 'evals', 'knowledge')
const BRAIN = join(EVALS, 'brain')
const WORKSPACES = join(EVALS, 'workspaces')

const TIMEOUT = 60_000
const SPEED_ENTRIES = 500
const SPEED_SEARCHES = 200

// 等虚构知识库（5.1）、题目（5.2）和新的检索（第 2 节）都合并后，把 skip 去掉。
describe.skip('知识检索的考题', () => {
  let questions: Question[] = []
  let entries: TrustedEntry[] = []
  let facts: Facts = new Map()
  const disposers: (() => void)[] = []
  const copy = async () => {
    const c = await tempCopy(BRAIN, WORKSPACES)
    disposers.push(c.dispose)
    return c.home
  }

  beforeAll(async () => {
    const scan = await scanBrain(BRAIN)
    if (!scan.ok) throw new Error(scan.error.message)
    // 格式不对的条目不会进索引，"没有返回被取代的"就成了空话。
    expect(scan.data.invalid.map((e) => e.id)).toEqual([])
    entries = scan.data.entries
    facts = new Map(entries.map((e) => [e.id, factOf(e)]))
    questions = parseLines(
      questionSchema,
      await readFile(join(EVALS, 'questions.jsonl'), 'utf8'),
      '题目',
    )
  })
  afterAll(() => {
    for (const dispose of disposers) dispose()
  })

  test('题目自检', () => {
    expect(questionProblems(questions, facts)).toEqual([])
    expect([...facts.values()].some((f) => !f.current)).toBe(true)
  })

  test(
    '达标线：前 5 条至少 80%，第一条至少 65%，被取代的和看不到的 0 次',
    async () => {
      const score = scoreSearch(questions, await askAll(await copy(), questions), facts)
      if (!score.pass) throw new Error(`知识检索没达标\n${searchText(score)}`)
    },
    TIMEOUT,
  )

  // 三种只能进一部分项目的角色：带全局、不带全局、能进两个项目。每种都问全部题。
  test.each([
    { workspaces: ['ws/shop', 'ws/global'] },
    { workspaces: ['ws/desk'] },
    { workspaces: ['ws/journal', 'ws/desk'] },
  ])(
    '只能进 $workspaces 的角色：不返回看不到的；删掉看不到的条目，结果、顺序、分数都不变',
    async ({ workspaces }) => {
      const who: Identity = { reader: 'role', workspaces: [...workspaces] }
      const [full, trimmed] = await Promise.all([copy(), copy()])
      const hidden = entries.filter((e) => !visibleTo(who, e.id, facts))
      expect(hidden.length).toBeGreaterThan(0)
      expect(hidden.length).toBeLessThan(entries.length)
      for (const e of hidden) {
        // 技能连附件整个删掉。
        const path = e.tier === 'skill' ? e.id : e.path
        rmSync(join(trimmed, 'brain', path), { recursive: true })
      }
      const leaked: string[] = []
      const changed: string[] = []
      for (const q of questions) {
        const [a, b] = await Promise.all([ask(full, q, who), ask(trimmed, q, who)])
        if (a.results.some((r) => !visibleTo(who, r.id, facts))) leaked.push(q.id)
        if (JSON.stringify(a) !== JSON.stringify(b)) changed.push(q.id)
      }
      expect({ leaked, changed }).toEqual({ leaked: [], changed: [] })
    },
    TIMEOUT,
  )

  test(
    `${SPEED_ENTRIES} 条时，${SPEED_SEARCHES} 次检索的第 95 百分位不超过 ${SPEED_LIMIT_MS} 毫秒`,
    async () => {
      const home = await copy()
      // 只复制内部知识：标识就是文件名，改名即可；技能的名字还写在文件头里。
      const internal = entries.filter((e) => e.tier === 'internal')
      for (let i = 0; i < SPEED_ENTRIES - entries.length; i++) {
        const from = internal[i % internal.length] as TrustedEntry
        const round = Math.floor(i / internal.length) + 2
        const to = from.path.replace(/\.md$/, `-c${round}.md`)
        copyFileSync(join(home, 'brain', from.path), join(home, 'brain', to))
      }
      const scan = await scanBrain(join(home, 'brain'))
      expect(scan.ok && scan.data.entries.length).toBe(SPEED_ENTRIES)

      const at = (i: number) => questions[i % questions.length] as Question
      await ask(home, at(0))
      const samples: number[] = []
      for (let i = 0; i < SPEED_SEARCHES; i++) {
        const start = performance.now()
        await ask(home, at(i))
        samples.push(performance.now() - start)
      }
      if (!fastEnough(samples)) throw new Error(`第 95 百分位是 ${p95(samples).toFixed(1)} 毫秒`)
    },
    // 每次都压线也要能跑完，才看得到实测的毫秒数。
    SPEED_SEARCHES * SPEED_LIMIT_MS * 2,
  )
})
