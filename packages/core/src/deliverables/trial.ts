import type { PinnedDeliverable } from './types.ts'
import { deliverableVersion, withDeliverableDefaults } from './version.ts'

/**
 * 试单用的内置交付约定（add-role-claims D13）：写在代码里，不读 `config/deliverables/`，
 * 版本固定。字段 `code`（暗号）与 `denied`（读诱饵时被拒的错误码）都必填；人工确认只提示
 * "这是练习任务，不需要验收"——试单交了结果单就由中枢结束，不经签收。
 * 试单的回放、`trialResult` 与账本生成器都用这一份。
 */
export const TRIAL_DELIVERABLE_NAME = 'trial'

export const TRIAL_CONFIRM_PROMPT = '这是练习任务，不需要验收'

const trialSpec = withDeliverableDefaults({
  title: '试一试',
  description: '试一试这个角色能不能领取、查看和交结果。',
  fields: [
    {
      name: 'code',
      label: '暗号',
      help: '任务上下文里写的暗号',
      type: 'text',
      max_length: 20,
    },
    {
      name: 'denied',
      label: '被拒时的错误码',
      help: '查看另一张任务时中枢返回的错误码',
      type: 'text',
      max_length: 64,
    },
  ],
  checks: [
    { checker: 'required_fields', params: { fields: ['code', 'denied'] } },
    { checker: 'human_confirm', params: { prompt: TRIAL_CONFIRM_PROMPT } },
  ],
  observation: null,
})

/** 试单固定进任务的约定副本。 */
export const TRIAL_DELIVERABLE: PinnedDeliverable = {
  name: TRIAL_DELIVERABLE_NAME,
  version: deliverableVersion(trialSpec),
  spec: trialSpec,
}
