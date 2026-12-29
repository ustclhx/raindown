import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { git } from '../src/git.ts'
import type { KbReader } from '../src/kb/access.ts'
import { kbLane } from '../src/suggestions/schema.ts'
import {
  hasSensitiveWord,
  judgeLane,
  LANE_REASON_TEXT,
  LANE_REASONS,
  type LaneInput,
  type LaneReason,
  type LaneTask,
  laneSourceRef,
} from '../src/write/lane.ts'
import { laneKnowledgeFor, readLaneKnowledge, writtenByOwner } from '../src/write/lane-facts.ts'
import { internalHeaderOf, tempHome, writeKbFile } from './helpers.ts'

/** 能不能自动生效（add-knowledge-evolution D4）：每一条各有该拦和该放。 */

const doc = (header: Record<string, unknown>, body = '第一段。\n') =>
  `---\n${stringify(header)}---\n${body}`
const SIGNED: LaneTask = { workspace: 'ws/demo', external: false, accepted_by_owner: true }
const NOTE = {
  type: 'note',
  title: '列表翻页会漏最后一条',
  summary: '翻页时要多取一条',
  workspace: 'ws/demo',
  sources: ['task:t-1'],
  verified_on: '2026-12-20',
}
const OLD = { ...NOTE, sources: ['task:t-0'], verified_on: '2026-12-01', aliases: ['翻页漏数'] }
const TODAY = '2026-12-27'

/** 一条合格的新笔记；`over` 改其中几项。 */
const created = (
  header: Record<string, unknown> = {},
  over: Partial<LaneInput> = {},
  body?: string,
): LaneInput => ({
  id: 'internal/paging',
  before: null,
  after: doc({ ...NOTE, ...header }, body),
  workspace: 'ws/demo',
  today: TODAY,
  external: false,
  reads_external: false,
  tasks: new Map([
    ['t-0', SIGNED],
    ['t-1', SIGNED],
  ]),
  entries: new Map(),
  peers: [],
  ...over,
})
/** 一份合格的补充：文末多一段，多一条出处。 */
const supplement = (
  header: Record<string, unknown> = {},
  body = '第一段。\n\n第二段。\n',
  over: Partial<LaneInput> = {},
): LaneInput =>
  created(
    {},
    {
      before: doc(OLD),
      after: doc({ ...OLD, sources: ['task:t-0', 'task:t-1'], ...header }, body),
      ...over,
    },
  )
const reasons = (i: LaneInput): readonly LaneReason[] => {
  const lane = judgeLane(i)
  return lane.auto ? [] : lane.reasons
}

test('原因是稳定代码，每个都有一句给本人看的说明', () => {
  expect(LANE_REASONS.every((r) => /^[a-z_]+$/.test(r))).toBe(true)
  expect(Object.values(LANE_REASON_TEXT).every((t) => /[\u4e00-\u9fff]/.test(t))).toBe(true)
})

test('该放：新建一条笔记；在笔记、资源文末补一段', () => {
  expect(judgeLane(created())).toEqual({ auto: true })
  expect(judgeLane(supplement())).toEqual({ auto: true })
  expect(reasons(supplement({ verified_on: TODAY, aliases: ['翻页漏数', '分页少一条'] }))).toEqual(
    [],
  )
  const resource = (sources: string[], body: string) =>
    doc(internalHeaderOf('resource', { workspace: 'ws/demo', sources, note_to_self: 'x' }), body)
  expect(
    reasons(
      created(
        {},
        {
          before: resource(['docs/a.md'], '甲\n'),
          after: resource(['docs/a.md', 'task:t-1'], '甲\n\n乙\n'),
        },
      ),
    ),
  ).toEqual([])
})

