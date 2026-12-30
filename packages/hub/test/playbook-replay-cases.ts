/**
 * 12 件复查：照真实用过的样子编的，名字和数字全是虚构（add-playbook-flows 6.3）。`want` 是事先定好的结果，测试逐项照它核；
 * 对不上先查程序，不改这张表。
 */

export type Answer = '达到' | '没达到' | '没读到数据'

export interface Want {
  /** 这一件自己开了几次。 */
  starts: number
  /** 记了几次没开成。 */
  missed: number
  /** 交来的选项；没有开的是 null。 */
  picked: Answer | null
  verdict: '符合预期' | '和预期不同' | null
  /** 本人收件箱里有几条说的是它。 */
  inbox: number
  /** 总入口按编号读到的状态；本人开的它读不到，是 null。 */
  entry: '走完了，符合预期' | '走完了，和预期不同' | '没开成，上一次还没走完' | null
  /** 那天的日报写了几行。 */
  daily: number
}

export interface ReplayCase {
  n: number
  page: string
  /** 做法页里写的要做什么。 */
  what: string
  opened: 'user_web' | 'user' | 'entry' | 'every'
  /** 自己开始的：12 月 28 日（周一）几点。 */
  at?: string
  /** 又触发的是前面哪一件：不多开，还是那一次。 */
  again?: number
  answer?: { state: Answer; note: string }
  /** 第一次交的时候漏读必读页。 */
  skips_reading?: true
  want: Want
}

const met = { picked: '达到', verdict: '符合预期' } as const
const unmet = { picked: '没达到', verdict: '和预期不同' } as const
const no_data = { picked: '没读到数据', verdict: '和预期不同' } as const
const quiet = { missed: 0, inbox: 0, daily: 0 } as const
const once = { starts: 1, ...quiet } as const

export const CASES: readonly ReplayCase[] = [
  {
    ...{ n: 1, page: 'appeal-reply', opened: 'user_web' },
    what: '申诉提交满 7 天，看有没有答复',
    answer: { state: '没达到', note: '仍在处理，没有答复' },
    want: { ...once, ...unmet, entry: null },
  },
  {
    ...{ n: 2, page: 'launch-21-days', opened: 'entry' },
    what: '上线 21 天，核两页有没有收录和一周的访问',
    answer: { state: '达到', note: '两页都收录了，一周访问 36 次' },
    want: { ...once, ...met, entry: '走完了，符合预期' },
  },
  {
    ...{ n: 3, page: 'outside-review', opened: 'entry' },
    what: '等外部审核满一周，再问一次到哪了',
    answer: { state: '没读到数据', note: '对方的状态页打不开' },
    want: { ...once, ...no_data, entry: '走完了，和预期不同' },
  },
  {
    ...{ n: 4, page: 'launch-30-days', opened: 'entry' },
    what: '上线 30 天，三条都满足才算达到',
    skips_reading: true,
    answer: { state: '没达到', note: '三条里满足两条，差注册数' },
    want: { ...once, ...unmet, entry: '走完了，和预期不同' },
  },
  {
    ...{ n: 5, page: 'launch-30-days', opened: 'entry', again: 4 },
    what: '第 4 件在另一处又触发一次，重发号一样',
    want: { ...quiet, starts: 0, ...unmet, entry: '走完了，和预期不同' },
  },
  {
    ...{ n: 6, page: 'feature-3-days', opened: 'user' },
    what: '新功能跑满 3 天，验收',
    answer: { state: '达到', note: '三天没有报错' },
    want: { ...once, ...met, entry: null },
  },
  {
    ...{ n: 7, page: 'side-by-side-7-days', opened: 'entry' },
    what: '7 天并列试跑，对四个数',
    skips_reading: true,
    answer: { state: '没读到数据', note: '四个数里退款数取不到' },
    want: { ...once, ...no_data, entry: '走完了，和预期不同' },
  },
  {
    ...{ n: 8, page: 'keep-or-stop', opened: 'entry' },
    what: '上线 30 天几乎没有访问，看停不停',
    answer: { state: '没达到', note: '30 天访问 4 次，建议停，由你定' },
    want: { ...once, ...unmet, entry: '走完了，和预期不同' },
  },
  {
    ...{ n: 9, page: 'two-sites-impressions', opened: 'every', at: '09:00' },
    what: '复看两个站的曝光',
    skips_reading: true,
    answer: { state: '没读到数据', note: '只读到一个站' },
    want: { starts: 1, missed: 0, ...no_data, inbox: 1, entry: '走完了，和预期不同', daily: 1 },
  },
  {
    ...{ n: 10, page: 'two-sites-impressions', opened: 'every', at: '09:00', again: 9 },
    what: '第 9 件的同一个计划时刻，中枢重启后又触发',
    want: { starts: 0, missed: 0, ...no_data, inbox: 1, entry: '走完了，和预期不同', daily: 1 },
  },
  {
    ...{ n: 11, page: 'redesign-30-days', opened: 'every', at: '09:10' },
    what: '改版满 30 天，验收',
    answer: { state: '达到', note: '转化没有下降' },
    want: { ...once, ...met, entry: '走完了，符合预期' },
  },
  {
    ...{ n: 12, page: 'weekly-review', opened: 'every', at: '09:20' },
    what: '每周例行复查，到点时上一次还没走完',
    want: {
      ...{ starts: 0, missed: 1, picked: null, verdict: null },
      ...{ inbox: 1, entry: '没开成，上一次还没走完', daily: 1 },
    },
  },
]
