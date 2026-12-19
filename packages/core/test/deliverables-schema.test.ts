import { describe, expect, test } from 'bun:test'
import { parse } from 'yaml'
import {
  DELIVERABLE_TEXT_TOTAL_MAX,
  type DeliverableSpecInput,
  deliverableFieldName,
  deliverableName,
  deliverableSpec,
  deliverableVersion,
  HUMAN_CONFIRM_DEFAULT_PROMPT,
  humanConfirmParams,
  pinnedDeliverable,
  requiredFieldsParams,
  withDeliverableDefaults,
} from '../src/index.ts'

/** design D2 里 `raindown init` 写入的默认约定，原文照抄。 */
const GENERAL_YAML = `# 通用交付约定：交结果时要填什么、谁来验收。
# 改这个文件只影响之后新建的任务，已经建好的任务用建任务时固定的那一份。
title: 通用交付
description: 适合大多数一次性的工作，交的时候说清产出在哪，验收的人看一眼。
fields:
  - name: output
    label: 产出在哪
    help: 例如文件位置、页面地址或提交编号，写一句话说清楚
    type: text
    max_length: 2000
  - name: evidence
    label: 证据线索
    help: 能帮验收的人核对的线索，一行一条：网址、commit:<提交编号> 或 path:<相对路径>
    type: evidence
    max_items: 5
checks:
  - checker: required_fields
    params:
      fields: [output]
  - checker: human_confirm
    params:
      prompt: 对照任务目标，看一眼产出是否符合
observation: null
`

const minimal = (): DeliverableSpecInput => ({
  title: '通用交付',
  fields: [{ name: 'output', label: '产出在哪', type: 'text' }],
  checks: [{ checker: 'human_confirm' }],
})

/** 解析失败时的问题路径（`fields.0.type` 这种写法）。 */
const issuePaths = (input: unknown): string[] => {
  const r = deliverableSpec.safeParse(input)
  expect(r.success).toBe(false)
  return r.success ? [] : r.error.issues.map((i) => i.path.map(String).join('.'))
}