describe('第 1 条：只新建笔记或在文末补充', () => {
  test('规范、技能、决策、计划、项目说明、账号和资料库、新建资源', () => {
    const of = (type: 'project' | 'plan' | 'resource' | 'decision', over = {}) =>
      doc(internalHeaderOf(type, { workspace: 'ws/demo', sources: ['task:t-1'], ...over }))
    for (const type of ['project', 'plan', 'decision'] as const)
      expect(reasons(created({}, { after: of(type) }))).toEqual(['kind_not_allowed'])
    for (const id of ['norms/a', 'skills/a', 'skills/a/b.md'])
      expect(reasons(created({}, { id }))).toEqual(['kind_not_allowed'])
    expect(reasons(created({}, { after: of('resource') }))).toEqual(['new_resource'])
    const account = of('resource', { resource_kind: 'account' })
    expect(reasons(created({}, { before: account, after: `${account}\n多一段\n` }))).toEqual([
      'kind_not_allowed',
    ])
    const dataset = of('resource', {
      resource_kind: 'dataset',
      updates: '每天',
      read_with: '只读账号',
    })
    expect(
      reasons(created({}, { before: dataset, after: `${dataset}\n再补一条查询。\n` })),
    ).toEqual(['kind_not_allowed'])
    const book = (kind: string) =>
      `---\nname: a\ndescription: 周报\n---\n\`\`\`yaml raindown-run\nkind: ${kind}\n\`\`\`\n`
    expect(
      reasons(created({}, { id: 'skills/a', before: book('one'), after: book('two') })),
    ).toEqual(['kind_not_allowed'])
    expect(reasons(created({}, { after: '没有头部' }))).toEqual(['not_readable'])
  })

  test('改一个数字、删一行、中间插一段、改行尾：原正文有改动', () => {
    const before = doc(OLD, '一共 3 步。\n第二行。\n')
    for (const body of [
      '一共 4 步。\n第二行。\n\n多。\n',
      '一共 3 步。\n\n多。\n',
      '一共 3 步。\n\n插。\n\n第二行。\n',
      '一共 3 步。\r\n第二行。\n\n多。\n',
    ])
      expect(reasons(supplement({}, body, { before }))).toContain('body_changed')
  })

  test('没有另起一段：接在原段落后面、缩进、只有空行、什么都没加', () => {
    for (const tail of [
      '接着写。\n',
      '\n    缩进\n',
      '\t\n第二段。\n',
      '\u3000\n第二段。\n',
      '\n\n',
      '',
    ])
      expect(reasons(supplement({}, `第一段。\n${tail}`))).toEqual(['not_appended'])
    // 原文末尾没有换行、用回车换行的也认得出空行。
    for (const [old, now] of [
      ['第一段。', '第一段。\n\n第二段。'],
      ['第一段。\r\n', '第一段。\r\n\r\n第二段。\r\n'],
    ] as const)
      expect(reasons(supplement({}, now, { before: doc(OLD, old) }))).toEqual([])
  })

  test('原文最后是列表、引用、表格、缩进代码：要用顶格的普通文字或标题另起', () => {
    const after = (old: string, tail: string) =>
      reasons(supplement({}, `${old}\n${tail}`, { before: doc(OLD, old) }))
    for (const old of [
      '甲：\n- 乙\n',
      '1. 甲\n\n   乙\n',
      '> 甲\n',
      '| 甲 |\n|---|\n| 乙 |\n',
      '甲 | 乙\n--- | ---\n',
      '甲\n\n    代码\n',
    ]) {
      for (const tail of ['- 丙\n', '2. 丙\n', '> 丙\n', '| 丙 |\n', '```\n丙\n```\n', '***\n'])
        expect([old, tail, after(old, tail)]).toEqual([old, tail, ['not_appended']])
      for (const tail of ['丙\n\n- 丁\n', '## 丙\n', '**丙**：丁\n'])
        expect([old, tail, after(old, tail)]).toEqual([old, tail, []])
    }
    // 原文最后是普通段落：接着写列表没有问题。
    expect(after('- 甲\n\n乙\n', '- 丙\n')).toEqual([])
  })

  test('头部：改标题、加字段、少一条出处或问法、注释有变、换了写法都拦', () => {
    expect(reasons(supplement({ title: '换个标题' }))).toEqual(['header_changed'])
    expect(reasons(supplement({ workspace: undefined }))).toContain('header_changed')
    expect(reasons(supplement({ sources: ['task:t-1'] }))).toEqual(['header_changed'])
    expect(reasons(supplement({ aliases: ['别的'] }))).toEqual(['header_changed'])
    const plain = supplement()
    const swap = (from: string, to: string) => ({ ...plain, after: plain.after.replace(from, to) })
    expect(reasons(swap('---\n', '---\n# 悄悄话\n'))).toEqual(['header_changed'])
    expect(reasons(swap('type: note', 'type: "note"'))).toEqual(['header_changed'])
    const made = created()
    expect(reasons({ ...made, after: made.after.replace('---\n', '---\n# 悄悄话\n') })).toEqual([
      'header_changed',
    ])
  })
})

