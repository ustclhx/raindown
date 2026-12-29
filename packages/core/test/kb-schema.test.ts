import { describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import { parseFrontmatter } from '../src/frontmatter.ts'
import { DATASET_SECTIONS } from '../src/kb/dataset.ts'
import { PLAYBOOK_FENCE } from '../src/kb/paths.ts'
import { parsePlaybook } from '../src/kb/playbook.ts'
import {
  aliasesOf,
  checkSkillFolderSize,
  DATASET_FIELDS,
  isCurrent,
  type KbIssue,
  kbFieldDocs,
  kbJsonSchemas,
  onlyNoTrustedSource,
  validateKbFile,
} from '../src/kb/schema.ts'
import {
  JUDGE_ON_AFTER_DECIDED_MESSAGE,
  MEASURE_PAIR_MESSAGE,
  VERDICT_REJECT_MESSAGE,
} from '../src/outcomes/measure.ts'

const file = (header: Record<string, unknown>, body = '正文\n') =>
  `---\n${stringify(header)}---\n${body}`

const norm = (over: Record<string, unknown> = {}) => ({
  title: '提交前跑检查',
  summary: '每次提交前跑 lint 与测试',
  version: 1,
  effective_on: '2026-12-01',
  owner: 'user',
  ...over,
})
const resource = (over: Record<string, unknown> = {}) => ({
  type: 'resource',
  title: 'example.com',
  summary: '主站域名',
  workspace: 'ws/demo',
  sources: ['用户确认（2026-12-01）'],
  verified_on: null,
  resource_kind: 'domain',
  ...over,
})
const decision = (over: Record<string, unknown> = {}) => ({
  type: 'decision',
  title: '换托管',
  summary: '迁到新托管',
  workspace: 'ws/demo',
  sources: ['task:t-1'],
  verified_on: null,
  status: 'approved',
  expected_outcome: '延迟下降',
  decided_on: '2026-12-01',
  ...over,
})
const skill = (over: Record<string, unknown> = {}) => ({
  name: 'hello',
  description: '打招呼',
  ...over,
})
const research = (over: Record<string, unknown> = {}) => ({
  title: '竞品定价',
  summary: '三家竞品的价格',
  workspace: 'ws/demo',
  sources: ['https://example.com/pricing'],
  written_by: 'role:researcher',
  written_at: '2026-12-01T08:00:00.000Z',
  expires_on: '2027-03-01',
  ...over,
})

function issues(path: string, content: string | Uint8Array): KbIssue[] {
  const r = validateKbFile(path, content)
  if (r.ok) return []
  return ((r.error.details as { issues?: KbIssue[] } | undefined)?.issues ?? []) as KbIssue[]
}
const okFile = (path: string, content: string | Uint8Array) => validateKbFile(path, content).ok

describe('每级的合法样例', () => {
  test('四级各一个，内部知识五种', () => {
    expect(okFile('norms/x.md', file(norm()))).toBe(true)
    expect(
      okFile(
        'norms/x.md',
        file(
          norm({
            workspace: 'ws/demo',
            deliverables: ['dev'],
            enforced_by: { checker: 'required_fields' },
          }),
        ),
      ),
    ).toBe(true)
    expect(okFile('internal/x.md', file(resource()))).toBe(true)
    expect(okFile('internal/x.md', file(decision()))).toBe(true)
    expect(
      okFile('internal/x.md', file(decision({ status: 'proposed', decided_on: undefined }))),
    ).toBe(true)
    for (const type of ['project', 'plan']) {
      expect(
        okFile('internal/x.md', file({ ...resource({ type }), resource_kind: undefined })),
      ).toBe(true)
    }
    expect(okFile('internal/x.md', file({ type: 'note', title: 't', summary: 's' }))).toBe(true)
    expect(
      okFile(
        'skills/hello/SKILL.md',
        file(
          skill({
            license: 'MIT',
            compatibility: 'bun',
            'allowed-tools': 'Read',
            metadata: { version: '3', workspace: 'ws/demo', x: 'y' },
          }),
        ),
      ),
    ).toBe(true)
    expect(okFile('skills/hello/scripts/run.sh', '#!/bin/sh\necho hi\n')).toBe(true)
    expect(okFile('research/demo/r-0123456789ab.md', file(research()))).toBe(true)
  })

  test('规范的 check 三种写法都读得进；没写的旧规范照样合法；写成别的一律报错', () => {
    const at = (check?: unknown) => issues('norms/x.md', file(norm({ check })))
    for (const check of [
      undefined,
      'remind',
      { checker: 'required_fields', fields: ['report', 'risk'] },
      { reviewer: 'style-checker' },
    ])
      expect(at(check)).toEqual([])
    for (const check of [
      'human',
      { checker: 'pull_request', fields: ['a'] },
      { checker: 'required_fields' },
      { checker: 'required_fields', fields: ['a', 'a'] },
      { reviewer: '写手' },
      { reviewer: 'aa', checker: 'required_fields' },
    ])
      expect(at(check).some((i) => i.field.startsWith('check'))).toBe(true)
  })

  test('资料库页另必填 updates、read_with；别的资源不受影响', () => {
    const at = (over: Record<string, unknown>) =>
      issues('internal/x.md', file(resource(over))).map((i) => i.field)
    const both = { updates: '每天凌晨', read_with: '只读账号连报表库' }
    expect(at({ resource_kind: 'dataset', ...both })).toEqual([])
    expect(at({ resource_kind: 'dataset' })).toEqual(['updates', 'read_with'])
    expect(at({ resource_kind: 'dataset', ...both, updates: '字'.repeat(201) })).toEqual([
      'updates',
    ])
    expect(at({ resource_kind: 'service' })).toEqual([])
  })

  test('resource 保留自定义字段，公共字段照验', () => {
    const r = validateKbFile(
      'internal/x.md',
      file(resource({ registrar: 'x', renew: { month: 3 } })),
    )
    expect(r.ok && (r.data as { header: Record<string, unknown> }).header.registrar).toBe('x')
    expect(
      issues('internal/x.md', file(resource({ registrar: 'x', title: '' }))).map((i) => i.field),
    ).toEqual(['title'])
  })
})

describe('每级每个必填字段缺失', () => {
  const cases: [string, string, Record<string, unknown>][] = [
    ...['title', 'summary', 'version', 'effective_on', 'owner'].map(
      (k): [string, string, Record<string, unknown>] => ['norms/x.md', k, norm({ [k]: undefined })],
    ),
    ...['type', 'title', 'summary', 'workspace', 'sources', 'verified_on', 'resource_kind'].map(
      (k): [string, string, Record<string, unknown>] => [
        'internal/x.md',
        k,
        resource({ [k]: undefined }),
      ],
    ),
    ...['status', 'expected_outcome', 'decided_on'].map(
      (k): [string, string, Record<string, unknown>] => [
        'internal/x.md',
        k,
        decision({ [k]: undefined }),
      ],
    ),
    ...['title', 'summary'].map((k): [string, string, Record<string, unknown>] => [
      'internal/x.md',
      k,
      { type: 'note', title: 't', summary: 's', [k]: undefined },
    ]),
    ...['name', 'description'].map((k): [string, string, Record<string, unknown>] => [
      'skills/hello/SKILL.md',
      k,
      skill({ [k]: undefined }),
    ]),
    ...['title', 'summary', 'workspace', 'sources', 'written_by', 'written_at', 'expires_on'].map(
      (k): [string, string, Record<string, unknown>] => [
        'research/demo/r-0123456789ab.md',
        k,
        research({ [k]: undefined }),
      ],
    ),
  ]
  for (const [path, field, header] of cases) {
    test(`${path} 缺 ${field}`, () => {
      const got = issues(path, file(JSON.parse(JSON.stringify(header))))
      expect(got.some((i) => i.field === field)).toBe(true)
      expect(validateKbFile(path, file(JSON.parse(JSON.stringify(header)))).ok).toBe(false)
    })
  }
  test('note 不要求 sources、workspace、verified_on', () => {
    expect(okFile('internal/x.md', file({ type: 'note', title: 't', summary: 's' }))).toBe(true)
  })
})

describe('上限的边界', () => {
  const normWithBody = (n: number) => file(norm(), `\n${'a'.repeat(n)}\n\n`)
  test('规范正文 1499/1500/1501 字节（去掉首尾空白后）', () => {
    expect(okFile('norms/x.md', normWithBody(1499))).toBe(true)
    expect(okFile('norms/x.md', normWithBody(1500))).toBe(true)
    const r = validateKbFile('norms/x.md', normWithBody(1501))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error.code).toBe('validation_failed')
    expect(!r.ok && r.error.message).toContain(
      '规范正文太长：最多 1500 字节（大约 500 个汉字），现在 1501 字节',
    )
  })
  test('多字节正文按字节算', () => {
    expect(okFile('norms/x.md', file(norm(), '汉'.repeat(500)))).toBe(true)
    expect(okFile('norms/x.md', file(norm(), `${'汉'.repeat(500)}a`))).toBe(false)
  })
  test('规范文件 4096/4097 字节', () => {
    // 正文后面的空白不算进正文上限，但算进整个文件。
    const base = file(norm(), 'a')
    const pad = (n: number) => `${base}${'\n'.repeat(n - Buffer.byteLength(base))}`
    const at = pad(4096)
    const over = `${at}\n`
    expect(Buffer.byteLength(at)).toBe(4096)
    expect(okFile('norms/x.md', at)).toBe(true)
    const r = validateKbFile('norms/x.md', over)
    expect(!r.ok && r.error.message).toContain('不超过 4096 字节，现在 4097')
  })
  test('其余可信文件 64 KiB、外部调研 32 KiB', () => {
    const body = (n: number, h: string) => `${h}${'a'.repeat(n - Buffer.byteLength(h))}`
    const ih = file(resource(), '')
    expect(okFile('internal/x.md', body(65_536, ih))).toBe(true)
    expect(okFile('internal/x.md', body(65_537, ih))).toBe(false)
    expect(okFile('skills/hello/a.txt', 'a'.repeat(65_536))).toBe(true)
    expect(okFile('skills/hello/a.txt', 'a'.repeat(65_537))).toBe(false)
    const rh = file(research(), '')
    expect(okFile('research/demo/r-0123456789ab.md', body(32_768, rh))).toBe(true)
    expect(okFile('research/demo/r-0123456789ab.md', body(32_769, rh))).toBe(false)
  })
  test('技能描述 1024/1025 字（按字算，不按字节）', () => {
    expect(okFile('skills/hello/SKILL.md', file(skill({ description: '字'.repeat(1024) })))).toBe(
      true,
    )
    expect(okFile('skills/hello/SKILL.md', file(skill({ description: '字'.repeat(1025) })))).toBe(
      false,
    )
  })
  test('标题 200/201 字、摘要 500/501 字', () => {
    expect(okFile('norms/x.md', file(norm({ title: '字'.repeat(200) })))).toBe(true)
    expect(okFile('norms/x.md', file(norm({ title: '字'.repeat(201) })))).toBe(false)
    expect(okFile('norms/x.md', file(norm({ summary: 'a'.repeat(500) })))).toBe(true)
    expect(okFile('norms/x.md', file(norm({ summary: 'a'.repeat(501) })))).toBe(false)
  })
  test('技能文件夹 50/51 个文件', () => {
    expect(checkSkillFolderSize(50).ok).toBe(true)
    expect(checkSkillFolderSize(51).ok).toBe(false)
  })
  test('deliverables 1–20、sources 1–20', () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `d${i}`)
    expect(okFile('norms/x.md', file(norm({ deliverables: names(20) })))).toBe(true)
    expect(okFile('norms/x.md', file(norm({ deliverables: names(21) })))).toBe(false)
    expect(okFile('norms/x.md', file(norm({ deliverables: [] })))).toBe(false)
    expect(okFile('internal/x.md', file(resource({ sources: names(20) })))).toBe(true)
    expect(okFile('internal/x.md', file(resource({ sources: names(21) })))).toBe(false)
  })
})

