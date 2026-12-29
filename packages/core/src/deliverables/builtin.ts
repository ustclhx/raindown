import { parseDocument } from 'yaml'
import { fail, ok, type Result } from '../result.ts'
import type { DeliverableSpecInput, PinnedDeliverable } from './types.ts'
import { deliverableVersion, withDeliverableDefaults } from './version.ts'

/** 随程序自带的三份交付约定（add-playbook-flows F10）：没有写做法的任务用它们。 */

/** 默认交付约定（add-delivery-tasks D2）。 */
export const GENERAL_DELIVERABLE_YAML = `title: 通用交付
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
 * 建议的修法，交上来等使用者确认。
 */
export const TRIAGE_DELIVERABLE_YAML = `title: 分诊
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
export const REVIEW_DELIVERABLE_YAML = `title: 审查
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

/** 建议是角色提的，改不了它写的约定，只能重新来。 */
export const retiredSuggestionText = (name: string): string =>
  `这条建议写着已经没有的交付约定 ${name}，批准不了：请驳回；还要做，就把要求写成一页做法，再用它建任务`

/**
 * 升级前写在总入口、规则和建议里的约定名（F10）：自带的名字等同没写，用 `otherwise` 那一份；别的名字已经没有了，
 * 不悄悄换成自带的。
 */
export const writtenDeliverable = (
  name: string | undefined,
  otherwise: BuiltinDeliverable,
): Result<PinnedDeliverable> =>
  name === undefined || isBuiltinDeliverable(name)
    ? ok(PINNED[otherwise])
    : fail(
        'failure',
        'unknown_deliverable',
        `交付约定 ${name} 没有了：config/deliverables/ 里的文件不再生效。把它的要求写成一页做法，再改选那一页`,
        { deliverable: name },
      )
