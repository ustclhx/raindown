import { join } from 'node:path'
import {
  type PinnedDeliverable,
  type ProgressEntry,
  type ProgressView,
  stepDeliverable,
} from '@raindown/core'
import { internalHeaderOf, skillHeaderOf } from '../../core/test/helpers.ts'
import { createSourceService } from '../src/data/sources.ts'
import { sourceNamesOf } from '../src/outcomes/present.ts'
import { createOutcomePreview } from '../src/outcomes/preview.ts'
import { workspaceCreator } from '../src/workspaces/index.ts'
import { flowTask } from './basis-fixtures.ts'
import { BOT, BOT_PAGES, demoBots } from './bot-pages.ts'
import {
  CONNECT_BARE_PAGES,
  CONNECT_DONE_PAGES,
  CONNECT_PAGES,
  CONNECT_ROLES,
  demoConnect,
} from './connect-pages.ts'
import { QUESTION_OPTIONS } from './delivery-fixtures.ts'
import { demoFlows, FLOW_PAGES } from './flow-pages.ts'
import type { FlowStates } from './flow-states.ts'
import { ev, judged, rights } from './kb-auto-fixtures.ts'
import {
  CURATOR,
  doc,
  FR,
  fingerprintKb,
  KB_ROLES,
  NORM,
  normDoc,
  proposedKb,
  put,
  research,
} from './kb-diff-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { at, dec, failRate, MIN, outcomeEnv, WS } from './outcomes-fixtures.ts'
import {
  demoEvery,
  demoTeam,
  lateFlows,
  TEAM_KB_PAGES,
  TEAM_PROJECT_PAGES,
  TEAM_ROLE_PAGES,
  TEAM_ROLES,
  TEAM_TASK_PAGES,
  teamState,
  withTeam,
  writeTeam,
} from './playbook-pages.ts'
import { startTrial, type UiEnv, uiEnv } from './ui-fixtures.ts'
import { demoChats, REAL_CHAT_PAGES, REAL_ENTRY_PAGES } from './ui-pages-chat.ts'
import { INBOX_PAGES, INBOX_ROLES, LOGIN_PAGES, SCOUT } from './ui-pages-inbox.ts'

/**
 * 网页的全部页面，每页配一份能打开它的演示内容（redesign-web-ui D8 的检查 5、6 共用）。
 * 提交表单后直接出的整页也算：没填对时重新显示的表单，和只显示一次的密钥。
 * 内容都是编的，数据在临时目录里。新加一条 `/ui/…` 路由时在 `PAGES` 补一行，
 * 不出整页的写进 `NOT_PAGES`；漏了由 `ui-pages.test.ts` 报出来。
 */

/** 导航里的六项，名称和页面上一样。 */
export type Section = '看板' | '项目' | '知识' | '日报' | 'bot 和角色'

export interface UiPage {
  /** 走查时用它指定只走哪几页，也是截图的文件名。 */
  name: string
  /** 归哪条路由，写法同代码里挂载的地址。表单交上去才有的页面写 `POST …`；没有路由的地址为 null。 */
  route: string | null
  /** 导航标出哪一项；登录页没有导航，为 null。 */
  section: Section | null
  /** 交表单才有的页面截图时停在哪一块，例如 `#preview`。 */
  anchor?: string
  /** 打开它，返回页面的 HTML；`url` 是能在浏览器里直接打开的地址，交表单才有的为 null。 */
  open: (w: PageWorld) => Promise<{ status: number; html: string; url: string | null }>
}

/** 登记在案、但不出整页的地址：只回文件、只回数据、只跳转。 */
export const NOT_PAGES = [
  'GET /ui/static/app.css',
  'GET /ui/static/app.js',
  'GET /ui/static/icon.svg',
  // 跳到看板。
  'GET /ui',
  'GET /ui/',
  // 全部提醒局部刷新用的片段。
  'GET /ui/items',
  // 等回话时只取会变的那几块。
  'GET /ui/chats/:id/live',
  // 退出：只跳转。
  'POST /ui/logout',
]

export type PageWorld = Awaited<ReturnType<typeof pageWorld>>

const KB_GUIDE = 'internal/release-guide'
const KB_DEEP = 'internal/deep-notes'
const KB_SKILL = 'skills/weekly-report'
const KB_BOOK = 'skills/monthly-report'
const KB_NORM_BROKEN = 'norms/short-paragraphs'
const KB_BOOK_BROKEN = 'skills/tidy-feedback'
const KB_DATASET = 'internal/orders-db'
const KB_OLD = 'internal/renew-domain-old'
const KB_NEW = 'internal/renew-domain'
const KB_AUTO_NOTE = 'internal/list-paging'
const LONG_GOAL =
  '把上周收到的反馈整理成一页：哪些已经回复、哪些要改产品、哪些还不清楚，附上原文出处 https://example.test/feedback/2026/12/weekly-summary?view=all&sort=newest'

/** bot 自己平台上的事：等你的、在做的、没开始的各一件；另有一个 bot 没读到。 */
const onPlatform = (id: string, o: Partial<ProgressEntry>): ProgressEntry => ({
  id,
  title: '',
  state: 'doing',
  updated_at: new Date(at(22, 9)).toISOString(),
  waiting_for: null,
  question: null,
  note: null,
  place: '日常频道',
  number: '#12',
  links: [],
  platform: '示例平台',
  bots: [{ id: BOT, name: '示例机器人' }],
  closed_at: null,
  task_id: null,
  ...o,
})
const PROGRESS: ProgressView = {
  bots: [
    {
      id: 'other-bot',
      name: '另一个机器人',
      platform: '示例平台',
      last_success_at: new Date(at(22, 6)).toISOString(),
      problem: { reason: 'command_failed', command: 'open' },
      failing_since: new Date(at(22, 7)).toISOString(),
    },
  ],
  registrations_unreadable: false,
  items: [
    onPlatform('pg-ask', {
      state: 'needs_owner',
      title: '月报封面用哪一版',
      question: '第一版简洁，第二版带数据，用哪一版？',
      links: ['https://example.test/covers'],
    }),
    onPlatform('pg-run', { title: '给新用户写欢迎邮件', note: '写到第二封' }),
    onPlatform('pg-next', { state: 'todo', title: '整理常见问题' }),
  ],
  not_shown: { needs_owner: 0, open: 0, closed: 0 },
}