test('第 2 条：核实日期不晚于今天、不早于原值', () => {
  expect(reasons(created({ verified_on: TODAY }))).toEqual([])
  expect(reasons(created({ verified_on: null }))).toEqual([])
  expect(reasons(created({ verified_on: '2026-12-28' }))).toEqual(['verified_on'])
  for (const verified_on of ['2026-11-30', '2026-12-28', null, undefined])
    expect(reasons(supplement({ verified_on }))).toEqual(['verified_on'])
})

test('第 3 条：外部来源', () => {
  const outside: LaneTask = { ...SIGNED, external: true } as LaneTask
  expect(reasons(created({}, { external: true }))).toEqual(['external_mark'])
  expect(reasons(created({}, { reads_external: true }))).toEqual(['reads_external'])
  expect(reasons(created({}, { from_task: outside }))).toEqual(['external_task'])
  expect(reasons(created({}, { tasks: new Map([['t-1', outside]]) }))).toEqual([
    'external_task',
    'no_reliable_source',
  ])
  expect(reasons(created({ sources: ['task:t-1', 'research/demo/r-0123456789ab'] }))).toEqual([
    'research_source',
  ])
  expect(reasons(created({}, { from_task: SIGNED }))).toEqual([])
  expect(reasons(created({}, { from_task: null }))).toEqual(['from_task_unavailable'])
  expect(
    reasons(created({}, { from_task: { ...SIGNED, workspace: 'ws/other' } as LaneTask })),
  ).toEqual(['from_task_other_workspace'])
})

