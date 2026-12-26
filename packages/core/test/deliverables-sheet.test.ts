import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  CHECKERS,
  collectProblems,
  type DeliverableSpec,
  type DeliverableSpecInput,
  normalizeSheet,
  runChecks,
  SUBMISSION_MAX_BYTES,
  sheetBytes,
  sheetDigest,
  sheetSizeProblem,
  submitKey,
  withDeliverableDefaults,
} from '../src/index.ts'

const REGISTERED = 'plain-registered-value-7q2'
// 像密钥的样例一律在运行时拼出来：整段写成字面量会被仓库的密钥扫描当成真密钥拦下。
const LOW_CONFIDENCE = ['token=', 'abcdefgh', '1234'].join('')
const registeredSecrets = (text: string) => text.replaceAll(REGISTERED, '[secret:test/value]')
const opts = { registeredSecrets }

const makeSpec = (input: Partial<DeliverableSpecInput> = {}): DeliverableSpec =>
  withDeliverableDefaults({
    title: '测试',
    fields: [
      { name: 'output', label: '产出在哪', type: 'text', max_length: 20 },
      { name: 'link', label: '链接', type: 'evidence', max_items: 3 },
      { name: 'grade', label: '等级', type: 'choice', options: ['好', '一般'] },
      { name: 'count', label: '数量', type: 'number', min: 0, max: 10, integer: true },
    ],
    checks: [
      { checker: 'required_fields', params: { fields: ['output', 'link', 'count'] } },
      { checker: 'human_confirm', params: { prompt: '看一眼链接能不能打开' } },
    ],
    ...input,
  })

const spec = makeSpec()
const fields = (f: Record<string, unknown>) => f

/** 规范化后跑 intake，返回合并后的问题。 */
const allProblems = (s: DeliverableSpec, f: Record<string, unknown>, summary = '做完了') => {
  const n = normalizeSheet(s, { summary, fields: f }, opts)
  return collectProblems(n, runChecks('intake', s, n.sheet), s, opts)
}

