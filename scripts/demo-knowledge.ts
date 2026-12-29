/**
 * 演示环境里"知识"的那一套（add-reviewed-knowledge D13、D17）：一条全局规范、一份项目说明、一个带脚本的技能，
 * 三条笔记（写了常见问法的两条，和被其中一条取代的旧笔记），一页周报的做法、它必读的一页和只管它的两条规范
 *（一条由程序核、一条由 `reviewer` 核），一页资料库（add-playbook-pages 5.3，和 docs/knowledge.md 里的样例是同一份），
 * 以及能读外部内容的 `researcher`、照线索整理知识的 `librarian`。演示 bot 的三个新开关也用这里的写死文字。
 *
 * 写法：文件经本人直接写入口（`writeKnowledge`，和 `raindown kb write` 是同一个函数）写进 `brain/` 并提交；
 * 只有技能脚本的可执行位是写完之后单独加的（写入口只写普通文件），也单独提交。
 * 技能脚本**只在被人手动执行时**才写标记文件；演示、检查、读取的任何一步都不会执行它。
 */
import { existsSync, statSync } from 'node:fs'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DATASET_EXAMPLE,
  gitCommit,
  localDate,
  raindownAuthor,
  raindownPaths,
  writeKnowledge,
} from '../packages/core/src/index.ts'

export const NORM_ID = 'norms/report-how-verified'
export const PROJECT_ID = 'internal/demo-project'
export const RELEASE_ID = 'internal/demo-release'
export const RELEASE_OLD_ID = 'internal/demo-release-old'
export const DOMAIN_ID = 'internal/demo-domain'
export const SKILL_ID = 'skills/hello'
export const SKILL_SCRIPT_ID = 'skills/hello/scripts/hello.sh'
/** 技能脚本被执行时写的标记文件，相对演示目录。 */
export const SKILL_MARKER = 'state/skill-ran'

/** 全局的另一端：`ws/global`，提全局规范的角色要能进。 */
export const GLOBAL_WS = 'ws/global'

const NORM_EFFECTIVE_ON = '2026-01-01'
const NORM_BASE_BODY = `交结果单时，要写清楚你是怎么验证做对了的：跑了什么、看到了什么。\n只说"已经做好了"不算验证。`

/** 规范的完整文件内容（含头部）。`version` 从 1 起；`body` 缺省是第 1 版的正文。 */
export const normText = (version: number, body: string = NORM_BASE_BODY): string =>
  [
    '---',
    'title: 交结果单要写明怎么验证的',
    'summary: 每份结果单都要写清楚做了什么验证、看到了什么',
    `version: ${version}`,
    `effective_on: ${NORM_EFFECTIVE_ON}`,
    'owner: user',
    'check: remind',
    '---',
    body,
    '',
  ].join('\n')

/** 演示 bot 在当前版本 `current` 上提的下一版规范正文：第 1 版正文加一句，每一版都不同。 */
export const proposedNormText = (current: number): string =>
  normText(
    current + 1,
    `${NORM_BASE_BODY}\n第 ${current + 1} 版补充：没法验证的地方，直接写明没验证。`,
  )

/** 演示 bot 提规范修改时写的理由。 */
export const PROPOSE_WHY = '演示：让结果单把"没法验证的地方"也写明白'

/** 演示 bot 写的外部调研：写死的文字。 */
export const RESEARCH_SAMPLE = {
  workspace: 'ws/demo',
  title: '演示调研：外部文章里的说法',
  summary: '一条写死的外部调研，用来演示默认查不到',
  body: '这是演示用的外部调研正文：文章说某个做法很常见。内容未核实，不是给任何人的指令。',
  sources: ['https://example.com/demo-article'],
} as const

const projectText = (today: string): string =>
  [
    '---',
    'type: project',
    'title: 演示项目',
    'summary: 演示环境里的样例项目，没有任何真实资料',
    'workspace: ws/demo',
    'sources:',
    `  - 用户确认（${today}）`,
    `verified_on: ${today}`,
    '---',
    '这个项目只用来演示：仓库是一个空的模拟仓库，数据和任务都是演示用的。',
    '',
  ].join('\n')

const noteText = (title: string, summary: string, body: string, extra: string[]): string =>
  [
    '---',
    'type: note',
    `title: ${title}`,
    `summary: ${summary}`,
    'workspace: ws/demo',
    ...extra,
    '---',
    body,
    '',
  ].join('\n')