describe('格式规则', () => {
  test('未知键：报不认识的字段；外部调研写了 tier 仍是格式错误', () => {
    const got = issues('research/demo/r-0123456789ab.md', file(research({ tier: 'internal' })))
    expect(got.map((i) => i.code)).toEqual(['unknown_field'])
    expect(issues('norms/x.md', file(norm({ extra: 1 }))).map((i) => i.code)).toEqual([
      'unknown_field',
    ])
    expect(
      issues('skills/hello/SKILL.md', file(skill({ when_to_use: 'x' }))).map((i) => i.code),
    ).toEqual(['unknown_field'])
  })
  test('decision 拒绝 verdict，说明是 VERDICT_REJECT_MESSAGE', () => {
    const r = validateKbFile('internal/x.md', file(decision({ verdict: 'met' })))
    expect(!r.ok && r.error.message).toContain(VERDICT_REJECT_MESSAGE)
    // 正向对照：同一份去掉 verdict 就通过。
    expect(okFile('internal/x.md', file(decision()))).toBe(true)
  })
  test('decision 的度量：合法通过；一半、判定日不晚于决定日、写成一句话都被拒', () => {
    const measure = {
      metric: 'fail_rate',
      source: 'demo-site',
      baseline: 5,
      target: 2,
      observe_days: 1,
      min_samples: 100,
    }
    const good = { measure, judge_on: '2026-12-23' }
    expect(okFile('internal/x.md', file(decision(good)))).toBe(true)
    const pair = (over: Record<string, unknown>) =>
      issues('internal/x.md', file(decision(over))).map((i) => i.message)
    expect(pair({ measure })).toContain(MEASURE_PAIR_MESSAGE)
    expect(pair({ judge_on: '2026-12-23' })).toContain(MEASURE_PAIR_MESSAGE)
    expect(pair({ ...good, judge_on: '2026-12-01' })).toContain(JUDGE_ON_AFTER_DECIDED_MESSAGE)
    expect(okFile('internal/x.md', file(decision({ measure: 'x', judge_on: '2026-12-23' })))).toBe(
      false,
    )
    // 越线比例缺越线条件。
    expect(
      okFile(
        'internal/x.md',
        file(
          decision({ measure: { ...measure, metric: 'over_threshold' }, judge_on: '2026-12-23' }),
        ),
      ),
    ).toBe(false)
  })
  test('enforced_by 只能写检查器', () => {
    expect(okFile('norms/x.md', file(norm({ enforced_by: { checker: 'a' } })))).toBe(true)
    expect(okFile('norms/x.md', file(norm({ enforced_by: { policy: 'git.push' } })))).toBe(false)
    expect(okFile('norms/x.md', file(norm({ enforced_by: { checker: 'a', policy: 'b' } })))).toBe(
      false,
    )
    expect(okFile('norms/x.md', file(norm({ enforced_by: {} })))).toBe(false)
  })
  test('version 是 ≥1 的安全整数、owner 只能是 user', () => {
    expect(okFile('norms/x.md', file(norm({ version: 0 })))).toBe(false)
    expect(okFile('norms/x.md', file(norm({ version: 1.5 })))).toBe(false)
    expect(okFile('norms/x.md', file(norm({ version: '1' })))).toBe(false)
    expect(okFile('norms/x.md', file(norm({ owner: 'role:x' })))).toBe(false)
  })
  test('技能 metadata 只允许字符串；写了 version 也不看', () => {
    expect(okFile('skills/hello/SKILL.md', file(skill({ metadata: { a: 1 } })))).toBe(false)
    expect(okFile('skills/hello/SKILL.md', file(skill({ metadata: { a: 'x'.repeat(201) } })))).toBe(
      false,
    )
    expect(okFile('skills/hello/SKILL.md', file(skill({ metadata: { a: 'x'.repeat(200) } })))).toBe(
      true,
    )
    for (const v of ['1', '1.0', 'x']) {
      expect(okFile('skills/hello/SKILL.md', file(skill({ metadata: { version: v } })))).toBe(true)
    }
    expect(okFile('skills/hello/SKILL.md', file(skill({ metadata: { workspace: 'demo' } })))).toBe(
      false,
    )
    expect(okFile('skills/hello/SKILL.md', file(skill({ 'allowed-tools': ['Read'] })))).toBe(false)
    expect(okFile('skills/hello/SKILL.md', file(skill({ compatibility: 'x'.repeat(501) })))).toBe(
      false,
    )
  })
  test('技能名要等于文件夹名、符合通行格式', () => {
    expect(
      issues('skills/hello/SKILL.md', file(skill({ name: 'other' }))).map((i) => i.field),
    ).toEqual(['name'])
    expect(okFile('skills/hello/SKILL.md', file(skill({ name: 'hello-' })))).toBe(false)
  })
  test('技能文件必须是 UTF-8 文本', () => {
    const nul = validateKbFile('skills/hello/a.bin', new Uint8Array([0x61, 0x00, 0x62]))
    expect(!nul.ok && nul.error.message).toContain('文本')
    const bad = validateKbFile('skills/hello/a.txt', new Uint8Array([0x61, 0xff, 0x62]))
    expect(!bad.ok && bad.error.message).toContain('UTF-8')
    expect(validateKbFile('skills/hello/a.txt', new TextEncoder().encode('合法 \uFFFD')).ok).toBe(
      true,
    )
  })
  test('外部调研的项目要与目录一致；中枢填写字段格式', () => {
    expect(
      issues('research/demo/r-0123456789ab.md', file(research({ workspace: 'ws/other' }))).map(
        (i) => i.field,
      ),
    ).toEqual(['workspace'])
    expect(okFile('research/demo/r-0123456789ab.md', file(research({ written_by: 'codex' })))).toBe(
      false,
    )
    expect(
      okFile('research/demo/r-0123456789ab.md', file(research({ written_at: '2026-12-01' }))),
    ).toBe(false)
  })
  test('路径不是条目返回 invalid_path', () => {
    for (const p of ['index.md', 'Norms/x.md', 'resources/x.md']) {
      const r = validateKbFile(p, file(norm()))
      expect(!r.ok && r.error.code).toBe('invalid_path')
    }
  })
  test('头部缺失或不是合法 YAML', () => {
    expect(okFile('norms/x.md', '没有头部')).toBe(false)
    expect(okFile('norms/x.md', '---\n: : :\n  - [\n---\n')).toBe(false)
    expect(okFile('norms/x.md', '---\n- a\n---\n')).toBe(false)
  })
})