describe('第 4、5 条：出处', () => {
  const entry = (written_by_owner: boolean, workspace = 'ws/demo') =>
    new Map([['internal/base', { workspace, written_by_owner }]])
  const cite = (over: Partial<LaneInput>) => created({ sources: ['internal/base'] }, over)

  test('没由本人签收的任务、没经本人的条目、网址与文字都不算；看不到的只给这一个原因', () => {
    const auto = new Map([['t-1', { ...SIGNED, accepted_by_owner: false } as LaneTask]])
    expect(reasons(created({}, { tasks: auto }))).toEqual(['no_reliable_source'])
    expect(reasons(cite({ entries: entry(false) }))).toEqual(['no_reliable_source'])
    expect(reasons(cite({ entries: entry(true) }))).toEqual([])
    for (const s of ['https://example.test/a', '用户确认（2026-12-01）', 'docs/a.md'])
      expect(reasons(created({ sources: [s] }))).toEqual(['no_reliable_source'])
    expect(reasons(created({ sources: undefined }))).toEqual(['no_reliable_source'])
    const gone = ['source_unavailable', 'no_reliable_source'] as LaneReason[]
    expect(reasons(created({}, { tasks: new Map([['t-1', null]]) }))).toEqual(gone)
    expect(reasons(created({}, { tasks: new Map() }))).toEqual(gone)
    expect(reasons(cite({}))).toEqual(gone)
  })

  test('原件与日志看不出项目，有别的可靠出处也由本人批', () => {
    for (const s of ['raw/2026/12/a.md', 'journal/2026-12-01'])
      expect(reasons(created({ sources: ['task:t-1', s] }))).toEqual(['source_unscoped'])
  })

  test('补充要有新增的可靠出处；换个写法写同一条、引用自己都不算', () => {
    expect(reasons(supplement({ sources: ['task:t-0'] }))).toEqual(['no_reliable_source'])
    expect(reasons(supplement({ sources: ['task:t-0', 'task: t-0'] }))).toEqual([
      'no_reliable_source',
    ])
    expect(
      reasons(
        supplement({ sources: ['task:t-0', 'internal/paging'] }, undefined, {
          entries: new Map([['internal/paging', { workspace: 'ws/demo', written_by_owner: true }]]),
        }),
      ),
    ).toEqual(['no_reliable_source'])
  })

  test('别的项目的任务与条目不行；全局的可以；目标是全局时只能是全局', () => {
    const other = new Map([['t-1', { ...SIGNED, workspace: 'ws/other' } as LaneTask]])
    const outside = ['source_other_workspace', 'no_reliable_source'] as LaneReason[]
    expect(reasons(created({}, { tasks: other }))).toEqual(outside)
    expect(reasons(cite({ entries: entry(true, 'ws/other') }))).toEqual(outside)
    expect(reasons(cite({ entries: entry(true, 'ws/global') }))).toEqual([])
    const global = { workspace: 'ws/global' }
    expect(reasons(created({ workspace: undefined }, global))).toEqual(outside)
    expect(
      reasons(
        created(
          { workspace: undefined, sources: ['internal/base'] },
          { ...global, entries: entry(true, 'ws/global') },
        ),
      ),
    ).toEqual([])
  })

  test('同一个对象的几种写法认成同一个', () => {
    for (const s of ['internal/a', ' internal/a.md ', 'brain/internal/a.md'])
      expect(laneSourceRef(s)).toEqual({ kind: 'entry', id: 'internal/a' })
    expect(laneSourceRef('Task: t-1')).toEqual({ kind: 'task', id: 't-1' })
    expect(laneSourceRef('research/demo/r-0123456789ab.md')).toEqual({ kind: 'research' })
  })
})

describe('第 6 条：敏感的词', () => {
  test('每一类都拦，全角、大小写、不可见字符、夹着分隔都躲不过', () => {
    for (const t of [
      '退款要走客服',
      '每月 30 元',
      '后台账号',
      '密 码 每季度换',
      '密\u200b码',
      '密-码',
      'ＰＡＳＳＷＯＲＤ',
      'P a s s w o r d',
      'my_api_key',
      'sendMail',
      'ｓｅｎｄＭａｉｌ',
      's\u200bend\u0301Mail',
      'URLSend',
      'ＡＰＩＫｅｙ',
      'myApiKey',
      'the key1 file',
      '管理员權限',
      '先部署再看',
      'npm publish',
      '群发通知',
      'send it',
      '删掉旧的',
      'rm -rf',
    ])
      expect([t, hasSensitiveWord(t)]).toEqual([t, true])
  })

  test('平常的技术文字不拦', () => {
    for (const t of [
      '翻页时要多取一条',
      'monkey display payload keyboard warm-up',
      '列表按时间倒序排，接口最多返回 50 条',
      'task:t-20261220-0001',
      'internal/paging',
    ])
      expect([t, hasSensitiveWord(t)]).toEqual([t, false])
  })

  test('标识、标题、摘要、问法、出处、正文都查；补充时原来就有的不算', () => {
    const only = ['sensitive_words'] as LaneReason[]
    expect(reasons(created({}, { id: 'internal/deploy-tips' }))).toEqual(only)
    expect(reasons(created({ title: '后台账号的密 码 规则' }))).toEqual(only)
    expect(reasons(created({ summary: '怎么退款' }))).toEqual(only)
    expect(reasons(created({ aliases: ['怎么登录'] }))).toEqual(only)
    expect(reasons(created({ sources: ['task:t-1', 'https://example.test/billing'] }))).toEqual(
      only,
    )
    expect(reasons(created({}, {}, '上线前看一眼\n'))).toEqual(only)
    // 随机的任务编号里凑巧有词表里的词，不算。
    const id = 't-20261227-101010-1fee23'
    expect(
      reasons(created({ sources: [`task:${id}`] }, { tasks: new Map([[id, SIGNED]]) })),
    ).toEqual([])
    const before = doc({ ...OLD, title: '上线检查' }, '部署。\n')
    expect(reasons(supplement({ title: '上线检查' }, '部署。\n\n第二段。\n', { before }))).toEqual(
      [],
    )
    expect(reasons(supplement({ title: '上线检查' }, '部署。\n\n再部署。\n', { before }))).toEqual(
      only,
    )
  })
})

