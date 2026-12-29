import { PLAYBOOK_FENCE } from '@raindown/core'

/** 新建做法页时能照着改的样例（add-playbook-flows F1）：每一份原样就能保存。 */

export interface PlaybookSample {
  label: string
  name: string
  description: string
  body: string
}
const page = (words: string, run: string) =>
  `${words}\n\n\`\`\`${PLAYBOOK_FENCE}\n${run.trim()}\n\`\`\`\n`

export const PLAYBOOK_SAMPLES = {
  one: {
    label: '一个 bot 做一件',
    name: 'weekly-report',
    description: '每周周报',
    body: page(
      '先写这件活怎么做：第一步做什么，再做什么，写成什么样算好。',
      `
kind: weekly-report
gives:
  - { name: report, label: 周报正文, type: doc, required: true }
  - { name: mood, label: 这周整体如何, type: choice, options: [顺利, 一般, 有风险], required: true }
  - { name: links, label: 相关链接, type: evidence }
# 有必读的页就去掉下一行开头的 #，换成那一页的标识
# reads: [internal/report-terms]
checks: [human_confirm]
`,
    ),
  },
  daily: {
    label: '每天自己检查',
    name: 'daily-check',
    description: '每日检查',
    body: page(
      '看昨天的数据，写清正常还是有异常；有异常的，写是哪一项、差了多少。数据没读到就选“没读到数据”，不要当成正常。',
      `
kind: daily-check
# 由哪个岗位做；谁来担任，保存后在项目页里填
post: checker
# 每天几点；保存后还要在项目页里打开，才会自己开始
every: { daily_at: 09:00 }
gives:
  - { name: state, label: 情况, type: choice, options: [正常, 有异常, 没读到数据], required: true }
  - { name: found, label: 看到了什么, type: text, required: true }
# 选了哪个才算符合预期；选了别的会告诉你
expect: { state: 正常 }
`,
    ),
  },
  several: {
    label: '几个人各写，再合稿、复核',
    name: 'feature-plan',
    description: '出方案',
    body: page(
      '两个人各写一份，第三个合成一稿，另一个复核，没过就退回合稿。方案要写清给谁用、做成什么样、先做哪一块。',
      `
kind: feature-plan
# 每一步都要读的页，去掉开头的 # 换成那一页的标识
# reads: [internal/product-scope]
steps:
  - id: draft
    post: writer
    do: 独立写一份方案，写明没把握的地方
    copies: 2
    different_models: true
    gives:
      - { name: plan, label: 方案, type: doc, required: true }
  - id: merge
    post: lead
    do: 把几份合成一稿，写明取了谁的、舍了什么、为什么
    after: [draft]
    gives:
      - { name: plan, label: 合成的方案, type: doc, required: true }
      - { name: choices, label: 取舍, type: text }
  - id: check
    post: reviewer
    do: 复核这一稿，有必须改的就退回，逐条写清
    after: [merge]
    # 只有这一步要读的页
    # reads: [internal/review-points]
    not_by: [merge]
    other_model: [merge]
    gives:
      - { name: verdict, label: 结论, type: choice, options: [通过, 要改], required: true }
      - { name: must, label: 必须改的, type: text }
    back: { when: { verdict: 要改 }, max: 2 }
result: merge
`,
    ),
  },
} as const satisfies Record<string, PlaybookSample>
export type PlaybookSampleKey = keyof typeof PLAYBOOK_SAMPLES
export const sampleHref = (key: PlaybookSampleKey, workspace: string | null = null): string =>
  `/ui/knowledge/new?tier=skills&kind=playbook&sample=${key}${workspace === null ? '' : `&workspace=${encodeURIComponent(workspace)}`}`
