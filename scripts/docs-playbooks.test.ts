import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { automationRules } from '../packages/core/src/automation/schema.ts'
import { ENTRY_DAILY_RELAYED_MAX } from '../packages/core/src/chat/schema.ts'
import { parseYaml } from '../packages/core/src/deliverables/load.ts'
import { deliverableSpec } from '../packages/core/src/deliverables/schema.ts'
import {
  FLOW_ASK_MAX,
  FLOW_BACK_DEFAULT,
  FLOW_GOAL_MAX,
  FLOW_HOURS,
  FLOW_RUNS_PER_WORKSPACE,
  FLOW_SEATS_PER_DAY,
  FLOW_STEPS_MAX,
} from '../packages/core/src/flows/schema.ts'
import { STEP_COPIES_TOTAL_MAX } from '../packages/core/src/flows/steps.ts'
import { playbookProblemText } from '../packages/core/src/kb/playbook.ts'
import { parsedPage } from '../packages/core/test/flow-def.ts'

/**
 * 文档里的做法页和规则样例都要真的能用（add-playbook-flows 6.4）：读者会照抄。
 * 换掉的旧说法也在这里拦，免得文档还教人去加工作流、写交付约定。
 */

const DOCS = join(import.meta.dir, '..', 'docs')
const FILES = [
  ...readdirSync(DOCS)
    .filter((f) => f.endsWith('.md'))
    .map((f) => join(DOCS, f)),
  join(DOCS, '..', 'README.md'),
]
const docs = FILES.map((path) => ({
  file: path.split('/').at(-1) as string,
  text: readFileSync(path, 'utf8'),
}))

/** 四个反引号围着的整页样例。 */
const pages = docs.flatMap(({ file, text }) =>
  [...text.matchAll(/^````markdown\n([\s\S]*?)^````$/gm)]
    .map((m) => m[1] as string)
    .filter((page) => page.includes('```yaml raindown-run'))
    .map((page) => ({ file, page, name: /^name: (.+)$/m.exec(page)?.[1] ?? '' })),
)

test('文档里的每一份做法页样例都编得成，不用改就能存', () => {
  expect(pages.map((x) => x.name).sort()).toEqual([
    'daily-check',
    'feature-plan',
    'site-check',
    'weekly-report',
  ])
  const wrong = pages.flatMap(({ file, page, name }) => {
    const book = parsedPage(page, name)
    if (book === null) return [`${file} 的 ${name}：没有“怎么跑”`]
    return book.problems.map((p) => `${file} 的 ${name}：${playbookProblemText(p)}`)
  })
  expect(wrong).toEqual([])
})

/** 只有这一节还给人看旧写法：教升级的人怎么改。 */
const REWRITE = /^### 旧设置怎么改写\n[\s\S]*?(?=^### )/m
const install = docs.find((d) => d.file === 'install.md')?.text ?? ''
const parse = (text: string): unknown => {
  const read = parseYaml(text)
  if (!read.ok) throw new Error('样例不是合法的 YAML')
  return read.value
}
const yamlBlocks = (text: string) =>
  [...text.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)].map((m) => m[1] as string)

test('文档里的规则样例都合法，没有到点就开、没有选旧约定的', () => {
  const rules = docs.flatMap(({ file, text }) =>
    yamlBlocks(text.replace(REWRITE, ''))
      .filter((x) => /^ +when:/m.test(x))
      .map((x) => ({ file, rules: automationRules.parse(parse(x)) })),
  )
  expect([...new Set(rules.map((r) => r.file))].sort()).toEqual(['knowledge.md', 'roles.md'])
  const old = rules.flatMap(({ file, rules: some }) =>
    some
      .filter((r) => r.if.check === 'always' || r.then.deliverable !== undefined)
      .map((r) => `${file} ${r.id}`),
  )
  expect(old).toEqual([])
})

test('改写前的样例是旧版真的收的写法，改写后的那一页交的东西一样', () => {
  const [spec, rules] = yamlBlocks(REWRITE.exec(install)?.[0] ?? '').map(parse)
  const before = deliverableSpec.parse(spec)
  const [rule] = automationRules.parse(rules)
  expect([rule?.if.check, rule?.then.deliverable]).toEqual(['always', 'site-check'])
  const page = pages.find((p) => p.file === 'install.md')?.page as string
  const graph = parsedPage(page, 'site-check')?.graph
  const gives = graph?.steps[0]?.gives
  const named = (fields: typeof gives) =>
    fields?.map(({ name, label, type }) => [name, label, type])
  expect(named(gives)).toEqual(named(before.fields))
  expect(graph?.every).toEqual({ daily_at: '09:00' })
})

test('文档里没有换掉的旧说法', () => {
  const RETIRED =
    /flows\.md|config\/flows|从模板|加一个工作流|自定义(?:的)?(?:交付)?约定|开跑|通用交付|check: always/
  const found = docs.flatMap(({ file, text }) =>
    text
      .replace(REWRITE, (part) => part.replace(/[^\n]/g, ''))
      .split('\n')
      .flatMap((line, i) => {
        const hit = RETIRED.exec(line)
        return hit ? [`${file}:${i + 1} ${hit[0]}`] : []
      }),
  )
  expect(found).toEqual([])
})

test('文档里写的上限和代码一致', () => {
  const knowledge = docs.find((d) => d.file === 'knowledge.md')?.text ?? ''
  const said = [
    `一页最多 ${FLOW_STEPS_MAX} 步`,
    `份数加起来最多 ${STEP_COPIES_TOTAL_MAX} 份`,
    `最多同时跑 ${FLOW_RUNS_PER_WORKSPACE} 次`,
    `一天最多开出 ${FLOW_SEATS_PER_DAY} 份活`,
    `最多 ${FLOW_ASK_MAX} 字`,
    `最多 ${FLOW_GOAL_MAX} 字`,
    `不写次数是 ${FLOW_BACK_DEFAULT}`,
    `整次超过了 ${FLOW_HOURS} 小时`,
  ]
  expect(said.filter((x) => !knowledge.includes(x))).toEqual([])
  const agent = docs.find((d) => d.file === 'agent-access.md')?.text ?? ''
  expect(agent).toContain(`合起来最多 ${ENTRY_DAILY_RELAYED_MAX} 次`)
})

test('文档之间的链接都指到真有的文件和小节', () => {
  const slug = (title: string) =>
    title
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\- ]/gu, '')
      .replaceAll(' ', '-')
  const outside = (text: string) => text.replace(/^(`{3,})[\s\S]*?^\1$/gm, '')
  const sections = new Map(
    docs.map((d) => [
      d.file,
      new Set([...outside(d.text).matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1] as string))),
    ]),
  )
  const broken = docs.flatMap(({ file, text }) =>
    [...outside(text).matchAll(/\]\((?!https?:)([^)\s#]*\.md)?(?:#([^)\s]+))?\)/g)].flatMap((m) => {
      const target = m[1] === undefined ? file : (m[1].split('/').at(-1) as string)
      const there = sections.get(target)
      const ok = there !== undefined && (m[2] === undefined || there.has(m[2]))
      return ok ? [] : [`${file} ${m[0].slice(1)}`]
    }),
  )
  expect(broken).toEqual([])
})
