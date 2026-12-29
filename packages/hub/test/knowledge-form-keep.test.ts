import { describe, expect, test } from 'bun:test'
import { parseFrontmatter } from '@raindown/core'
import { parseDocument } from 'yaml'
import { type KbFormValues, kbFileOf, kbFormOf } from '../src/ui/knowledge-form.ts'

/**
 * 修改一条知识时只动一项，头部其余各行一个字不变：手写的空格、空值、注释、表单不认识的键。
 * 表单上每一项都要在 `CHANGE` 里写一行（漏了类型检查不过），值是改成什么、文件里跟着变的是哪几个键。
 */
type Change = { to: string | string[]; keys: string[] } | null
const CHANGE: Record<keyof KbFormValues, Change> = {
  title: { to: '改', keys: ['title'] },
  summary: { to: '改', keys: ['summary'] },
  body: { to: '改\n', keys: [] },
  aliases: { to: '改', keys: ['aliases'] },
  workspace: { to: 'ws/other', keys: ['workspace'] },
  deliverables: { to: ['改'], keys: ['deliverables'] },
  check: { to: 'remind', keys: ['check'] },
  check_fields: { to: ['other'], keys: ['fields'] },
  check_role: { to: 'writer', keys: ['reviewer'] },
  sources: { to: '改', keys: ['sources'] },
  verified_on: { to: '2026-12-09', keys: ['verified_on'] },
  superseded_by: { to: 'internal/other', keys: ['superseded_by'] },
  resource_kind: { to: 'repo', keys: ['resource_kind', 'updates', 'read_with'] },
  updates: { to: '每小时', keys: ['updates'] },
  read_with: { to: '只读账号', keys: ['read_with'] },
  status: { to: 'proposed', keys: ['status'] },
  expected_outcome: { to: '改', keys: ['expected_outcome'] },
  decided_on: { to: '2026-12-09', keys: ['decided_on'] },
  description: { to: '改', keys: ['description'] },
  license: { to: '改', keys: ['license'] },
  compatibility: { to: '改', keys: ['compatibility'] },
  m_metric: { to: 'fail_rate', keys: ['metric', 'threshold'] },
  m_source: { to: 'other', keys: ['source'] },
  m_subject: { to: 'cart', keys: ['subject'] },
  m_threshold_key: { to: 'other', keys: ['field'] },
  m_threshold_op: { to: 'lt', keys: ['op'] },
  m_threshold_value: { to: '9', keys: ['value'] },
  m_baseline: { to: '9', keys: ['baseline'] },
  m_target: { to: '9', keys: ['target'] },
  m_observe_days: { to: '9', keys: ['observe_days'] },
  m_min_samples: { to: '9', keys: ['min_samples'] },
  judge_on: { to: '2026-12-29', keys: ['judge_on'] },
  // 名字和种类建好后不能改，附件没有头部，版本与生效日期见下面单独一条。
  name: null,
  type: null,
  content: null,
  version: null,
  effective_on: null,
}

const common = `title: " 标题 " # 注释一
summary: " 摘要 " # 注释二
workspace: ws/demo # 注释三
sources: # 注释四
  - " docs/a.md "
  - https://a.example/b # 注释五
aliases: # 注释六
  - " 问法 "
  - 乙
superseded_by: internal/new # 注释七
`
const RAW = {
  norm: `title: " 标题 " # 注释一
summary: " 摘要 " # 注释二
version: 3
effective_on: 2026-01-01
owner: user # 注释三
workspace: ws/demo # 注释四
aliases: # 注释五
  - " 问法 "
deliverables: # 注释六
  - review
  - code
check: # 注释七
  checker: required_fields # 注释八
  fields: # 注释九
    - verified_how
`,
  reviewed: `title: 标题 # 注释一
summary: 摘要
version: 3
effective_on: 2026-01-01
owner: user
check: # 注释二
  reviewer: editor # 注释三
`,
  note: `type: note # 种类\n${common}verified_on: null # 还没核实\n`,
  resource: `type: resource # 种类\n${common}verified_on: null # 还没核实
resource_kind: domain # 域名
registrar: " 自己加的 " # 注释八
nested:
  a: 1 # 注释九
`,
  dataset: `type: resource # 种类\n${common}verified_on: 2026-12-01 # 核实
resource_kind: dataset # 资料库
updates: " 每天 " # 多久
read_with: " 只读 " # 怎么读
`,
  decision: `type: decision # 种类\n${common}verified_on: 2026-12-01 # 核实
status: superseded # 状态
expected_outcome: " 结果 " # 结果
decided_on: 2026-12-01 # 决定
measure: # 目标
  metric: over_threshold # 看什么
  source: site # 数据源
  subject: "home" # 对象
  threshold: # 异常
    field: fields.latency # 哪一项
    op: gt # 怎么比
    value: 5 # 数
  baseline: 20 # 原来
  target: 5 # 目标值
  observe_days: 7 # 几天
  min_samples: 100 # 次数
judge_on: 2026-12-20 # 判定
`,
  skill: `name: demo # 名字
description: " 描述 " # 注释一
license: " MIT " # 注释二
compatibility: " 要联网 " # 注释三
allowed-tools: " Read " # 注释四
metadata: # 注释五
  custom: " 保留 " # 负责人填写
  version: "3" # 版本
  workspace: ws/demo # 项目
  aliases: 上线 deploy # 问法
  empty: "" # 空的
`,
}
type Sample = keyof typeof RAW
/** 库重写时会把“键: # 注释”的注释挪到下一行；先照它的写法排好，比的才只是内容。 */
const SAMPLES = Object.fromEntries(
  Object.entries(RAW).map(([k, yaml]) => [k, parseDocument(yaml).toString({ lineWidth: 0 })]),
) as Record<Sample, string>
const tierOf = (s: Sample) =>
  s === 'reviewed' ? 'norm' : s === 'norm' || s === 'skill' ? s : 'internal'

