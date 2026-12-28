import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Failure, tryBroken } from './flow-random.ts'
import { type Algo, REAL, RULES, type Rule } from './flow-sim.ts'

/**
 * 证明随机试跑的每一条检查都有用（add-flows 2.4）：把算法的源码抄一份、故意改坏一处再跑，对应的那一条必须报错。
 * 改动写成"原文换成什么"，算法改了、原文对不上时这里会失败，跟着改就行。
 */

interface Break {
  rule: Rule
  what: string
  file?: 'next' | 'check'
  from: string
  to: string
}

const BREAKS: Break[] = [
  {
    rule: '用的不是上游此刻的那几份',
    what: '去掉界线：上游重做，后面的照旧算数',
    from: 'for (const s of step.below) {\n    s.begun',
    to: 'for (const s of [] as Step[]) {\n    s.begun',
  },
  {
    rule: '一个位置一张、没有孤立的',
    what: '上游重做时不停掉没做完的',
    from: 'if (live && (moves.finish !== null || !current)) moves',
    to: 'if (live && moves.finish !== null) moves',
  },
  {
    rule: '账本不收',
    what: '重做时轮次不加一',
    from: 'const round = seat.round + 1',
    to: 'const round = Math.max(1, seat.round)',
  },
  {
    rule: '写下后还有事可做',
    what: '不看停因记过没有，每次都记',
    from: 'moves.pause = s.pauses.filter((p) => !w.noted.some((x) => samePause(p, x)))',
    to: 'moves.pause = s.pauses',
  },
  {
    rule: '和账本说的不一样',
    what: '作废的领取还留着',
    from: "seat.state = 'open'\n  seat.done = false\n  seat.claim_id = null",
    to: "seat.state = 'open'\n  seat.done = false",
  },
  {
    rule: '和账本说的不一样',
    what: '序号从事实里取最大的，不是账本给的：旧页面还能点',
    from: 'seq: run.seq,',
    to: 'seq: run.facts.at(-1)?.seq ?? 0,',
  },
  {
    rule: '没走完就结束',
    what: '先判跳过再判够不够：复核没成，看它结论的下一步被跳过',
    from: 'if (!step.begun && !step.seen && reachable < needed(step, ups))',
    to: 'if (step.ups.every(settled) && !holds(walk, step)) skipped.add(step)\n    else if (!step.begun && !step.seen && reachable < needed(step, ups))',
  },
  {
    rule: '没走完就结束',
    what: '说要改、次数用完，没问使用者就往下走',
    from: ': !exhausted(step) && step.seats.every(',
    to: ': step.seats.every(',
  },
  {
    rule: '停因没有能解除它的动作',
    what: '没成的不给换人',
    from: 'const stuck = s.pauses.some(',
    to: "if (seat.state === 'failed') return '不能换'\n  const stuck = s.pauses.some(",
  },
  {
    rule: '点了没有生效',
    what: '点了再改一次，什么也没发生',
    from: "if (decision.op === 'once_more' && exhausted(step)) sendBack(step)",
    to: '',
  },
  {
    rule: '没有事可做也没有停下',
    what: '份数不够时不停下',
    from: "      pauses.push({ reason: 'not_enough', step: step.id })\n    else if",
    to: '      ;\n    else if',
  },
  {
    rule: '没有事可做也没有停下',
    what: '任务建好以后，在等的人变得不合适也不停下',
    from: "if ((seat.state !== 'waiting' || turn.has(step)) &&",
    to: "if (seat.state === 'waiting' && turn.has(step) &&",
  },
  {
    rule: '点了没有生效',
    what: '看过了却不往下走',
    from: "if (decision.op === 'seen') step.seen = true",
    to: '',
  },
  {
    rule: '指给了不合适的人',
    what: '不查经手过另一份',
    from: 'if (work.separate && others',
    to: 'if (!work.separate && others',
  },
  {
    rule: '指给了不合适的人',
    what: '不查做过前面那一步',
    from: 'for (const x of stepsOf(work.not_by))',
    to: 'for (const x of stepsOf([]))',
  },
  {
    rule: '指给了不合适的人',
    what: '不查和前面那一步的模型',
    from: 'if (same(y))\n        return {',
    to: 'if (false as boolean)\n        return {',
  },
  {
    rule: '指给了不合适的人',
    what: '不查同时做的几份的模型',
    from: 'if (rivals.some(same))',
    to: 'if (rivals.every(() => false) && rivals.length > 99)',
  },
  {
    rule: '重放不一样',
    what: '记在算法自己身上，不从事实里算',
    from: '// ---------- 此刻成立的 ----------',
    to: 'let calls = 0\n',
  },
  {
    rule: '轮到使用者看却没有稿',
    what: '保存时不查要看的那一步会不会跳过',
    file: 'check',
    from: 'if (!surelyRan({ ...def, steps: all }, s, id))',
    to: 'if (false as boolean)',
  },
  {
    rule: '给了读不了外部内容的人',
    what: '不查这一份带没带外部内容',
    from: 'if (!role.reads_external && external) return',
    to: 'if (!role.reads_external && w.steps.length > 99) return',
  },
  {
    rule: '超过同时在做的上限',
    what: '不查名额',
    from: 'return workingOf(w) < parallel',
    to: 'return parallel > 0',
  },
  {
    rule: '停着还放行',
    what: '停下时照样建新的',
    from: 'if (s.pauses.length > 0 || run.unreadable !== undefined) return moves',
    to: '',
  },
  {
    rule: '停着还放行',
    what: '停下时照样给人新领',
    from: 'if (w.ended !== null || w.stop || s.pauses.length > 0)',
    to: 'if (w.ended !== null || w.stop)',
  },
  {
    rule: '指给了不合适的人',
    what: '选候补时不看这一批刚选了谁：同一个人顶两份',
    from: 'const whoOf = (x: Seat) => s.backup.get(x) ?? x.who',
    to: 'const whoOf = (x: Seat) => x.who',
  },
  {
    rule: '同一个模型',
    what: '做到一半把登记改成一样，交的时候不查已经交了的那份',
    from: '(x) => x.submission || (pending && !gone(x))',
    to: '(x) => pending && !gone(x)',
  },
  {
    rule: '指给了不合适的人',
    what: '不查在不在项目里',
    from: "if (!role.workspaces.includes(workspace)) return own('不能进这个项目')",
    to: '',
  },
  {
    rule: '没登记模型就收了稿',
    what: '没登记模型的照收',
    from: "if (!role.model) return act === 'ask' ? null : { ...own('还没填用的是什么模型'), register: true }",
    to: 'if (!role.model) return null',
  },
  {
    rule: '停因没有能解除它的动作',
    what: '已经带了外部内容，还因为后面的人不能读而拦',
    from: 'if (fresh && !external) {',
    to: 'if (fresh) {',
  },
  {
    rule: '停因没有能解除它的动作',
    what: '前面有能读的、后面有不能读的，两头一起拦',
    from: 'if (before && !after && !role.reads_external)',
    to: 'if (before && !role.reads_external)',
  },
  {
    rule: '停因没有能解除它的动作',
    what: '跳过的步骤也拿来核模型',
    from: 'x.work !== null && !s.out.has(x))',
    to: 'x.work !== null)',
  },
  {
    rule: '都配合也走不完',
    what: '重做过的稿子，看过了点不了',
    from: "if (d.op === 'seen') return stepState(s, step) === 'owner_turn' ? null",
    to: "if (d.op === 'seen') return stepState(s, step) === 'owner_turn' && step.ups.every((up) => up.seats.every((x) => x.round === 1)) ? null",
  },
  {
    rule: '给 bot 的话带出别处的事',
    what: '对 bot 说了给使用者看的详细原因',
    from: '现在不符合这一份对人选的要求，做不了。请使用者处理`',
    to: '` + why.why',
  },
  {
    rule: '没走完就结束',
    what: '说了就用这一版，看它结论的下一步仍按要改算',
    from: 'if (key === field) return value !== fix',
    to: '',
  },
  {
    rule: '点来点去解不开',
    what: '给一格选好人，旁边选好的又变回原来那位',
    from: "if (decision.op === 'swap' && seat.state === 'waiting') assign(seat, decision.to)",
    to: "if (decision.op === 'swap' && seat.state === 'waiting') {\n    for (const x of step.seats) if (x.state === 'waiting') x.who = x.tried[0] as string\n    assign(seat, decision.to)\n  }",
  },
  {
    rule: '点了没有生效',
    what: '边走边算哪些跳过：页面核对时知道，真正选人时还不知道',
    from: '!s.out.has(x))',
    to: '!s.skipped.has(x))',
  },
  {
    rule: '写下后还有事可做',
    what: '只选一轮：后选上的让前面的又选得上，没有回头看',
    from: 'for (let size = -1; size !== backup.size; ) {\n    size = backup.size\n',
    to: '{\n',
  },
  {
    rule: '让他补填也没用',
    what: '没登记模型的一律说请补填，不管是不是因为这个被拒',
    from: "if (act === 'continue' && why.register)",
    to: "if (act === 'continue' && !role.model)",
  },
]
/** 有几条要改两处才算弄坏。 */
const ALSO: Record<string, [from: string, to: string]> = {
  '边走边算哪些跳过：页面核对时知道，真正选人时还不知道': [
    "if (seat.state !== 'failed') return unfit(s, step, seat, role, 'take')",
    "if (seat) return unfit(s, step, seat, role, 'take')",
  ],
  '记在算法自己身上，不从事实里算': ['deadline: w.deadline,', 'deadline: w.deadline + calls++,'],
  '已经带了外部内容，还因为后面的人不能读而拦': [
    'if (after && !before && role.reads_external)',
    'if (after && role.reads_external)',
  ],
  '前面有能读的、后面有不能读的，两头一起拦': [
    'if (after && !before && role.reads_external)',
    'if (after && role.reads_external)',
  ],
}

