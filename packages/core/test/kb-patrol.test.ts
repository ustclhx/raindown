import { describe, expect, test } from 'bun:test'
import { stringify } from 'yaml'
import {
  type PatrolFile,
  type PatrolIssue,
  type PatrolRegistry,
  type PatrolSnapshot,
  patrolBrain,
  patrolKey,
} from '../src/kb/patrol.ts'

const TODAY = '2026-12-23'
const registry = (over: Partial<PatrolRegistry> = {}): PatrolRegistry => ({
  deliverables: new Set(['pull-request', 'article']),
  checkers: new Set(['commit_checks']),
  today: TODAY,
  ...over,
})

const doc = (header: Record<string, unknown>, body = '正文\n') =>
  `---\n${stringify(header)}---\n${body}`

const addDays = (date: string, n: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

const resource = (over: Record<string, unknown> = {}) => ({
  type: 'resource',
  title: 'example.com',
  summary: '主站域名',
  workspace: 'ws/demo',
  sources: ['用户确认（2026-12-01）'],
  verified_on: addDays(TODAY, -30),
  resource_kind: 'domain',
  ...over,
})
const plan = (over: Record<string, unknown> = {}) => ({
  type: 'plan',
  title: '发布计划',
  summary: '本月发布',
  workspace: 'ws/demo',
  sources: ['用户确认（2026-12-01）'],
  verified_on: addDays(TODAY, -30),
  ...over,
})
const project = (over: Record<string, unknown> = {}) => ({
  type: 'project',
  title: '演示项目',
  summary: '入口',
  workspace: 'ws/demo',
  sources: ['用户确认（2026-12-01）'],
  verified_on: addDays(TODAY, -30),
  ...over,
})
const note = (over: Record<string, unknown> = {}) => ({
  type: 'note',
  title: '随手记',
  summary: '一条笔记',
  ...over,
})
const norm = (over: Record<string, unknown> = {}) => ({
  title: '提交前跑检查',
  summary: '每次提交前跑 lint 与测试',
  version: 1,
  effective_on: '2026-12-01',
  owner: 'user',
  ...over,
})

/** 一份会记录读取的快照构造器。 */
function build(
  files: Record<string, string | Partial<PatrolFile>>,
  rawPaths: string[] = [],
): { snapshot: PatrolSnapshot; reads: string[] } {
  const reads: string[] = []
  const list: PatrolFile[] = Object.entries(files).map(([path, v]) => {
    const spec: Partial<PatrolFile> = typeof v === 'string' ? {} : v
    return {
      path,
      ...(spec.type === undefined ? {} : { type: spec.type }),
      ...(spec.expiresOn === undefined ? {} : { expiresOn: spec.expiresOn }),
      read: () => {
        reads.push(path)
        return typeof v === 'string' ? v : (spec.read?.() ?? '')
      },
    }
  })
  return { snapshot: { files: list, rawPaths: new Set(rawPaths) }, reads }
}
const run = (files: Record<string, string>, raw: string[] = [], reg = registry()) =>
  patrolBrain(build(files, raw).snapshot, reg)
const shape = (issues: PatrolIssue[]) => issues.map((i) => [i.kind, i.id, i.target ?? null])

/** 入口项目，链接给定的条目。 */
const hub = (...ids: string[]) => doc(project(), `${ids.map((i) => `[[${i}]]`).join(' ')}\n`)

/** 恰好 n 字节正文的规范。 */
const bigNorm = (n: number, over: Record<string, unknown> = {}) =>
  doc(norm(over), `${'a'.repeat(n)}\n`)

describe('九类各有只触发这一类的最小反例和合法对照', () => {
  test('invalid：缺 summary 报；字段齐全的规范不报', () => {
    const { summary: _s, ...bad } = norm()
    expect(shape(run({ 'norms/a.md': doc(bad) }))).toEqual([['invalid', 'norms/a', null]])
    expect(run({ 'norms/a.md': doc(norm()) })).toEqual([])
  })

  test('invalid：未知键、无效度量与手写结论都报，合法度量不报', () => {
    expect(shape(run({ 'norms/a.md': doc(norm({ tier: 'internal' })) }))).toEqual([
      ['invalid', 'norms/a', null],
    ])
    const decision = {
      type: 'decision',
      title: '换托管',
      summary: '迁到新托管',
      workspace: 'ws/demo',
      sources: ['task:t-1'],
      verified_on: null,
      status: 'proposed',
      expected_outcome: '更快',
    }
    const files = (extra: Record<string, unknown>) => ({
      'internal/p.md': hub('internal/d'),
      'internal/d.md': doc({ ...decision, ...extra }),
    })
    expect(shape(run(files({ measure: 'x', judge_on: '2026-12-23' })))).toEqual([
      ['invalid', 'internal/d', null],
    ])
    expect(run(files({}))).toEqual([])
    // 手改写了 verdict 报无效；合法度量（含指向外部数据源的，巡检不查数据源）不报。
    expect(shape(run(files({ verdict: 'met' })))).toEqual([['invalid', 'internal/d', null]])
    const measure = {
      metric: 'fail_rate',
      source: 'demo-feed',
      baseline: 5,
      target: 2,
      observe_days: 1,
      min_samples: 100,
    }
    expect(
      run(files({ status: 'approved', decided_on: '2026-12-20', measure, judge_on: '2026-12-23' })),
    ).toEqual([])
  })

  test('legacy：旧路径报且不读；journal 与保留名不报', () => {
    const { snapshot, reads } = build({
      'resources/domains/example.com.md': '随便什么，不是 YAML',
      'norms/Commit_Checks.md': doc(norm()),
      'internal/a/b/c.md': doc(note()),
      'skills/hello/.gitattributes': 'x',
      'README.md': 'x',
      'journal/2026-12-01.md': 'x',
      'briefs/demo.md': 'x',
      'AGENTS.md': 'x',
      'index.md': 'x',
      'log.md': 'x',
    })
    const out = patrolBrain(snapshot, registry())
    expect(out.map((i) => [i.kind, i.id])).toEqual([
      ['legacy', 'README.md'],
      ['legacy', 'briefs/demo.md'],
      ['legacy', 'internal/a/b/c.md'],
      ['legacy', 'norms/Commit_Checks.md'],
      ['legacy', 'resources/domains/example.com.md'],
      ['legacy', 'skills/hello/.gitattributes'],
    ])
    expect(reads).toEqual([])
  })

  test('legacy：符号链接不读；没有技能根的附件算旧格式；有技能根时附件合法', () => {
    const { snapshot, reads } = build({
      'internal/link.md': { type: 'symlink' },
      'skills/orphan/notes.md': '附件',
    })
    expect(shape(patrolBrain(snapshot, registry()))).toEqual([
      ['legacy', 'internal/link.md', null],
      ['legacy', 'skills/orphan/notes.md', null],
    ])
    expect(reads).toEqual([])
    expect(
      run({
        'skills/hello/SKILL.md': doc({ name: 'hello', description: '打招呼' }),
        'skills/hello/notes.md': '附件',
        'internal/p.md': hub('skills/hello'),
      }),
    ).toEqual([])
  })

  test('旧格式文件先认出来：内容是乱码也只报 legacy，不报 invalid', () => {
    const out = run({ 'resources/x.md': '---\n: : :\n---' })
    expect(shape(out)).toEqual([['legacy', 'resources/x.md', null]])
  })

  test('norm_too_long：两条各 1500 字节的合法全局规范凑成超限；单条与恰好放下的组合不报', () => {
    const two = {
      'norms/a.md': bigNorm(1500),
      'norms/b.md': bigNorm(1500),
    }
    const out = run(two)
    expect(out.map((i) => [i.kind, i.id])).toEqual([['norm_too_long', 'norms/b']])
    expect(out[0]?.target).toBe('所有项目 × 所有约定')
    // 单条 1500 字节的规范放得下。
    expect(run({ 'norms/a.md': bigNorm(1500) })).toEqual([])
  })

  test('norm_too_long：恰好放下与多一个字节的边界', () => {
    // 找到两条规范（第二条正文长度可变）刚好放下的最大正文长度。
    const fits = (n: number) =>
      run({ 'norms/a.md': bigNorm(1500), 'norms/b.md': bigNorm(n) }).length === 0
    let n = 1
    while (fits(n + 1)) n++
    expect(n).toBeGreaterThan(1000)
    expect(n).toBeLessThan(1500)
    expect(fits(n)).toBe(true)
    expect(fits(n + 1)).toBe(false)
  })

  test('norm_too_long：每个超限组合报一次，归到排序后第一条放不下的规范', () => {
    const files = {
      'norms/a.md': bigNorm(1500),
      'norms/b.md': bigNorm(1500),
      'norms/c.md': bigNorm(100, { workspace: 'ws/demo' }),
    }
    const out = run(files)
    // 组合：ws/demo × 所有约定 与 其余项目 × 所有约定；全局的 a、b 在两个组合里都放不下 b。
    const flagged = out.filter((i) => i.kind === 'norm_too_long')
    expect(flagged.map((i) => i.id)).toEqual(['norms/b', 'norms/b'])
    expect(new Set(flagged.map((i) => i.target)).size).toBe(2)
    expect(out.length).toBe(2)
  })

  test('norm_too_long 不被手改的无效规范干扰：无效的规范不进预算、只报 invalid', () => {
    const { summary: _s, ...bad } = norm()
    const out = run({
      'norms/a.md': bigNorm(1500),
      'norms/b.md': doc(bad, `${'a'.repeat(1500)}\n`),
    })
    expect(shape(out)).toEqual([['invalid', 'norms/b', null]])
  })

  test('playbook_broken：写法不对、必读页没有或被取代、规范要的字段不是必填都报；写对的不报', () => {
    const gives = (extra = '') =>
      `kind: weekly-report\ngives:\n  - { name: report, label: 正文, type: text, max_length: 2000, required: true }\n${extra}reads: [internal/terms]\n`
    const book = (run: string) =>
      doc(
        { name: 'weekly', description: '周报', metadata: { workspace: 'ws/demo' } },
        `\`\`\`yaml raindown-run\n${run}\`\`\`\n`,
      )
    const terms = doc(resource())
    const base = { 'skills/weekly/SKILL.md': book(gives()), 'internal/terms.md': terms }
    // 必读页只有做法指着它，也不算孤页；规范写做法的 kind，不算没登记的约定。
    const checked = (field: string, over: Record<string, unknown> = {}) =>
      doc(
        norm({
          check: { checker: 'required_fields', fields: [field] },
          deliverables: ['weekly-report'],
          ...over,
        }),
      )
    expect(run(base)).toEqual([])
    expect(run({ ...base, 'norms/a.md': checked('report') })).toEqual([])
    expect(
      run({ ...base, 'norms/a.md': checked('how', { effective_on: '2026-12-01' }) }).map((i) => [
        i.kind,
        i.id,
        i.target?.includes('norms/a') && i.target.includes('how'),
      ]),
    ).toEqual([['playbook_broken', 'skills/weekly', true]])
    const said = (files: Record<string, string>) =>
      run(files).map((i) => [i.kind, i.id, i.target ?? ''] as const)

    const typo = said({ ...base, 'skills/weekly/SKILL.md': book(gives('wrong: 1\n')) })
    expect(typo.map(([k, id]) => [k, id])).toEqual([['playbook_broken', 'skills/weekly']])
    expect(typo[0]?.[2]).toMatch(/第 \d+ 行.*wrong/)

    const { 'internal/terms.md': _gone, ...missing } = base
    expect(said(missing).map(([k, id, t]) => [k, id, t.includes('internal/terms')])).toEqual([
      ['playbook_broken', 'skills/weekly', true],
    ])

    // 被取代的必读页：问题报在做法上，写明换成新的那一页；那一页自己没有问题。
    const replaced = said({
      ...base,
      'internal/p.md': hub('internal/terms-2'),
      'internal/terms.md': doc(resource({ superseded_by: 'internal/terms-2' })),
      'internal/terms-2.md': terms,
    })
    expect(replaced.map(([k, id, t]) => [k, id, t.includes('换成新的')])).toEqual([
      ['playbook_broken', 'skills/weekly', true],
    ])

    // 没有“怎么跑”的技能不是做法。
    expect(run({ 'skills/plain/SKILL.md': doc({ name: 'plain', description: '技能' }) })).toEqual(
      [],
    )
  })

  test('broken_link：指向不存在条目的链接报；指向存在条目、代码块、行内代码里的不报', () => {
    expect(
      shape(
        run({
          'internal/p.md': hub('internal/a'),
          'internal/a.md': doc(note(), '见 [[internal/nope]]\n'),
        }),
      ),
    ).toEqual([['broken_link', 'internal/a', 'internal/nope']])
    const ok = run({
      'internal/p.md': hub('internal/a'),
      'internal/a.md': doc(
        note(),
        '```\n[[internal/nope]]\n```\n\n行内 `[[internal/nope]]`\n\n    [[internal/nope]]\n\n[[internal/p]]\n',
      ),
    })
    expect(ok).toEqual([])
  })

  test('broken_link：相对链接按所在目录解析', () => {
    const files = {
      'internal/p.md': hub('internal/a'),
      'internal/a.md': doc(note(), '[规范](../norms/x.md)\n'),
    }
    expect(shape(run(files))).toEqual([['broken_link', 'internal/a', 'norms/x']])
    expect(run({ ...files, 'norms/x.md': doc(norm()) })).toEqual([])
  })

  test('broken_link：sources 里的 raw/ 路径要存在；网址、task、用户确认不算链接', () => {
    const entry = (sources: string[]) => ({
      'internal/p.md': hub('internal/r'),
      'internal/r.md': doc(resource({ sources: ['用户确认（2026-12-01）', ...sources] })),
    })
    expect(shape(run(entry(['raw/missing.md'])))).toEqual([
      ['broken_link', 'internal/r', 'raw/missing.md'],
    ])
    expect(run(entry(['raw/here.md']), ['raw/here.md'])).toEqual([])
    expect(run(entry(['https://example.com/x', 'task:t-1']))).toEqual([])
  })

  test('broken_link：sources 里的条目标识要存在；外部调研出处不按存在性报断链', () => {
    const entry = (sources: string[]) => ({
      'internal/p.md': hub('internal/r'),
      'internal/r.md': doc(resource({ sources: ['用户确认（2026-12-01）', ...sources] })),
    })
    expect(shape(run(entry(['internal/gone'])))).toEqual([
      ['broken_link', 'internal/r', 'internal/gone'],
    ])
    expect(run(entry(['research/demo/r-0123456789ab']))).toEqual([])
  })

  test('broken_link：规范里未登记的检查器、交付约定各报一条；登记了的不报', () => {
    const out = run({
      'norms/a.md': doc(
        norm({ enforced_by: { checker: 'nope' }, deliverables: ['pull-request', 'ghost'] }),
      ),
    })
    expect(shape(out)).toEqual([
      ['broken_link', 'norms/a', 'checker:nope'],
      ['broken_link', 'norms/a', 'deliverable:ghost'],
    ])
    expect(
      run({
        'norms/a.md': doc(
          norm({ enforced_by: { checker: 'commit_checks' }, deliverables: ['pull-request'] }),
        ),
      }),
    ).toEqual([])
  })

  test('broken_link：同一条目同一目标只报一次；不同目标各一条', () => {
    const out = run({
      'internal/p.md': hub('internal/a'),
      'internal/a.md': doc(note(), '[[internal/x]] [[internal/x]] [[internal/y]]\n'),
    })
    expect(shape(out)).toEqual([
      ['broken_link', 'internal/a', 'internal/x'],
      ['broken_link', 'internal/a', 'internal/y'],
    ])
  })

  test('no_source：格式合法、出处全是外部调研的资源单独报；有一条非外部出处的不报', () => {
    const files = (sources: string[]) => ({
      'internal/p.md': hub('internal/r'),
      'internal/r.md': doc(resource({ sources })),
    })
    expect(shape(run(files(['research/demo/r-0123456789ab'])))).toEqual([
      ['no_source', 'internal/r', null],
    ])
    expect(run(files(['research/demo/r-0123456789ab', '用户确认（2026-12-01）']))).toEqual([])
  })

  test('no_source 与 invalid 分开：缺 sources、sources 为空、缺别的字段都报 invalid', () => {
    const base = (header: Record<string, unknown>) => ({
      'internal/p.md': hub('internal/r'),
      'internal/r.md': doc(header),
    })
    const { sources: _s, ...noKey } = resource()
    expect(shape(run(base(noKey)))).toEqual([['invalid', 'internal/r', null]])
    expect(shape(run(base(resource({ sources: [] }))))).toEqual([['invalid', 'internal/r', null]])
    const { summary: _m, ...noSummary } = resource({ sources: ['research/demo/r-0123456789ab'] })
    expect(shape(run(base(noSummary)))).toEqual([['invalid', 'internal/r', null]])
  })

  test('no_source：只列外部调研的非笔记，不因为外部调研不存在报断链', () => {
    const out = run({
      'internal/p.md': hub('internal/r'),
      'internal/r.md': doc(resource({ sources: ['research/demo/r-ffffffffffff'] })),
    })
    expect(out.map((i) => i.kind)).toEqual(['no_source'])
  })

  test('笔记不要求出处；只列外部调研的笔记合法', () => {
    expect(
      run({
        'internal/p.md': hub('internal/n', 'internal/m'),
        'internal/n.md': doc(note()),
        'internal/m.md': doc(note({ sources: ['research/demo/r-0123456789ab'] })),
      }),
    ).toEqual([])
  })

  test('stale：核实日期为空的资源报；30 天前核实的不报', () => {
    const files = (v: string | null) => ({
      'internal/p.md': hub('internal/r'),
      'internal/r.md': doc(resource({ verified_on: v })),
    })
    expect(shape(run(files(null)))).toEqual([['stale', 'internal/r', null]])
    expect(run(files(addDays(TODAY, -30)))).toEqual([])
  })

  test('stale 边界：恰好 90 天不报，91 天报；传入的过期天数生效；未来日期不报', () => {
    const files = (v: string) => ({
      'internal/p.md': hub('internal/r'),
      'internal/r.md': doc(resource({ verified_on: v })),
    })
    expect(run(files(addDays(TODAY, -90)))).toEqual([])
    expect(shape(run(files(addDays(TODAY, -91))))).toEqual([['stale', 'internal/r', null]])
    expect(run(files(addDays(TODAY, -91)), [], registry({ staleDays: 91 }))).toEqual([])
    expect(shape(run(files(addDays(TODAY, -31)), [], registry({ staleDays: 30 })))).toEqual([
      ['stale', 'internal/r', null],
    ])
    expect(run(files(addDays(TODAY, 5)))).toEqual([])
  })

  test('stale：项目说明、计划和资源一样看核实日期；决策与笔记不看', () => {
    const old = addDays(TODAY, -91)
    const decision = {
      type: 'decision',
      title: '换托管',
      summary: '迁到新托管',
      workspace: 'ws/demo',
      sources: ['task:t-1'],
      verified_on: null,
      status: 'proposed',
      expected_outcome: '更快',
    }
    const files = (v: string | null) => ({
      'internal/p.md': doc(project({ verified_on: v }), '[[internal/a]] [[internal/d]]\n'),
      'internal/a.md': doc(plan({ verified_on: v }), '[[internal/n]]\n'),
      'internal/d.md': doc(decision),
      'internal/n.md': doc(note({ verified_on: null })),
    })
    for (const v of [old, null]) {
      expect(shape(run(files(v)))).toEqual([
        ['stale', 'internal/a', null],
        ['stale', 'internal/p', null],
      ])
    }
    expect(run(files(addDays(TODAY, -90)))).toEqual([])
  })

  test('orphan：没人链接的计划报；有入口链接的项目说明、规范、技能、被笔记链接的资源不报', () => {
    expect(
      shape(
        run({
          'internal/p.md': hub(),
          'internal/a.md': doc(plan()),
        }),
      ),
    ).toEqual([['orphan', 'internal/a', null]])
    expect(
      run({
        'internal/p.md': hub(),
        'norms/x.md': doc(norm()),
        'skills/s/SKILL.md': doc({ name: 's', description: '技能' }),
        'internal/n.md': doc(note(), '[[internal/r]]\n'),
        'internal/r.md': doc(resource()),
        'internal/n2.md': doc(note(), '[[internal/n]]\n'),
      }),
    ).toEqual([]) // n2 是笔记，不判孤页
  })

  test('orphan：sources 里的条目标识与相对链接都算入口；自己链接自己不算', () => {
    const base = {
      'internal/p.md': hub('internal/b'),
      'internal/a.md': doc(plan(), '[[internal/a]]\n'),
      'internal/b.md': doc(note(), '[见](a.md)\n'),
    }
    expect(run(base)).toEqual([])
    expect(shape(run({ ...base, 'internal/b.md': doc(note()) }))).toEqual([
      ['orphan', 'internal/a', null],
    ])
    expect(
      run({
        'internal/p.md': hub('internal/r2'),
        'internal/r.md': doc(resource()),
        'internal/r2.md': doc(resource({ sources: ['internal/r'] })),
      }),
    ).toEqual([])
  })

  test('research_expired：过了到期日报；到期当天不报；没到期不报', () => {
    const r = (expiresOn: string | null) => ({
      'research/demo/r-0123456789ab.md': { expiresOn },
    })
    const go = (expiresOn: string | null) => {
      const { snapshot, reads } = build(r(expiresOn))
      return { out: patrolBrain(snapshot, registry()), reads }
    }
    expect(shape(go(addDays(TODAY, -1)).out)).toEqual([
      ['research_expired', 'research/demo/r-0123456789ab', null],
    ])
    expect(go(TODAY).out).toEqual([])
    expect(go(addDays(TODAY, 1)).out).toEqual([])
    expect(go(null).out).toEqual([])
    expect(go('不是日期').out).toEqual([])
  })
})

describe('五类问题同时出现与合法的不误报（knowledge-patrol 的场景）', () => {
  test('五类都能发现：每个样本除这一处外都合法，没有别的问题', () => {
    const out = run({
      'internal/p.md': hub('internal/link', 'internal/src', 'internal/old'),
      'internal/link.md': doc(note(), '[[internal/nope]]\n'),
      'internal/orphan.md': doc(plan()),
      'internal/src.md': doc(resource({ sources: ['research/demo/r-0123456789ab'] })),
      'internal/old.md': doc(resource({ verified_on: null })),
      'norms/a.md': bigNorm(1500),
      'norms/b.md': bigNorm(1500),
    })
    expect(shape(out)).toEqual([
      ['norm_too_long', 'norms/b', '所有项目 × 所有约定'],
      ['broken_link', 'internal/link', 'internal/nope'],
      ['no_source', 'internal/src', null],
      ['stale', 'internal/old', null],
      ['orphan', 'internal/orphan', null],
    ])
  })

  test('合法的不误报：链接全部条目的项目说明、代码块里的 [[x]]、网址出处、30 天前核实、放得下的规范、无出处的笔记', () => {
    const fits = (n: number) =>
      run({ 'norms/a.md': bigNorm(1500), 'norms/b.md': bigNorm(n) }).length === 0
    let n = 1
    while (fits(n + 1)) n++
    expect(
      run({
        'internal/p.md': doc(
          project(),
          '[[internal/r]] [[internal/n]] [[internal/q]]\n\n```\n[[x]]\n```\n',
        ),
        'internal/r.md': doc(resource({ sources: ['用户确认（2026-12-01）'] })),
        'internal/q.md': doc(
          resource({ sources: ['https://example.com/doc'], verified_on: addDays(TODAY, -30) }),
        ),
        'internal/n.md': doc(note()),
        'norms/a.md': bigNorm(1500),
        'norms/b.md': bigNorm(n),
      }),
    ).toEqual([])
  })

  test('格式错误单独报：缺 summary 且 verified_on 为空的资源只报 invalid 一条', () => {
    const { summary: _s, ...bad } = resource({ verified_on: null })
    expect(shape(run({ 'internal/p.md': hub('internal/r'), 'internal/r.md': doc(bad) }))).toEqual([
      ['invalid', 'internal/r', null],
    ])
  })
})

describe('每个条目只报最优先的一类', () => {
  test('invalid 压过其余；旧文件压过其余', () => {
    const { summary: _s, ...bad } = resource({ verified_on: null, sources: ['internal/nope'] })
    expect(shape(run({ 'internal/r.md': doc(bad, '[[internal/nope2]]\n') }))).toEqual([
      ['invalid', 'internal/r', null],
    ])
  })

  test('断链压过没出处、过期、孤页', () => {
    const out = run({
      'internal/r.md': doc(
        resource({ sources: ['research/demo/r-0123456789ab', 'internal/nope'], verified_on: null }),
      ),
    })
    expect(shape(out)).toEqual([['broken_link', 'internal/r', 'internal/nope']])
  })

  test('没出处压过过期与孤页；过期压过孤页', () => {
    const noSource = run({
      'internal/r.md': doc(
        resource({ sources: ['research/demo/r-0123456789ab'], verified_on: null }),
      ),
    })
    expect(shape(noSource)).toEqual([['no_source', 'internal/r', null]])
    expect(shape(run({ 'internal/r.md': doc(resource({ verified_on: null })) }))).toEqual([
      ['stale', 'internal/r', null],
    ])
  })

  test('norm_too_long 压过同一规范上的断链', () => {
    const out = run({
      'norms/a.md': bigNorm(1500),
      'norms/b.md': bigNorm(1500, { enforced_by: { checker: 'nope' } }),
    })
    expect(shape(out)).toEqual([['norm_too_long', 'norms/b', '所有项目 × 所有约定']])
  })
})

describe('外部调研只用标识与到期日', () => {
  test('读取替身：外部调研的 read 一次也没被调用；输出里没有标题与正文', () => {
    const secret = ['SECRET', 'TITLE', 'BODY'].join('-')
    const { snapshot, reads } = build({
      'research/demo/r-0123456789ab.md': {
        expiresOn: addDays(TODAY, -5),
        read: () => {
          throw new Error('不该读外部调研')
        },
      },
      'research/demo/r-aaaaaaaaaaaa.md': { expiresOn: addDays(TODAY, 5) },
      'internal/p.md': doc(project(), `${secret}\n`),
    })
    const out = patrolBrain(snapshot, registry())
    expect(reads.some((p) => p.startsWith('research/'))).toBe(false)
    expect(out.map((i) => [i.kind, i.id])).toEqual([
      ['research_expired', 'research/demo/r-0123456789ab'],
    ])
    expect(JSON.stringify(out).includes('SECRET')).toBe(false)
  })

  test('外部调研内容坏掉（乱码、缺头部）不进问题清单', () => {
    const { snapshot } = build({
      'research/demo/r-0123456789ab.md': { read: () => '乱码', expiresOn: addDays(TODAY, 1) },
    })
    expect(patrolBrain(snapshot, registry())).toEqual([])
  })

  test('不合规的外部调研路径是旧格式，同样不读', () => {
    const { snapshot, reads } = build({ 'research/demo/notes.md': '正文' })
    expect(shape(patrolBrain(snapshot, registry()))).toEqual([
      ['legacy', 'research/demo/notes.md', null],
    ])
    expect(reads).toEqual([])
  })

  test('可信条目的正文链接外部调研是格式错误，不是断链', () => {
    const out = run({
      'internal/p.md': hub('internal/a'),
      'internal/a.md': doc(note(), '[[research/demo/r-0123456789ab]]\n'),
    })
    expect(shape(out)).toEqual([['invalid', 'internal/a', null]])
  })
})

describe('技能', () => {
  test('文件夹超过 50 个文件报 invalid；50 个不报', () => {
    const skill = (n: number) => {
      const f: Record<string, string> = {
        'skills/s/SKILL.md': doc({ name: 's', description: '技能' }),
        'internal/p.md': hub('skills/s'),
      }
      for (let i = 1; i < n; i++) f[`skills/s/f${i}.txt`] = 'x'
      return f
    }
    expect(run(skill(50))).toEqual([])
    expect(shape(run(skill(51)))).toEqual([['invalid', 'skills/s', null]])
  })

  test('二进制附件、名字与文件夹不符报 invalid', () => {
    const out = run({
      'skills/s/SKILL.md': doc({ name: 'other', description: '技能' }),
      'skills/s/a.bin': 'x\0y',
    })
    expect(shape(out)).toEqual([
      ['invalid', 'skills/s', null],
      ['invalid', 'skills/s/a.bin', null],
    ])
  })
})

describe('清单稳定', () => {
  const files = () => ({
    'internal/p.md': hub('internal/a', 'internal/old'),
    'internal/a.md': doc(note(), '[[internal/y]] [[internal/x]]\n'),
    'internal/old.md': doc(resource({ verified_on: null })),
    'internal/orphan.md': doc(plan()),
    'resources/x.md': 'x',
    'norms/b.md': bigNorm(1500),
    'norms/a.md': bigNorm(1500),
    'research/demo/r-0123456789ab.md': { expiresOn: addDays(TODAY, -1) } as never,
  })

  test('两次运行相同，输入顺序打乱结果不变', () => {
    const entries = Object.entries(files())
    const make = (list: [string, string | Partial<PatrolFile>][]) =>
      patrolBrain(build(Object.fromEntries(list)).snapshot, registry())
    const first = make(entries)
    expect(first.length).toBeGreaterThan(5)
    expect(make(entries)).toEqual(first)
    expect(make([...entries].reverse())).toEqual(first)
    expect(make([...entries.slice(3), ...entries.slice(0, 3)])).toEqual(first)
  })

  test('按类（优先级顺序）、标识、目标排序', () => {
    const out = run(files() as never)
    const order = [
      'invalid',
      'legacy',
      'norm_too_long',
      'broken_link',
      'no_source',
      'stale',
      'orphan',
      'research_expired',
    ]
    const ranks = out.map((i) => order.indexOf(i.kind))
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b))
    const broken = out.filter((i) => i.kind === 'broken_link')
    expect(broken.map((i) => i.target)).toEqual(['internal/x', 'internal/y'])
  })

  test('key 是 sha256(类、标识、目标) 前 12 位，同一问题稳定、不同问题不同', () => {
    const out = run(files() as never)
    expect(out.every((i) => /^[0-9a-f]{12}$/.test(i.key))).toBe(true)
    expect(new Set(out.map((i) => i.key)).size).toBe(out.length)
    const b = out.find((i) => i.kind === 'broken_link' && i.target === 'internal/x') as PatrolIssue
    expect(b.key).toBe(patrolKey('broken_link', 'internal/a', 'internal/x'))
    expect(patrolKey('broken_link', 'internal/a', 'internal/x')).not.toBe(
      patrolKey('broken_link', 'internal/a', 'internal/y'),
    )
    expect(patrolKey('stale', 'a')).not.toBe(patrolKey('orphan', 'a'))
  })
})