/** 去掉这几个键和它们下面缩进更深的行。 */
function without(yaml: string, keys: readonly string[]): string {
  let drop = -1
  return yaml
    .split('\n')
    .filter((line) => {
      const [, indent = '', key = ''] = /^( *)([\w-]+):/.exec(line) ?? []
      if (drop >= 0 && line.search(/\S/) > drop) return false
      drop = -1
      if (!keys.includes(key)) return true
      drop = indent.length
      return false
    })
    .join('\n')
}
const headOf = (text: string) => /^---\n([\s\S]*?)---\n/.exec(text)?.[1] ?? ''

/** 打开表单、改几项、拼回文件，返回新的头部原文。 */
function saved(
  sample: Sample,
  over: Partial<KbFormValues>,
  yaml: string = SAMPLES[sample],
  probe = false,
) {
  const text = `---\n${yaml}---\n正文\n`
  const read = parseFrontmatter(text)
  if (!read.ok) throw new Error(read.error.message)
  const tier = tierOf(sample)
  const form = kbFormOf(tier, read.data.data, read.data.body, '2026-12-27')
  return headOf(kbFileOf(tier, { ...form, ...over }, read.data.data, text, probe))
}

describe('只改一项，其余原样', () => {
  for (const sample of Object.keys(SAMPLES) as Sample[]) {
    const source = SAMPLES[sample]
    const bumped = tierOf(sample) === 'norm' ? ['version', 'effective_on'] : []
    for (const [field, change] of Object.entries(CHANGE)) {
      if (change === null) continue
      if (change.keys.some((k) => !new RegExp(`^ *${k}:`, 'm').test(source))) continue
      test(`${sample}：${field}`, () => {
        const next = saved(sample, { [field]: change.to })
        const ignore = [...change.keys, ...bumped]
        expect(without(next, ignore)).toBe(without(source, ignore))
        // 改的那一项确实写进去了。
        for (const key of change.keys)
          expect([key, without(next, bumped) === without(source, bumped)]).toEqual([key, false])
      })
    }
  }

  test('每一项至少在一种知识上验过', () => {
    const all = Object.values(SAMPLES).join('\n')
    const missed = Object.entries(CHANGE).filter(([, c]) =>
      c?.keys.some((k) => !new RegExp(`^ *${k}:`, 'm').test(all)),
    )
    expect(missed.map(([k]) => k)).toEqual([])
  })
})

test('什么都没改：规范只换成新的一版，其余几种一个字不变', () => {
  for (const sample of ['note', 'resource', 'dataset', 'decision', 'skill'] as const)
    expect(saved(sample, {})).toBe(SAMPLES[sample])
  const norm = saved('norm', {})
  expect(norm).toContain('version: 4\neffective_on: 2026-12-27\n')
  expect(without(norm, ['version', 'effective_on'])).toBe(
    without(SAMPLES.norm, ['version', 'effective_on']),
  )
})

describe('表单里显示不出原样的值，没动过也照留', () => {
  // 规范不算：空值就是写坏了，要能改好，见 ui-playbook.test.ts 的“写坏的规范”。
  for (const sample of (Object.keys(SAMPLES) as Sample[]).filter((s) => tierOf(s) !== 'norm')) {
    const keys = [...SAMPLES[sample].matchAll(/^([\w-]+):/gm)].map((m) => m[1] as string)
    // 版本和生效日期本来就要换；名字建好后不能改；读不懂的成效目标要重选或移除。
    const skip = ['version', 'effective_on', 'owner', 'name', 'measure', 'judge_on']
    for (const key of keys.filter((k) => !skip.includes(k)))
      test(`${sample}：${key} 是空值`, () => {
        const doc = parseDocument(SAMPLES[sample])
        doc.set(key, null)
        const yaml = doc.toString({ lineWidth: 0 })
        // 换一项别的来改，让头部真的重写。
        const [one, two] =
          sample === 'skill'
            ? (['description', 'license'] as const)
            : (['summary', 'title'] as const)
        const next = saved(sample, { [key === one ? two : one]: '改' }, yaml)
        const line = (text: string) => text.split('\n').find((l) => l.startsWith(`${key}:`))
        expect(line(next)).toBe(line(yaml) as string)
      })
  }

  test('成效目标和判定日：数据源后来换成了探测类、日期带空格，都不动', () => {
    const yaml = SAMPLES.decision.replace('judge_on: 2026-12-20', 'judge_on: " 2026-12-20 "')
    const next = saved('decision', { title: '改' }, yaml, true)
    expect(without(next, ['title'])).toBe(without(yaml, ['title']))
  })
})

test('交付约定按页面次序交上来，勾的没变就不重排', () => {
  expect(saved('norm', { deliverables: ['code', 'review'] })).toContain('  - review\n  - code\n')
})

test('清空照样生效：可选的去掉，附加信息删到一项不剩才整个去掉', () => {
  expect(saved('note', { aliases: '', superseded_by: '' })).toBe(
    without(SAMPLES.note, ['aliases', 'superseded_by']),
  )
  expect(saved('skill', { aliases: '' })).toBe(without(SAMPLES.skill, ['aliases']))
  const one = 'name: demo\ndescription: 甲\nmetadata:\n  aliases: 乙\n'
  expect(saved('skill', { aliases: '' }, one)).toBe('name: demo\ndescription: 甲\n')
  const empty = 'name: demo\ndescription: 甲\nmetadata: {}\n'
  expect(saved('skill', { description: '丙' }, empty)).toBe(empty.replace('甲', '丙'))
})
