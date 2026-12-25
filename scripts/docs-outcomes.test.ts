import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { observationWords } from '../packages/core/src/deliverables/schema.ts'
import { parseFrontmatter } from '../packages/core/src/index.ts'
import { internalHeader } from '../packages/core/src/kb/schema.ts'
import { OUTCOME_TASKS_MAX } from '../packages/core/src/ledger/outcome-events.ts'
import { KB_OUTCOMES_JUDGED_MAX } from '../packages/core/src/ledger/outcome-protocol.ts'
import {
  type FixContext,
  fixability,
  PENDING_OUTCOMES_MAX,
  UNFIXABLE_REASONS,
  type UnfixableReason,
} from '../packages/core/src/outcomes/fixability.ts'
import {
  type Measure,
  MIN_SAMPLES_MAX,
  MIN_SAMPLES_MIN,
  measureSchema,
  OBSERVE_DAYS_MAX,
  OBSERVE_DAYS_MIN,
  PERCENT_DECIMALS_MAX,
  PERCENT_MAX,
  PERCENT_MIN,
  VERDICT_REJECT_MESSAGE,
} from '../packages/core/src/outcomes/measure.ts'
import { MEASURE_SOURCE_MESSAGE } from '../packages/core/src/outcomes/source-check.ts'
import { GAP_MIN_PLANNED_RUNS, MEASURE_GAPS_MAX } from '../packages/core/src/outcomes/tally.ts'
import {
  DAY_REASON_WORDS,
  NO_OUTCOMES_TEXT,
  VERDICT_LABEL,
} from '../packages/core/src/outcomes/words.ts'
import { dataSourceOf, sourceFile } from '../packages/core/src/sources/schema.ts'
import { INTERRUPT_FACTOR } from '../packages/core/src/sources/status.ts'
import { DECISION_STATUS_TEXT, MEASURE_DEFAULTS } from '../packages/hub/src/ui/knowledge-form.ts'
import { webWording } from '../packages/hub/src/ui/wording.tsx'
import { SITE_SOURCE } from './demo-observations.ts'

/**
 * 决策成效文档（docs/outcomes.md、demo.md 成效一节和提到它的几份）要和代码一致（add-decision-outcomes 第 8 节）：
 * 数字、没能生效的原因、数据不全的原因、三种结论、照抄的决策样例，以及已经不用的旧说法。
 * 表格按代码里的原因逐个对，多一行、少一行、换了次序都会失败。
 */

const root = new URL('../', import.meta.url)
const read = (p: string): string => readFileSync(new URL(p, root), 'utf8')
const outcomes = read('docs/outcomes.md')
const demo = read('docs/demo.md').split('\n## 成效：当场演示\n')[1]?.split('\n## ')[0] ?? ''

const missing = (text: string, needles: string[]): string[] =>
  needles.filter((n) => !text.includes(n))

/** 某个小节里第一张表的第一列（不含表头）。 */
function firstColumn(text: string, heading: string): string[] {
  const at = text.indexOf(heading)
  if (at < 0) throw new Error(`文档里没有这一段：${heading}`)
  const lines = text.slice(at + heading.length).split('\n')
  const start = lines.findIndex((l) => l.startsWith('|'))
  const rows: string[] = []
  for (const l of lines.slice(start)) {
    if (!l.startsWith('|')) break
    rows.push(l.split('|')[1]?.trim() ?? '')
  }
  return rows.slice(2)
}

test('outcomes.md 里的数字和代码常量一致', () => {
  expect(
    missing(outcomes, [
      `${OBSERVE_DAYS_MIN}–${OBSERVE_DAYS_MAX} 天`,
      `${MIN_SAMPLES_MIN}–${MIN_SAMPLES_MAX}`,
      `按观察 ${MEASURE_DEFAULTS.m_observe_days} 天算的`,
      `${PERCENT_MIN}–${PERCENT_MAX}，最多 ${PERCENT_DECIMALS_MAX} 位小数`,
      `合计已有 ${PENDING_OUTCOMES_MAX} 项在观察`,
      `平常间隔的 ${INTERRUPT_FACTOR} 倍`,
      `本该探测至少 ${GAP_MIN_PLANNED_RUNS} 次`,
      `最多列 ${MEASURE_GAPS_MAX} 段`,
      `最多列 ${OUTCOME_TASKS_MAX} 张`,
      `最近 ${KB_OUTCOMES_JUDGED_MAX} 份结论`,
    ]),
  ).toEqual([])
  // 这两个上限只在各自模块内使用，不为文档测试扩大导出。
  const limit = read('packages/hub/src/reports/outcomes.ts').match(
    /const UNFIXABLE_ITEMS_PER_BATCH\s*=\s*(\d+)/,
  )?.[1]
  const recent = read('packages/hub/src/ui/outcome-routes.tsx').match(
    /const RECENT_JUDGED\s*=\s*(\d+)/,
  )?.[1]
  expect(outcomes).toContain(`一次最多新开 ${limit} 条提醒`)
  expect(read('docs/inbox.md')).toContain(`每次算日报最多新开 ${limit} 条`)
  expect(outcomes).toContain(`最近判定的 ${recent} 条`)
  expect(read('docs/knowledge.md')).toContain(`最近 ${KB_OUTCOMES_JUDGED_MAX} 份结论`)
})