describe('检查器', () => {
  test('必填字段为空白：指出 output 缺失', () => {
    const problems = allProblems(
      spec,
      fields({ output: '   ', link: ['commit:abcdef1'], count: 1 }),
    )
    expect(problems).toEqual([
      {
        target: 'field',
        field: 'output',
        label: '产出在哪',
        code: 'missing',
        message: '「产出在哪」必须填写',
      },
    ])
  })

  test('数值字段填 0：必填检查通过', () => {
    const n = normalizeSheet(
      spec,
      { summary: '好', fields: { output: 'x', link: ['commit:abcdef1'], count: 0 } },
      opts,
    )
    expect(n.valid).toBe(true)
    expect(runChecks('intake', spec, n.sheet)).toEqual([
      { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
    ])
  })

  test('两项必填都没填：两条问题', () => {
    const problems = allProblems(spec, fields({ count: 1 }))
    expect(problems.map((p) => [p.field, p.code])).toEqual([
      ['output', 'missing'],
      ['link', 'missing'],
    ])
  })

  test('人工确认：needs_human 带约定里写的提示，只在 review 阶段', () => {
    const n = normalizeSheet(
      spec,
      { summary: '好', fields: { output: 'x', link: ['commit:abcdef1'], count: 2 } },
      opts,
    )
    expect(runChecks('review', spec, n.sheet)).toEqual([
      {
        index: 1,
        checker: 'human_confirm',
        phase: 'review',
        outcome: 'needs_human',
        prompt: '看一眼链接能不能打开',
      },
    ])
  })

  test('人工确认省略提示时用缺省提示', () => {
    const s = makeSpec({ checks: [{ checker: 'human_confirm' }] })
    const [r] = runChecks('review', s, { summary: 'x', fields: [] })
    expect(r?.outcome === 'needs_human' && r.prompt).toBe('对照任务目标，看一眼产出是否符合')
  })

  test('登记表可注入；检查器给出与阶段不符的结果时抛出', () => {
    const registry = {
      ...CHECKERS,
      human_confirm: { ...CHECKERS.human_confirm, run: () => ({ outcome: 'pass' as const }) },
    }
    expect(runChecks('review', spec, { summary: 'x', fields: [] }, registry)[0]?.outcome).toBe(
      'pass',
    )
    const wrong = {
      ...CHECKERS,
      human_confirm: { ...CHECKERS.human_confirm, phase: 'intake' as const },
    }
    expect(() => runChecks('intake', spec, { summary: 'x', fields: [] }, wrong)).toThrow()
  })
})

describe('normalizeSheet / collectProblems', () => {
  test('未知字段、漏填必填项、证据含密钥：三类问题一次返回，按字段去重', () => {
    const token = ['https://example.com/cb?access_token=', 'abcdef12', '34567890'].join('')
    const n = normalizeSheet(
      spec,
      { summary: '做完了', fields: { surprise: 'x', link: ['commit:abcdef1', token], count: 1 } },
      opts,
    )
    expect(n.valid).toBe(false)
    const problems = collectProblems(n, runChecks('intake', spec, n.sheet), spec, opts)
    // link 已有密钥问题，不再重复报缺失；output 只报一次缺失。
    expect(problems.map((p) => [p.field, p.code])).toEqual([
      ['surprise', 'unknown_field'],
      ['link', 'secret_suspected'],
      ['output', 'missing'],
    ])
    expect(JSON.stringify(problems)).not.toContain('access_token')
    expect(JSON.stringify(problems)).not.toContain('abcdef1234567890')
  })

  test('登记过的值出现在证据、选项、未知字段名里：secret_suspected，不回显', () => {
    const n = normalizeSheet(
      spec,
      {
        summary: '做完了',
        fields: {
          output: 'x',
          link: [`path:docs/${REGISTERED}`],
          grade: REGISTERED,
          [REGISTERED]: 1,
          count: 1,
        },
      },
      opts,
    )
    expect(n.problems.map((p) => [p.field, p.code])).toEqual([
      ['[secret:test/value]', 'secret_suspected'],
      ['link', 'secret_suspected'],
      ['grade', 'secret_suspected'],
    ])
    expect(JSON.stringify(n.problems)).not.toContain(REGISTERED)
  })

  test('无原型对象的 __proto__、constructor 作为未知字段报出', () => {
    const f: Record<string, unknown> = Object.create(null)
    Object.defineProperty(f, '__proto__', { value: 'x', enumerable: true })
    Object.defineProperty(f, 'constructor', { value: 'y', enumerable: true })
    f.output = 'ok'
    const n = normalizeSheet(spec, { summary: '好', fields: f }, opts)
    expect(n.problems.filter((p) => p.code === 'unknown_field').map((p) => p.field)).toEqual([
      '__proto__',
      'constructor',
    ])
    expect(n.valid).toBe(false)
  })

  test('文本超长、选项不在列表、数值越界与非整数', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ output: '字'.repeat(21) }, 'output', '不能超过 20 字'],
      [{ output: 5 }, 'output', '应填写文本'],
      [{ grade: '差' }, 'grade', '不在可选项里'],
      [{ count: 11 }, 'count', '不能大于 10'],
      [{ count: -1 }, 'count', '不能小于 0'],
      [{ count: 1.5 }, 'count', '应填写整数'],
      [{ count: '3' }, 'count', '应填写数字'],
      [{ count: Number.NaN }, 'count', '应填写数字'],
      [
        { link: ['commit:abcdef1', 'commit:abcdef2', 'commit:abcdef3', 'commit:abcdef4'] },
        'link',
        '最多 3 条',
      ],
      [{ link: 'commit:abcdef1' }, 'link', '应填写证据线索列表'],
    ]
    for (const [f, field, message] of cases) {
      const n = normalizeSheet(spec, { summary: '好', fields: f }, opts)
      expect(n.valid).toBe(false)
      expect(n.problems).toHaveLength(1)
      expect(n.problems[0]?.field).toBe(field)
      expect(n.problems[0]?.code).toBe('invalid')
      expect(n.problems[0]?.message).toContain(message)
      expect(n.sheet.fields.some((x) => x.name === field)).toBe(false)
    }
  })

  test('文本按字计长：20 个中文字正好合法', () => {
    const n = normalizeSheet(spec, { summary: '好', fields: { output: '字'.repeat(20) } }, opts)
    expect(n.valid).toBe(true)
  })

  test('三种证据写法合法，按约定顺序规范化', () => {
    const n = normalizeSheet(
      spec,
      {
        summary: '好',
        fields: {
          count: 3,
          link: ['https://example.com/a', 'commit:ABCDEF1234', 'path:docs/report.md'],
          output: '在仓库里',
          grade: '好',
        },
      },
      opts,
    )
    expect(n.valid).toBe(true)
    expect(n.sheet.fields).toEqual([
      { name: 'output', type: 'text', text: '在仓库里' },
      {
        name: 'link',
        type: 'evidence',
        refs: [
          { kind: 'url', ref: 'https://example.com/a' },
          { kind: 'commit', ref: 'ABCDEF1234' },
          { kind: 'path', ref: 'docs/report.md' },
        ],
      },
      { name: 'grade', type: 'choice', choice: '好' },
      { name: 'count', type: 'number', number: 3 },
    ])
  })

  test('非法证据写法：..、绝对路径、ftp://、Windows 盘符、网址里的控制字符', () => {
    for (const bad of [
      'path:../secret',
      'path:docs/../../etc',
      'path:/etc/passwd',
      'ftp://example.com/x',
      'path:C:\\tmp\\report',
      'path:\\\\server\\share',
      'https://example.com/a\u0000b',
      'commit:xyz',
      '',
    ]) {
      const n = normalizeSheet(spec, { summary: '好', fields: { link: [bad] } }, opts)
      expect(n.problems.map((p) => [p.field, p.code])).toEqual([['link', 'invalid']])
      expect(n.problems[0]?.message).toContain('第 1 条')
    }
  })

  test('空值算没填，不出现在规范化结果里', () => {
    const n = normalizeSheet(
      spec,
      { summary: '好', fields: { output: '', link: [], grade: ' ' } },
      opts,
    )
    expect(n.valid).toBe(true)
    expect(n.sheet.fields).toEqual([])
  })

  test('结论为空或超长', () => {
    expect(normalizeSheet(spec, { summary: '  ', fields: {} }, opts).problems).toEqual([
      {
        target: 'summary',
        field: null,
        label: '结论',
        code: 'missing',
        message: '「结论」必须填写',
      },
    ])
    const long = normalizeSheet(spec, { summary: 'x'.repeat(2001), fields: {} }, opts)
    expect(long.problems.map((p) => [p.target, p.code])).toEqual([['summary', 'invalid']])
  })

  test('约定字段可以叫 summary，与结论分开报', () => {
    const s = makeSpec({
      fields: [{ name: 'summary', label: '摘要', type: 'text' }],
      checks: [
        { checker: 'required_fields', params: { fields: ['summary'] } },
        { checker: 'human_confirm' },
      ],
    })
    const problems = allProblems(s, {}, ' ')
    expect(problems.map((p) => [p.target, p.field])).toEqual([
      ['summary', null],
      ['field', 'summary'],
    ])
  })
})

