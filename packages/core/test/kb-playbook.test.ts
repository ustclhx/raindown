import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { bookText, RISK } from '../../hub/test/playbook-fixtures.ts'
import { deliverableSpec } from '../src/deliverables/schema.ts'
import { git } from '../src/git.ts'
import { knowledgeSnapshots, playbookOf } from '../src/kb/knowledge.ts'
import { playbookProblemText } from '../src/kb/playbook.ts'
import { currentPageVersion, pageVersionsAt } from '../src/kb/versions.ts'
import { parsedPage } from './flow-def.ts'

/** 做法页的"怎么跑"、固定与自动编的版本（add-playbook-pages P1、P3）。临时仓库不读任何全局配置。 */

const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

/** 设计文档里的样例，原样。 */
const SAMPLE = `kind: weekly-report
gives:
  - { name: report, label: 周报正文, type: doc, required: true }
  - { name: mood, label: 这周整体如何, type: choice, options: [顺利, 一般, 有风险], required: true }
  - { name: links, label: 相关链接, type: evidence }
reads: [internal/report-terms]
checks: [human_confirm]
`
const fence = (yaml: string) => `\`\`\`yaml raindown-run\n${yaml}\`\`\`\n`
const page = (body: string, name = 'weekly-report', metadata = '') =>
  `---\nname: ${name}\ndescription: 写一份周报\n${metadata}---\n${body}`

const parse = (body: string, metadata = '') =>
  parsedPage(page(body, 'weekly-report', metadata), 'weekly-report')
const said = (yaml: string) => (parse(fence(yaml))?.problems ?? []).map(playbookProblemText)
const base = 'kind: weekly-report\ngives:\n  - { name: a, label: 甲, type: text, max_length: 9'

describe('“怎么跑”', () => {
  test('文档里的样例编成的交付要求过得了交付约定自己的校验：两项必填、一项选填、要人工确认', () => {
    const book = parse(`先看上周的。\n\n${fence(SAMPLE)}`)
    expect(book?.problems).toEqual([])
    expect(book?.reads.map((r) => r.id)).toEqual(['internal/report-terms'])
    expect(book?.deliverable?.name).toBe('weekly-report')
    const spec = book?.deliverable?.spec
    expect(deliverableSpec.parse(spec)).toEqual(spec as never)
    expect(spec).toMatchObject({
      title: '写一份周报',
      fields: [
        { name: 'report', type: 'doc' },
        { name: 'mood', type: 'choice', options: ['顺利', '一般', '有风险'] },
        { name: 'links', type: 'evidence' },
      ],
      checks: [
        { checker: 'required_fields', params: { fields: ['report', 'mood'] } },
        { checker: 'human_confirm' },
      ],
    })
  })

  test('只有一步的页编出的交付要求和加上多步写法以前逐字节一样', () => {
    const digest = (text: string) => {
      const made = parsedPage(text, 'weekly-report')?.deliverable
      return createHash('sha256').update(JSON.stringify(made)).digest('hex').slice(0, 16)
    }
    // 三个摘要是加上多步写法以前的程序算出来的。
    expect(digest(page(`先看上周的。\n\n${fence(SAMPLE)}`))).toBe('7190a7f2fd215904')
    expect(digest(bookText())).toBe('5fa1aa4ecda6ccc7')
    expect(digest(bookText({ gives: [RISK] }))).toBe('f0f4f86700ee1433')
  })

  test('别的地方的同样内容都不算：标题、别的代码块、更长围栏里引用的、注释里的', () => {
    for (const body of [
      `## 怎么跑\n\n\`\`\`yaml\n${SAMPLE}\`\`\`\n`,
      `\`\`\`yaml raindown-run example\n${SAMPLE}\`\`\`\n`,
      `\`\`\`\`md\n${fence(SAMPLE)}\`\`\`\`\n`,
      `<!--\n${fence(SAMPLE)}-->\n`,
    ])
      expect(parse(body)).toBeNull()
  })

  test('一次写错三处：全部列出，各写明第几行、现在写了什么、怎么改', () => {
    const got = said(`kind: weekly-report
gives:
  - { name: report, label: 正文, type: doc, requierd: true }
  - { name: mood, label: 如何, type: enum }
reads: [norms/a]
`)
    expect(got).toHaveLength(3)
    expect(got[0]).toContain('第 8 行“requierd: true”')
    expect(got[0]).toContain('required')
    expect(got[1]).toContain('第 9 行“type: enum”')
    for (const type of ['choice', 'doc', 'evidence']) expect(got[1]).toContain(type)
    expect(got[2]).toContain('第 10 行“norms/a”')
  })

  test('没有东西可查：全部选填又没有人工确认的不行；二者有一就行', () => {
    expect(said(`${base} }\n`)).toEqual([expect.stringContaining('required: true')])
    expect(said(`${base} }\n`)[0]).toContain('human_confirm')
    expect(said(`${base}, required: true }\n`)).toEqual([])
    expect(said(`${base} }\nchecks: [human_confirm]\n`)).toEqual([])
  })

  test('其余算问题的写法各报一条', () => {
    const good = `${base}, required: true }\n`
    const cases: [string, string][] = [
      [`${good}steps: []\n`, '写了 steps 就不能再写 gives'],
      [`${good}every: 1d\n`, '要写由哪个岗位做'],
      [`${good}when: { a: x }\n`, '不支持按结果决定'],
      [`${good}each: [a]\n`, '不支持按一份名单逐个做'],
      [`${good}links: [b]\n`, '不支持自己接着开另一页'],
      [`${good}expect: { a: x }\n`, '不写 expect'],
      [`${good}result: a\n`, '只有写了 steps 的才写 result'],
      [`${good}post: Writer\n`, '哪个岗位做要小写字母开头'],
      [`${good}who: me\n`, '不认识的键'],
      [`${good}checks: [hub_probe]\n`, '只能写 human_confirm，或 { hub_probe'],
      [`${good}acts: [fly]\n`, '重要动作只能写'],
      [`${good}reads: [research/demo/r-0123456789ab]\n`, '外部调研'],
      [`${good}reads: [internal/a, internal/a]\n`, '写了两次'],
      [
        `${good}reads: [${[1, 2, 3, 4, 5, 6].map((n) => `internal/n${n}`).join(', ')}]\n`,
        '最多 5 页',
      ],
      [good.replace('weekly-report', 'flow-report'), 'flow-'],
      [good.replace('kind: weekly-report\n', ''), '缺少 kind'],
      [`${good}  - { name: a, label: 乙, type: evidence }\n`, '字段名重复'],
      ['kind: weekly-report\n', '至少写一项'],
      ['kind: [\n', '不是合法的 YAML'],
      [`${good}kind: other\n`, '写了两次'],
      [good.replace('max_length: 9', 'max_length: 9, options: [x]'), '不认识的键'],
    ]
    for (const [yaml, want] of cases) {
      const got = said(yaml)
      expect([yaml, got.length > 0, got.join('\n')]).toEqual([
        yaml,
        true,
        expect.stringContaining(want),
      ])
    }
    expect(parse(fence(good) + fence(good))?.problems).toHaveLength(1)
  })
})

