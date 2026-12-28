import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dropBase, WALK_RULES, type WalkBase, type WalkRule, walk, walkBase } from './flow-walk.ts'

/**
 * 证明随机完整运行的每一条检查都有用：把中枢的源码整个抄一份、故意改坏一处再跑，对应的那一条必须报错；
 * 同一个种子，没改坏的过得去。改动写成"原文换成什么"，源码改了、原文对不上时这里会失败，跟着改就行。
 */

interface Break {
  rule: WalkRule
  what: string
  /** `packages/hub/src/` 下的哪个文件，原文换成什么。 */
  edits: [file: string, from: string, to: string][]
  /** 上次在哪个种子抓到的，先试它；抓不到再从头找。 */
  near?: number
}

const BREAKS: Break[] = [
  {
    rule: '该走的没走',
    what: '交了结果，下一步没有一起写',
    edits: [
      [
        'flows/service.ts',
        'return draftsNow(factsOf(run_id, people, pending) as RunFacts, roles, made, when)',
        'return ok([])',
      ],
    ],
  },
  {
    rule: '停下了却没有能点的',
    what: '到了时限，不给"再等等"',
    near: 3,
    edits: [
      [
        'flows/view.ts',
        "return [{ op: 'more_time', blocked: problemOf({ op: 'more_time', hours: 1 }) }]",
        'return []',
      ],
    ],
  },
  {
    rule: '没停也没结束，又没有谁能动',
    what: '停下了，页面上不写',
    near: 9,
    edits: [['flows/view.ts', 'pauses: state.pauses.map(', 'pauses: state.pauses.slice(9).map(']],
  },
  {
    rule: '写着能点，点了不行',
    what: '不要这一份，不看少了够不够',
    edits: [
      [
        'flows/view.ts',
        "{ op: 'drop', blocked: problemOf({ op: 'drop', ...at }) }",
        "{ op: 'drop', blocked: null }",
      ],
    ],
  },
  {
    rule: '写着不能点，点了却行',
    what: '写的时候不再核这个决定成不成立',
    near: 2,
    edits: [
      [
        'flows/service.ts',
        'if (problem !== null) return',
        "if (problem !== null && d.op !== 'drop') return",
      ],
    ],
  },
  {
    rule: '结束了还有没做完的',
    what: '停掉一次运行，没有取消手上的任务，账本也没拦',
    near: 26,
    edits: [
      [
        'flows/apply-moves.ts',
        '...moves.cancel.map(',
        '...(moves.finish === null ? moves.cancel : []).map(',
      ],
      [
        'ledger/flow-checks.ts',
        ') === undefined\n          ? null',
        ') !== null\n          ? null',
      ],
    ],
  },
  {
    rule: '多出一张没人管的任务',
    what: '前面的要重做，后面正在做的没有取消',
    edits: [
      [
        'flows/apply-moves.ts',
        '...moves.cancel.map(',
        '...(moves.finish === null ? [] : moves.cancel).map(',
      ],
    ],
  },
  {
    rule: '重建以后不一样',
    what: '投影里记了不是从事件来的东西',
    edits: [
      [
        'ledger/flow.ts',
        'flowSeats(e.payload.definition),',
        'flowSeats(e.payload.definition) + Math.floor(Math.random() * 1e9),',
      ],
    ],
  },
  {
    rule: '看到了别人的',
    what: '按页读长文，不看是不是给它看的',
    near: 2,
    edits: [['flows/doc.ts', ' || !given.includes(submission_id)', ' || given.length > 99']],
  },
  {
    rule: '看得出别人有动静',
    what: '说明里带着这次运行一共交了几份',
    near: 45,
    edits: [
      ['flows/doc.ts', 'round: r.round,\n    ask,', 'round: r.round + sheets.length,\n    ask,'],
    ],
  },
  {
    rule: '话里带出了别人',
    what: '说名额满了时，写出是谁在做',
    near: 29,
    edits: [
      [
        'flows/service.ts',
        'const { step, seat } = at\n      return refusalOf(',
        `const { step, seat } = at
      const busy = readRun(facts, now())
        .steps.flatMap((s) => s.seats)
        .filter((s) => s.state === 'working' && s.who !== role.id)
      if (act === 'claim' && busy.length >= facts.definition.limits.parallel)
        return { code: 'flow_full', message: '正在做的是 ' + busy.map((s) => s.who) }
      return refusalOf(`,
      ],
    ],
  },
  {
    rule: '给使用者的话里有编号',
    what: '停因里写了任务编号，没写名字',
    near: 22,
    edits: [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 这是源码原文
      ['flows/view.ts', '`${called(seat.who)} ${seat.why}`', '`${seat.task_id} ${seat.why}`'],
    ],
  },
  {
    rule: '作废的还写得进去',
    what: '不看页面是不是旧的',
    near: 7,
    edits: [
      ['flows/service.ts', 'if (seen !== facts.seq)', 'if (seen > facts.seq)'],
      [
        'flows/service.ts',
        'payload: { run_id, seen, ...d }',
        'payload: { run_id, seen: facts.seq, ...d }',
      ],
    ],
  },
  {
    rule: '重发又走了一次',
    what: '每次上报都当成新的重发号',
    near: 6,
    edits: [
      [
        'delivery/service.ts',
        "=> submitKey({ idempotencyKey, digest: '' })",
        "=> submitKey({ idempotencyKey: idempotencyKey + Math.random(), digest: '' })",
      ],
    ],
  },
  {
    rule: '出错时写了一半',
    what: '交结果和下一步分两次写',
    near: 2,
    edits: [
      [
        'delivery/service.ts',
        '        ...next.data,\n      ]\n      const written = ledger.appendMany(drafts, {',
        '      ]\n      const written = ledger.appendMany(drafts, {',
      ],
      [
        'delivery/service.ts',
        'if (!written.ok) return unwritten(written, next.data)\n      const after = ',
        "if (!written.ok) return unwritten(written, next.data)\n      const rest = ledger.appendMany(next.data, { actor: 'hub', at })\n      if (!rest.ok) return rest\n      const after = ",
      ],
    ],
  },
  {
    rule: '收件箱和现在对不上',
    what: '事情处理完了，提醒没有关',
    near: 3,
    edits: [
      [
        'inbox/reactor.ts',
        '.filter((i) => !want.some((w) => w.item_id === i.id))',
        ".filter((i) => run.state !== 'running' && !want.some((w) => w.item_id === i.id))",
      ],
    ],
  },
  {
    rule: '服务出错',
    what: '连着两步都是使用者来看，后一步的提醒算不出编号',
    near: 21,
    edits: [
      [
        'flows/service.ts',
        "f.decision.op === 'seen' && after.includes(f.decision.step)",
        "f.decision.op === 'seen' && after.length > 99",
      ],
    ],
  },
  {
    rule: '都配合也走不完',
    what: '谁来交都说模型对不上',
    edits: [
      [
        'flows/service.ts',
        'if (unfit !== null) return fail(',
        "if (unfit === null) return fail('failure', 'model_mismatch', '模型对不上')\n          if (unfit !== null) return fail(",
      ],
    ],
  },
  {
    rule: '没有人领得到',
    what: '轮到了，没有去叫',
    edits: [
      [
        'wake/flow-turns.ts',
        'for (const who of new Set(give.map((r) => r.who))) o.call(who)',
        'for (const who of new Set(give.map((r) => r.who))) if (who.length > 99) o.call(who)',
      ],
    ],
  },
  {
    rule: '叫来了却领不到',
    what: '停着、人不合适的也照样叫',
    near: 4,
    edits: [
      ['wake/flow-turns.ts', "r.may === 'no' || (r.may === 'slot' && free <= 0)", 'free <= 0'],
      ['wake/flow-turns.ts', 'r.may !== may ||', "(r.may === 'go_on') !== (may === 'go_on') ||"],
    ],
  },
  {
    rule: '催早了',
    what: '催领从任务建好算起，不从轮到它算起',
    near: 4,
    edits: [
      [
        'wake/service.ts',
        '!byTurns(task) ? Date.parse(round.ts) : (state.turnAt(round.seq) ?? null)',
        '!byTurns(task) || state.turnAt(round.seq) ? Date.parse(round.ts) : null',
      ],
    ],
  },
  {
    rule: '没轮到也催',
    what: '没轮到的，从任务建好算起',
    near: 4,
    edits: [
      [
        'wake/service.ts',
        '(state.turnAt(round.seq) ?? null)',
        '(state.turnAt(round.seq) ?? Date.parse(round.ts))',
      ],
    ],
  },
  {
    rule: '到时没催',
    what: '没登记通知的人不催',
    near: 2,
    edits: [
      [
        'wake/service.ts',
        '      if (since === null) return null\n      // 设置',
        '      if (since === null || !roleNow(role)?.wake) return null\n      // 设置',
      ],
    ],
  },
  {
    rule: '读不出来当成人不在了',
    what: '设置读不出来，照样当成人不合适',
    near: 2,
    edits: [['flows/service.ts', '...(unreadable ? { unreadable } : {})', '']],
  },
  {
    rule: '日报带出了工作流',
    what: '日报里不记算进了工作流',
    near: 4,
    edits: [
      [
        'reports/daily.ts',
        '(kind) => counted.has(kind)',
        "(kind) => kind !== 'flow' && counted.has(kind)",
      ],
    ],
  },
]

