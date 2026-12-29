import { describe, expect, test } from 'bun:test'
import {
  codePoints,
  DOC_FIELD_MAX_BYTES,
  deliverableVersion,
  FLOW_BRIEF_SUMMARY_MAX,
  FLOW_BRIEF_TEXT_MAX,
  FLOW_DOC_PAGE_MAX_BYTES,
  type FlowBriefInput,
  type FlowWorkStep,
  flowBrief,
  flowBriefRequired,
  flowBriefSection,
  flowDocPart,
  flowDocText,
  jsonBytes,
  type NormalizedField,
  pinnedDeliverable,
  stepDeliverable,
} from '../src/index.ts'
import { gives } from './flow-def.ts'

/** 由要交的几项编成的约定、说明里 `flow` 一段的装法、按页读的全文（add-flows 2.3，design D2、D8、D9）。 */

const sid = (n: number) => `s-${n.toString(16).padStart(16, '0')}`
const doc = (text: string): NormalizedField => ({ name: 'plan', type: 'doc', doc: text })
const text = (name: string, value: string): NormalizedField => ({ name, type: 'text', text: value })

describe('约定', () => {
  const step = {
    ...{ id: 'review', goal: '复核这一稿', kind: 'weekly-check' },
    gives: gives({ plan: 'doc', unsure: 'line', 'must?': 'list', verdict: ['ok', 'fix'] }),
  }

  test('照写的几项编成，只有必填一条检查，写法合格', () => {
    const made = stepDeliverable(step)
    expect(made.name).toBe('weekly-check')
    expect(made.version).toBe(deliverableVersion(made.spec))
    expect(made.spec.title).toBe('复核这一稿')
    expect(made.spec.fields).toEqual(
      step.gives.map(({ required: _required, ...field }) => field) as never,
    )
    expect(made.spec.checks).toMatchObject([
      { checker: 'required_fields', params: { fields: ['plan', 'unsure', 'verdict'] } },
    ])
    expect(made.spec.observation).toBeNull()
    expect(pinnedDeliverable.parse(made)).toEqual(made)
  })

  test('决定退不退回的那一项写明怎么选，自己写的提示接在后面；别的可选值不动', () => {
    const helps = (over: Partial<FlowWorkStep>) => {
      const made = stepDeliverable({ ...step, ...over })
      expect(pinnedDeliverable.parse(made)).toEqual(made)
      return Object.fromEntries(made.spec.fields.map((f) => [f.name, f.help]))
    }
    const back = (field: string, value: string) => ({ when: { [field]: value }, max: 2 })
    const both = '选 fix 会退回上一步重做，没有必须改的选 ok'
    expect(helps({ back: back('verdict', 'fix') })).toMatchObject({ plan: '', verdict: both })
    expect(helps({}).verdict).toBe('')
    // 名字、次序、值都不一样，另有一项也是可选值。
    expect(
      helps({
        gives: gives({ result: ['重做', '收下'], size: ['big', 'small'] }),
        back: back('result', '重做'),
      }),
    ).toEqual({ result: '选 重做 会退回上一步重做，没有必须改的选 收下', size: '' })
    const hinted = (help: string) =>
      helps({
        gives: gives({ verdict: ['ok', 'fix'] }).map((g) => ({ ...g, help })),
        back: back('verdict', 'fix'),
      }).verdict
    expect(hinted('先看数字')).toBe(`${both}。先看数字`)
    // 提示太长放不下：省掉提示，怎么选一定在。
    expect(hinted('长'.repeat(150))).toBe(both)
    // 最长的值：两半放不下就只写前半句，约定仍合格。
    const [pass, fix] = ['p'.repeat(100), 'f'.repeat(100)]
    expect(
      helps({ gives: gives({ verdict: [pass, fix] }), back: back('verdict', fix) }).verdict,
    ).toBe(`选 ${fix} 会退回上一步重做`)
  })

  test('内容变了版本才变；最长的名字和目标也收', () => {
    const made = stepDeliverable(step)
    expect(stepDeliverable(structuredClone(step)).version).toBe(made.version)
    expect(stepDeliverable({ ...step, gives: gives({ plan: 'doc' }) }).version).not.toBe(
      made.version,
    )
    const got = stepDeliverable({ ...step, id: 'x'.repeat(20), goal: '𠮷'.repeat(500) })
    expect(pinnedDeliverable.parse(got)).toEqual(got)
    // 第一个字就叠得比标题还长：用步骤标识。
    const stacked = stepDeliverable({ ...step, goal: `e${'\u0301'.repeat(200)}` })
    expect(stacked.spec.title).toBe('review')
    expect(pinnedDeliverable.parse(stacked)).toEqual(stacked)
  })
})

