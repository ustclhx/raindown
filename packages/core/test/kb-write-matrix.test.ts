import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Result } from '../src/result.ts'
import {
  appendCapture,
  appendJournal,
  renderEntry,
  transferResource,
  writeEntry,
} from '../src/write/api.ts'
import { commitWrite } from '../src/write/commit.ts'
import { writeKnowledge } from '../src/write/knowledge.ts'
import { removeResearch, writeResearch } from '../src/write/research.ts'
import { commitSecretFiles } from '../src/write/secret-store.ts'
import {
  commitCount,
  initTempHome,
  internalHeaderOf,
  normHeaderOf,
  skillHeaderOf,
  treeContents,
  writeWorkspace,
} from './helpers.ts'

/**
 * 写入矩阵（knowledge-tiers"谁能写哪一级"、knowledge-access"AI 写入边界"；add-reviewed-knowledge 1B.2）：
 * `core/src/write/` 的每个导出函数都必须登记——要么是写入口（逐格核对每一级 × 每种身份），
 * 要么写明它为什么不是写入口。新增一个导出却没登记，"每个导出都已登记"一条失败并写明怎么补。
 */

const WRITE_DIR = join(import.meta.dir, '../src/write')

/** 身份：本人、本机 agent、开放角色。除本人外都不能写可信三级。 */
const IDENTITIES = ['user', 'codex', 'role:aa'] as const
type Identity = (typeof IDENTITIES)[number]

/** 每一级一份合法内容（旧格式路径与外部调研给的也是格式完整的文件，证明拒绝不是因为格式）。 */
const TIERS = {
  norm: { id: 'norms/matrix', path: 'norms/matrix.md', header: normHeaderOf() },
  internal: { id: 'internal/matrix', path: 'internal/matrix.md', header: internalHeaderOf('note') },
  skill: { id: 'skills/matrix', path: 'skills/matrix/SKILL.md', header: skillHeaderOf('matrix') },
  research: {
    id: 'research/website-saas/r-0123456789ab',
    path: 'research/website-saas/r-0123456789ab.md',
    header: internalHeaderOf('note'),
  },
  legacy: { id: 'notes/matrix', path: 'notes/matrix.md', header: internalHeaderOf('note') },
} as const
type Tier = keyof typeof TIERS

/** 普通写入口（按路径写一个知识文件）每一格的期望：本人能写可信三级；其余身份 ai_forbidden_file；外部调研与旧格式 invalid_path。 */
function expected(tier: Tier, who: Identity): 'ok' | 'ai_forbidden_file' | 'invalid_path' {
  if (tier === 'research' || tier === 'legacy') return 'invalid_path'
  return who === 'user' ? 'ok' : 'ai_forbidden_file'
}

type Cell = (home: string, tier: Tier, who: Identity) => Promise<Result<unknown>>

/** 写入口：按"路径 × 身份"逐格跑的，和只写固定位置的（写明它能写哪里、谁能写）。 */
const PATH_WRITERS: Record<string, Cell> = {
  commitWrite: (home, tier, who) =>
    commitWrite(
      home,
      {
        repo: 'brain',
        op: 'write',
        summary: '矩阵',
        files: [
          {
            op: 'create',
            path: TIERS[tier].path,
            content: renderEntry(TIERS[tier].header as Record<string, unknown>, '正文\n'),
          },
        ],
      },
      { actor: who },
    ),
  writeEntry: (home, tier, who) =>
    writeEntry(
      home,
      { id: TIERS[tier].id, frontmatter: TIERS[tier].header as Record<string, unknown> },
      { actor: who },
    ),
  // 本人直接写（add-reviewed-knowledge 6.4，`raindown kb write`）。
  writeKnowledge: (home, tier, who) =>
    writeKnowledge(
      home,
      {
        id: TIERS[tier].id,
        content: renderEntry(TIERS[tier].header as Record<string, unknown>, '正文\n'),
      },
      { actor: who },
    ),
}

/** 只写固定位置的写入口：说明写到哪里；矩阵另有一格核对它碰不到四级里的知识文件。 */
const FIXED_WRITERS: Record<string, string> = {
  appendJournal: 'brain/journal/ 的当天日志，任何合法身份都能追加',
  appendCapture: 'raw/inbox/ 的随手记，任何合法身份都能追加',
  transferResource: '已有资源条目的 workspace，经统一写入口按身份裁决（非本人 ai_forbidden_file）',
  commitSecretFiles: 'config/ 的密文与公开配置，不碰知识库',
  writeResearch:
    'research/<项目>/ 下由它自己生成的新文件；本人与有资格的角色（P11），其余身份 unknown_workspace',
  removeResearch: 'research/ 下已有的一条外部调研；只有本人，其余 ai_forbidden_file',
  applyKbDiff:
    '一份知识差异指定的那一个可信文件与 index.md、log.md；只由中枢持写锁调用：本人批准（userOnly 接口，见 hub/test/kb-diff-approve.test.ts），或本人开启后自动写入（见 hub/test/kb-auto-apply.test.ts）',
  revertKbDiff:
    '退回那一份知识差异写过的可信文件与 index.md、log.md；只由中枢持写锁、记下判断之后调用，接口只给本人（见 hub/test/kb-revert.test.ts）',
  commitBotArchive:
    'bots/<标识>/ 下的存档，不是知识；只由核对存档时持写锁调用，见 bot-archive-commit.test.ts',
}