test('第 7 条：标题与问法交叉比、归一后逐字比；自己不算', () => {
  const peers = (...names: string[]) => ({ peers: [{ id: 'internal/x', names }] })
  expect(reasons(created({}, peers('列表翻页')))).toEqual([])
  expect(reasons(created({}, peers('别的', '列表 翻页，会漏最后一条')))).toEqual(['duplicate_name'])
  expect(reasons(created({ aliases: ['Paging Bug'] }, peers('ｐａｇｉｎｇ-bug')))).toEqual([
    'duplicate_name',
  ])
  const self = { peers: [{ id: 'internal/paging', names: [NOTE.title] }] }
  expect(reasons(supplement({}, undefined, self))).toEqual([])
})

test('第 8 条：取代关系、控制字符、注释、代码围栏', () => {
  expect(reasons(created({ superseded_by: 'internal/x' }))).toEqual(['superseded_by'])
  const only = ['not_plain_text'] as LaneReason[]
  expect(reasons(created({ summary: '第一行\n第二行' }))).toEqual(only)
  expect(reasons(created({ aliases: ['甲\u2028乙'] }))).toEqual(only)
  for (const c of ['\u202e', '\u2066', '\u200f', '\u200b'])
    for (const over of [
      { title: `丙${c}丁` },
      { summary: `丙${c}丁` },
      { aliases: [`丙${c}丁`] },
      { sources: ['task:t-1', `docs/${c}a.md`] },
    ])
      expect([over, reasons(created(over))]).toEqual([over, only])
  for (const body of [
    '甲\u0007\n',
    '甲\u202e乙\n',
    '<!-- 藏着 -->\n',
    '```\n没收尾\n',
    '- 甲\n  ~~~~\n  ~~~\n',
    ...['> ~~~', '- ~~~', '    ~~~', '1. ~~~'].map((end) => `~~~\n甲\n${end}\n`),
    '> ```\n> 甲\n> ```\n',
    // 全角空格、不换行空格不算空白，这一行没有收尾。
    '~~~\n甲\n~~~\u3000\n',
    '~~~\n~~~\u00a0\n~~~\n[a]: https://example.test/abc\n~~~\n',
    '~~~\n甲\n~~~ 乙\n~~~\n',
    '甲\n<pre>\n乙\n',
    '<div hidden>\n\n乙\n',
    '[a]: https://example.test/a\n',
    '  [a]: https://example.test/a\n',
    '> [a]: https://example.test/a\n',
    '[a]:\n  https://example.test/a\n',
    '[a\nb]: https://example.test/a\n',
    '[^1]: 脚注\n',
  ])
    expect([body, reasons(created({}, {}, body))]).toEqual([body, only])
  // 围栏里的不算；平常的链接照放。
  expect(
    reasons(created({}, {}, '```\n<b>\nx[0]: 1\n```\n见[说明](https://example.test/a)\n')),
  ).toEqual([])
  expect(reasons(created({}, {}, '```sh\nls\n```\n\n~~~\n```\n~~~\n'))).toEqual([])
  // 原文里没收尾的注释、代码块会把新内容吞进去。
  for (const open of [
    '甲 <!-- 乙\n',
    '```\n甲\n',
    '~~~\n甲\n> ~~~\n',
    '- ~~~\n  甲\n  ~~~\n',
    '<pre>\n甲\n',
    '~~~\n甲\n~~~\u3000\n',
    '~~~\n甲\n~~~\u00a0\n',
    '甲\n\n[a]:\n',
    '见[说明][a]\n\n[a]: https://example.test/a\n',
  ])
    expect(reasons(supplement({}, `${open}\n第二段。\n`, { before: doc(OLD, open) }))).toEqual(only)
})