const input = (over: Partial<FlowBriefInput> = {}): FlowBriefInput => ({
  step: 'merge',
  round: 2,
  ask: '写一份方案，预算 "两周" 以内',
  from: [
    {
      who: 'aa',
      submission_id: sid(1),
      summary: '先做最小的一版',
      fields: [doc('正文'.repeat(100)), text('unsure', '费用没核实')],
    },
    { who: 'bb', submission_id: sid(2), summary: '分两步做', fields: [] },
  ],
  missing: [{ who: 'cc', why: '报失败：额度用完' }],
  back: null,
  mine: null,
  ...over,
})

describe('说明里的一段', () => {
  test('放得下就全给：谁、编号、摘要和字段；长文只写多少字，空的键不写', () => {
    const got = flowBriefSection(input(), 6000)
    expect(flowBrief.parse(got)).toEqual(got)
    expect(got).toEqual({
      step: 'merge',
      round: 2,
      owner: '写一份方案，预算 "两周" 以内',
      from: [
        `aa ${sid(1)} 先做最小的一版；plan：长文 200 字；unsure：费用没核实`,
        `bb ${sid(2)} 分两步做`,
      ],
      missing: ['cc 报失败：额度用完'],
    })
  })

  test('摘要最多 300 字，每一项短文本最多 300 字，写着还有多少', () => {
    const long = input({
      from: [
        {
          who: 'aa',
          submission_id: sid(1),
          summary: '摘'.repeat(FLOW_BRIEF_SUMMARY_MAX + 7),
          fields: [text('must', `${'条'.repeat(FLOW_BRIEF_TEXT_MAX)}\n第二条`)],
        },
      ],
    })
    const [line] = flowBriefSection(long, 8000).from as [string]
    expect(line).toContain(`${'摘'.repeat(FLOW_BRIEF_SUMMARY_MAX)}（还有 7 字）`)
    expect(line).toMatch(/must：条+（还有 6 字）$/)
  })

  test('结构最多 600 字符：八份、退回和自己上一版，标识都是最长的', () => {
    const who = 'a'.repeat(24)
    const worst = flowBriefRequired({
      step: 's'.repeat(20),
      round: 9,
      ask: '',
      from: Array.from({ length: 8 }, (_, i) => ({
        who,
        submission_id: sid(i),
        summary: '',
        fields: [],
      })),
      missing: [],
      back: { by: 'role', who, submission_id: sid(8), summary: '', fields: [] },
      mine: sid(9),
    })
    expect(JSON.stringify({ flow: worst }).length).toBeLessThanOrEqual(600)
  })

  const crowded = input({
    from: Array.from({ length: 4 }, (_, i) => ({
      who: `a${i}`,
      submission_id: sid(i),
      summary: '𠮷"'.repeat(120),
      fields: [text('unsure', '还没核实'.repeat(30))],
    })),
    missing: Array.from({ length: 4 }, (_, i) => ({
      who: `c${i}`,
      why: `报失败：${'𠮷'.repeat(40)}`,
    })),
    back: { by: 'user', note: '第二节再写细一点，"数字"要有出处' },
    mine: sid(9),
  })
  const size = (b: unknown) => jsonBytes({ flow: b })

  test('先缩摘要，缩光了才缩缺席的原因；谁、编号、使用者的话一定在，每一档都放得下', () => {
    const required = size(flowBriefRequired(crowded))
    const full = size(flowBriefSection(crowded, Number.MAX_SAFE_INTEGER))
    const why = `报失败：${'𠮷'.repeat(40)}`
    for (let room = full + 1; room > required - 300; room -= 7) {
      const got = flowBriefSection(crowded, room)
      expect(size(got)).toBeLessThanOrEqual(room)
      expect(JSON.stringify(got)).not.toContain('\\ud')
      expect(got).toMatchObject({
        owner: crowded.ask,
        back: `使用者：${'第二节再写细一点，"数字"要有出处'}`,
        mine: sid(9),
      })
      for (const [i, line] of (got.from ?? []).entries())
        expect(line).toStartWith(`a${i} ${sid(i)}`)
      for (const [i, line] of (got.missing ?? []).entries()) expect(line).toStartWith(`c${i}`)
      const whole = got.missing?.every((line) => line.endsWith(why))
      if (room >= required) expect(whole).toBe(true)
      else for (const line of got.from ?? []) expect(line).toMatch(/^a\d s-[0-9a-f]{16}$/)
    }
    expect(flowBriefSection(crowded, full)).toEqual(flowBriefSection(crowded, Infinity))
    expect(size(flowBriefSection(crowded, full - 1))).toBeLessThan(full)
  })

  test('按份平均缩：短的那份不动，长的一样长', () => {
    const first = crowded.from[0] as FlowBriefInput['from'][number]
    const mixed = {
      ...crowded,
      from: [{ ...first, summary: '短', fields: [] }, ...crowded.from.slice(1)],
    }
    const lines = flowBriefSection(mixed, size(flowBriefRequired(mixed)) + 600).from as string[]
    expect(lines[0]).toEndWith(' 短')
    const cut = lines.slice(1).map((l) => codePoints(l))
    expect(Math.max(...cut) - Math.min(...cut)).toBeLessThanOrEqual(1)
    for (const l of lines.slice(1)) expect(l).toMatch(/（还有 \d+ 字）$/)
  })

  test('连必填的都放不下也照给：省别的由领取时的排版管', () => {
    const got = flowBriefSection(crowded, 0)
    expect(got.owner).toBe(crowded.ask)
    expect(got.missing).toEqual(['c0', 'c1', 'c2', 'c3'])
  })
})