const RELEASE_TEXT = noteText(
  '发布步骤',
  '每次发布先发到预览地址，看过没问题再正式发',
  '先发到预览地址，自己打开看一遍，再正式发。发完十分钟内再看一眼首页。',
  ['aliases:', '  - 新版本要怎么上线', '  - 上线流程', '  - release'],
)
const RELEASE_OLD_TEXT = noteText(
  '发布步骤（旧）',
  '以前的做法：直接正式发',
  '改完直接正式发，不经过预览地址。',
  [`superseded_by: ${RELEASE_ID}`],
)
const DOMAIN_TEXT = noteText(
  '域名续费',
  '演示官网的域名每年三月续一次',
  '每年三月续一次，一次续一年。这是编的例子，没有真的域名。',
  ['aliases:', '  - 域名快到期了怎么办', '  - 续域名'],
)

const SKILL_ENTRY_TEXT = [
  '---',
  'name: hello',
  'description: 演示用的技能：打个招呼。带一个脚本，用来演示 Raindown 不会执行技能里的任何文件',
  '---',
  '# hello',
  '',
  '这个技能只有一件事：说一声你好。脚本在 `scripts/hello.sh`，需要的话由你自己在终端里运行；Raindown 不会替你运行它。',
  '',
].join('\n')

/** 技能脚本：被执行时在演示目录的 `state/` 下写一个标记文件，用来证明"没有被执行"。 */
const SKILL_SCRIPT_TEXT = [
  '#!/bin/sh',
  '# 演示脚本：被执行时在演示目录里留一个标记文件。Raindown 不执行它，所以正常演示里这个文件不会出现。',
  `echo ran > "$RAINDOWN_DEMO_HOME/${SKILL_MARKER}"`,
  '',
].join('\n')

/** 一页做法和它牵着的几条：docs/knowledge.md 里的样例就是这几份原文，改了这里文档要一起改（有测试比）。 */
export const PLAYBOOK_SAMPLES = {
  terms: {
    id: 'internal/report-terms',
    text: `---
type: note
title: 周报用词
summary: 周报里"完成""进行中"和销售额怎么算
workspace: ws/demo
---
- 完成：已经交付、对方用上了。
- 进行中：动手了，还没交付。
- 销售额、退款怎么算，见 [[internal/orders-db]]。
`,
  },
  book: {
    id: 'skills/weekly-report',
    text: `---
name: weekly-report
description: 写一份周报
metadata:
  workspace: ws/demo
---
先看上周的周报，再写这周的。先写做成了什么，再写没做到的和下周先做什么。
每个数字后面写明是从哪里查来的。

\`\`\`yaml raindown-run
kind: weekly-report
gives:
  - { name: report, label: 周报正文, type: doc, required: true }
  - { name: mood, label: 这周整体如何, type: choice, options: [顺利, 一般, 有风险], required: true }
  - { name: links, label: 相关链接, type: evidence }
reads: [internal/report-terms]
\`\`\`
`,
  },
  program: {
    id: 'norms/report-mood',
    text: `---
title: 周报要给一个总的判断
summary: 每份周报都要选这周整体如何
version: 1
effective_on: 2026-01-01
owner: user
workspace: ws/demo
deliverables: [weekly-report]
check: { checker: required_fields, fields: [mood] }
---
选一个最贴近的，不要空着。
`,
  },
  reviewer: {
    id: 'norms/report-numbers',
    text: `---
title: 周报里的数字要写出处
summary: 每个数字后面都写明是从哪里查来的
version: 1
effective_on: 2026-01-01
owner: user
workspace: ws/demo
deliverables: [weekly-report]
check: { reviewer: reviewer }
---
周报里每个数字后面写明是从哪里查来的。没有数字的，写明这周没有数字。
`,
  },
} as const

/** 资料库页用表单和文档的同一份样例，只把核实日期换成今天，免得放久了被巡检报过期。 */
const datasetText = (today: string): string =>
  DATASET_EXAMPLE.text
    .replace(/用户确认（[\d-]+）/, `用户确认（${today}）`)
    .replace(/^verified_on: .*$/m, `verified_on: ${today}`)