describe('纯函数', () => {
  test('今天不是日期、过期天数不合法时直接报错（调用方的错）', () => {
    const { snapshot } = build({})
    expect(() => patrolBrain(snapshot, registry({ today: '2026-13-01' }))).toThrow()
    expect(() => patrolBrain(snapshot, registry({ staleDays: -1 }))).toThrow()
  })

  test('空快照没有问题；到期与过期按传入的当天算，换一天结果变', () => {
    expect(run({})).toEqual([])
    const files = {
      'internal/p.md': hub('internal/r'),
      'internal/r.md': doc(resource({ verified_on: '2026-09-24' })),
    }
    // 2026-09-24 到 2026-12-23 恰好 90 天。
    expect(run(files)).toEqual([])
    expect(shape(run(files, [], registry({ today: '2026-12-24' })))).toEqual([
      ['stale', 'internal/r', null],
    ])
  })
})

test('文件位置是目录、入口为链接时不读取目录和孤立附件', () => {
  const { snapshot, reads } = build({
    'internal/d.md': { type: 'directory' },
    'skills/s/SKILL.md': { type: 'symlink' },
    'skills/s/f': '附件',
  })
  expect(patrolBrain(snapshot, registry()).map((i) => i.kind)).toEqual([
    'legacy',
    'legacy',
    'legacy',
  ])
  expect(reads).toEqual([])
})