/** 一页做法：交三项、必读一页；写坏的那页把类型写错了。 */
const BOOK = `先列这个月做成了什么，再写哪里没做到、下个月先做什么。

\`\`\`yaml raindown-run
kind: monthly-report
gives:
  - { name: report, label: 月报正文, type: doc, required: true }
  - { name: mood, label: 这个月整体如何, type: choice, options: [顺利, 一般, 有风险], required: true }
  - { name: links, label: 相关链接, type: evidence }
reads: [${KB_GUIDE}]
\`\`\`
`
const BOOK_HEADER = skillHeaderOf('monthly-report', {
  description: '写一份月报',
  metadata: { workspace: WS },
})
const BOOK_BROKEN = `把反馈一条条归好类。

\`\`\`yaml raindown-run
kind: tidy-feedback
gives:
  - { name: list, label: 归好类的反馈, type: table, required: true }
\`\`\`
`
const ORDERS = `## 里面有什么

orders（订单）、refunds（退款）。

## 字段

orders.paid_at 是付款时间，北京时间。

## 口径

收入按付款那天算，退款单独列。测试订单的金额是 0，要去掉。

## 谁能写

只有下单系统会写，角色只读。

## 常用查询

12 月 1 日的收入：按 paid_at 的日期求和，正确结果是 3200 元。
`

/** 列表和引用一层套一层、标题写在引用里。 */
const DEEP = `> ##### 引用里的标题
> 引用的话

${Array.from({ length: 24 }, (_, i) => `${'  '.repeat(i)}- 第 ${i + 1} 层`).join('\n')}

${'> - '.repeat(12)}引用和列表混着套，最里面这句话稍微长一点，要能折行

- [ ] 要做的
  - [ ] 分成几步
    - [ ] 再分
      - [ ] 还要再分
        - [ ] 继续分下去，这一步的说明写得长一点
`

/** 一篇什么写法都有的正文：各级标题、列表、代码、引用、表格、链接和很长的一行。 */
const GUIDE = `# 上线前要看的

上线前按这一页走一遍。**没走完不要上线**，拿不准就问，规矩见 [[${NORM}]]。

## 先核对

1. 版本号和更新说明写好了
2. 演示环境里走过一遍
   - 手机
   - 桌面，深浅两种颜色
3. 数据备份在 \`backups/\` 里

- [x] 通知要用到的人
- [ ] 约好出问题时谁来撤回

### 怎么发布

\`\`\`sh
make release VERSION=1.4.0 TARGET=production REGION=example-region-1 NOTES=docs/releases/1.4.0.md
\`\`\`

> 发布以后十分钟内看一眼首页和登录。
> 不对就先撤回，再查原因。

## 出问题找谁

| 哪里出问题 | 先看什么 | 多久没好就撤回 |
| --- | --- | ---: |
| 首页打不开 | 站点监测 | 5 分钟 |
| 登录失败 | 登录服务的日志和最近一次改动 | 10 分钟 |
| 数据不更新 | 数据源页 | 60 分钟 |

---

更多说明见 https://example.test/docs/release/checklist?version=1.4.0&section=before-you-start-the-release-process
`

/**
 * 知识修改自动生效：判到一半、判满能开启的首页各留一份；开启后写进去几条，有的退回了——恢复好的、后来又改过没恢复的、
 * 停在半路没恢复完的各一条；另有一条本人批准的。
 */
async function autoApplied(o: Awaited<ReturnType<typeof outcomeEnv>>, u: UiEnv) {
  rights(o.store, 1, 11)
  judged(o.store, 12, 'wrong')
  const trial = await u.get('/ui/knowledge')
  rights(o.store, 13, 38)
  const ready = await u.get('/ui/knowledge')
  const on = await u.post('/ui/knowledge/auto-apply', { state: 'on' })
  if (on.status !== 303) throw new Error('演示环境没有开启自动生效')

  /** 一张本人签收过的任务，给一条修改作出处。 */
  const accepted = async (goal: string) => {
    const t = await o.verifying({ goal })
    await u.post(`/ui/tasks/${t.task.id}/accept`, { _submission: t.submissionId, _note: '' })
    return [`task:${t.task.id}`]
  }
  const sources = await accepted('核对列表翻页的结果')
  const later = await accepted('核对列表的排序')
  const propose = async (kb_diff: object, why: string) => {
    const r = await o.roleCall(CURATOR, 'POST', '/v1/suggestions', {
      kind: 'kb_diff',
      kb_diff,
      why,
    })
    if (r.body.data?.suggestion?.state !== 'approved') throw new Error(`没有自动生效：${r.text}`)
    return r.body.data.suggestion.id as string
  }
  const note = (title: string, summary: string, text: string) =>
    doc(internalHeaderOf('note', { title, summary, workspace: WS, sources }), `${text}\n`)
  const created = await propose(
    {
      path: KB_AUTO_NOTE,
      after: note(
        '列表翻页会漏最后一条',
        '一页多取一条，就知道后面还有没有。',
        '一页多取一条再判断。',
      ),
    },
    '核对时发现翻页漏了一条，写下来以后不再踩。',
  )
  const applied = await propose(
    {
      path: KB_AUTO_NOTE,
      append: { text: '按时间排的列表，时间相同的再按编号排。', sources: later },
    },
    '同一批核对里又发现时间相同会乱序。',
  )
  const renew = await propose(
    { path: KB_NEW, append: { text: '续好以后在状态页看一眼到期的日子。', sources } },
    '续好以后怎么确认，原来没有写。',
  )
  const half = await propose(
    {
      path: 'internal/empty-list',
      after: note('空列表要写明原因', '分清没有和没读到。', '分清没有和没读到。'),
    },
    '空列表看不出是没有还是没读到。',
  )
  const undo = async (id: string, fields: Record<string, string>) => {
    const r = await u.post(`/ui/suggestions/${id}/revert`, fields)
    if (r.status !== 303) throw new Error(`演示环境没有退回：${r.html}`)
  }
  await undo(renew, { verdict: 'not_needed', _note: '这句在状态页的说明里已经有了。' })
  await undo(created, { verdict: 'wrong', _note: '' })
  o.must(
    o.store.append(ev('suggestion.reverted', { id: half, kind: 'not_needed' }), { actor: 'user' }),
  )

  const approved = await proposedKb(
    o,
    CURATOR,
    'norms/plain-titles',
    normDoc(1, '标题写清楚是什么事，不写内部代号。\n', { title: '标题要让人看懂' }),
  )
  await u.post(`/ui/suggestions/${approved}/approve`, {
    fingerprint: await fingerprintKb(o, approved),
  })
  // 只有这个项目适用、也只有这一条待批的：驳回以后就都批完了。
  const lastKb = await proposedKb(
    o,
    CURATOR,
    'norms/weekly-on-monday',
    normDoc(1, '周报在周一上午交。\n', { title: '周报周一交', workspace: WS }),
  )
  await u.post(`/ui/suggestions/${lastKb}/reject`, { _note: '改成周五了。' })
  return {
    trial,
    ready,
    ids: {
      applied,
      restored: renew,
      notRestored: created,
      unfinished: half,
      approvedKb: approved,
      lastKb,
    },
  }
}