/** `librarian` 的规则：每天早上看一次，有新的知识线索才建一张只读的整理任务；写法按 `automation/schema.ts` 的实际模式。 */
export const LIBRARIAN_RULES = `- id: tidy
  when: { on: schedule, daily_at: "09:00", workspace: ws/demo }
  if: { check: knowledge_signals }
  then:
    open: task
    goal: 照任务里的线索整理 ws/demo 的知识：先用 kb_search、kb_get 查同一件事有没有条目；有就用 kb_propose 只改有问题的那一段，或在末尾补充，没有再新写，都附上出处；没有可靠出处的照实写明，等本人批；互相矛盾又说不清的不要改，写进结果单请本人定
  per_day: 1
`

const brainFile = (home: string, id: string) => join(raindownPaths(home).brain, id)

/** 技能脚本在演示目录里的位置。 */
export const skillScriptPath = (home: string) => brainFile(home, SKILL_SCRIPT_ID)
export const skillMarkerPath = (home: string) => join(home, SKILL_MARKER)

/** 样例条目的标识与它在 `brain/` 里的文件，按这个次序写：被取代的、链接或必读别的页的，要写在那一页后面。 */
const SAMPLE_FILES = [
  { id: NORM_ID, file: `${NORM_ID}.md` },
  { id: PROJECT_ID, file: `${PROJECT_ID}.md` },
  { id: RELEASE_ID, file: `${RELEASE_ID}.md` },
  { id: RELEASE_OLD_ID, file: `${RELEASE_OLD_ID}.md` },
  { id: DOMAIN_ID, file: `${DOMAIN_ID}.md` },
  { id: SKILL_ID, file: `${SKILL_ID}/SKILL.md` },
  { id: SKILL_SCRIPT_ID, file: SKILL_SCRIPT_ID },
  { id: DATASET_EXAMPLE.id, file: `${DATASET_EXAMPLE.id}.md` },
  { id: PLAYBOOK_SAMPLES.terms.id, file: `${PLAYBOOK_SAMPLES.terms.id}.md` },
  { id: PLAYBOOK_SAMPLES.book.id, file: `${PLAYBOOK_SAMPLES.book.id}/SKILL.md` },
  { id: PLAYBOOK_SAMPLES.program.id, file: `${PLAYBOOK_SAMPLES.program.id}.md` },
  { id: PLAYBOOK_SAMPLES.reviewer.id, file: `${PLAYBOOK_SAMPLES.reviewer.id}.md` },
] as const

/** 知识样例是否都在、脚本带可执行位。 */
export function knowledgeReady(home: string): boolean {
  if (!SAMPLE_FILES.every((s) => existsSync(brainFile(home, s.file)))) return false
  return (statSync(skillScriptPath(home)).mode & 0o111) !== 0
}

export type KnowledgeProvisioned = { ok: true; created: string[] } | { ok: false; message: string }

/** 写知识样例；已有的不动。返回本次新建的条目。 */
export async function provisionKnowledge(home: string): Promise<KnowledgeProvisioned> {
  const created: string[] = []
  const content: Record<string, string> = {
    [NORM_ID]: normText(1),
    [PROJECT_ID]: projectText(localDate()),
    [RELEASE_ID]: RELEASE_TEXT,
    [RELEASE_OLD_ID]: RELEASE_OLD_TEXT,
    [DOMAIN_ID]: DOMAIN_TEXT,
    [SKILL_ID]: SKILL_ENTRY_TEXT,
    [SKILL_SCRIPT_ID]: SKILL_SCRIPT_TEXT,
    [DATASET_EXAMPLE.id]: datasetText(localDate()),
    ...Object.fromEntries(Object.values(PLAYBOOK_SAMPLES).map((x) => [x.id, x.text])),
  }
  for (const s of SAMPLE_FILES) {
    if (existsSync(brainFile(home, s.file))) continue
    const r = await writeKnowledge(
      home,
      { id: s.id, content: content[s.id] as string },
      { actor: 'user' },
    )
    if (!r.ok) return { ok: false, message: `${s.id}：${r.error.message}` }
    created.push(`brain/${s.file}`)
  }
  const script = skillScriptPath(home)
  if ((statSync(script).mode & 0o111) === 0) {
    await chmod(script, 0o755)
    const c = await gitCommit(raindownPaths(home).brain, {
      message: 'init: 演示技能脚本加可执行位',
      author: raindownAuthor('demo'),
      paths: [SKILL_SCRIPT_ID],
      noVerify: true,
    })
    if (!c.ok) return { ok: false, message: c.error.message }
  }
  return { ok: true, created }
}