test('不合规的附件仍占技能文件数，但巡检不读它', () => {
  const { snapshot, reads } = build({
    'skills/s/SKILL.md': doc({ name: 's', description: '技能' }),
    ...Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`skills/s/file${i}`, '附件'])),
    'skills/s/.bad': '旧文件',
  })
  expect(shape(patrolBrain(snapshot, registry()))).toEqual([
    ['invalid', 'skills/s', null],
    ['legacy', 'skills/s/.bad', null],
  ])
  expect(reads).not.toContain('skills/s/.bad')
})

test('原件出处要精确存在，不能用另一个带扩展名的文件替代', () => {
  expect(
    shape(run({ 'internal/a.md': doc(project({ sources: ['raw/log'] })) }, ['raw/log.md'])),
  ).toEqual([['broken_link', 'internal/a', 'raw/log']])
})

describe('被取代的条目（add-knowledge-finding）', () => {
  const by = (id: string) => ({ superseded_by: id })
  const oldPlan = (over: Record<string, unknown> = {}) => doc(plan({ verified_on: null, ...over }))

  test('核实日期为空、没人链接、写了合法取代的计划不报；去掉取代关系就报过期', () => {
    const files = (over: Record<string, unknown>) => ({
      'internal/p.md': hub('internal/new'),
      'internal/new.md': doc(plan()),
      'internal/old.md': oldPlan(over),
    })
    expect(run(files(by('internal/new')))).toEqual([])
    expect(shape(run(files({})))).toEqual([['stale', 'internal/old', null]])
  })

  test('指向不存在的、另一个项目的报断链；全局写不写 ws/global 都算同一处', () => {
    const files = {
      'internal/a.md': doc(note(by('internal/nope'))),
      'internal/b.md': doc(note({ workspace: 'ws/demo', ...by('internal/far') })),
      'internal/c.md': doc(note(by('internal/far'))),
      'internal/far.md': doc(note({ workspace: 'ws/global' })),
    }
    expect(shape(run(files))).toEqual([
      ['broken_link', 'internal/a', 'internal/nope'],
      ['broken_link', 'internal/b', 'internal/far'],
    ])
  })

  test('连着取代不报；自己、两条互相、三条一圈都报，圈外指进来的不报', () => {
    const chain = {
      'internal/a.md': doc(note(by('internal/b'))),
      'internal/b.md': doc(note(by('internal/c'))),
      'internal/c.md': doc(note()),
    }
    expect(run(chain)).toEqual([])
    expect(shape(run({ 'internal/a.md': doc(note(by('internal/a'))) }))).toEqual([
      ['broken_link', 'internal/a', 'internal/a'],
    ])
    expect(
      shape(
        run({
          ...chain,
          'internal/c.md': doc(note(by('internal/a'))),
          'internal/out.md': doc(note(by('internal/a'))),
        }),
      ),
    ).toEqual([
      ['broken_link', 'internal/a', 'internal/b'],
      ['broken_link', 'internal/b', 'internal/c'],
      ['broken_link', 'internal/c', 'internal/a'],
    ])
  })

  test('目标格式错误时只报目标自己', () => {
    const { summary: _s, ...bad } = note({ workspace: 'ws/other' })
    expect(
      shape(run({ 'internal/a.md': doc(note(by('internal/b'))), 'internal/b.md': doc(bad) })),
    ).toEqual([['invalid', 'internal/b', null]])
  })
})