const SRC = new URL('../src/flows/', import.meta.url)
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const swapOnce = (text: string, from: string, to: string): string => {
  const parts = text.split(from)
  if (parts.length !== 2)
    throw new Error(`算法改过了，这一处原文要跟着改（找到 ${parts.length - 1} 处）：\n${from}`)
  return parts.join(to)
}

async function broken(b: Break): Promise<Algo> {
  const file = b.file ?? 'next'
  let text = swapOnce(readFileSync(new URL(`${file}.ts`, SRC), 'utf8'), b.from, b.to)
  const also = ALSO[b.what]
  if (also) text = swapOnce(text, ...also)
  text = text.replace(/from '(\.[^']+)'/g, (_, path: string) => `from '${new URL(path, SRC).href}'`)
  // 一个版本一个目录：Bun 记着目录里有过哪些文件，后写进去的找不到。
  const dir = mkdtempSync(join(tmpdir(), 'flow-broken-'))
  dirs.push(dir)
  const out = join(dir, `${file}.ts`)
  writeFileSync(out, text)
  return { ...REAL, ...((await import(out)) as Partial<Algo>) }
}

/** 从固定的种子起找，找到这一条报错为止。别的条先报错的不算，接着找。 */
function find(rule: Rule, algo: Algo): Failure | null {
  for (let seed = 1; seed <= 1200; seed++) {
    const failure = tryBroken(seed, algo, false)
    if (failure?.rule === rule) return failure
  }
  return null
}

const BROKEN_FILES = 3
export function brokenRuns(file: number): void {
  describe(`故意改坏第 ${file} 份`, () => {
    test('每一条检查至少有一个改坏的版本', () => {
      expect(RULES.filter((rule) => !BREAKS.some((b) => b.rule === rule))).toEqual([])
    })
    for (const [i, b] of BREAKS.entries())
      if (i % BROKEN_FILES === file - 1)
        test(
          `${b.what} → ${b.rule}`,
          async () => {
            const algo = await broken(b)
            const found = find(b.rule, algo)
            expect(found?.rule).toBe(b.rule)
            // 同一个种子，没改坏的过得去。
            expect(tryBroken(found?.seed as number)).toBeNull()
          },
          { timeout: 60_000 },
        )
  })
}