/** 起一套有内容的演示环境。`port` 是打算监听的端口：网页只认这个端口来的请求。 */
/** `states`：先走好的工作流各种状态；不给就现走。 */
export async function pageWorld(port?: number, states?: FlowStates) {
  const clock = stepClock(at(20, 9))
  const late = lateFlows()
  const o = await outcomeEnv({
    reactor: true,
    service: { runs: late.runs },
    roles: true,
    clock,
    suggestionDeps: { now: () => new Date(clock.peek()) },
    extraRoles: { ...KB_ROLES, ...INBOX_ROLES, ...CONNECT_ROLES, ...TEAM_ROLES },
  })
  const bots = demoBots()
  // 申请和地址的有效时间从演示环境最后停在的那一刻算起。
  const connect = demoConnect(at(22, 10))
  const { flows, facts, runs, reviewStep, drop } = await demoFlows(o.home, at(22, 10), states)
  writeTeam(o.home)
  const u: UiEnv = await uiEnv({
    base: o,
    vault: new Map([['bots/demo-url', 'https://hooks.example.test/wake']]),
    ...(port === undefined ? {} : { port }),
    ui: (e) => ({
      now: () => o.now(),
      bots: bots.service,
      connect: connect.service,
      flows: {
        flows: withTeam(flows, late.open({ home: e.home, store: e.store, now: () => o.now() })),
        facts,
        everyState: teamState,
      },
      progress: {
        view: async ({ task } = {}) => (task === undefined ? PROGRESS : { ...PROGRESS, items: [] }),
      },
      sources: {
        sources: createSourceService({
          home: e.home,
          tokens: e.tokens as NonNullable<typeof e.tokens>,
          store: () => o.obs,
          readsExternal: () => false,
          now: () => o.now(),
        }),
        createProject: workspaceCreator({
          home: e.home,
          tokens: e.tokens as NonNullable<typeof e.tokens>,
          onWritten: () => {},
        }),
        store: () => o.obs,
        prepareWrite: async () => () => {
          throw new Error('演示环境不上传')
        },
        keyFile: () => join(e.home, 'demo-key'),
        reports: o.reports,
      },
      knowledge: { reportTime: () => '08:30' },
      outcomes: {
        preview: createOutcomePreview({ home: e.home, ledger: e.store }),
        reportTime: () => '08:30',
        names: () => sourceNamesOf(e.home),
      },
    }),
  })
  o.must(await u.setEntry('demo-bot'))
  /** 一份日报都没有时的日报页，要在算出第一份之前取。 */
  const noReport = await u.get('/ui/reports')

  // 知识：一条规范、一条待批的修改、一条外部调研。
  put(o, `${NORM}.md`, normDoc(1, '结果单写明怎么核实。\n'))
  put(
    o,
    `${KB_GUIDE}.md`,
    doc(
      internalHeaderOf('project', {
        title: '上线前要看的',
        summary: '每次上线前后要核对什么、出问题先看哪里、多久没好就撤回。',
        workspace: WS,
        sources: ['用户确认（2026-12-01）', 'https://example.test/docs/release/checklist'],
        verified_on: '2026-12-01',
      }),
      GUIDE,
    ),
  )
  put(
    o,
    `${KB_DEEP}.md`,
    doc(internalHeaderOf('note', { title: '一层套一层的笔记', summary: '看深层内容' }), DEEP),
  )
  // 一条写了常见问法、取代了旧的那条；一条没核实过的资源；一条指向已经不在的。
  put(
    o,
    `${KB_NEW}.md`,
    doc(
      internalHeaderOf('note', {
        title: '域名到期前怎么续费',
        summary: '提前三十天续费，走公司账号。',
        workspace: WS,
        aliases: ['域名快到期了要怎么续费', '续域名', 'domain renewal'],
      }),
      '到期前三十天续，一次续两年。\n',
    ),
  )
  put(
    o,
    `${KB_OLD}.md`,
    doc(
      internalHeaderOf('note', {
        title: '域名续费（旧办法）',
        summary: '到期前一周找人代付。',
        workspace: WS,
        superseded_by: KB_NEW,
      }),
      '到期前一周，找人代付。\n',
    ),
  )
  put(
    o,
    'internal/status-page.md',
    doc(
      internalHeaderOf('resource', {
        title: '状态页的域名',
        summary: '给用户看服务是否正常的页面。',
        workspace: WS,
        resource_kind: 'domain',
        verified_on: null,
      }),
      '域名在 status.example.test。\n',
    ),
  )
  put(
    o,
    'internal/renew-lost.md',
    doc(
      internalHeaderOf('note', {
        title: '证书更换的旧步骤',
        summary: '新的步骤已经删掉了。',
        workspace: WS,
        superseded_by: 'internal/renew-certificate',
      }),
    ),
  )
  // 一条格式不对的：列表和搜索上面写明没算进来。
  put(o, 'internal/half-written.md', '还没写好\n')
  // 项目写坏的：修改页要重选。
  put(
    o,
    'internal/opening-hours.md',
    doc(internalHeaderOf('note', { title: '客服时间', summary: '几点有人回', workspace: '  ' })),
  )
  put(
    o,
    `${KB_SKILL}/SKILL.md`,
    doc(
      skillHeaderOf('weekly-report', { metadata: { version: '3' } }),
      '先看[模板](templates/page.md)，再汇总。\n',
    ),
  )
  put(o, `${KB_SKILL}/templates/page.md`, '# 周报\n\n- 做完了什么\n- 卡在哪里\n')
  put(o, `${KB_SKILL}/scripts/sum.sh`, '#!/bin/sh\ncat reports/*.txt | sort | uniq -c\n')
  put(o, `${KB_BOOK}/SKILL.md`, doc(BOOK_HEADER, BOOK))
  put(
    o,
    `${KB_BOOK_BROKEN}/SKILL.md`,
    doc(skillHeaderOf('tidy-feedback', { description: '整理一批反馈' }), BOOK_BROKEN),
  )
  put(
    o,
    `${KB_DATASET}.md`,
    doc(
      internalHeaderOf('resource', {
        title: '订单库',
        summary: '每一笔订单和退款。',
        workspace: WS,
        resource_kind: 'dataset',
        updates: '每小时',
        read_with: '用只读账号查，账号找负责数据的人要',
      }),
      ORDERS,
    ),
  )
  for (const [id, title, check] of [
    ['numbers-have-source', '数字写明出处', { reviewer: 'bot2' }],
    ['say-how-it-went', '写明整体如何', { checker: 'required_fields', fields: ['mood'] }],
    ['no-names', '不写用户的名字', 'remind'],
  ] as const)
    put(
      o,
      `norms/${id}.md`,
      normDoc(1, `${title}。\n`, { title, deliverables: ['monthly-report'], check }),
    )
  await o.commit()
  const kbSuggestion = await proposedKb(
    o,
    CURATOR,
    NORM,
    normDoc(2, '结果单写明怎么核实，附上截图。\n'),
  )
  const kbExternal = await proposedKb(
    o,
    FR,
    'norms/reply-in-two-days',
    normDoc(1, '收到反馈，两个工作日内回复。\n', { title: '两天内回复反馈' }),
  )
  const researchId = await research(o, 'a1b2c3d4e5f6')

  // 数据源、决策成效和两天的日报。
  o.pushSource('site', 10)
  await o.decision('internal/decisions/cache', {
    title: '首页加缓存',
    judge_on: dec(22),
    measure: failRate({ min_samples: 10 }),
  })
  await o.fire(20)
  o.push('site', at(21, 0), at(22, 0), 10 * MIN, (i) => i % 25 === 0)
  clock.advance(at(21, 10) - clock.peek())
  const evolving = await autoApplied(o, u)
  await o.fire(22)
  o.setNow(at(22, 10))
  const outcome = o.store.outcomesByWorkspace(WS, {})[0]?.record

  // 任务：待领、等签收、退回过的、问了问题的、在做的、完成的。
  const todo = await o.create({ goal: '写一页新功能的说明' })
  const review = await o.verifying(
    { goal: LONG_GOAL },
    {
      fields: {
        output: '见共享文档第三节',
        evidence: ['https://example.test/a', 'https://example.test/b', 'path:docs/report.md'],
      },
    },
  )
  const done = await o.verifying({ goal: '核对十二月的账单' })
  await u.post(`/ui/tasks/${done.task.id}/accept`, { _submission: done.submissionId, _note: '' })
  const returned = await o.verifying({ goal: '改登录页的错误提示' })
  await u.post(`/ui/tasks/${returned.task.id}/return`, {
    _submission: returned.submissionId,
    _note: '手机上换行太早，再调一下。',
  })
  // 角色在问的、检查过就自动完成的。
  const asked = await o.create({ goal: '给新功能的说明定一个标题', assignee: 'bot' })
  const asking = await o.roleCall(2, 'POST', `/v1/tasks/${asked.id}/claim`, {})
  await o.roleCall(2, 'POST', `/v1/tasks/${asked.id}/report`, {
    claim_id: asking.body.data.claim.claim_id,
    status: 'question',
    summary: '两个标题都能用，短的好记，长的说得清楚。',
    question: '标题用哪个？',
    options: QUESTION_OPTIONS,
    recommended: 'A',
  })
  const auto = await o.create({
    goal: '每周汇总一次反馈',
    assignee: 'bot',
    owner_sign_off: false,
  })
  const doing = await o.roleCall(2, 'POST', `/v1/tasks/${auto.id}/claim`, {})
  await o.roleCall(2, 'POST', `/v1/tasks/${auto.id}/report`, {
    claim_id: doing.body.data.claim.claim_id,
    status: 'ready',
    summary: '本周收到 12 条反馈，都已经归好类。',
    fields: { output: '见共享文档第四节' },
    knowledge: {
      used: [KB_GUIDE],
      problems: [
        { kind: 'outdated', id: KB_GUIDE, note: '第二步的按钮改了名字，现在叫"发布"。' },
        { kind: 'missing', note: '没有写反馈按什么分类。' },
      ],
    },
  })
  // 工作流里的三步：等它来领的、没做成的、做完的。处理都在运行页，任务页不给按钮。
  if (auto.deliverable === null) throw new Error('演示环境没有约定')
  const step = (n: number, goal: string, deliverable = auto.deliverable as PinnedDeliverable) =>
    flowTask(o.store, `t-flow-${n}`, {
      workspace: WS,
      deliverable,
      role: 'bot2',
      goal,
      basis: { run_id: `r-${String(n).padStart(16, '0')}`, step: n === 3 ? 'review' : 'draft' },
    })
  const flowTodo = step(1, '起草一版上线公告')
  const flowFailed = step(2, '核对公告里的数字')
  const flowDone = step(3, reviewStep.goal, stepDeliverable(reviewStep))
  for (const [id, body] of [
    [flowFailed, { status: 'failed', summary: '数字对不上', reason: '缺上个月的报表' }],
    [
      flowDone,
      {
        status: 'ready',
        summary: '有一处必须改',
        fields: { verdict: 'fix', must: '第二段的费用没有写依据' },
      },
    ],
  ] as const) {
    const r = await o.roleCall(3, 'POST', `/v1/tasks/${id}/claim`, {})
    await o.roleCall(3, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: r.body.data.claim.claim_id,
      idempotency_key: 'k-1',
      ...body,
    })
  }
  // 按一页做法开的两张：一张读了一半，一张交了等签收，这之后做法又改过一版。
  const byBook = async (goal: string, body: object = {}) => {
    const r = await o.call('POST', '/v1/delivery-tasks', {
      goal,
      workspace: WS,
      playbook: 'monthly-report',
      assignee: 'bot',
      ...body,
    })
    if (r.status !== 201) throw new Error(`按做法建任务：${JSON.stringify(r.body)}`)
    const id = r.body.data.task.id as string
    const got = await o.roleCall(2, 'POST', `/v1/tasks/${id}/claim`, {})
    return { id, claim_id: got.body.data.claim.claim_id as string }
  }
  const readPage = async (task: string, id: string) => {
    const r = await o.roleCall(2, 'POST', '/v1/kb/get', { id, task })
    if (r.status !== 200) throw new Error(`读 ${id}：${r.text}`)
  }
  const reading = await byBook('写十二月的月报')
  await readPage(reading.id, KB_BOOK)
  const written = await byBook('写十一月的月报', { owner_sign_off: true })
  let keys = 0
  const report = async (cred: number, id: string, claim_id: string, body: object) => {
    const r = await o.roleCall(cred, 'POST', `/v1/tasks/${id}/report`, {
      claim_id,
      idempotency_key: `k-book-${++keys}`,
      ...body,
    })
    if (r.status >= 300) throw new Error(`交结果：${r.text}`)
  }
  const hand = async (t: { id: string; claim_id: string }, text = '做成了三件事，一件没做到。') => {
    for (const id of [KB_BOOK, KB_GUIDE]) await readPage(t.id, id)
    await report(2, t.id, t.claim_id, {
      status: 'ready',
      summary: '这个月的月报写好了。',
      fields: { report: text, mood: '一般' },
    })
  }
  /** 复核角色领走它那张、交结论；返回复核任务的编号。 */
  const judge = async (
    cred: number,
    role: string,
    task: string,
    result: string,
    reason: string,
  ) => {
    const review = o.store.openNormReviews(task).find((r) => r.role === role)?.id
    if (review === undefined) throw new Error(`没有给 ${role} 的复核`)
    const got = await o.roleCall(cred, 'POST', `/v1/tasks/${review}/claim`, {})
    if (got.status !== 200) throw new Error(`领复核：${got.text}`)
    await report(cred, review, got.body.data.claim.claim_id, {
      status: 'ready',
      summary: '核过了。',
      fields: { n1_result: result, n1_reason: reason },
    })
    return review
  }
  await hand(written)
  const reviewing = o.store.openNormReviews(written.id)[0]?.id
  if (reviewing === undefined) throw new Error('演示环境没有开出规范复核')
  // 规范复核的几种结果：做到了自动完成、退了两次还没做到、没核成、刚退回。
  const metNorms = await byBook('写十月的月报')
  await hand(metNorms)
  const reviewed = await judge(3, 'bot2', metNorms.id, '做到了', '每个数字后面都写了出处。')
  const unmetNorms = await byBook('写九月的月报')
  await hand(unmetNorms)
  for (const again of ['第二段补了出处。', '第三段也补了出处。']) {
    await judge(3, 'bot2', unmetNorms.id, '没做到', '收入那一段的数字没写出处。')
    await hand(unmetNorms, again)
  }
  await judge(3, 'bot2', unmetNorms.id, '没做到', '退款那个数字还是没写出处。')
  const unknownNorms = await byBook('写八月的月报')
  await hand(unknownNorms)
  await judge(3, 'bot2', unknownNorms.id, '核不了', '链接要登录，看不到原始数据。')
  // 另一条由能读外部内容的角色核：它写的理由要折起来。
  put(
    o,
    'norms/links-open.md',
    normDoc(1, '链接都能打开，说的和正文一致。\n', {
      title: '链接能打开',
      deliverables: ['monthly-report'],
      check: { reviewer: 'scout' },
    }),
  )
  await o.commit()
  const returnedNorms = await byBook('写七月的月报')
  await hand(returnedNorms)
  await judge(3, 'bot2', returnedNorms.id, '没做到', '收入那一段的数字没写出处。')
  await judge(SCOUT, 'scout', returnedNorms.id, '没做到', '第二个链接的页面写的是另一个月。')
  put(
    o,
    `${KB_BOOK}/SKILL.md`,
    doc(BOOK_HEADER, BOOK.replace('下个月先做什么', '下个月先做哪三件')),
  )
  // 过一阵才要守的规范：一条写得对，一条写坏了（没到日子，不挡别的任务）。
  put(
    o,
    'norms/attach-chart.md',
    normDoc(1, '有数字的地方配一张图。\n', {
      title: '数字配图',
      deliverables: ['monthly-report'],
      check: 'remind',
      effective_on: '2027-03-01',
    }),
  )
  put(
    o,
    `${KB_NORM_BROKEN}.md`,
    normDoc(1, '每一段不超过五行。\n', {
      title: '段落要短',
      check: 'strict',
      workspace: 'product-app',
      effective_on: '2027-03-01',
    }),
  )
  await o.commit()
  const proposed = await o.roleCall(7, 'POST', '/v1/suggestions', {
    workspace: WS,
    kind: 'task',
    task: { goal: '把健康检查的超时从 2 秒调到 5 秒', assignee: 'bot' },
    why: '最近一周连续失败都是超时',
    touches: ['config'],
  })
  if (proposed.status !== 201) throw new Error(`提建议：${proposed.text}`)
  // 角色手里有任务：一张在做，一张指给它还没领。
  const held = await o.create({ goal: LONG_GOAL, assignee: 'bot' })
  await o.roleCall(2, 'POST', `/v1/tasks/${held.id}/claim`, {})
  await o.create({ goal: '整理一周的反馈', assignee: 'bot' })
  const trial = await startTrial(u, 'bot')
  if (trial.status !== 303 || !trial.location) throw new Error('演示环境没有开出试单')
  await connect.ready(u)
  const chats = await demoChats(u, o.roleCall)
  const team = await demoTeam({ ...o, u })
  await demoEvery(o.store, late.runtime())
  await o.reactor?.idle()

  return {
    o,
    u,
    connect,
    noReport,
    homeTrial: evolving.trial,
    homeReady: evolving.ready,
    ids: {
      ...evolving.ids,
      todo: todo.id,
      review: review.task.id,
      done: done.task.id,
      returned: returned.task.id,
      doing: held.id,
      asked: asked.id,
      auto: auto.id,
      flowTodo,
      flowFailed,
      flowDone,
      reading: reading.id,
      written: written.id,
      reviewing,
      reviewed,
      metNorms: metNorms.id,
      unmetNorms: unmetNorms.id,
      unknownNorms: unknownNorms.id,
      returnedNorms: returnedNorms.id,
      suggestion: proposed.body.data.suggestion.id as string,
      kbSuggestion,
      kbExternal,
      ...team,
      researchId,
      outcome: outcome ?? '',
      trial: trial.location,
      chats,
    },
    runs,
    cleanup: async () => {
      await drop()
      await o.cleanup()
    },
  }
}

