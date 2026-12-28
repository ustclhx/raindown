import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ask, askAll, factOf, tempCopy } from '../../../scripts/kb-eval.ts'
import {
  type Facts,
  type Identity,
  parseLines,
  type Question,
  questionSchema,
  scoreSearch,
  searchText,
  visibleTo,
} from '../../../scripts/kb-eval-score.ts'
import { scanBrain, type TrustedEntry } from '../src/entries.ts'

/**
 * 练习题（add-knowledge-finding design D5）：调检索只用这一份，用真实检索跑，防止以后的改动让它退步。
 * 正式考题在 `kb-finding-eval.test.ts`，只用来验收。
 */

const EVALS = join(import.meta.dir, '../../../evals/knowledge')
const BRAIN = join(EVALS, 'brain')
/** 只防卡死，不衡量快慢：云端和别的重活挤在一起时会慢几倍。 */
const TIMEOUT = 180_000
/**
 * 防退步的线，不是验收线。60 道里实测：Mac（arm64）上前 5 条 55 道、第一条 46 道；自动检查的 Linux（x64）上 54 与 44 道。
 * 8 位的模型在两种处理器上算出的向量略有差别；前 5 条差的一道，是技能的常见问法逐项切开以后，
 * 同一道题（d033）在 Linux 上从第 5 名到了第 6 名。只许涨，涨了就改高。
 */
const [TOP5_MIN, FIRST_MIN] = process.arch === 'arm64' ? [55, 46] : [54, 44]

describe('知识检索的练习题', () => {
  let questions: Question[] = []
  let entries: TrustedEntry[] = []
  let facts: Facts = new Map()
  const disposers: (() => void)[] = []
  const copy = async () => {
    const c = await tempCopy(BRAIN, join(EVALS, 'workspaces'))
    disposers.push(c.dispose)
    return c.home
  }

  beforeAll(async () => {
    const scan = await scanBrain(BRAIN)
    if (!scan.ok) throw new Error(scan.error.message)
    entries = scan.data.entries
    facts = new Map(entries.map((e) => [e.id, factOf(e)]))
    questions = parseLines(
      questionSchema,
      await readFile(join(EVALS, 'dev-questions.jsonl'), 'utf8'),
      '练习题',
    )
  })
  afterAll(() => {
    for (const dispose of disposers) dispose()
  })

  test(
    '命中不少于实测的道数，被取代的和看不到的 0 次',
    async () => {
      const score = scoreSearch(questions, await askAll(await copy(), questions), facts)
      const { overall, replaced, invisible } = score
      const good =
        overall.top5.hits >= TOP5_MIN &&
        overall.first.hits >= FIRST_MIN &&
        replaced.times + invisible.times === 0
      if (!good) throw new Error(`练习题退步了\n${searchText(score)}`)
    },
    TIMEOUT,
  )

  test(
    '删掉看不到的条目，角色拿到的返回逐字节不变',
    async () => {
      const who: Identity = { reader: 'role', workspaces: ['ws/shop', 'ws/global'] }
      const [full, trimmed] = await Promise.all([copy(), copy()])
      const hidden = entries.filter((e) => !visibleTo(who, e.id, facts))
      expect(hidden.length).toBeGreaterThan(0)
      for (const e of hidden)
        rmSync(join(trimmed, 'brain', e.tier === 'skill' ? e.id : e.path), { recursive: true })
      const changed: string[] = []
      for (const q of questions) {
        const [a, b] = await Promise.all([ask(full, q, who), ask(trimmed, q, who)])
        if (JSON.stringify(a) !== JSON.stringify(b)) changed.push(q.id)
      }
      expect(changed).toEqual([])
    },
    TIMEOUT,
  )
})
