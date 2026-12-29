import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AUTO_APPLY_TRIAL_SAMPLES,
  AUTO_APPLY_TRIAL_WRONG_MAX,
  DATASET_EXAMPLE,
  EXPERIENCE_MAX_ITEMS,
  formatValidationReport,
  RESEARCH_ACTIVE_MAX,
} from '../packages/core/src/index.ts'
import { EXPERIENCE_SECTION_MAX_BYTES } from '../packages/core/src/kb/experience.ts'
import { NORMS_SECTION_MAX_BYTES } from '../packages/core/src/kb/norms.ts'
import { DEFAULT_PATROL_STALE_DAYS, PATROL_KINDS } from '../packages/core/src/kb/patrol.ts'
import {
  RESEARCH_EXPIRES_DEFAULT_DAYS,
  RESEARCH_EXPIRES_MAX_DAYS,
  RESEARCH_EXPIRES_MIN_DAYS,
} from '../packages/core/src/kb/research-input.ts'
import {
  NORM_BODY_MAX_BYTES,
  NORM_FILE_MAX_BYTES,
  RESEARCH_FILE_MAX_BYTES,
  SKILL_FILES_MAX,
  TRUSTED_FILE_MAX_BYTES,
} from '../packages/core/src/kb/schema.ts'
import { SKILLS_PER_TASK_MAX } from '../packages/core/src/kb/skills.ts'
import { CAPABILITIES } from '../packages/core/src/principals/types.ts'
import { LIBRARIAN_RULES, PLAYBOOK_SAMPLES } from './demo-knowledge.ts'
import { DEMO_ROLES } from './demo-observations.ts'

/**
 * 知识库文档（docs/knowledge.md、demo.md、prd.md、roles.md、hub-auth.md）里的数字、巡检类别、
 * 必须交代的几件事和角色清单，要和代码常量一致（add-reviewed-knowledge 9.2）。
 * 改了常量或巡检类别，这里会指出文档哪一句要跟着改。
 */

const read = (p: string): string => readFileSync(new URL(`../docs/${p}`, import.meta.url), 'utf8')
const knowledge = read('knowledge.md')
const kib = (n: number): string => `${n / 1024} KiB`

/** 文档里缺哪些句子（空数组表示齐全）。 */
function missing(text: string, needles: string[]): string[] {
  return needles.filter((n) => !text.includes(n))
}

test('knowledge.md 里的数字和代码常量一致', () => {
  const needles = [
    `最多 ${NORM_BODY_MAX_BYTES} 字节`,
    `最多 ${kib(NORM_FILE_MAX_BYTES)}`,
    `最多 ${NORMS_SECTION_MAX_BYTES} 字节`,
    `最多 ${kib(TRUSTED_FILE_MAX_BYTES)}`,
    `最多 ${SKILL_FILES_MAX} 个文件`,
    `最多指定 ${SKILLS_PER_TASK_MAX} 个技能`,
    `最多 ${kib(RESEARCH_FILE_MAX_BYTES)}`,
    `最多 ${RESEARCH_ACTIVE_MAX} 条`,
    `保质期 ${RESEARCH_EXPIRES_MIN_DAYS} 到 ${RESEARCH_EXPIRES_MAX_DAYS} 天，缺省 ${RESEARCH_EXPIRES_DEFAULT_DAYS} 天`,
    `最近 ${EXPERIENCE_MAX_ITEMS} 张`,
    `整节最多 ${EXPERIENCE_SECTION_MAX_BYTES} 字节`,
    `早于 ${DEFAULT_PATROL_STALE_DAYS} 天`,
    `到了 ${RESEARCH_ACTIVE_MAX} 条`,
  ]
  expect(missing(knowledge, needles)).toEqual([])
})

test('knowledge.md 的巡检表和每一类巡检标题对得上', () => {
  const report = formatValidationReport({
    issues: PATROL_KINDS.map((kind) => ({ kind, id: 'x', key: 'k' })),
    counts: Object.fromEntries(PATROL_KINDS.map((k) => [k, 1])),
    uncommitted: false,
    today: '2026-01-01',
    stale_days: DEFAULT_PATROL_STALE_DAYS,
  } as never)
  const titles = report
    .split('\n')
    .map((l) => l.match(/^(.+?)（\d+）：/)?.[1])
    .filter((t): t is string => Boolean(t))
  expect(titles).toHaveLength(PATROL_KINDS.length)
  const table = knowledge.split('## 巡检：')[1]?.split('## 让一个角色')[0] ?? ''
  const rows = table
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .slice(1)
  expect(rows.map((line) => line.split('|')[1]?.trim())).toEqual(titles)
})