type Ids = PageWorld['ids']
const page =
  (path: string | ((ids: Ids) => string)): UiPage['open'] =>
  async (w) => {
    const url = typeof path === 'string' ? path : path(w.ids)
    const { status, html } = await w.u.get(url)
    return { status, html, url }
  }
const posted =
  (from: string, path: string, fields: (html: string, w: PageWorld) => Record<string, string>) =>
  async (w: PageWorld) => {
    const { status, html } = await w.u.post(path, fields((await w.u.get(from)).html, w))
    return { status, html, url: null }
  }
/** 没填对、已经做不了的提交：回来的是带说明的整页，不改动数据。先交 `fields`，缺省什么都不填。 */
const rejected =
  (path: string | ((ids: Ids) => string), fields: Record<string, string> = {}): UiPage['open'] =>
  async (w) => {
    const { status, html } = await w.u.post(typeof path === 'string' ? path : path(w.ids), fields, {
      handmade: true,
    })
    if (status < 400) throw new Error(`${path} 应当被拒，实际是 ${status}`)
    return { status, html, url: null }
  }

const pages = (
  section: Section | null,
  list: [name: string, route: string | null, open: UiPage['open'], anchor?: string][],
): UiPage[] =>
  list.map(([name, route, open, anchor]) => ({
    name,
    route,
    section,
    open,
    ...(anchor === undefined ? {} : { anchor }),
  }))