/** 每个原因在文档表里叫什么。新加原因而没写进来时过不了类型检查。 */
const UNFIXABLE_ROWS: Record<UnfixableReason, string> = {
  source_missing: '数据源不存在',
  source_invalid: '数据源的设置读不出来',
  source_other_workspace: '数据源属于别的项目',
  source_external: '是外部数据源',
  no_interval: '推送的数据源没填"正常多久收到一次"',
  field_unsupported: '探测类数据源写了对象或额外的某一项',
  samples_unreachable: '探测次数注定凑不够',
  window_started: '观察期已经开始了',
  too_many: `所有项目合计已有 ${PENDING_OUTCOMES_MAX} 项在观察`,
}

test('没能生效的原因表和代码里的原因一一对应', () => {
  expect(Object.keys(UNFIXABLE_ROWS)).toEqual([...UNFIXABLE_REASONS])
  expect(firstColumn(outcomes, '\n## 没能生效\n')).toEqual(Object.values(UNFIXABLE_ROWS))
})

test('数据不全的原因表和代码里的原因一一对应', () => {
  expect(firstColumn(outcomes, '**一天要完整才能用来判**')).toEqual(
    Object.values(DAY_REASON_WORDS).map(webWording),
  )
})

test('三种结论逐条写明，结论不能写在文件里用的是真实的拒绝说明', () => {
  const section = outcomes.split('\n## 三种结论\n')[1]?.split('\n### ')[0] ?? ''
  const listed = [...section.matchAll(/^- \*\*(.+?)\*\*：/gm)].map((m) => m[1])
  expect(listed).toEqual(Object.values(VERDICT_LABEL))
  for (const text of [outcomes, demo]) expect(text).toContain(VERDICT_REJECT_MESSAGE)
})

test('演示里写的空状态、外部数据源的拒绝说明、决策状态和程序说的一样', () => {
  expect(missing(demo, [NO_OUTCOMES_TEXT, MEASURE_SOURCE_MESSAGE])).toEqual([])
  expect(demo).toContain(`| 决策的状态 | ${DECISION_STATUS_TEXT.approved} |`)
  expect(outcomes).toContain(`"决策的状态"选**${DECISION_STATUS_TEXT.approved}**`)
})

test('演示列全三种结论、从分诊到成效和补判的生成命令与入口', () => {
  for (const [script, dir] of [
    ['verdicts', '9.3-a-three-verdicts'],
    ['verdicts', '9.3-b-changed-cut-gap'],
    ['trace', '9.1-fault-to-outcome'],
    ['clock', '9.8-late'],
  ] as const) {
    expect(demo).toContain(`bun test scripts/outcomes-e2e-${script}.test.ts`)
    expect(demo).toContain(dir)
    // 脚本在，而且真的留下这一组。
    expect(read(`scripts/outcomes-e2e-${script}.test.ts`)).toContain(`'${dir}'`)
  }
  // 从分诊点到决策、看补判靠这几处页面文字：页面改了名，演示也要跟着改。
  const names = ['它提出的建议', '去任务页看进展', '相关决策的成效', '看这条决策', '实际判定']
  // 修复任务的约定带观察期：演示里照抄的那句和程序说的一样。
  expect(missing(demo, [observationWords(7)])).toEqual([])
  const pages = ['task-links-view', 'suggestion-views', 'outcome-views'].map((f) =>
    read(`packages/hub/src/ui/${f}.tsx`),
  )
  expect(missing(demo, names)).toEqual([])
  expect(missing(pages.join('\n'), names)).toEqual([])
})

/** 演示官网：内部数据源，每分钟探测一次（和 demo-observations.ts 建的一样）。 */
const site = dataSourceOf(
  SITE_SOURCE,
  sourceFile.parse({
    name: '演示官网',
    workspace: 'ws/demo',
    origin: 'internal',
    probe: { url: 'http://127.0.0.1:7600/healthz', every_minutes: 1 },
  }),
)