describe('摘要与提交键', () => {
  test('键顺序不同的同一内容摘要相同，内容不同摘要不同', () => {
    const a = normalizeSheet(spec, { summary: '好', fields: { output: 'x', count: 1 } }, opts)
    const b = normalizeSheet(spec, { summary: '好', fields: { count: 1, output: 'x' } }, opts)
    const c = normalizeSheet(spec, { summary: '好', fields: { count: 2, output: 'x' } }, opts)
    expect(sheetDigest(a.sheet)).toBe(sheetDigest(b.sheet))
    expect(sheetDigest(a.sheet)).not.toBe(sheetDigest(c.sheet))
    expect(sheetDigest(a.sheet)).toMatch(/^[0-9a-f]{64}$/)
  })

  test('没写 knowledge 时，摘要和大小与没有这一项之前逐字节相同；写了才进摘要', () => {
    const base = { summary: '好', fields: { output: 'x' } }
    const old = '{"fields":[{"name":"output","text":"x","type":"text"}],"summary":"好"}'
    const plain = normalizeSheet(spec, base, opts).sheet
    expect(sheetDigest(plain)).toBe(createHash('sha256').update(old, 'utf8').digest('hex'))
    expect(sheetBytes(plain)).toBe(Buffer.byteLength(old, 'utf8'))
    const empty = normalizeSheet(spec, { ...base, knowledge: { used: [], problems: [] } }, opts)
    expect(sheetDigest(empty.sheet)).toBe(sheetDigest(plain))
    const digests = [{ used: ['internal/a'] }, { used: ['internal/b'] }].map((knowledge) =>
      sheetDigest(normalizeSheet(spec, { ...base, knowledge }, opts).sheet),
    )
    expect(new Set([...digests, sheetDigest(plain)]).size).toBe(3)
  })

  test('同一字符串作为显式键与作为摘要得到的提交键不同', () => {
    const digest = sheetDigest({ summary: '好', fields: [] })
    const asKey = submitKey({ idempotencyKey: digest, digest })
    const asDigest = submitKey({ digest })
    expect(asKey).not.toBe(asDigest)
    expect(asKey).toMatch(/^k:[0-9a-f]{64}$/)
    expect(asDigest).toBe(`d:${digest}`)
    expect(asKey).not.toContain(digest)
  })
})