export const PAGES: UiPage[] = [
  ...pages('看板', [
    ['board', 'GET /ui/board', page('/ui/board')],
    ['board-list', 'GET /ui/board', page('/ui/board?layout=list')],
    ['board-columns', 'GET /ui/board', page('/ui/board?layout=columns')],
    ['board-projects', 'GET /ui/board', page('/ui/board?layout=projects')],
    ['board-item', 'GET /ui/board', page((i) => `/ui/board?layout=list&item=${i.review}`)],
    ['board-finished', 'GET /ui/board', page((i) => `/ui/board?layout=list&item=${i.done}`)],
    ['board-doing', 'GET /ui/board', page((i) => `/ui/board?layout=list&item=${i.doing}`)],
    [
      'board-suggestion',
      'GET /ui/board',
      page((i) => `/ui/board?layout=list&item=${i.suggestion}`),
    ],
    [
      'board-run',
      'GET /ui/board',
      (w) => page(`/ui/board?layout=list&item=${w.runs.two_pauses}`)(w),
    ],
    ['board-platform', 'GET /ui/board', page('/ui/board?layout=list&item=pg-ask')],
    ['board-gone', 'GET /ui/board', page('/ui/board?layout=list&item=nope')],
  ]),
  ...pages('看板', [
    ['task-new', 'GET /ui/tasks/new', page('/ui/tasks/new')],
    [
      'task-new-playbook',
      'GET /ui/tasks/new',
      page(`/ui/tasks/new?workspace=${encodeURIComponent(WS)}&playbook=monthly-report`),
    ],
    ['task-playbook', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.reading}`)],
    ['task-playbook-review', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.written}`)],
    ['task-norm-review', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.reviewing}`)],
    ['task-norm-review-done', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.reviewed}`)],
    ['task-norms-met', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.metNorms}`)],
    ['task-norms-unmet', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.unmetNorms}`)],
    ['task-norms-unknown', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.unknownNorms}`)],
    ['task-norms-returned', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.returnedNorms}`)],
    ['task-todo', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.todo}`)],
    ['task-review', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.review}`)],
    ['task-done', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.done}`)],
    ['task-returned', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.returned}`)],
    ['task-doing', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.doing}`)],
    ['task-new-rejected', 'POST /ui/tasks', rejected('/ui/tasks')],
    [
      'task-claim-rejected',
      'POST /ui/tasks/:id/claim',
      rejected((i) => `/ui/tasks/${i.done}/claim`),
    ],
    [
      'task-submit-rejected',
      'POST /ui/tasks/:id/submit',
      rejected((i) => `/ui/tasks/${i.returned}/submit`),
    ],
    [
      'task-reply-rejected',
      'POST /ui/tasks/:id/reply',
      rejected((i) => `/ui/tasks/${i.todo}/reply`),
    ],
    [
      'task-accept-rejected',
      'POST /ui/tasks/:id/accept',
      rejected((i) => `/ui/tasks/${i.review}/accept`),
    ],
    [
      'task-evidence-rejected',
      'POST /ui/tasks/:id/evidence',
      rejected((i) => `/ui/tasks/${i.todo}/evidence`),
    ],
    [
      'task-approval-rejected',
      'POST /ui/tasks/:id/approval',
      rejected((i) => `/ui/tasks/${i.todo}/approval`),
    ],
    [
      'task-notes-rejected',
      'POST /ui/tasks/:id/notes',
      rejected((i) => `/ui/tasks/${i.todo}/notes`),
    ],
    [
      'task-return-rejected',
      'POST /ui/tasks/:id/return',
      rejected((i) => `/ui/tasks/${i.review}/return`),
    ],
    [
      'task-cancel-rejected',
      'POST /ui/tasks/:id/cancel',
      rejected((i) => `/ui/tasks/${i.done}/cancel`),
    ],
    [
      'task-retry-rejected',
      'POST /ui/tasks/:id/retry',
      rejected((i) => `/ui/tasks/${i.todo}/retry`),
    ],
    [
      'task-handoff-rejected',
      'POST /ui/tasks/:id/handoff',
      rejected((i) => `/ui/tasks/${i.review}/handoff`),
    ],
    ...TEAM_TASK_PAGES,
    ['task-asked', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.asked}`)],
    ['task-auto', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.auto}`)],
    ['task-flow-todo', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.flowTodo}`)],
    ['task-flow-failed', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.flowFailed}`)],
    ['task-flow-done', 'GET /ui/tasks/:id', page((i) => `/ui/tasks/${i.flowDone}`)],
    [
      'task-new-filled-rejected',
      'POST /ui/tasks',
      posted('/ui/tasks/new', '/ui/tasks', (html, w) => ({
        _key: w.u.hidden(html, '_key'),
        workspace: WS,
        goal: '整理一份常见问题，发给新来的人看',
        deliverable: 'nope',
        assignee: 'nobody',
      })),
    ],
  ]),
  ...pages('项目', [
    ['projects', 'GET /ui/projects', page('/ui/projects')],
    ['project-new', 'GET /ui/projects/new', page('/ui/projects/new')],
    ['project', 'GET /ui/projects/:id', page('/ui/projects/product-app')],
    ...TEAM_PROJECT_PAGES,
    ['project-empty', 'GET /ui/projects/:id', page('/ui/projects/global')],
    ['project-missing', 'GET /ui/projects/:id', page('/ui/projects/nope')],
    [
      'source-new',
      'GET /ui/projects/:id/sources/new',
      page('/ui/projects/product-app/sources/new'),
    ],
    ['source', 'GET /ui/sources/:id', page('/ui/sources/site')],
    ['source-missing', 'GET /ui/sources/:id', page('/ui/sources/nope')],
    ['project-new-rejected', 'POST /ui/projects', rejected('/ui/projects')],
    [
      'source-new-rejected',
      'POST /ui/projects/:id/sources',
      rejected('/ui/projects/product-app/sources'),
    ],
    ['source-edit-rejected', 'POST /ui/sources/:id', rejected('/ui/sources/site')],
    ['source-probe-rejected', 'POST /ui/sources/:id/probe', rejected('/ui/sources/site/probe')],
    ['source-upload-rejected', 'POST /ui/sources/:id/upload', rejected('/ui/sources/site/upload')],
    [
      'source-revoke-rejected',
      'POST /ui/sources/:id/keys/:key/revoke',
      rejected('/ui/sources/nope/keys/k1/revoke'),
    ],
    ['source-remove-rejected', 'POST /ui/sources/:id/remove', rejected('/ui/sources/nope/remove')],
    [
      'source-key',
      'POST /ui/sources/:id/keys',
      posted('/ui/sources/site', '/ui/sources/site/keys', (html, w) => ({
        _once: w.u.hidden(html.slice(html.indexOf('data-form="issue-key"')), '_once'),
      })),
    ],
  ]),
  ...pages('项目', FLOW_PAGES),
  ...pages('项目', REAL_ENTRY_PAGES),
  ...pages('看板', REAL_CHAT_PAGES),
  ...pages('日报', [
    ['report', 'GET /ui/reports/:date', page(`/ui/reports/${dec(21)}`)],
    ['report-empty', 'GET /ui/reports/:date', page(`/ui/reports/${dec(10)}`)],
    ['report-missing', 'GET /ui/reports/:date', page('/ui/reports/nope')],
    [
      'report-none',
      'GET /ui/reports',
      async (w) => ({ status: w.noReport.status, html: w.noReport.html, url: null }),
    ],
  ]),
  ...pages('项目', [
    ['outcome', 'GET /ui/outcomes/:id', page((i) => `/ui/outcomes/${i.outcome}`)],
    ['outcome-missing', 'GET /ui/outcomes/:id', page('/ui/outcomes/nope')],
  ]),
  ...pages('bot 和角色', [
    ['roles', 'GET /ui/roles', page('/ui/roles')],
    ['role-new', 'GET /ui/roles/new/start', page('/ui/roles/new/start')],
    ['role', 'GET /ui/roles/:id', page('/ui/roles/bot')],
    ['role-connected', 'GET /ui/roles/:id', page('/ui/roles/demo-bot')],
    ['role-notify', 'GET /ui/roles/:id', page('/ui/roles/ee#wake')],
    ...TEAM_ROLE_PAGES,
    ['role-ended', 'GET /ui/roles/:id', page('/ui/roles/cc')],
    ...[1, 2, 3, 4, 5].map((n): [string, string, UiPage['open']] => [
      `role-step-${n}`,
      'GET /ui/roles/:id',
      page(`/ui/roles/helper?step=${n}`),
    ]),
    [
      'role-network',
      'GET /ui/roles/:id',
      page('/ui/roles/helper?step=3&connect=network&tool=generic'),
    ],
    [
      'role-wake-rejected',
      'POST /ui/roles/:id',
      posted('/ui/roles/helper', '/ui/roles/helper?step=4', () => ({
        wake_mode: 'url',
        wake_url: 'http://example.test/hook',
      })),
    ],
    [
      'role-notify-rejected',
      'POST /ui/roles/:id',
      posted('/ui/roles/ee', '/ui/roles/ee?step=4', () => ({
        wake_mode: 'url',
        wake_url: '',
        wake_header_name: 'X-New',
        wake_header_value: '',
      })),
    ],
    ['role-trial', 'GET /ui/roles/:id/trials/:run', page((i) => i.trial)],
    ['role-trial-step', 'GET /ui/roles/:id/trials/:run', page((i) => `${i.trial}?step=5`)],
    ['role-new-rejected', 'POST /ui/roles', rejected('/ui/roles')],
    ['role-edit-rejected', 'POST /ui/roles/:id', rejected('/ui/roles/bot')],
    [
      'role-wake-test-rejected',
      'POST /ui/roles/:id/wake-test',
      rejected('/ui/roles/bot/wake-test'),
    ],
    ['role-remove-rejected', 'POST /ui/roles/:id/remove', rejected('/ui/roles/nope/remove')],
    [
      'role-revoke-rejected',
      'POST /ui/roles/:id/credentials/:cid/revoke',
      rejected('/ui/roles/nope/credentials/c1/revoke'),
    ],
    ['role-trial-rejected', 'POST /ui/roles/:id/trials', rejected('/ui/roles/nope/trials')],
    [
      'role-credential',
      'POST /ui/roles/:id/credentials',
      posted('/ui/roles/helper', '/ui/roles/helper/credentials', (html, w) => ({
        _once: w.u.hidden(html, '_once'),
        note: '',
      })),
    ],
  ]),
  ...pages('bot 和角色', [
    ...BOT_PAGES,
    ['bot-sync-rejected', 'POST /ui/bots/:id/sync', rejected('/ui/bots/nope/sync')],
    [
      'bot-empty-rejected',
      'POST /ui/bots/:id/accept-empty',
      rejected('/ui/bots/nope/accept-empty'),
    ],
  ]),
  ...pages('bot 和角色', [...CONNECT_PAGES, ...CONNECT_DONE_PAGES]),
  ...pages('知识', [
    ['knowledge', 'GET /ui/knowledge', page('/ui/knowledge')],
    ['knowledge-auto', 'GET /ui/knowledge', page('/ui/knowledge#auto')],
    [
      'knowledge-auto-trial',
      'GET /ui/knowledge',
      async (w) => ({ status: w.homeTrial.status, html: w.homeTrial.html, url: null }),
    ],
    [
      'knowledge-auto-ready',
      'GET /ui/knowledge',
      async (w) => ({ status: w.homeReady.status, html: w.homeReady.html, url: null }),
    ],
    [
      'knowledge-auto-rejected',
      'POST /ui/knowledge/auto-apply',
      rejected('/ui/knowledge/auto-apply'),
    ],
    [
      'knowledge-auto-entry',
      'GET /ui/knowledge/entry/*',
      page(`/ui/knowledge/entry/${KB_AUTO_NOTE}`),
    ],
    ['knowledge-applied', 'GET /ui/suggestions/:id', page((i) => `/ui/suggestions/${i.applied}`)],
    [
      'knowledge-approved',
      'GET /ui/suggestions/:id',
      page((i) => `/ui/suggestions/${i.approvedKb}`),
    ],
    ['knowledge-restored', 'GET /ui/suggestions/:id', page((i) => `/ui/suggestions/${i.restored}`)],
    [
      'knowledge-not-restored',
      'GET /ui/suggestions/:id',
      page((i) => `/ui/suggestions/${i.notRestored}`),
    ],
    [
      'knowledge-unfinished',
      'GET /ui/suggestions/:id',
      page((i) => `/ui/suggestions/${i.unfinished}`),
    ],
    [
      'knowledge-revert-rejected',
      'POST /ui/suggestions/:id/revert',
      rejected((i) => `/ui/suggestions/${i.applied}/revert`),
    ],
    ['knowledge-search', 'GET /ui/knowledge', page('/ui/knowledge?q=上线')],
    ['knowledge-tier', 'GET /ui/knowledge/:tier', page('/ui/knowledge/norms')],
    ['knowledge-tier-skills', 'GET /ui/knowledge/:tier', page('/ui/knowledge/skills')],
    ['knowledge-playbook', 'GET /ui/knowledge/entry/*', page(`/ui/knowledge/entry/${KB_BOOK}`)],
    [
      'knowledge-playbook-broken',
      'GET /ui/knowledge/entry/*',
      page(`/ui/knowledge/entry/${KB_BOOK_BROKEN}`),
    ],
    [
      'knowledge-norm-broken',
      'GET /ui/knowledge/entry/*',
      page(`/ui/knowledge/entry/${KB_NORM_BROKEN}`),
    ],
    [
      'knowledge-norm-broken-edit',
      'GET /ui/knowledge/entry/*',
      page(`/ui/knowledge/entry/${KB_NORM_BROKEN}/edit#kb-workspace`),
    ],
    ...TEAM_KB_PAGES,
    ['knowledge-dataset', 'GET /ui/knowledge/entry/*', page(`/ui/knowledge/entry/${KB_DATASET}`)],
    [
      'knowledge-new-skill',
      'GET /ui/knowledge/new',
      page('/ui/knowledge/new?tier=skills&kind=plain'),
    ],
    [
      'knowledge-new-playbook',
      'GET /ui/knowledge/new',
      page('/ui/knowledge/new?tier=skills&kind=playbook'),
    ],
    [
      'knowledge-new-playbook-rejected',
      'POST /ui/knowledge/new',
      rejected('/ui/knowledge/new', {
        tier: 'skill',
        name: 'tidy-inbox',
        description: '整理收件箱',
        body: BOOK_BROKEN,
      }),
    ],
    [
      'knowledge-new-dataset',
      'GET /ui/knowledge/new',
      page('/ui/knowledge/new?tier=internal&type=resource&kind=dataset'),
    ],
    ['knowledge-tier-partial', 'GET /ui/knowledge/:tier', page('/ui/knowledge/internal')],
    [
      'knowledge-search-sentence',
      'GET /ui/knowledge',
      page('/ui/knowledge?q=域名快到期了要怎么续费'),
    ],
    ['knowledge-search-none', 'GET /ui/knowledge', page('/ui/knowledge?q=zzz')],
    ['knowledge-tier-research', 'GET /ui/knowledge/:tier', page('/ui/knowledge/research')],
    [
      'knowledge-tier-none',
      'GET /ui/knowledge/:tier',
      page('/ui/knowledge/internal?q=zzz&workspace=global'),
    ],
    ['knowledge-entry', 'GET /ui/knowledge/entry/*', page(`/ui/knowledge/entry/${NORM}`)],
    ['knowledge-deep', 'GET /ui/knowledge/entry/*', page(`/ui/knowledge/entry/${KB_DEEP}`)],
    ['knowledge-guide', 'GET /ui/knowledge/entry/*', page(`/ui/knowledge/entry/${KB_GUIDE}`)],
    [
      'knowledge-decision',
      'GET /ui/knowledge/entry/*',
      page('/ui/knowledge/entry/internal/decisions/cache'),
    ],
    ['knowledge-superseded', 'GET /ui/knowledge/entry/*', page(`/ui/knowledge/entry/${KB_OLD}`)],
    [
      'knowledge-superseded-lost',
      'GET /ui/knowledge/entry/*',
      page('/ui/knowledge/entry/internal/renew-lost'),
    ],
    [
      'knowledge-stale',
      'GET /ui/knowledge/entry/*',
      page('/ui/knowledge/entry/internal/status-page'),
    ],
    [
      'knowledge-edit-superseded',
      'GET /ui/knowledge/entry/*',
      page(`/ui/knowledge/entry/${KB_OLD}/edit`),
    ],
    [
      'knowledge-new-note',
      'GET /ui/knowledge/new',
      page('/ui/knowledge/new?tier=internal&type=note'),
    ],
    [
      'knowledge-edit-skill',
      'GET /ui/knowledge/entry/*',
      page(`/ui/knowledge/entry/${KB_SKILL}/edit`),
    ],
    ['knowledge-skill', 'GET /ui/knowledge/entry/*', page(`/ui/knowledge/entry/${KB_SKILL}`)],
    [
      'knowledge-skill-file',
      'GET /ui/knowledge/entry/*',
      page(`/ui/knowledge/entry/${KB_SKILL}/scripts/sum.sh`),
    ],
    [
      'knowledge-research',
      'GET /ui/knowledge/entry/*',
      page((i) => `/ui/knowledge/entry/${i.researchId}`),
    ],
    ['knowledge-edit', 'GET /ui/knowledge/entry/*', page(`/ui/knowledge/entry/${NORM}/edit`)],
    [
      'knowledge-edit-wrong-project',
      'GET /ui/knowledge/entry/*',
      page('/ui/knowledge/entry/internal/opening-hours/edit#kb-workspace'),
    ],
    [
      'knowledge-edit-check-role',
      'GET /ui/knowledge/entry/*',
      page('/ui/knowledge/entry/norms/numbers-have-source/edit#kb-check_role'),
    ],
    [
      'knowledge-edit-check-fields',
      'GET /ui/knowledge/entry/*',
      page('/ui/knowledge/entry/norms/say-how-it-went/edit#kb-check_fields-mood'),
    ],
    [
      'knowledge-edit-decision',
      'GET /ui/knowledge/entry/*',
      page('/ui/knowledge/entry/internal/decisions/cache/edit'),
    ],
    ['knowledge-new', 'GET /ui/knowledge/new', page('/ui/knowledge/new?tier=norm')],
    ['knowledge-new-type', 'GET /ui/knowledge/new', page('/ui/knowledge/new?tier=internal')],
    [
      'knowledge-new-project',
      'GET /ui/knowledge/new',
      page('/ui/knowledge/new?tier=internal&type=decision'),
    ],
    [
      'knowledge-new-decision-rejected',
      'POST /ui/knowledge/new',
      rejected('/ui/knowledge/new', {
        tier: 'internal',
        type: 'decision',
        name: '首页',
        title: '首页换新图',
        workspace: WS,
        m_metric: 'over_threshold',
      }),
    ],
    ['knowledge-patrol', 'GET /ui/knowledge/patrol', page('/ui/knowledge/patrol')],
    [
      'knowledge-new-rejected',
      'POST /ui/knowledge/new',
      rejected('/ui/knowledge/new', { tier: 'norm' }),
    ],
    [
      'knowledge-edit-rejected',
      'POST /ui/knowledge/entry/*',
      rejected(() => `/ui/knowledge/entry/${NORM}`),
    ],
    [
      'knowledge-review',
      'GET /ui/suggestions/:id',
      page((i) => `/ui/suggestions/${i.kbSuggestion}`),
    ],
    [
      'knowledge-review-next',
      'GET /ui/suggestions/:id',
      page((i) => `/ui/suggestions/${i.kbSuggestion}?done=${i.approvedKb}`),
    ],
    [
      'knowledge-review-last',
      'GET /ui/suggestions/:id',
      page((i) => `/ui/suggestions/${i.lastKb}?done=${i.lastKb}`),
    ],
    [
      'knowledge-approve-rejected',
      'POST /ui/suggestions/:id/approve',
      rejected((i) => `/ui/suggestions/${i.kbSuggestion}/approve`),
    ],
    [
      'knowledge-review-external',
      'GET /ui/suggestions/:id',
      page((i) => `/ui/suggestions/${i.kbExternal}`),
    ],
  ]),
  ...pages('看板', INBOX_PAGES),
  ...pages(null, [...LOGIN_PAGES, ...CONNECT_BARE_PAGES]),
]