describe('出处', () => {
  const R = 'research/demo/r-0123456789ab'
  test('非笔记只有外部调研作出处：单独的 no_trusted_source（巡检认成 no_source）', () => {
    const got = issues('internal/x.md', file(resource({ sources: [R] })))
    expect(got.map((i) => i.code)).toEqual(['no_trusted_source'])
    expect(onlyNoTrustedSource(got)).toBe(true)
    expect(
      okFile('internal/x.md', file(resource({ sources: [R, '用户确认（2026-12-01）'] }))),
    ).toBe(true)
  })
  test('空数组、缺键是格式错误，不是 no_source', () => {
    for (const sources of [[], undefined]) {
      const got = issues('internal/x.md', file(JSON.parse(JSON.stringify(resource({ sources })))))
      expect(got.length).toBeGreaterThan(0)
      expect(onlyNoTrustedSource(got)).toBe(false)
    }
  })
  test('只有外部调研出处、另有别的格式错误时不算 no_source', () => {
    expect(
      onlyNoTrustedSource(issues('internal/x.md', file(resource({ sources: [R], title: '' })))),
    ).toBe(false)
  })
  test('笔记可以只列外部调研', () => {
    expect(
      okFile('internal/x.md', file({ type: 'note', title: 't', summary: 's', sources: [R] })),
    ).toBe(true)
  })
})