describe('结果单整体大小', () => {
  test('五个各 4000 字的中文文本字段在限额内', () => {
    const s = makeSpec({
      fields: Array.from({ length: 5 }, (_, i) => ({
        name: `t${i}`,
        label: `文本${i}`,
        type: 'text' as const,
        max_length: 4000,
      })),
      checks: [{ checker: 'human_confirm' }],
    })
    const f = Object.fromEntries(s.fields.map((x) => [x.name, '中'.repeat(4000)]))
    const n = normalizeSheet(s, { summary: '结'.repeat(2000), fields: f }, opts)
    expect(n.valid).toBe(true)
    expect(sheetBytes(n.sheet)).toBeGreaterThan(60_000)
    expect(sheetBytes(n.sheet)).toBeLessThanOrEqual(SUBMISSION_MAX_BYTES)
  })

  test('20 个证据字段各 10 条、每条 2048 字：字段各自合法但整体超限', () => {
    const s = makeSpec({
      fields: Array.from({ length: 20 }, (_, i) => ({
        name: `e${i}`,
        label: `证据${i}`,
        type: 'evidence' as const,
        max_items: 10,
      })),
      checks: [{ checker: 'human_confirm' }],
    })
    const url = (i: number) =>
      `https://example.com/${String(i).padStart(4, '0')}${'a'.repeat(2048 - 24)}`
    expect(url(0)).toHaveLength(2048)
    const f = Object.fromEntries(
      s.fields.map((x, j) => [x.name, Array.from({ length: 10 }, (_, i) => url(j * 10 + i))]),
    )
    const n = normalizeSheet(s, { summary: '好', fields: f }, opts)
    // 每个字段都规范化成功，只有整单超限。
    expect(n.sheet.fields).toHaveLength(20)
    expect(n.valid).toBe(false)
    const sizeProblem = sheetSizeProblem(n.sheet)
    expect(sizeProblem).not.toBeNull()
    expect(n.problems).toEqual(sizeProblem ? [sizeProblem] : [])
    expect(n.problems[0]?.target).toBe('sheet')
  })
})