test('knowledge.md 写明了必须交代的几件事', () => {
  expect(
    missing(knowledge, [
      '批准时不要同时手改',
      '没做完的合并、拣选或撤销',
      'brain/AGENTS.md',
      '不会自动更新',
      'raindown kb search 关键词 --research',
      'raindown kb research remove <编号>',
      '只有你能删',
    ]),
  ).toEqual([])
})

test('prd 的按权限另开是六项并含 kb_research，角色文档的能力清单含新能力', () => {
  const prd = read('prd.md')
  expect(prd).toContain('按权限另开（共六项）')
  expect(CAPABILITIES).toHaveLength(6)
  const row = prd.split('\n').find((line) => line.startsWith('| 按权限另开')) ?? ''
  expect([...row.matchAll(/`(\w+)`/g)].map((m) => m[1]).sort()).toEqual([...CAPABILITIES].sort())
  for (const f of ['roles.md', 'hub-auth.md', 'agent-access.md']) {
    expect(missing(read(f), [...CAPABILITIES])).toEqual([])
  }
})

test('demo.md 的角色与凭据变量和演示的角色清单一致', () => {
  const demo = read('demo.md')
  const ids = DEMO_ROLES.map((r) => r.id)
  expect(ids).toEqual(expect.arrayContaining(['researcher', 'librarian']))
  expect(
    missing(
      demo,
      DEMO_ROLES.map((r) => `\`${r.id}\``),
    ),
  ).toEqual([])
  expect(
    missing(
      demo,
      DEMO_ROLES.map((r) => `${r.env}`),
    ),
  ).toEqual([])
})

test('整理员的规则：文档里的和演示用的是同一份；自动生效的门槛和代码一致', () => {
  expect(knowledge).toContain(`\`\`\`yaml\n${LIBRARIAN_RULES}\`\`\``)
  const gate = `攒够 ${AUTO_APPLY_TRIAL_SAMPLES} 条，其中内容有误的不超过 ${AUTO_APPLY_TRIAL_WRONG_MAX} 条`
  expect(missing(knowledge, [gate])).toEqual([])
})

test('做法、规范、资料库页的样例：文档里的就是演示环境真的存进去的那几份', () => {
  // `init` 用本人写入口存这几份（demo-knowledge.test.ts 跑过，还按这页做法做完一张任务），所以都是能直接用的。
  const samples = [...Object.values(PLAYBOOK_SAMPLES), DATASET_EXAMPLE]
  const absent = samples.filter((x) => !knowledge.includes(`markdown\n${x.text}\`\`\``))
  expect(absent.map((x) => x.id)).toEqual([])
})

/** 应写“建任务”。不算的：打开任务页、开了“建任务”能力、开一张申请、开一次工作流。 */
const OPENED =
  /(?<!打)开(?:了|过|过的|的|了哪些)?任务|开了 ?.{0,24}张任务|开单|开不了单|开(?:分诊|定时|审查)|自动化开的|自动开的|由别的触发开|最多开几张|只开 ?[1一] ?张|开一?张[^申]{0,12}任务/
/** 别的旧叫法。现在写：按哪几页做、只提醒／由程序核／由角色核、要你签收、按建任务时的版本。 */
const RENAMED = /规范与技能|需要人核对|人工确认|按(?:建立|开单)时的版本|左侧的\*\*对话/
/** 照抄网页上的字：网页改了，文档跟着改。 */
const PAGE_WORDS = ['这次重交没有开审查：今天的审查额度用完了']

test('文档里没有改掉的旧叫法', () => {
  const dir = new URL('../docs/', import.meta.url)
  const found = readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .flatMap((f) =>
      read(f)
        .split('\n')
        .flatMap((line, i) => {
          const own = PAGE_WORDS.reduce((s, w) => s.replaceAll(w, ''), line)
          const hit = OPENED.exec(own) ?? RENAMED.exec(own)
          return hit ? [`${f}:${i + 1} ${hit[0]}`] : []
        }),
    )
  expect(found).toEqual([])
})

test('命令行、接口、日报、推送给人看的文字都写建任务，不写开任务', () => {
  // 网页的字在 hub/src/ui，由网页自己的检查管；注释不是给人看的，不查。
  const root = join(import.meta.dir, '..', 'packages')
  const found = ['core', 'cli', 'mcp', 'hub'].flatMap((pkg) =>
    readdirSync(join(root, pkg, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f) && !(pkg === 'hub' && f.startsWith('ui/')))
      .flatMap((f) =>
        readFileSync(join(root, pkg, 'src', f), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ''))
          .split('\n')
          .flatMap((line, i) => {
            const hit = OPENED.exec(line.replace(/(^|\s)\/\/.*$/, ''))
            return hit ? [`${pkg}/src/${f}:${i + 1} ${hit[0]}`] : []
          }),
      ),
  )
  expect(found).toEqual([])
})
