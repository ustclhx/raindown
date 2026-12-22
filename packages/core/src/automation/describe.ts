import { type AutomationRule, ruleDeliverable } from './schema.ts'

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

/** 同类规则共有的三条限制，写死，不能配置。 */
export const RULE_FIXED_LIMITS =
  '同类同时只开一张、只触发一跳（自动开的任务和角色写的数据都不再触发规则）、不响应自己的产物'

export function ruleWhenText(rule: AutomationRule): string {
  const w = rule.when
  switch (w.on) {
    case 'data':
      return `数据源 ${w.source} 进数据时`
    case 'delivered':
      return '有人交了结果单时'
    case 'schedule':
      if (w.every_minutes !== undefined) {
        return w.every_minutes % 60 === 0
          ? `每 ${w.every_minutes / 60} 小时（在项目 ${w.workspace}）`
          : `每 ${w.every_minutes} 分钟（在项目 ${w.workspace}）`
      }
      if (w.daily_at !== undefined) return `每天 ${w.daily_at}（在项目 ${w.workspace}）`
      if (w.weekly !== undefined) {
        return `每${WEEKDAY_TEXT[w.weekly.day]} ${w.weekly.at}（在项目 ${w.workspace}）`
      }
      return `定时（在项目 ${w.workspace}）`
  }
}

export function ruleIfText(rule: AutomationRule): string {
  const c = rule.if
  const only = 'subject' in c && c.subject !== undefined ? `（只看对象 ${c.subject}）` : ''
  switch (c.check) {
    case 'consecutive_failures':
      return `连续失败 ${c.n} 次${only}`
    case 'threshold':
      return `${c.field} 连续 ${c.n} 次${OP_TEXT[c.op]} ${c.value}${only}`
    case 'deliverable_is':
      return `交付约定是 ${c.names.join('、')} 之一`
    case 'always':
      return '每次都'
  }
}

const OPEN_TEXT = { triage: '分诊任务', review: '审查任务', task: '定时任务' } as const

export function ruleThenText(rule: AutomationRule): string {
  return `开一张只读的${OPEN_TEXT[rule.then.open]}（约定 ${ruleDeliverable(rule)}，每天最多 ${rule.per_day} 张）：${rule.then.goal}`
}

/** 一条规则的三句话，一行。 */
export const describeRule = (rule: AutomationRule): string =>
  `${rule.id}：${ruleWhenText(rule)}；${ruleIfText(rule)}；${ruleThenText(rule)}`