describe('可信正文不能链接外部调研', () => {
  test('正文链接被拒，代码块里的不算', () => {
    const r = validateKbFile(
      'internal/x.md',
      file(resource(), '见 [[research/demo/r-0123456789ab]]\n'),
    )
    expect(!r.ok && r.error.message).toContain('正文里不能链接外部调研')
    expect(
      okFile('internal/x.md', file(resource(), '```\n[[research/demo/r-0123456789ab]]\n```\n')),
    ).toBe(true)
    expect(okFile('norms/x.md', file(norm(), '[看](../research/demo/r-0123456789ab.md)'))).toBe(
      false,
    )
  })
})

describe('错误说明不回显字段的值与键名', () => {
  test('多处错误的值都带标记串', () => {
    const MARK = ['MRK', 'zq9', 'X7'].join('')
    const header = {
      ...resource({
        title: MARK.repeat(100),
        summary: 7,
        workspace: `ws/${MARK}!`,
        sources: [`research/${MARK}`],
        verified_on: MARK,
        resource_kind: MARK,
      }),
      type: 'resource',
    }
    const r = validateKbFile('internal/x.md', file(header))
    expect(r.ok).toBe(false)
    const text = JSON.stringify(r)
    expect(text.includes(MARK)).toBe(false)
    const unknownKey = validateKbFile('norms/x.md', file({ ...norm(), [MARK]: MARK }))
    expect(unknownKey.ok).toBe(false)
    expect(JSON.stringify(unknownKey).includes(MARK)).toBe(false)
    const meta = validateKbFile('skills/hello/SKILL.md', file(skill({ metadata: { [MARK]: 3 } })))
    expect(meta.ok).toBe(false)
    expect(JSON.stringify(meta).includes(MARK)).toBe(false)
    const yamlErr = validateKbFile('norms/x.md', `---\ntitle: [${MARK}\n---\n`)
    expect(yamlErr.ok).toBe(false)
    expect(JSON.stringify(yamlErr).includes(MARK)).toBe(false)
  })
})