/** 照抄这份决策，在决定当天算日报时能不能生效。 */
function takesEffect(content: string): string {
  const parsed = parseFrontmatter(content)
  if (!parsed.ok) return '头部读不出来'
  const h = internalHeader.safeParse(parsed.data.data)
  if (!h.success) return `头部不合法：${h.error.issues.map((i) => i.path.join('.')).join('、')}`
  const d = h.data as unknown as {
    status: string
    workspace: string
    title: string
    decided_on: string
    judge_on: string
    measure: Measure
    sources: string[]
  }
  if (d.status !== 'approved') return '不是已批准'
  const ctx: FixContext = {
    today: d.decided_on,
    nextBatchDate: d.decided_on,
    timezone: 'Asia/Shanghai',
    pendingTotal: 0,
    decisionHasPending: false,
    judgedDigests: new Set(),
    maxPlannedRuns: 1440 * d.measure.observe_days,
  }
  const f = fixability(
    { ...d, id: 'internal/site-stable', commit: 'a'.repeat(40) },
    { kind: 'ok', source: site },
    ctx,
  )
  return f.kind === 'unfixable' ? f.reason : f.kind
}

test('照抄的决策样例能写进去、能生效', () => {
  const blocks = [...outcomes.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] as string)
  expect(blocks).toHaveLength(2)
  const [full, slow] = blocks as [string, string]
  expect(takesEffect(full)).toBe('fix')
  // 第二段只有成效目标：换进完整的那份里再验。
  const swapped = full.replace(/measure:\n( {2}.*\n)+/, slow)
  expect(swapped).toContain('over_threshold')
  expect(takesEffect(swapped)).toBe('fix')
  expect(measureSchema.safeParse({}).success).toBe(false)

  // 演示里的那份：把命令算出来的日期换成固定的（今天、后天）。
  const heredoc = demo.match(/<<EOF\n([\s\S]*?)\nEOF\n/)?.[1] ?? ''
  const dated = heredoc
    .replaceAll('$(date +%F)', '2026-12-20')
    .replaceAll('$(date -v+2d +%F)', '2026-12-22')
  expect(dated).not.toContain('$(')
  expect(takesEffect(`${dated}\n`)).toBe('fix')
  // 正向对照：判定日早一天就来不及，说明上面真的在验日期。
  expect(takesEffect(`${dated.replace('2026-12-22', '2026-12-21')}\n`)).toBe('window_started')
})

/** 已经不用的说法。产品定义（prd.md）里"度量"仍是正式叫法，并注明界面上叫什么。 */
const OLD_WORDS = [
  /定下口径/,
  /决策回看到期|巡检、(?:决策)?回看/,
  /在测(?!试)/,
  /坏的比例/,
  /没有有效数据/,
  /本版本不生效/,
  /现在还不生效/,
  /以后启用/,
  /(?:次日|第二天)起开始观察/,
  /中枢能独立读到/,
]

test('文档里没有旧说法', () => {
  const files = [
    'README.md',
    ...readdirSync(new URL('docs/', root))
      .filter((f) => f.endsWith('.md'))
      .map((f) => `docs/${f}`),
  ]
  const hits = files.flatMap((f) => {
    const text = read(f)
    const words = f === 'docs/prd.md' ? OLD_WORDS : [...OLD_WORDS, /度量/]
    return words.filter((w) => w.test(text)).map((w) => `${f}：${w.source}`)
  })
  expect(hits).toEqual([])
  const prd = read('docs/prd.md')
  expect(prd.slice(prd.indexOf('度量')).startsWith('度量（界面上叫"成效目标"）')).toBe(true)
})

/** GitHub 给标题生成的锚点：去掉标点，空格换成短横线。 */
const slug = (h: string): string =>
  h
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')

test('成效文档里的链接、指向成效文档和成效一节的链接都打得开', () => {
  const broken: string[] = []
  for (const f of readdirSync(new URL('docs/', root)).filter((x) => x.endsWith('.md'))) {
    for (const m of read(`docs/${f}`).matchAll(/\]\(([\w-]+\.md)(?:#([^)]+))?\)/g)) {
      const [, file, anchor] = m
      if (f !== 'outcomes.md' && file !== 'outcomes.md') continue
      const target = new URL(`docs/${file}`, root)
      const ok =
        existsSync(target) &&
        (anchor === undefined ||
          [...readFileSync(target, 'utf8').matchAll(/^#+ (.+)$/gm)].some(
            (h) => slug(h[1] as string) === anchor,
          ))
      if (!ok) broken.push(`${f} → ${file}${anchor ? `#${anchor}` : ''}`)
    }
  }
  expect(broken).toEqual([])
})
