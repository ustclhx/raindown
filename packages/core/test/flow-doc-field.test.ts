import { describe, expect, test } from 'bun:test'
import {
  briefField,
  collectProblems,
  type DeliverableSpec,
  DOC_FIELD_MAX_BYTES,
  deliverableSpec,
  deliverableVersion,
  docWords,
  normalizedField,
  normalizeSheet,
  pinnedDeliverable,
  pinnedSpec,
  roleNormalizedField,
  rolePinnedDeliverable,
  runChecks,
  sheetDigest,
  submissionModel,
  withDeliverableDefaults,
} from '../src/index.ts'

/** 长文字段和自报的模型（add-flows 1.3、1.4；deliverable-registry、delivery-tasks）。 */

const opts = { registeredSecrets: (text: string) => text }
const doc = { name: 'plan', label: '方案', type: 'doc' }
const human = { checker: 'human_confirm', params: {} }
const specOf = (...fields: object[]): DeliverableSpec =>
  withDeliverableDefaults(
    pinnedSpec.parse({
      title: '方案',
      fields,
      checks: [{ checker: 'required_fields', params: { fields: ['plan'] } }, human],
      observation: null,
    }) as never,
  )
const spec = specOf(doc)
const submit = (plan: unknown, model?: string) => {
  const input = {
    summary: '写好了',
    fields: plan === undefined ? {} : { plan },
    ...(model === undefined ? {} : { model }),
  }
  const n = normalizeSheet(spec, input, opts)
  return { n, problems: collectProblems(n, runChecks('intake', spec, n.sheet), spec, opts) }
}