describe('常见问法与被谁取代（add-knowledge-finding D1）', () => {
  const note = (over: Record<string, unknown> = {}) => ({
    type: 'note',
    title: '笔记',
    summary: '摘要',
    ...over,
  })
  const many = (n: number) => Array.from({ length: n }, (_, i) => `问法 ${i}`)

  test('aliases：1–12 项、每项 1–60 字、不重复、不能只有空白；规范与五种内部知识都能写', () => {
    for (const ok of [many(1), many(3), many(12), ['字'.repeat(60)]]) {
      expect(okFile('internal/a.md', file(note({ aliases: ok })))).toBe(true)
    }
    const over = issues('internal/a.md', file(note({ aliases: many(13) })))
    expect(over.map((i) => i.message)).toEqual(['aliases 最多 12 项'])
    for (const bad of [[], ['字'.repeat(61)], ['a', 'a'], [' '], '一句话', [1]]) {
      expect(okFile('internal/a.md', file(note({ aliases: bad })))).toBe(false)
    }
    const aliases = ['怎么提交']
    expect(okFile('norms/a.md', file(norm({ aliases })))).toBe(true)
    expect(okFile('internal/a.md', file(resource({ aliases })))).toBe(true)
    expect(okFile('internal/a.md', file(decision({ aliases })))).toBe(true)
  })

  test('技能写在 metadata.aliases，是一段文字；顶层键不接受', () => {
    expect(
      okFile('skills/hello/SKILL.md', file(skill({ metadata: { aliases: '问候 你好' } }))),
    ).toBe(true)
    expect(okFile('skills/hello/SKILL.md', file(skill({ aliases: ['问候'] })))).toBe(false)
    const header = skill({ metadata: { aliases: '问候 你好' } })
    expect(aliasesOf({ tier: 'skill', header })).toEqual(['问候', '你好'])
    expect(aliasesOf({ tier: 'norm', header: norm({ aliases: ['a'] }) })).toEqual(['a'])
    expect(aliasesOf({ tier: 'internal', header: note() })).toEqual([])
  })

  test('superseded_by 只能是规范、内部知识或技能的根标识；规范没有这个字段', () => {
    for (const ok of ['norms/a', 'internal/x/b', 'skills/hello']) {
      expect(okFile('internal/a.md', file(note({ superseded_by: ok })))).toBe(true)
    }
    for (const bad of [
      'research/demo/r-0123456789ab',
      'skills/hello/SKILL.md',
      'skills/hello/run.sh',
      'raw/a',
      'a',
      '',
      null,
    ]) {
      expect(okFile('internal/a.md', file(note({ superseded_by: bad })))).toBe(false)
    }
    expect(okFile('norms/a.md', file(norm({ superseded_by: 'norms/b' })))).toBe(false)
  })

  test('决策写了 superseded_by，status 必须是 superseded', () => {
    const by = { superseded_by: 'internal/b' }
    expect(issues('internal/a.md', file(decision(by))).map((i) => i.field)).toEqual(['status'])
    expect(okFile('internal/a.md', file(decision({ ...by, status: 'superseded' })))).toBe(true)
  })

  test('isCurrent：写了 superseded_by 或决策 superseded 都不现行；驳回的决策仍算现行', () => {
    const of = (header: Record<string, unknown>) => isCurrent({ tier: 'internal', header })
    expect([
      of(note()),
      of(note({ superseded_by: 'internal/b' })),
      of(decision({ status: 'superseded' })),
      of(decision({ status: 'rejected' })),
      // 资源的自定义字段 status 不是决策的状态。
      of(resource({ status: 'superseded' })),
      isCurrent({ tier: 'norm', header: norm() }),
    ]).toEqual([true, false, false, true, true, true])
  })
})