describe('交付约定 schema', () => {
  test('design D2 的默认约定可以直接通过', () => {
    const r = deliverableSpec.safeParse(parse(GENERAL_YAML))
    expect(r.success).toBe(true)
  })

  test('字段类型写成 script 被拒，问题含字段路径', () => {
    const spec = minimal()
    const input = {
      ...spec,
      fields: [...spec.fields, { name: 'run', label: '跑', type: 'script' }],
    }
    expect(issuePaths(input)).toContain('fields.1.type')
  })

  test('未知键被拒：顶层、字段里、检查条目里', () => {
    expect(issuePaths({ ...minimal(), extra: 1 }).length).toBeGreaterThan(0)
    const fieldExtra = {
      ...minimal(),
      fields: [{ name: 'output', label: '产出', type: 'text', command: 'rm -rf /' }],
    }
    expect(issuePaths(fieldExtra).some((p) => p.startsWith('fields.0'))).toBe(true)
    const checkExtra = { ...minimal(), checks: [{ checker: 'human_confirm', url: 'http://x' }] }
    expect(issuePaths(checkExtra).some((p) => p.startsWith('checks.0'))).toBe(true)
  })

  test('约定名与字段名的写法', () => {
    for (const ok of ['general', 'a', 'pr-review-2', 'a'.repeat(48)]) {
      expect(deliverableName.safeParse(ok).success).toBe(true)
    }
    for (const bad of ['', 'General', '1abc', '-a', 'a_b', 'a.b', '../x', 'a'.repeat(49)]) {
      expect(deliverableName.safeParse(bad).success).toBe(false)
    }
    for (const ok of ['output', 'summary', 'idempotency_key', 'a1_b', 'a'.repeat(40)]) {
      expect(deliverableFieldName.safeParse(ok).success).toBe(true)
    }
    for (const bad of ['', 'Output', '1a', '_a', 'a-b', 'field.x', 'a'.repeat(41)]) {
      expect(deliverableFieldName.safeParse(bad).success).toBe(false)
    }
    const badField = { ...minimal(), fields: [{ name: 'Bad-Name', label: '坏', type: 'text' }] }
    expect(issuePaths(badField)).toContain('fields.0.name')
  })

  test('字段可以叫 summary、idempotency_key', () => {
    const spec = {
      ...minimal(),
      fields: [
        { name: 'summary', label: '摘要', type: 'text' },
        { name: 'idempotency_key', label: '编号', type: 'text' },
      ],
    }
    expect(deliverableSpec.safeParse(spec).success).toBe(true)
  })

  test('字段名不能重复', () => {
    const spec = {
      ...minimal(),
      fields: [
        { name: 'output', label: '甲', type: 'text' },
        { name: 'output', label: '乙', type: 'evidence' },
      ],
    }
    expect(issuePaths(spec)).toContain('fields.1.name')
    // 报错不带字段名本身：字段名可能恰好是已登记的密钥值，结构校验早于密钥检查。
    const r = deliverableSpec.safeParse(spec)
    const dup = r.success
      ? undefined
      : r.error.issues.find((i) => i.path.join('.') === 'fields.1.name')
    expect(dup?.message).toBe('字段名重复')
    expect(JSON.stringify(r.success ? null : r.error.issues)).not.toContain('output')
  })

  test('检查器参数里 YAML 的 __proto__ 自有键被拒，不被静默丢掉，也不回显原值', () => {
    for (const checker of ['human_confirm', 'required_fields']) {
      const raw = parse(
        `title: 示例\nfields: []\nchecks:\n  - checker: ${checker}\n    params: { __proto__: unexpected-secret-value }\n`,
      )
      expect(Object.hasOwn(raw.checks[0].params, '__proto__')).toBe(true)
      const r = deliverableSpec.safeParse(raw)
      expect(r.success).toBe(false)
      if (r.success) continue
      expect(r.error.issues.map((i) => i.path.map(String).join('.'))).toContain(
        'checks.0.params.__proto__',
      )
      expect(JSON.stringify(r.error.issues)).not.toContain('unexpected-secret-value')
    }
    // 普通参数与省略参数照常通过。
    expect(
      deliverableSpec.safeParse(
        parse(
          'title: 示例\nfields: []\nchecks:\n  - checker: human_confirm\n    params: { prompt: 看一眼 }\n',
        ),
      ).success,
    ).toBe(true)
  })

  test('短文本上限合计：等于 20000 通过，超过被拒', () => {
    const texts = (n: number, len: number) =>
      Array.from({ length: n }, (_, i) => ({
        name: `t${i}`,
        label: `文本${i}`,
        type: 'text' as const,
        max_length: len,
      }))
    expect(deliverableSpec.safeParse({ ...minimal(), fields: texts(5, 4000) }).success).toBe(true)
    const over = { ...minimal(), fields: [...texts(5, 4000), ...texts(6, 1).slice(5)] }
    expect(over.fields.reduce((s, f) => s + f.max_length, 0)).toBe(DELIVERABLE_TEXT_TOTAL_MAX + 1)
    expect(issuePaths(over)).toContain('fields')
    // 缺省的 2000 也计入合计：11 个不写上限的文本字段 = 22000。
    const implicit = Array.from({ length: 11 }, (_, i) => ({
      name: `d${i}`,
      label: `默认${i}`,
      type: 'text' as const,
    }))
    expect(issuePaths({ ...minimal(), fields: implicit })).toContain('fields')
  })

  test('四种字段的取值范围', () => {
    const one = (field: Record<string, unknown>) =>
      deliverableSpec.safeParse({ ...minimal(), fields: [{ name: 'f', label: '字段', ...field }] })
        .success
    expect(one({ type: 'text', max_length: 4000 })).toBe(true)
    expect(one({ type: 'text', max_length: 4001 })).toBe(false)
    expect(one({ type: 'text', max_length: 0 })).toBe(false)
    expect(one({ type: 'choice', options: ['是', '否'] })).toBe(true)
    expect(one({ type: 'choice', options: ['是'] })).toBe(false)
    expect(one({ type: 'choice', options: ['是', '是'] })).toBe(false)
    expect(one({ type: 'choice', options: ['是', 'x'.repeat(101)] })).toBe(false)
    expect(one({ type: 'number', min: 0, max: 10, integer: true })).toBe(true)
    expect(one({ type: 'number', min: 10, max: 0 })).toBe(false)
    expect(one({ type: 'evidence', max_items: 10 })).toBe(true)
    expect(one({ type: 'evidence', max_items: 11 })).toBe(false)
  })

  test('检查 1–10 条、字段 0–20 个、观察期 1–90 天', () => {
    expect(deliverableSpec.safeParse({ ...minimal(), checks: [] }).success).toBe(false)
    const eleven = Array.from({ length: 11 }, () => ({ checker: 'human_confirm' }))
    expect(deliverableSpec.safeParse({ ...minimal(), checks: eleven }).success).toBe(false)
    expect(deliverableSpec.safeParse({ ...minimal(), fields: [] }).success).toBe(true)
    const many = Array.from({ length: 21 }, (_, i) => ({
      name: `e${i}`,
      label: `证据${i}`,
      type: 'evidence',
    }))
    expect(deliverableSpec.safeParse({ ...minimal(), fields: many }).success).toBe(false)
    expect(deliverableSpec.safeParse({ ...minimal(), observation: { days: 7 } }).success).toBe(true)
    expect(deliverableSpec.safeParse({ ...minimal(), observation: { days: 91 } }).success).toBe(
      false,
    )
  })

  test('缺省的说明与提示语按 schema 补齐', () => {
    const spec = deliverableSpec.parse({
      title: '最少',
      fields: [
        { name: 'a', label: '甲', type: 'text' },
        { name: 'b', label: '乙', type: 'evidence' },
        { name: 'c', label: '丙', type: 'number' },
      ],
      checks: [{ checker: 'human_confirm' }],
    })
    expect(spec.description).toBe('')
    expect(spec.observation).toBeNull()
    expect(spec.checks[0]?.params).toEqual({})
    expect(spec.fields[0]).toEqual({
      name: 'a',
      label: '甲',
      help: '',
      type: 'text',
      max_length: 2000,
    })
    expect(spec.fields[1]).toMatchObject({ help: '', max_items: 5 })
    expect(spec.fields[2]).toMatchObject({ help: '', integer: false })
    expect(humanConfirmParams.parse({})).toEqual({ prompt: HUMAN_CONFIRM_DEFAULT_PROMPT })
    expect(HUMAN_CONFIRM_DEFAULT_PROMPT).toBe('对照任务目标，看一眼产出是否符合')
  })

  test('超长的标题、说明、标签、提示、确认提示语被拒而不是被截断', () => {
    expect(issuePaths({ ...minimal(), title: '题'.repeat(61) })).toContain('title')
    expect(issuePaths({ ...minimal(), description: '说'.repeat(501) })).toContain('description')
    const longLabel = {
      ...minimal(),
      fields: [{ name: 'a', label: '标'.repeat(61), type: 'text' }],
    }
    expect(issuePaths(longLabel)).toContain('fields.0.label')
    const longHelp = {
      ...minimal(),
      fields: [{ name: 'a', label: '甲', help: '提'.repeat(201), type: 'text' }],
    }
    expect(issuePaths(longHelp)).toContain('fields.0.help')
    expect(humanConfirmParams.safeParse({ prompt: '看'.repeat(201) }).success).toBe(false)
    // 恰好在上限内的通过，且原样保留。
    const atLimit = deliverableSpec.parse({ ...minimal(), title: '题'.repeat(60) })
    expect(atLimit.title).toBe('题'.repeat(60))
    expect(humanConfirmParams.parse({ prompt: '看'.repeat(200) }).prompt).toBe('看'.repeat(200))
  })

  test('标题和标签不能是空白', () => {
    expect(issuePaths({ ...minimal(), title: '   ' })).toContain('title')
    const blankLabel = { ...minimal(), fields: [{ name: 'a', label: ' ', type: 'text' }] }
    expect(issuePaths(blankLabel)).toContain('fields.0.label')
  })

  test('必填字段检查的参数', () => {
    expect(requiredFieldsParams.safeParse({ fields: ['output'] }).success).toBe(true)
    expect(requiredFieldsParams.safeParse({ fields: [] }).success).toBe(false)
    expect(requiredFieldsParams.safeParse({ fields: ['output'], cmd: 'x' }).success).toBe(false)
    const many = Array.from({ length: 21 }, (_, i) => `f${i}`)
    expect(requiredFieldsParams.safeParse({ fields: many }).success).toBe(false)
  })
})