describe('长文字段', () => {
  test('正好 32768 字节收、多一个字节不收，报出现在多少字节；按字节算不按字算', () => {
    const full = `${'字'.repeat(10_922)}ab`
    expect(Buffer.byteLength(full)).toBe(DOC_FIELD_MAX_BYTES)
    const good = submit(full)
    expect(good.problems).toEqual([])
    expect(good.n.sheet.fields).toEqual([{ name: 'plan', type: 'doc', doc: full }])
    const over = submit(`${full}c`)
    expect(over.problems).toHaveLength(1)
    expect(over.problems[0]?.message).toContain('不能超过 32768 字节（现在 32769 字节）')
  })

  test('没填、只有空白、不是文字：都指出是哪一项', () => {
    expect(submit(undefined).problems.map((p) => p.code)).toEqual(['missing'])
    expect(submit(' \n ').problems.map((p) => p.code)).toEqual(['missing'])
    expect(submit(['x']).problems.map((p) => p.field)).toEqual(['plan'])
  })

  test('不算进短文本合计；一份约定最多一个', () => {
    const text = (n: number) => ({ name: `t${n}`, label: '短', type: 'text', max_length: 4000 })
    const texts = (count: number) => Array.from({ length: count }, (_, i) => text(i))
    const parse = (fields: object[]) =>
      pinnedSpec.safeParse({ title: '方案', fields, checks: [human], observation: null })
    let count = 1
    while (parse(texts(count + 1)).success) count++
    // 短文本已经到合计上限，再加一个长文还是收。
    expect(parse([...texts(count), doc]).success).toBe(true)
    const two = parse([doc, { ...doc, name: 'other' }])
    expect(two.success).toBe(false)
    expect(two.error?.issues[0]?.message).toBe('长文字段最多只能有一个')
  })

  test('约定文件、固定进任务的、角色读到的都认它；别的类型仍不收', () => {
    const raw = { title: '方案', fields: [doc], checks: [human], observation: null }
    expect(deliverableSpec.safeParse(raw).success).toBe(true)
    const pinned = { name: 'demo', version: deliverableVersion(spec), spec }
    expect(pinnedDeliverable.safeParse(pinned).success).toBe(true)
    expect(rolePinnedDeliverable.safeParse(pinned).success).toBe(true)
    const field = { name: 'plan', type: 'doc', doc: '全文' }
    expect(normalizedField.safeParse(field).success).toBe(true)
    // 交上来的全文不直接给角色：历史里只写多少字，工作流的上家用 task_show 按页读。
    expect(roleNormalizedField.safeParse(field).success).toBe(false)
    expect(briefField.safeParse({ ...doc, required: true }).success).toBe(true)
    for (const schema of [deliverableSpec, pinnedDeliverable.shape.spec])
      expect(schema.safeParse({ ...raw, fields: [{ ...doc, type: 'script' }] }).success).toBe(false)
  })

  test('只有四种字段的旧约定：两种格式读出来一样，版本号和内容摘要都没变', () => {
    const old = {
      title: '通用交付',
      fields: [
        { name: 'output', label: '产出在哪', type: 'text' },
        { name: 'grade', label: '等级', type: 'choice', options: ['好', '一般'] },
        { name: 'count', label: '数量', type: 'number', min: 0 },
        { name: 'evidence', label: '证据线索', type: 'evidence' },
      ],
      checks: [{ checker: 'required_fields', params: { fields: ['output'] } }, human],
      observation: null,
    }
    const [file, pinned] = [deliverableSpec.parse(old), pinnedSpec.parse(old)]
    const oldSpec = withDeliverableDefaults(file as never)
    expect(JSON.stringify(pinned)).toBe(JSON.stringify(file))
    // 这两个号是加长文之前（main 的 edc4d9f0）算出来的。
    const fields = { output: 'x', grade: '好', count: 0 }
    expect(sheetDigest(normalizeSheet(oldSpec, { summary: '写好了', fields }, opts).sheet)).toBe(
      '9fe4ac2a4a8eccca9a8276716145a96122473d6eab794c6858b90d602b39158b',
    )
    expect(deliverableVersion(oldSpec)).toBe('327cab138c8a161e')
  })

  test('内部格式认会做哪几种重要动作，约定文件和角色读到的还不收；长文三处都收', () => {
    const plain = { title: '方案', fields: [], checks: [human], observation: null }
    const doc = { name: 'draft', label: '正文', type: 'doc' }
    const both = { ...plain, fields: [doc], acts: ['publish'] }
    const pinned = (spec: object) => ({
      name: 'plan',
      version: deliverableVersion(spec as never),
      spec,
    })
    const stored = pinnedDeliverable.parse(pinned(both))
    expect(stored.spec.acts).toEqual(['publish'])
    expect(stored.spec.fields[0]?.type).toBe('doc')
    const long = { ...plain, fields: [doc] }
    expect(deliverableSpec.safeParse(long).success).toBe(true)
    expect(rolePinnedDeliverable.safeParse(pinned(long)).success).toBe(true)
    for (const spec of [{ ...plain, acts: ['publish'] }, both]) {
      expect(pinnedDeliverable.safeParse(pinned(spec)).success).toBe(true)
      expect(deliverableSpec.safeParse(spec).success).toBe(false)
      expect(rolePinnedDeliverable.safeParse(pinned(spec)).success).toBe(false)
    }
    expect(rolePinnedDeliverable.safeParse(pinned(plain)).success).toBe(true)
  })

  test('写出来只有多少字，不带原文；一个表情算一个字', () => {
    expect(docWords('方案😀')).toBe('长文 3 字')
  })
})

describe('自报的模型', () => {
  test('报了才进内容摘要', () => {
    const [none, a, b] = [submit('x'), submit('x', 'model-a'), submit('x', 'model-b')]
    expect(none.n.sheet).not.toHaveProperty('model')
    expect(a.n.sheet.model).toBe('model-a')
    const digests = [none, a, b].map((r) => sheetDigest(r.n.sheet))
    expect(new Set(digests).size).toBe(3)
  })

  test('疑似密钥的不收，说明里不带它写了什么', () => {
    const secret = ['sk-', 'ant-api03-', 'Ab3'.repeat(20)].join('')
    const { problems } = submit('x', secret)
    expect(problems).toMatchObject([{ label: '模型', code: 'secret_suspected' }])
    expect(JSON.stringify(problems)).not.toContain('Ab3Ab3')
  })

  test('登记的、自报的至少一样', () => {
    for (const m of [{ registered: 'a' }, { reported: 'b' }, { registered: 'a', reported: 'b' }])
      expect(submissionModel.safeParse(m).success).toBe(true)
    expect(submissionModel.safeParse({}).success).toBe(false)
  })
})
