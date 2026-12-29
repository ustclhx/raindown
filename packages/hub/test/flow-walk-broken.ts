import { type Break, brokenSuite } from './broken-source.ts'
import { dropBase, WALK_RULES, type WalkBase, type WalkRule, walk, walkBase } from './flow-walk.ts'

/** 随机完整运行的每一条检查，各有一个故意弄坏的版本。 */
const BREAKS: Break<WalkRule>[] = [
  {
    rule: '该走的没走',
    what: '交了结果，下一步没有一起写',
    edits: [
      ['flows/service.ts', 'return ok(draftsNow(facts, roles, policy, when))', 'return ok([])'],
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
    rule: '图和账本对不上',
    what: '图上不写第几轮',
    edits: [['ui/canvas-model.ts', 'only !== undefined && only.round > 1', 'only === null']],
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
    what: '轮到使用者看，提醒算不出编号',
    near: 2,
    edits: [
      [
        'flows/service.ts',
        'inputs.some((i) => i.submission_id === f.submission_id)',
        'inputs.length > 99',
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
        'if (ready(runs, who, ups.get(who)).size > 0 && o.canCall(who)) o.call(who)',
        'if (who.length > 99) o.call(who)',
      ],
    ],
  },
  {
    rule: '叫来了却领不到',
    what: '停着、人不合适的也照样叫',
    near: 4,
    edits: [
      [
        'delivery/queue.ts',
        "o.refuse(task, principal, 'claim', undefined) !== null",
        "o.refuse(task, principal, 'claim', undefined)?.code === 'flow_full'",
      ],
    ],
  },
  {
    rule: '催早了',
    what: '催领从任务建好算起，不从轮到它算起',
    near: 4,
    edits: [['wake/service.ts', ': at - Date.parse(turn.at)', ': at - Date.parse(round.ts)']],
  },
  {
    rule: '没轮到也催',
    what: '没轮到的，从任务建好算起',
    near: 6,
    edits: [
      [
        'wake/service.ts',
        'return turn === undefined || sender.settling(role, round.seq)',
        'if (turn === undefined) return at - Date.parse(round.ts)\n        return sender.settling(role, round.seq)',
      ],
    ],
  },
  {
    rule: '到时没催',
    what: '没登记通知的人不催',
    near: 104,
    edits: [
      [
        'wake/service.ts',
        'return turn === undefined || sender',
        'return turn === undefined || !roleNow(role)?.wake || sender',
      ],
    ],
  },
  {
    rule: '读不出来当成人不在了',
    what: '设置读不出来，照样当成人不合适',
    near: 2,
    edits: [['flows/service.ts', '...(unreadable.length > 0 ? { unreadable } : {}),', '']],
  },
  {
    rule: '到了时限没停',
    what: '设置读不出来时，时限也不看了',
    near: 3,
    edits: [
      [
        'flows/service.ts',
        'if (made.ok && !stuck(run_id, made.data.lost)) continue',
        'if (made.ok && (!stuck(run_id, made.data.lost) || factsOf(run_id)?.unreadable)) continue',
      ],
    ],
  },
  {
    rule: '日报带出了工作流',
    what: '日报里不记算进了工作流',
    near: 102,
    edits: [
      [
        'reports/daily.ts',
        '(kind) => counted.has(kind)',
        "(kind) => kind !== 'flow' && counted.has(kind)",
      ],
    ],
  },
]

export const WALKS = {
  what: '完整运行',
  breaks: BREAKS,
  rules: WALK_RULES,
  base: walkBase,
  drop: dropBase,
  run: walk,
  from: (m: { walk: typeof walk }) => m.walk,
  module: 'flow-walk',
  files: 4,
}
export const brokenWalks = (file: number) => brokenSuite<WalkRule, WalkBase>(file, WALKS)