describe('按页读', () => {
  const pages = (all: string) => {
    const out: string[] = []
    for (let part: number | null = 1; part !== null; ) {
      const page = flowDocPart(all, part)
      if (page === null) throw new Error('少一页')
      out.push(page.text)
      part = page.next
    }
    return out
  }

  test('全部字段，长文在前，其余照原来的次序，都以字段名开头', () => {
    const fields: NormalizedField[] = [
      { name: 'verdict', type: 'choice', choice: 'fix' },
      text('must', '一\n二'),
      doc('# 稿子\n正文'),
    ]
    expect(flowDocText(fields)).toBe('plan\n# 稿子\n正文\n\nverdict\nfix\n\nmust\n一\n二')
  })

  test('每页不超过上限，不切断一个字，接起来逐字相同', () => {
    const family = '👨‍👩‍👧‍👦'
    for (const unit of ['a', '字', '𠮷', family, 'é', `a${family}字`]) {
      const long = `x${unit.repeat(Math.floor(DOC_FIELD_MAX_BYTES / Buffer.byteLength(unit)))}`
      const got = pages(flowDocText([doc(long), text('unsure', '还没核实')]))
      expect(got.join('')).toBe(`plan\n${long}\n\nunsure\n还没核实`)
      expect(got.length).toBeGreaterThan(5)
      for (const p of got) {
        expect(Buffer.byteLength(p)).toBeLessThanOrEqual(FLOW_DOC_PAGE_MAX_BYTES)
        expect(p).not.toContain('�')
        if (unit === family) expect(p.replaceAll(family, '')).toMatch(/^[\sa-z一-鿿]*$/)
      }
    }
  })

  test('没有这一页是 null；一个字叠得一页放不下也能读完', () => {
    expect(flowDocPart('短', 1)).toEqual({ text: '短', next: null })
    for (const part of [0, 2, -1, 1.5]) expect(flowDocPart('短', part)).toBeNull()
    const stacked = `e${'\u0301'.repeat(4000)}`
    expect(pages(stacked).join('')).toBe(stacked)
  })
})
