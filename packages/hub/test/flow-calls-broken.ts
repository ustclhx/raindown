import { type Break, brokenSuite } from './broken-source.ts'
import {
  CALL_RULES,
  type CallBase,
  type CallRule,
  callBase,
  calls,
  dropCalls,
} from './flow-calls.ts'

/** 随机叫人的每一条检查，各有一个故意弄坏的版本。 */
const BREAKS: Break<CallRule>[] = [
  {
    rule: '轮到的不是领下一件会拿到的',
    what: '排在前面的普通任务不算占份数',
    near: 15,
    edits: [['wake/flow-turns.ts', '      left--\n', '      if (run_id !== undefined) left--\n']],
  },
  {
    rule: '轮到了却没叫',
    what: '只在刚轮到的那一刻叫，之后登记了通知、又通了的不管',
    edits: [
      [
        'wake/flow-turns.ts',
        'if (ready(runs, who, ups.get(who)).size > 0 && o.canCall(who)) o.call(who)',
        'if (give.length > 0 && ready(runs, who, ups.get(who)).size > 0 && o.canCall(who)) o.call(who)',
      ],
    ],
  },
  {
    rule: '一次叫多了',
    what: '补发不计次数',
    near: 6,
    edits: [['wake/state.ts', 'sent: t.sent + 1, called: true', 'sent: 1, called: true']],
  },
  {
    rule: '重新轮到编号没换',
    what: '编号跟着待领的那一条走，不跟着这一次',
    edits: [['wake/state.ts', 'id: newNotificationId(),', 'id: String(seq),']],
  },
  {
    rule: '催过还叫',
    what: '提醒过使用者的照样补发',
    near: 6,
    edits: [['wake/flow-turns.ts', 'turn.called || told(task_id, turn)', 'turn.called']],
  },
  {
    rule: '不该叫也叫了',
    what: '有人的设置读不出来时照样叫',
    edits: [
      [
        'wake/flow-turns.ts',
        '.filter((run) => !run.unreadable)',
        '.filter((run) => run.free < 99)',
      ],
      ['wake/flow-turns.ts', 'if (run?.unreadable && ', 'if (run === undefined && '],
      ['wake/flow-turns.ts', ' || flows.waiting(run).unreadable', ''],
    ],
  },
  {
    rule: '普通任务没人叫',
    what: '工作流让开以后，只等普通任务自己的事件',
    near: 2000006,
    edits: [
      ['wake/flow-turns.ts', '&& !o.settling(who, x.seq))) o.call(who)', '&& at < 0)) o.call(who)'],
    ],
  },
  {
    rule: '收回的编号又算数',
    what: '有人的设置读不出来时，占满、停下的也不收回',
    near: 5,
    edits: [
      ['wake/flow-turns.ts', '(isFull(who) || (run.stopped && !held))', 'isFull(who) === null'],
    ],
  },
  {
    rule: '停在没人被叫',
    what: '占满过的人，空出来以后一直不再轮',
    edits: [
      [
        'wake/service.ts',
        'resting: (role) => reviews.has(role) ||',
        "resting: (role) => typeof state.openedAt(role) === 'number' ||",
      ],
    ],
  },
  {
    rule: '服务出错',
    what: '谁来交都说模型对不上',
    edits: [
      [
        'flows/service.ts',
        'if (unfit !== null) return fail(',
        "if (unfit === null) return fail('failure', 'model_mismatch', '模型对不上')\n          if (unfit !== null) return fail(",
      ],
    ],
  },
]

export const CALLS = {
  what: '叫人',
  breaks: BREAKS,
  rules: CALL_RULES,
  base: callBase,
  drop: dropCalls,
  run: calls,
  from: (m: { calls: typeof calls }) => m.calls,
  module: 'flow-calls',
  files: 2,
}
export const brokenCalls = (file: number) => brokenSuite<CallRule, CallBase>(file, CALLS)