// ---------- 固定与版本 ----------

const run = async (dir: string, ...args: string[]) => {
  const as = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
  const r = await git(dir, [...as, '-c', 'commit.gpgsign=false', ...args])
  if (r.code !== 0) throw new Error(r.stderr)
  return r.stdout.trim()
}
async function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-playbook-'))
  roots.push(dir)
  await run(dir, 'init', '-q', '-b', 'main')
  return dir
}
const put = (dir: string, path: string, content: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}
async function commit(dir: string) {
  await run(dir, 'add', '-A')
  await run(dir, 'commit', '-qm', 'x')
  return run(dir, 'rev-parse', 'HEAD')
}
const note = (over = '') =>
  `---\ntype: note\ntitle: 用词\nsummary: 几个词\nsources: ['https://example.com']\nverified_on: null\n${over}---\n正文\n`
const GOOD = `${base}, required: true }\nreads: [internal/terms]\n`

describe('第几版', () => {
  test('技能按整个文件夹数提交：只改附件加一，改回原样也加一、内容编号回到原来的', async () => {
    const dir = await repo()
    put(dir, 'skills/weekly-report/SKILL.md', page('写\n'))
    put(dir, 'skills/weekly-report/a.txt', '1\n')
    put(dir, 'internal/terms.md', note())
    const first = await commit(dir)
    put(dir, 'skills/weekly-report/a.txt', '2\n')
    const second = await commit(dir)
    put(dir, 'skills/weekly-report/a.txt', '1\n')
    const third = await commit(dir)
    const at = async (c: string) => (await pageVersionsAt(dir, c))?.get('skills/weekly-report')
    expect([await at(first), await at(second), await at(third)]).toEqual([1, 2, 3])
    expect((await pageVersionsAt(dir, third))?.get('internal/terms.md')).toBe(1)
    const tree = (c: string) => run(dir, 'rev-parse', `${c}:skills/weekly-report`)
    expect(await tree(third)).toBe(await tree(first))
    expect(await tree(second)).not.toBe(await tree(first))
  })

  test('有没提交的改动、不是 git 仓库时没有版本', async () => {
    const dir = await repo()
    put(dir, 'skills/weekly-report/SKILL.md', page('写\n'))
    put(dir, 'internal/terms.md', note())
    await commit(dir)
    const now = (id: string, text: string | null = null) => currentPageVersion(dir, id, text)
    expect([await now('skills/weekly-report'), await now('internal/terms')]).toEqual([1, 1])
    // 没提交的附件算这个技能有改动，不影响别的页。
    put(dir, 'skills/weekly-report/new.txt', 'x\n')
    expect([await now('skills/weekly-report'), await now('internal/terms')]).toEqual([null, 1])
    // 要返回的全文和提交里的不是同一份，也不写版本。
    expect(await now('internal/terms', note('superseded_by: internal/x\n'))).toBeNull()
    appendFileSync(join(dir, 'internal/terms.md'), '改了\n')
    expect(await now('internal/terms')).toBeNull()
    const plain = mkdtempSync(join(tmpdir(), 'raindown-playbook-'))
    roots.push(plain)
    put(plain, 'internal/terms.md', note())
    expect(await currentPageVersion(plain, 'internal/terms', null)).toBeNull()
  })
})