test('同时犯几条：原因按固定次序全列出来，不带任何内容', () => {
  const lane = judgeLane(
    created({ title: '密码', verified_on: '2027-01-01' }, { external: true, tasks: new Map() }),
  )
  expect(JSON.stringify(lane)).toBe(
    '{"auto":false,"reasons":["verified_on","external_mark","source_unavailable","no_reliable_source","sensitive_words"]}',
  )
})

test('这一版是谁写的：只认本人批准的标记与本人直接写', () => {
  const user = 'Raindown (user)'
  const mark = `Raindown-Approval: sg-0123456789ab ${'a'.repeat(64)}`
  const approve = `approve(user): sg-0123456789ab internal/a\n\n${mark}`
  const effect = { path: 'internal/a', commit: 'c1' }
  const is = (
    author: string,
    message: string,
    commit = 'c1',
    found: typeof effect | null = effect,
  ) =>
    writtenByOwner('internal/a', { author, message, commit }, (id) =>
      id === 'sg-0123456789ab' ? found : null,
    )
  // 账本里没有这次批准、批的是另一次提交或另一个文件。
  expect([
    is(user, approve, 'c1', null),
    is(user, approve, 'c2'),
    is(user, approve, 'c1', { ...effect, path: 'internal/b' }),
  ]).toEqual([false, false, false])
  expect([is(user, approve), is(user, 'write(user): internal/a')]).toEqual([true, true])
  for (const [author, message] of [
    ['某人', 'write(user): internal/a'],
    ['Raindown (auto)', approve],
    [user, 'write(user): internal/b'],
    [user, approve.replace('Approval', 'Auto')],
    [user, approve.replace('Approval', 'Revert')],
    [user, `${approve}\n后面还有`],
    [user, 'owner-change(user): internal/a'],
  ] as const)
    expect([message, is(author, message)]).toEqual([message, false])
})

