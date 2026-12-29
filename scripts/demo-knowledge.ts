/**
 * 演示环境里"知识"的那一套（add-reviewed-knowledge D13、D17）：一条全局规范、一份项目说明、一个带脚本的技能，
 * 三条笔记（写了常见问法的两条，和被其中一条取代的旧笔记），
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
  'metadata:',
  '  version: "1"',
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

/** `librarian` 的规则：每天早上看一次，有新的知识线索才开一张只读的整理任务；写法按 `automation/schema.ts` 的实际模式。 */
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

/** 样例条目的标识与它在 `brain/` 里的文件，按这个次序写：被取代的要写在取代它的后面。 */
const SAMPLE_FILES = [
  { id: NORM_ID, file: `${NORM_ID}.md` },
  { id: PROJECT_ID, file: `${PROJECT_ID}.md` },
  { id: RELEASE_ID, file: `${RELEASE_ID}.md` },
  { id: RELEASE_OLD_ID, file: `${RELEASE_OLD_ID}.md` },
  { id: DOMAIN_ID, file: `${DOMAIN_ID}.md` },
  { id: SKILL_ID, file: `${SKILL_ID}/SKILL.md` },
  { id: SKILL_SCRIPT_ID, file: SKILL_SCRIPT_ID },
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
