import { parseDocument } from 'yaml'
import type { DeliverableSpecInput, PinnedDeliverable } from './types.ts'
import { deliverableVersion, withDeliverableDefaults } from './version.ts'

/** 随程序自带的三份交付约定（add-playbook-flows F10）：没有写做法的任务用它们。 */

/** 默认交付约定（add-delivery-tasks D2），与设计文档里的默认文件逐字一致，可直接被 `loadDeliverable` 加载。 */
export const GENERAL_DELIVERABLE_YAML = `# 通用交付约定：交结果时要填什么、怎么检查。
# 必填项交齐就自动完成。想每张都亲自看，在 checks 里加一条 checker: human_confirm；
# 只想亲自看某一张，建任务时勾上"我要亲自看"。
# 改这个文件只影响之后新建的任务，已经建好的任务用建任务时固定的那一份。
title: 通用交付
description: 适合大多数一次性的工作，交的时候说清产出在哪。
fields:
  - name: output
    label: 产出在哪
    help: 例如文件位置、页面地址或提交编号，写一句话说清楚
    type: text
    max_length: 2000
  - name: evidence
    label: 证据线索
    help: 能帮人核对的线索，一行一条：网址、commit:<提交编号> 或 path:<相对路径>
    type: evidence
    max_items: 5
checks:
  - checker: required_fields
    params:
      fields: [output]
observation: null
`

/**
 * 分诊约定（add-observations-and-triage D14）：自动化开的分诊任务缺省用它。发生了什么、影响、可能的原因、
 * 建议的修法，交上来等使用者确认。可直接被 `loadDeliverable` 加载。
 */
export const TRIAGE_DELIVERABLE_YAML = `# 分诊交付约定：数据源出了异常、自动化开出分诊任务时用它。
# 改这个文件只影响之后新开的任务，已经开好的任务用开任务时固定的那一份。
title: 分诊
description: 数据源出了异常时，说清发生了什么、影响多大、可能的原因和建议的修法，交给你确认。
fields:
  - name: what_happened
    label: 发生了什么
    help: 用一两句话说清看到的异常，例如哪段时间、哪类数据不对
    type: text
    max_length: 2000
  - name: impact
    label: 影响
    help: 谁、哪些功能受影响，有多严重
    type: text
    max_length: 2000
  - name: likely_cause
    label: 可能的原因
    help: 按可能性从大到小写，说明依据
    type: text
    max_length: 2000
  - name: suggested_fix
    label: 建议的修法
    help: 要改代码、配置、规范或技能的，请另外用 task_propose 提建议
    type: text
    max_length: 2000
checks:
  - checker: required_fields
    params:
      fields: [what_happened, impact, likely_cause, suggested_fix]
  - checker: human_confirm
    params:
      prompt: 看一眼诊断说不说得通，再决定要不要按建议去改
observation: null
`

/** 审查约定（D14、D15）：自动化开的审查任务缺省用它。结论和意见，供原任务的负责人参考。 */
export const REVIEW_DELIVERABLE_YAML = `# 审查交付约定：有人交了结果单、自动化开出审查任务时用它。
# 改这个文件只影响之后新开的任务，已经开好的任务用开任务时固定的那一份。
title: 审查
description: 看一份交上来的结果单有没有问题，写下结论和意见。
fields:
  - name: conclusion
    label: 审查结论
    type: choice
    options: [没发现问题, 有问题]
  - name: comments
    label: 意见
    help: 有问题时写清是哪里、为什么；没发现问题也可以写看了哪些地方
    type: text
    max_length: 4000
checks:
  - checker: required_fields
    params:
      fields: [conclusion, comments]
  - checker: human_confirm
    params:
      prompt: 看一遍审查结论和意见
observation: null
`

export const BUILTIN_DELIVERABLES = ['general', 'triage', 'review'] as const
export type BuiltinDeliverable = (typeof BUILTIN_DELIVERABLES)[number]
export const isBuiltinDeliverable = (name: string): name is BuiltinDeliverable =>
  (BUILTIN_DELIVERABLES as readonly string[]).includes(name)

const pin = (name: BuiltinDeliverable, yaml: string): PinnedDeliverable => {
  const spec = withDeliverableDefaults(parseDocument(yaml).toJS() as DeliverableSpecInput)
  return { name, version: deliverableVersion(spec), spec }
}
const PINNED: Readonly<Record<BuiltinDeliverable, PinnedDeliverable>> = {
  general: pin('general', GENERAL_DELIVERABLE_YAML),
  triage: pin('triage', TRIAGE_DELIVERABLE_YAML),
  review: pin('review', REVIEW_DELIVERABLE_YAML),
}
export const builtinDeliverable = (name: BuiltinDeliverable): PinnedDeliverable => PINNED[name]