describe('从知识库读事实', () => {
  const homes: string[] = []
  afterAll(() => {
    for (const h of homes) rmSync(h, { recursive: true, force: true })
  })
  const narrow: KbReader = {
    kind: 'role',
    principal: { id: 'curator', workspaces: ['ws/demo'], reads_external: false, can: [] },
  }

  async function setup() {
    const home = tempHome('kb-lane-')
    homes.push(home)
    const brain = join(home, 'brain')
    const commit = async (message: string, author = 'Raindown (user)') => {
      for (const args of [
        ['add', '-A'],
        ['commit', '-qm', message],
      ]) {
        const r = await git(brain, [
          '-c',
          `user.name=${author}`,
          '-c',
          'user.email=t@example.test',
          ...args,
        ])
        if (r.code !== 0) throw new Error(args[0])
      }
    }
    writeKbFile(
      home,
      'internal/base.md',
      internalHeaderOf('note', { workspace: 'ws/demo', title: '底稿' }),
    )
    await git(brain, ['init', '-q'])
    await commit('write(user): internal/base')
    const judge = async (after: string, reader: KbReader = narrow) => {
      const head = (await git(brain, ['rev-parse', 'HEAD'])).stdout.trim()
      const read = await readLaneKnowledge(home, { id: 'internal/paging', after, commit: head })
      if (!read.ok) throw new Error(read.error.code)
      const facts = laneKnowledgeFor(read.data, reader, 'ws/demo', () => null)
      return judgeLane({ ...created(), after, ...facts })
    }
    return { home, commit, judge }
  }
  const citing = doc({ ...NOTE, sources: ['internal/base'] })

  test('批过又被自动补充、手工提交的不再可靠；本人再写过又算；查的是这个文件最近一次', async () => {
    const { home, commit, judge } = await setup()
    expect(await judge(citing)).toEqual({ auto: true })
    const rewrite = (body: string) =>
      writeKbFile(
        home,
        'internal/base.md',
        internalHeaderOf('note', { workspace: 'ws/demo', title: '底稿' }),
        body,
      )
    rewrite('自动补的\n')
    await commit('auto(hub): sg-0123456789ab internal/base', 'Raindown (hub)')
    const stale = { auto: false, reasons: ['no_reliable_source'] }
    expect(await judge(citing)).toEqual(stale as never)
    writeKbFile(home, 'internal/else.md', internalHeaderOf('note', { title: '别的' }))
    await commit('write(user): internal/else')
    expect(await judge(citing)).toEqual(stale as never)
    rewrite('本人又写了\n')
    await commit('write(user): internal/base')
    expect(await judge(citing)).toEqual({ auto: true })
  })

  test('看不到的项目与全局里增、改、删：返回逐字节相同；看得到的重名才拦', async () => {
    const { home, commit, judge } = await setup()
    const hiddenRef = doc({ ...NOTE, sources: ['internal/base', 'internal/secret'] })
    const both = async () => JSON.stringify([await judge(citing), await judge(hiddenRef)])
    const before = await both()
    const wide: KbReader = {
      kind: 'role',
      principal: {
        ...(narrow as { principal: object }).principal,
        workspaces: ['ws/demo', 'ws/global'],
      } as never,
    }
    for (const over of [
      { workspace: 'ws/other', title: NOTE.title },
      { title: NOTE.title, aliases: ['翻页'] },
    ]) {
      writeKbFile(home, 'internal/secret.md', internalHeaderOf('note', over))
      await commit('write(user): internal/secret')
      expect(await both()).toBe(before)
    }
    // 现在是全局的：能进全局的角色看得到，才算重名。
    expect(await judge(citing, wide)).toEqual({ auto: false, reasons: ['duplicate_name'] })
    rmSync(join(home, 'brain/internal/secret.md'))
    await commit('remove(user): internal/secret')
    expect(await both()).toBe(before)
    writeKbFile(
      home,
      'internal/same.md',
      internalHeaderOf('note', { workspace: 'ws/demo', title: NOTE.title }),
    )
    await commit('write(user): internal/same')
    expect(await judge(citing)).toEqual({ auto: false, reasons: ['duplicate_name'] })
    writeKbFile(
      home,
      'internal/same.md',
      internalHeaderOf('note', {
        workspace: 'ws/demo',
        title: NOTE.title,
        superseded_by: 'internal/base',
      }),
    )
    await commit('write(user): internal/same')
    expect(await judge(citing)).toEqual({ auto: true })
  })
})

test('原因代码都能入账：格式合规，同时出现的也放得下', () => {
  // 前三种各自单独给出，不和别的一起出现。
  expect(LANE_REASONS.slice(0, 3)).toEqual(['kind_not_allowed', 'new_resource', 'not_readable'])
  expect(kbLane.safeParse({ auto: false, reasons: LANE_REASONS.slice(3) }).success).toBe(true)
  expect(LANE_REASONS.every((r) => kbLane.safeParse({ auto: false, reasons: [r] }).success)).toBe(
    true,
  )
})