describe('密钥检查的顺序与范围（验收第 2 项）', () => {
  const full = { output: 'x', link: ['commit:abcdef1'], count: 1 }

  test('显式幂等键含登记值：整单 secret_suspected，不查键，不进摘要，与其他问题一并返回', () => {
    const clean = normalizeSheet(spec, { summary: '好', fields: full }, opts)
    const n = normalizeSheet(
      spec,
      { summary: '好', fields: { ...full, extra: 1 }, idempotency_key: `k-${REGISTERED}` },
      opts,
    )
    expect(n.valid).toBe(false)
    expect(n.problems.map((p) => [p.target, p.field, p.code])).toEqual([
      ['field', 'extra', 'unknown_field'],
      ['sheet', null, 'secret_suspected'],
    ])
    expect(JSON.stringify(n)).not.toContain(REGISTERED)
    // 幂等键不影响内容摘要。
    const sameFields = normalizeSheet(
      spec,
      { summary: '好', fields: full, idempotency_key: `k-${REGISTERED}` },
      opts,
    )
    expect(sheetDigest(sameFields.sheet)).toBe(sheetDigest(clean.sheet))
    expect(sameFields.valid).toBe(false)
  })

  test('控制字段幂等键与名叫 idempotency_key 的业务字段互不相干', () => {
    const s = makeSpec({
      fields: [{ name: 'idempotency_key', label: '业务键', type: 'choice', options: ['甲', '乙'] }],
      checks: [{ checker: 'human_confirm' }],
    })
    // 业务字段合法、控制键含密钥：只有整单问题。
    const a = normalizeSheet(
      s,
      { summary: '好', fields: { idempotency_key: '甲' }, idempotency_key: REGISTERED },
      opts,
    )
    expect(a.problems.map((p) => [p.target, p.code])).toEqual([['sheet', 'secret_suspected']])
    expect(a.sheet.fields).toEqual([{ name: 'idempotency_key', type: 'choice', choice: '甲' }])
    // 控制键干净、业务字段含密钥：只报业务字段。
    const b = normalizeSheet(
      s,
      { summary: '好', fields: { idempotency_key: REGISTERED }, idempotency_key: 'k-1' },
      opts,
    )
    expect(b.problems.map((p) => [p.target, p.field, p.code])).toEqual([
      ['field', 'idempotency_key', 'secret_suspected'],
    ])
    expect(JSON.stringify([a, b])).not.toContain(REGISTERED)
  })

  test('合法选项在固定副本后才登记：先查密钥，再查是否可选', () => {
    const s = makeSpec({
      fields: [
        { name: 'output', label: '产出', type: 'text' },
        {
          name: 'grade',
          label: '等级',
          type: 'choice',
          options: [REGISTERED, LOW_CONFIDENCE, '好'],
        },
      ],
      checks: [
        { checker: 'required_fields', params: { fields: ['output'] } },
        { checker: 'human_confirm' },
      ],
    })
    for (const choice of [REGISTERED, LOW_CONFIDENCE]) {
      const n = normalizeSheet(s, { summary: '好', fields: { grade: choice } }, opts)
      expect(n.valid).toBe(false)
      const problems = collectProblems(n, runChecks('intake', s, n.sheet), s, opts)
      expect(problems.map((p) => [p.field, p.code])).toEqual([
        ['grade', 'secret_suspected'],
        ['output', 'missing'],
      ])
      expect(JSON.stringify(problems)).not.toContain(REGISTERED)
      expect(JSON.stringify(problems)).not.toContain('abcdefgh1234')
    }
    // 选错时说明里不列出候选值。
    const wrong = normalizeSheet(s, { summary: '好', fields: { output: 'x', grade: '差' } }, opts)
    expect(wrong.problems.map((p) => p.code)).toEqual(['invalid'])
    expect(JSON.stringify(wrong.problems)).not.toContain(REGISTERED)
    expect(JSON.stringify(wrong.problems)).not.toContain('abcdefgh1234')
  })

  test('证据的密钥问题优先于条数与写法错误', () => {
    const s = makeSpec({
      fields: [{ name: 'link', label: '链接', type: 'evidence', max_items: 1 }],
      checks: [{ checker: 'human_confirm' }],
    })
    for (const link of [
      ['commit:abcdef1', `path:${REGISTERED}`],
      ['ftp://bad', `https://x.example/${REGISTERED}`],
      `path:${REGISTERED}`,
    ]) {
      const n = normalizeSheet(s, { summary: '好', fields: { link, other: 1 } }, opts)
      expect(n.valid).toBe(false)
      expect(n.problems.map((p) => [p.field, p.code])).toEqual([
        ['other', 'unknown_field'],
        ['link', 'secret_suspected'],
      ])
      expect(JSON.stringify(n.problems)).not.toContain(REGISTERED)
    }
  })
})