/** 不是写入口的导出：纯计算、读取、加锁或策略判定，写明原因。 */
const NOT_WRITERS: Record<string, string> = {
  localIsoTime: '格式化时间',
  renderEntry: '拼出条目文本，不落盘',
  entryPath: '标识 → 路径的判定',
  escapeJournalHeadings: '转义正文',
  renderJournalRecord: '拼出日志记录文本',
  hashContent: '计算摘要',
  currentHash: '只读',
  checkRepoReady: '只读判定',
  writeLockPath: '锁文件路径',
  acquireWriteLock: '加锁，不写知识库',
  withWriteLock: '加锁后调用传入的函数，自身不写',
  isAiActor: '身份判定',
  isValidActor: '身份判定',
  checkRepoPath: '路径判定',
  classifyBrainPath: '路径判定',
  checkPolicy: '策略判定（被 commitWrite 调用）',
  indexLine: '拼出索引行',
  renderIndex: '拼出 index.md 文本',
  isLogOp: '操作类型判定',
  formatLogLine: '拼出日志行',
  readSecretFile: '只读',
  scanForSecrets: '密钥扫描',
  archiveProblem: '只读（核对存档目录有没有别的改动）',
  scanEachForSecrets: '密钥扫描（逐份归因）',
  trustedChangeIssues: '可信条目改动的校验（只读）',
  describeEntryIssues: '拼出校验说明',
  canonicalOnDisk: '只读判定',
  hideWriteDiagnostics: '把扫描器与提交的原始诊断换成固定说明',
  kbMark: '拼出标记行',
  parseKbMark: '认出标记行',
  checkKbApply: '只读（核对这份差异此刻能不能写进去）',
  checkKbRevert: '只读（核对一份已生效的差异此刻能不能恢复）',
  readRevertImpact: '只读（算出现在退回会影响哪里）',
  lastAutoApplied: '只读（查条目最近一次是谁写的）',
  autoRecentText: '纯函数（最近 30 天对错的说法）',
  autoTrialText: '纯函数（攒到第几条的说法）',
  autoMarkedSuggestions: '只读（按标记查历史）',
  restoredKbText: '纯函数（退回后应有的全文）',
  readKbFacts: '只读（按提交读目标、项目与技能根）',
  readTrustedEntriesAt: '只读（某个提交里的全部可信条目）',
  applyKbEdits: '纯函数（依次替换算出全文）',
  appendToKb: '纯函数（在文末补一段，算出全文）',
  skillFolderFits: '只读判定（技能的文件数）',
  editKbEntry: '只读（按提交取原文，算出改完的全文）',
  headerSource: '纯函数（头部原文）',
  headerComments: '纯函数（头部注释）',
  judgeLane: '纯函数（能不能自动生效）',
  hasSensitiveWord: '纯函数（词表）',
  laneSourceRef: '纯函数（一条出处指的是什么）',
  laneRefsOf: '纯函数（全文引用的任务与条目）',
  writtenByOwner: '纯函数（一次提交是不是本人写的或批的）',
  readLaneKnowledge: '只读（判定要用的知识库事实）',
  laneKnowledgeFor: '纯函数（按读者取出看得到的事实）',
  kbDiffFingerprint: '计算指纹',
  findKbMark: '只读（按标记查历史）',
  kbRefsProblem: '只读（引用存在性与取代关系）',
  trustedRefsHidden: '可见性判定（只读）',
  researchRefsOf: '取出引用的外部调研',
  researchRefVisible: '可见性判定',
  checkKbProposal: '只读（提差异时按当前提交校验）',
}

async function writeModuleExports(): Promise<{ file: string; name: string }[]> {
  const out: { file: string; name: string }[] = []
  for (const file of readdirSync(WRITE_DIR, { recursive: true, encoding: 'utf8' }).sort()) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || file.endsWith('.d.ts')) continue
    const mod = (await import(join(WRITE_DIR, file))) as Record<string, unknown>
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === 'function') out.push({ file, name })
    }
  }
  return out
}