describe('按做法固定', () => {
  const take = async (dir: string) => await knowledgeSnapshots(dir).take()
  const why = async (dir: string, name = 'weekly-report', workspace = 'ws/demo') => {
    const r = playbookOf(await take(dir), name, workspace)
    return r.ok ? null : `${r.error.code} ${r.error.message}`
  }

  test('固定做法和每页必读页的内容编号、版本、所属项目；没有“怎么跑”的技能不能选', async () => {
    const dir = await repo()
    put(dir, 'skills/weekly-report/SKILL.md', page(fence(GOOD)))
    put(dir, 'skills/hello/SKILL.md', page('打招呼\n', 'hello'))
    put(dir, 'internal/terms.md', note())
    await commit(dir)
    put(dir, 'internal/terms.md', note('workspace: ws/global\n').replace('正文', '新正文'))
    await commit(dir)
    const got = playbookOf(await take(dir), 'weekly-report', 'ws/demo')
    if (!got.ok) throw new Error(got.error.message)
    expect(got.data.playbook).toEqual({
      id: 'skills/weekly-report',
      content: await run(dir, 'rev-parse', 'HEAD:skills/weekly-report'),
      version: 1,
      workspace: 'ws/global',
    })
    expect(got.data.reads).toEqual([
      {
        id: 'internal/terms',
        content: await run(dir, 'rev-parse', 'HEAD:internal/terms.md'),
        version: 2,
        workspace: 'ws/global',
      },
    ])
    expect(await why(dir, 'hello')).toContain('没有“怎么跑”')
    expect(await why(dir, 'nope')).toContain('invalid_arguments')
    const gone = playbookOf({ state: 'unavailable' }, 'weekly-report', 'ws/demo')
    expect(gone.ok ? null : [gone.error.kind, gone.error.code]).toEqual(['retryable', 'hub_busy'])
  })

  test('必读页不存在、被取代、属于别的项目，做法属于别的项目：都不能开单，写明哪一处', async () => {
    const dir = await repo()
    put(dir, 'skills/weekly-report/SKILL.md', page(fence(GOOD)))
    await commit(dir)
    expect(await why(dir)).toContain('internal/terms')
    expect(await why(dir)).toContain('不存在')
    put(dir, 'internal/new.md', note())
    put(dir, 'internal/terms.md', note('superseded_by: internal/new\n'))
    await commit(dir)
    expect(await why(dir)).toContain('换成新的那一页')
    put(dir, 'internal/terms.md', note('workspace: ws/demo\n'))
    await commit(dir)
    expect(await why(dir)).toContain('全局的做法只能写全局的页')
    const own = (ws: string) =>
      page(fence(GOOD), 'weekly-report', `metadata: { workspace: ${ws} }\n`)
    put(dir, 'skills/weekly-report/SKILL.md', own('ws/demo'))
    await commit(dir)
    expect(await why(dir)).toBeNull()
    expect(await why(dir, 'weekly-report', 'ws/other')).toContain('别的项目')
    put(dir, 'skills/weekly-report/SKILL.md', own('ws/other'))
    await commit(dir)
    expect(await why(dir, 'weekly-report', 'ws/other')).toContain('同一个项目或全局的页')
  })
})