describe('固定副本之后才登记的值不出现在问题里（验收第 3 项）', () => {
  const NAME = 'late_registered_name'
  const LABEL = '后登记的标签值'
  const OPTION = '后登记的选项值'
  const late = (text: string) =>
    text
      .replaceAll(NAME, '[secret:a]')
      .replaceAll(LABEL, '[secret:b]')
      .replaceAll(OPTION, '[secret:c]')
  const lateOpts = { registeredSecrets: late }
  const s = makeSpec({
    fields: [
      { name: NAME, label: '名字后登记', type: 'text' },
      { name: 'note', label: LABEL, type: 'text', max_length: 3 },
      { name: 'grade', label: '等级', type: 'choice', options: [OPTION, '好'] },
    ],
    checks: [
      { checker: 'required_fields', params: { fields: [NAME, 'note'] } },
      { checker: 'human_confirm' },
    ],
  })
  const leaks = (v: unknown) => [NAME, LABEL, OPTION].filter((x) => JSON.stringify(v).includes(x))

  test('漏填：字段名命中时用第几个字段定位', () => {
    const n = normalizeSheet(s, { summary: '好', fields: {} }, lateOpts)
    const problems = collectProblems(n, runChecks('intake', s, n.sheet), s, lateOpts)
    expect(problems.map((p) => [p.field, p.code])).toEqual([
      ['[第 1 个字段]', 'missing'],
      ['note', 'missing'],
    ])
    expect(problems[1]?.label).toBe('[第 2 个字段]')
    expect(leaks(problems)).toEqual([])
  })

  test('超长、选错、填了名字命中的字段：都不带出原值，名字命中的字段不进入规范化结果', () => {
    const n = normalizeSheet(
      s,
      { summary: '好', fields: { [NAME]: 'x', note: '太长了的文字', grade: '差' } },
      lateOpts,
    )
    expect(n.problems.map((p) => [p.field, p.code])).toEqual([
      ['[第 1 个字段]', 'secret_suspected'],
      ['note', 'invalid'],
      ['grade', 'invalid'],
    ])
    expect(n.sheet.fields).toEqual([])
    const problems = collectProblems(n, runChecks('intake', s, n.sheet), s, lateOpts)
    expect(problems).toHaveLength(3)
    expect(leaks(problems)).toEqual([])
  })
})

describe('未知字段各报一条（验收第 4 项）', () => {
  test('前 100 多个字相同的两个未知字段名', () => {
    const prefix = 'x'.repeat(101)
    const n = normalizeSheet(
      spec,
      { summary: '好', fields: { [`${prefix}a`]: 1, [`${prefix}b`]: 2 } },
      opts,
    )
    expect(n.problems.filter((p) => p.code === 'unknown_field')).toHaveLength(2)
    for (const p of n.problems) expect([...(p.field ?? '')].length).toBeLessThanOrEqual(100)
  })

  test('遮蔽后标记相同的两个敏感字段名', () => {
    const n = normalizeSheet(
      spec,
      { summary: '好', fields: { [`a${REGISTERED}`]: 1, [`${REGISTERED}`]: 2 } },
      { registeredSecrets: (t) => t.replaceAll(REGISTERED, '[secret:x]').replace(/^a\[/, '[') },
    )
    const secrets = n.problems.filter((p) => p.code === 'secret_suspected')
    expect(secrets).toHaveLength(2)
    expect(JSON.stringify(secrets)).not.toContain(REGISTERED)
  })
})

describe('证据路径的盘符', () => {
  test('盘符后不跟斜杠的不算绝对路径', () => {
    for (const ok of ['path:a:b', 'path:C:notes']) {
      expect(normalizeSheet(spec, { summary: '好', fields: { link: [ok] } }, opts).valid).toBe(true)
    }
    for (const bad of ['path:C:/tmp', 'path:c:\\tmp']) {
      expect(normalizeSheet(spec, { summary: '好', fields: { link: [bad] } }, opts).valid).toBe(
        false,
      )
    }
  })
})

describe('第二轮验收：字段名只命中低置信规则时照常填写', () => {
  const NAME = ['sk', 'test', 'classificationreport'].join('_')
  const s = makeSpec({
    fields: [{ name: NAME, label: '准确率', type: 'number' }],
    checks: [
      { checker: 'required_fields', params: { fields: [NAME] } },
      { checker: 'human_confirm' },
    ],
  })

  test('同一副本：未登记时能填且必填通过，登记该字段名后再填才拒收且不回显', () => {
    const before = normalizeSheet(
      s,
      { summary: '好', fields: { [NAME]: 0.96 } },
      { registeredSecrets: (t) => t },
    )
    expect(before.valid).toBe(true)
    expect(before.sheet.fields).toEqual([{ name: NAME, type: 'number', number: 0.96 }])
    expect(runChecks('intake', s, before.sheet)[0]?.outcome).toBe('pass')

    const late = { registeredSecrets: (t: string) => t.replaceAll(NAME, '[secret:m]') }
    const after = normalizeSheet(s, { summary: '好', fields: { [NAME]: 0.96 } }, late)
    expect(after.valid).toBe(false)
    const problems = collectProblems(after, runChecks('intake', s, after.sheet), s, late)
    expect(problems.map((p) => [p.field, p.code])).toEqual([['[第 1 个字段]', 'secret_suspected']])
    expect(JSON.stringify(problems)).not.toContain(NAME)
  })
})
