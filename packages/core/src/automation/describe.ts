import type { PlaybookEvery } from '../flows/steps.ts'
import { type AutomationRule, RULE_DEFAULT_DELIVERABLE } from './schema.ts'

/**
 * 规则的三句话（add-observations-and-triage D9、D18）：什么时候、满足什么、做什么。命令行与网页角色页共用。
 */

const WEEKDAY_TEXT = {
  mon: '周一',
  tue: '周二',
  wed: '周三',
  thu: '周四',
  fri: '周五',
  sat: '周六',
  sun: '周日',
} as const

const OP_TEXT = { gt: '大于', gte: '不小于', lt: '小于', lte: '不大于' } as const

/** 所有规则共有的固定限制，写死，不能配置（命令行与网页角色页共用这一句）。 */
export const RULE_FIXED_LIMITS =
  '同一件事没处理完不会重复建；自动建的任务和角色写的数据不会再触发规则，也不会因为自己交的结果而触发。'

/** 几点开始；定时规则和做法页的 `every` 同一种说法。 */
export function scheduleText(
  w: PlaybookEvery | Extract<AutomationRule['when'], { on: 'schedule' }>,
): string {
  if ('every_minutes' in w && w.every_minutes !== undefined)
    return w.every_minutes % 60 === 0
      ? `每 ${w.every_minutes / 60} 小时`
      : `每 ${w.every_minutes} 分钟`
  if ('daily_at' in w && w.daily_at !== undefined) return `每天 ${w.daily_at}`
  if ('weekly' in w && w.weekly !== undefined)
    return `每${WEEKDAY_TEXT[w.weekly.day]} ${w.weekly.at}`
  return '定时'
}

export function ruleWhenText(rule: AutomationRule): string {
  const w = rule.when
  switch (w.on) {
    case 'data':
      return `数据源 ${w.source} 收到新数据时`
    case 'delivered':
      return '有人交了结果单时'
    case 'schedule':
      return `${scheduleText(w)}（在项目 ${w.workspace}）`
  }
}

/** 名字列成"A、B 或 C"。 */
const orList = (names: readonly string[]): string =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join('、')} 或 ${names.at(-1)}`

/** `titleOf`：把交付约定的名字换成显示用的标题（网页传；命令行不传，显示名字）。 */
export function ruleIfText(
  rule: AutomationRule,
  titleOf: (name: string) => string = (n) => n,
): string {
  const c = rule.if
  const only = 'subject' in c && c.subject !== undefined ? `（只看对象 ${c.subject}）` : ''
  switch (c.check) {
    case 'consecutive_failures':
      return `连续失败 ${c.n} 次${only}`
    case 'threshold':
      return `${c.field} 连续 ${c.n} 次${OP_TEXT[c.op]} ${c.value}${only}`
    case 'deliverable_is':
      return `交付约定是 ${orList(c.names.map(titleOf))}`
    case 'knowledge_signals':
      return '有新的知识线索（搜不到、被退回、报上来的问题这类）'
    case 'always':
      return '总是'
  }
}

const OPEN_TEXT = { triage: '分诊任务', review: '审查任务', task: '定时任务' } as const

export function ruleThenText(
  rule: AutomationRule,
  titleOf: (name: string) => string = (n) => n,
): string {
  const { open, playbook, goal } = rule.then
  const by =
    playbook === undefined
      ? `交付约定：${titleOf(RULE_DEFAULT_DELIVERABLE[open])}`
      : `做法：${playbook}`
  return `建一张只读的${OPEN_TEXT[open]}（${by}）：${goal}`
}

/** 一条规则的三句话加每天上限，一行（命令行用）。 */
export const describeRule = (rule: AutomationRule): string =>
  `${rule.id}：${ruleWhenText(rule)}；${ruleIfText(rule)}；${ruleThenText(rule)}；每天最多 ${rule.per_day} 张`