/** 没登记的导出，每条带上怎么改。 */
export function unregisteredProblems(
  exportsFound: readonly { file: string; name: string }[],
  registered: ReadonlySet<string>,
): string[] {
  return exportsFound
    .filter(
      (e, i) =>
        !registered.has(e.name) || exportsFound.findIndex((other) => other.name === e.name) !== i,
    )
    .map(
      (e) =>
        `core/src/write/${e.file} 导出了 ${e.name}，写入矩阵里没有登记或与另一文件同名，请使用独立名称：` +
        '它会写知识库就在 core/test/kb-write-matrix.test.ts 的 PATH_WRITERS（按路径写）或 FIXED_WRITERS（固定位置）里加一项并补上逐格期望；' +
        '不会写就加进 NOT_WRITERS 并写明原因',
    )
}

const registeredNames = (): Set<string> =>
  new Set([
    ...Object.keys(PATH_WRITERS),
    ...Object.keys(FIXED_WRITERS),
    ...Object.keys(NOT_WRITERS),
  ])

describe('写入矩阵（每个写入口 × 每一级 × 每种身份）', () => {
  test('core/src/write/ 的每个导出函数都已登记', async () => {
    const found = await writeModuleExports()
    expect(found.length).toBeGreaterThan(20)
    expect(unregisteredProblems(found, registeredNames())).toEqual([])
    // 登记表里没有已经不存在的名字。
    const names = new Set(found.map((f) => f.name))
    const stale = [...registeredNames()].filter((n) => !names.has(n))
    expect(stale).toEqual([])
  })

  test('产品代码写知识走 writeKnowledge：除了 api.ts 自己，没有哪里用 writeEntry', () => {
    const packages = join(import.meta.dir, '../..')
    const used = [...new Bun.Glob('*/src/**/*.{ts,tsx}').scanSync(packages)].filter(
      (f) =>
        f !== 'core/src/write/api.ts' &&
        /\bwriteEntry\b/.test(readFileSync(join(packages, f), 'utf8')),
    )
    // 失败时：改用 writeKnowledge；writeEntry 不核库内的相互关系（规范核不核得了、引用、总字数）。
    expect(used).toEqual([])
  })

  test('正向对照：多一个没登记的导出，守卫报出它并写明怎么补', () => {
    const problems = unregisteredProblems(
      [
        { file: 'api.ts', name: 'writeEntry' },
        { file: 'extra.ts', name: 'sneakyWrite' },
        { file: 'nested/extra.ts', name: 'writeEntry' },
      ],
      registeredNames(),
    )
    expect(problems).toHaveLength(2)
    const explains =
      problems[0]?.includes('sneakyWrite') === true && problems[0].includes('PATH_WRITERS')
    expect(explains).toBe(true)
  })

  for (const [writer, cell] of Object.entries(PATH_WRITERS)) {
    for (const tier of Object.keys(TIERS) as Tier[]) {
      test(`${writer} × ${tier}：四种身份逐格`, async () => {
        const home = await initTempHome('raindown-matrix-')
        writeWorkspace(home, 'website-saas', {
          id: 'website-saas',
          kind: 'product',
          name: 'Website',
          description: 'd',
          repos: [],
        })
        const got: Record<string, string> = {}
        const want: Record<string, string> = {}
        for (const who of IDENTITIES) {
          const brain = join(home, 'brain')
          const before = treeContents(brain)
          const commits = await commitCount(brain)
          const r = await cell(home, tier, who)
          const outcome = r.ok ? 'ok' : r.error.code
          // 被拒的格子知识库原样、没有新提交。
          const untouched =
            r.ok ||
            (JSON.stringify([...treeContents(brain)]) === JSON.stringify([...before]) &&
              (await commitCount(brain)) === commits)
          got[who] = `${outcome}${untouched ? '' : ' 但改动了知识库'}`
          want[who] = expected(tier, who)
          // 写成功的格子撤掉，下一种身份从同样的状态开始（本人删除也经统一写入口）。
          if (r.ok) {
            const removed = await commitWrite(
              home,
              {
                repo: 'brain',
                op: 'remove',
                summary: '还原',
                files: [{ op: 'delete', path: TIERS[tier].path }],
              },
              { actor: 'user' },
            )
            if (!removed.ok) throw new Error(removed.error.message)
          }
        }
        expect(got).toEqual(want)
      })
    }
  }

  test('固定位置的写入口碰不到四级里的知识文件；换归属非本人被拒', async () => {
    const home = await initTempHome('raindown-matrix-fixed-')
    writeWorkspace(home, 'website-saas', {
      id: 'website-saas',
      kind: 'product',
      name: 'Website',
      description: 'd',
      repos: [],
    })
    writeWorkspace(home, 'product-app', {
      id: 'product-app',
      kind: 'product',
      name: 'Res',
      description: 'd',
      repos: [],
    })
    const seeded = await writeEntry(
      home,
      { id: 'internal/domains/a', frontmatter: internalHeaderOf('resource') },
      { actor: 'user' },
    )
    if (!seeded.ok) throw new Error(seeded.error.message)
    const tierFiles = () =>
      [...treeContents(join(home, 'brain'))].filter(([p]) =>
        /^(norms|internal|skills|research)\//.test(p),
      )
    const tiersBefore = JSON.stringify(tierFiles())
    const got: Record<string, Record<string, string>> = {}
    for (const who of IDENTITIES) {
      const row: Record<string, string> = {}
      const code = (r: Result<unknown>) => (r.ok ? 'ok' : r.error.code)
      row.appendJournal = code(
        await appendJournal(home, { text: '矩阵', workspace: 'ws/website-saas' }, { actor: who }),
      )
      row.appendCapture = code(
        await appendCapture(home, { text: '矩阵', source: 'cli' }, { actor: who }),
      )
      got[who] = row
    }
    // 上面的写入都没碰到四级里的知识文件。
    expect(JSON.stringify(tierFiles())).toBe(tiersBefore)
    expect(got).toEqual({
      user: { appendJournal: 'ok', appendCapture: 'ok' },
      codex: { appendJournal: 'ok', appendCapture: 'ok' },
      'role:aa': { appendJournal: 'ok', appendCapture: 'ok' },
    })
    // 换归属：非本人一律被统一写入口拒绝，本人成功。
    const transfers: Record<string, string> = {}
    for (const who of ['codex', 'role:aa', 'user'] as const) {
      const r = await transferResource(
        home,
        { resource: 'internal/domains/a', workspace: 'ws/product-app' },
        { actor: who },
      )
      transfers[who] = r.ok ? 'ok' : r.error.code
    }
    expect(transfers).toEqual({
      codex: 'ai_forbidden_file',
      'role:aa': 'ai_forbidden_file',
      user: 'ok',
    })
    // 写配置的入口不碰知识库：空改动直接成功、知识库没有新提交。
    const commits = await commitCount(join(home, 'brain'))
    const secrets = await commitSecretFiles(home, new Map())
    expect(secrets.ok).toBe(true)
    expect(await commitCount(join(home, 'brain'))).toBe(commits)
  })

  test('外部调研的写入与删除：只碰 research/；写入按读取身份（P11），删除只有本人', async () => {
    const home = await initTempHome('raindown-matrix-research-')
    const tierFiles = (prefix: RegExp) =>
      JSON.stringify([...treeContents(join(home, 'brain'))].filter(([p]) => prefix.test(p)))
    const trustedBefore = tierFiles(/^(norms|internal|skills)\//)
    const input = {
      workspace: 'ws/website-saas',
      title: '矩阵',
      summary: '矩阵',
      body: '正文',
      sources: ['https://example.com'],
    }
    const role = (over: Record<string, unknown>) => ({
      kind: 'role' as const,
      principal: {
        id: 'aa',
        workspaces: ['ws/website-saas'],
        reads_external: true,
        can: ['kb_research'],
        ...over,
      },
    })
    const writers = {
      user: { kind: 'user' as const },
      local: { kind: 'local' as const },
      'role:ordinary': role({ reads_external: false }),
      'role:no-capability': role({ can: [] }),
      'role:qualified': role({}),
    }
    const written: Record<string, string> = {}
    const ids: string[] = []
    for (const [who, writer] of Object.entries(writers)) {
      const commits = await commitCount(join(home, 'brain'))
      const r = await writeResearch(home, input, { writer })
      if (r.ok) ids.push(r.data.id)
      const moved = (await commitCount(join(home, 'brain'))) - commits
      written[who] = `${r.ok ? 'ok' : r.error.code}${moved === (r.ok ? 1 : 0) ? '' : ' 提交数不对'}`
    }
    expect(written).toEqual({
      user: 'ok',
      local: 'unknown_workspace',
      'role:ordinary': 'unknown_workspace',
      'role:no-capability': 'unknown_workspace',
      'role:qualified': 'ok',
    })
    const removed: Record<string, string> = {}
    for (const who of ['codex', 'role:aa', 'user']) {
      const r = await removeResearch(home, ids[0] as string, { actor: who })
      removed[who] = r.ok ? 'ok' : r.error.code
    }
    expect(removed).toEqual({
      codex: 'ai_forbidden_file',
      'role:aa': 'ai_forbidden_file',
      user: 'ok',
    })
    // 删除函数碰不到可信三级；可信三级在这一格前后不变。
    const trustedDelete = await removeResearch(home, 'internal/domains/a', { actor: 'user' })
    expect(trustedDelete.ok ? 'ok' : trustedDelete.error.code).toBe('invalid_path')
    expect(tierFiles(/^(norms|internal|skills)\//)).toBe(trustedBefore)
    expect(tierFiles(/^research\//).includes(ids[1] as string)).toBe(true)
  })
})