const PACKAGES = join(import.meta.dir, '../..')
const swapOnce = (text: string, from: string, to: string): string => {
  const parts = text.split(from)
  if (parts.length !== 2)
    throw new Error(`源码改过了，这一处原文要跟着改（找到 ${parts.length - 1} 处）：\n${from}`)
  return parts.join(to)
}

const dirs: string[] = []
/** 抄一份中枢的源码和测试夹具，改坏，再从那一份里取随机运行；别的包仍用原来的。 */
async function broken(b: Break): Promise<typeof walk> {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-broken-'))
  dirs.push(dir)
  const hub = join(dir, 'packages/hub')
  mkdirSync(hub, { recursive: true })
  for (const name of ['core', 'mcp', 'ui', 'cli'])
    symlinkSync(join(PACKAGES, name), join(dir, 'packages', name))
  symlinkSync(join(PACKAGES, '../node_modules'), join(dir, 'node_modules'))
  symlinkSync(join(PACKAGES, 'hub/node_modules'), join(hub, 'node_modules'))
  cpSync(join(PACKAGES, 'hub/package.json'), join(hub, 'package.json'))
  cpSync(join(PACKAGES, 'hub/src'), join(hub, 'src'), { recursive: true })
  for (const name of [
    'flow-walk',
    'flow-hub-fixtures',
    'ledger-helpers',
    'roles-fixtures',
    'server-fixtures',
  ])
    cpSync(join(PACKAGES, `hub/test/${name}.ts`), join(hub, `test/${name}.ts`))
  for (const [file, from, to] of b.edits) {
    const path = join(hub, 'src', file)
    writeFileSync(path, swapOnce(readFileSync(path, 'utf8'), from, to))
  }
  return ((await import(join(hub, 'test/flow-walk.ts'))) as { walk: typeof walk }).walk
}