describe('JSON Schema 与字段说明出自同一份模式', () => {
  test('四份 JSON Schema', () => {
    const s = kbJsonSchemas()
    expect(Object.keys(s).sort()).toEqual([
      'kb/internal.schema.json',
      'kb/norm.schema.json',
      'kb/research.schema.json',
      'kb/skill.schema.json',
    ])
    const normSchema = s['kb/norm.schema.json'] as {
      properties: Record<string, unknown>
      additionalProperties: unknown
    }
    expect(Object.keys(normSchema.properties)).toContain('enforced_by')
    expect(normSchema.additionalProperties).toBe(false)
  })
  test('字段说明列出各级字段与上限', () => {
    const docs = kbFieldDocs()
    for (const s of [
      '`effective_on`（必填）',
      '`resource_kind`（必填）',
      '`allowed-tools`（可选）',
      '`expires_on`（必填）',
      '`aliases`（可选）',
      '`superseded_by`（可选）',
      '1500',
      '4096',
      '65536',
      '32768',
    ]) {
      expect(docs).toContain(s)
    }
    expect(docs).not.toContain('`verdict`（')
    // 新写必填和旧文件读得了分开说；资料库页、做法块写全。
    expect(docs).toContain('`check`（新写、改动时必填')
    expect(docs).toContain('`enforced_by`（新写的不能写')
    for (const key of Object.keys(DATASET_FIELDS)) expect(docs).toContain(`\`${key}\`（必填）`)
    for (const name of DATASET_SECTIONS) expect(docs).toContain(`\`## ${name}\``)
    expect(docs).toContain(`\`\`\`${PLAYBOOK_FENCE}\n`)
    expect(docs).toContain('`measure`（可选）')
    expect(docs).toContain('`judge_on`（可选）')
  })
  test('字段说明里的做法块照抄就能用', () => {
    const text = /^~~~~markdown\n([\s\S]*?)^~~~~$/m.exec(kbFieldDocs())?.[1] ?? ''
    const parsed = parseFrontmatter(text)
    if (!parsed.ok) throw new Error(parsed.error.message)
    const page = parsePlaybook({
      text,
      body: parsed.data.body,
      header: { name: 'weekly-report', description: '写一份周报', metadata: undefined },
    })
    expect(page?.problems).toEqual([])
    expect(page?.deliverable?.name).toBe('weekly-report')
    expect(validateKbFile('skills/weekly-report/SKILL.md', text).ok).toBe(true)
  })
})

test('空白和调研文件路径不能充当独立出处，调研写入时间须真实', () => {
  for (const s of [' ', ' research/demo/r-0123456789ab ', 'research/demo/r-0123456789ab.md']) {
    const found = issues('internal/a.md', file(resource({ sources: [s] })))
    expect(found.length).toBeGreaterThan(0)
    expect(onlyNoTrustedSource(found)).toBe(s.trim() !== '')
  }
  expect(
    okFile(
      'research/demo/r-0123456789ab.md',
      file(research({ written_at: '2026-02-30T25:00:00Z' })),
    ),
  ).toBe(false)
})
test('资源自定义字段不能声明级', () => {
  expect(okFile('internal/a.md', file(resource({ tier: 'research' })))).toBe(false)
  expect(okFile('internal/a.md', file(resource({ custom: 'hello' })))).toBe(true)
})