describe('约定版本', () => {
  test('键顺序不同、内容相同的两份约定版本相同', () => {
    const a = parse(GENERAL_YAML)
    const reordered = {
      observation: null,
      checks: [
        { params: { fields: ['output'] }, checker: 'required_fields' },
        { params: { prompt: '对照任务目标，看一眼产出是否符合' }, checker: 'human_confirm' },
      ],
      fields: [
        {
          type: 'text',
          max_length: 2000,
          help: '例如文件位置、页面地址或提交编号，写一句话说清楚',
          label: '产出在哪',
          name: 'output',
        },
        {
          max_items: 5,
          type: 'evidence',
          name: 'evidence',
          help: '能帮验收的人核对的线索，一行一条：网址、commit:<提交编号> 或 path:<相对路径>',
          label: '证据线索',
        },
      ],
      description: '适合大多数一次性的工作，交的时候说清产出在哪，验收的人看一眼。',
      title: '通用交付',
    }
    const v = deliverableVersion(a)
    expect(v).toMatch(/^[0-9a-f]{16}$/)
    expect(deliverableVersion(reordered as DeliverableSpecInput)).toBe(v)
  })

  test('人工确认提示语：省略、写空对象、写明默认提示语版本相同，改提示语版本不同', () => {
    const withParams = (params?: Record<string, unknown>) =>
      ({
        title: '通用交付',
        fields: [],
        checks: [
          params === undefined
            ? { checker: 'human_confirm' }
            : { checker: 'human_confirm', params },
        ],
      }) as DeliverableSpecInput
    const omitted = deliverableVersion(withParams())
    expect(deliverableVersion(withParams({}))).toBe(omitted)
    expect(deliverableVersion(withParams({ prompt: HUMAN_CONFIRM_DEFAULT_PROMPT }))).toBe(omitted)
    expect(deliverableVersion(withParams({ prompt: '请核对' }))).not.toBe(omitted)
    // 与审核时独立计算的值一致。
    expect(omitted).toBe('bfc8f3d00b402482')
    expect(deliverableVersion(withParams({ prompt: '请核对' }))).toBe('22ec69b4a673563c')
    // 补全后的副本再算一次，版本不变。
    const filled = withDeliverableDefaults(withParams())
    expect(filled.checks[0]?.params).toEqual({ prompt: HUMAN_CONFIRM_DEFAULT_PROMPT })
    expect(deliverableVersion(filled)).toBe(omitted)
    expect(withDeliverableDefaults(filled)).toEqual(filled)
  })

  test('写出缺省值与省略缺省值的版本相同', () => {
    const explicit = {
      ...minimal(),
      description: '',
      observation: null,
      fields: [{ name: 'output', label: '产出在哪', help: '', type: 'text', max_length: 2000 }],
      checks: [{ checker: 'human_confirm', params: {} }],
    }
    expect(deliverableVersion(explicit as DeliverableSpecInput)).toBe(deliverableVersion(minimal()))
  })

  test('内容不同版本不同：多一个字段、改一个字、调换字段顺序', () => {
    const base = parse(GENERAL_YAML)
    const v = deliverableVersion(base)
    const moreField = {
      ...base,
      fields: [...base.fields, { name: 'report', label: '报告', type: 'text' }],
    }
    expect(deliverableVersion(moreField)).not.toBe(v)
    expect(deliverableVersion({ ...base, title: '通用交付2' })).not.toBe(v)
    expect(deliverableVersion({ ...base, fields: [...base.fields].reverse() })).not.toBe(v)
  })

  test('固定副本的版本格式', () => {
    const spec = deliverableSpec.parse(parse(GENERAL_YAML))
    const pinned = { name: 'general', version: deliverableVersion(spec), spec }
    expect(pinnedDeliverable.safeParse(pinned).success).toBe(true)
    expect(pinnedDeliverable.safeParse({ ...pinned, version: 'v1' }).success).toBe(false)
    expect(pinnedDeliverable.safeParse({ ...pinned, name: 'General' }).success).toBe(false)
  })
})