const FILES = 4
/** 找到这一条报错为止最多试几个种子。 */
const TRIES = 60

export function brokenWalks(file: number): void {
  describe(`故意弄坏第 ${file} 份`, () => {
    let base: WalkBase
    beforeAll(async () => {
      base = await walkBase()
    }, 30_000)
    afterAll(() => {
      dropBase(base)
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    })
    test('每一条检查都有一个弄坏的版本', () => {
      expect(WALK_RULES.filter((rule) => !BREAKS.some((b) => b.rule === rule))).toEqual([])
    })
    for (const [i, b] of BREAKS.entries())
      if (i % FILES === file - 1)
        test(`${b.what} → ${b.rule}`, async () => {
          const bad = await broken(b)
          const other: string[] = []
          for (const seed of [b.near ?? 1, ...Array.from({ length: TRIES }, (_, n) => n + 1)]) {
            const e = await bad(base, seed).then(
              () => null,
              (x) => x as Error & { rule?: WalkRule },
            )
            if (e === null) continue
            if (e.rule !== b.rule) {
              other.push(`${seed} ${e.message.split('\n')[0]?.slice(0, 200)}`)
              continue
            }
            await walk(base, seed)
            return
          }
          throw new Error(`${TRIES} 个种子都没有报"${b.rule}"，报的是：\n${other.join('\n')}`)
        }, 90_000)
  })
}
