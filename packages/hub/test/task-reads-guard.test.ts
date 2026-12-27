import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

/**
 * "读任务的地方"清单（add-task-sharing-rules D4；role-visibility "私有的任务不从别的路漏出去"）。
 *
 * 对话和工作流的任务只给现在经手的角色看，最怕漏掉一处。两层都要登记：
 * 1. 账本接口（`LedgerStore` 及它继承的）的每个方法，读不读得到任务、历史、领取、结果；
 * 2. 源码里每一处用这些方法的，以及账本之外自己查那几张表的，按文件写明有几处、靠什么挡住角色。
 *
 * 按名字认：同名的别的方法也算进来（`tasks.getTask` 就该算）。认不出：先把方法存进变量再调用、名字拼出来的。
 */

const PACKAGES = join(import.meta.dir, '..', '..')
const STORE = 'hub/src/ledger/store.ts'
const PORT = 'hub/src/ledger/port.ts'

/** 读得到任务内容、历史、领取、结果，或者哪几张任务存在的。 */
const TASK_READS = [
  'activeClaim',
  'awaitPickupCandidates',
  'claimReport',
  'countTasks',
  'eventsAfter',
  'eventsBetween',
  'eventsByPayload',
  'evidenceAttempts',
  'findTaskByIdempotencyKey',
  'getReply',
  'getTask',
  'handoffStopClaim',
  'knowledgeSignalEvents',
  'latestEvent',
  'latestTaskEvent',
  'listTasks',
  'openAutomationTask',
  'openReviewTaskIds',
  'pendingSubmission',
  'pickupOverdueCandidates',
  'pickupOverdueRounds',
  'recentFinishedTasks',
  'replyBlock',
  'reviewOf',
  'reviewRecords',
  'roleExperienceRows',
  'roleHeldTasks',
  'roleTaskLookup',
  'submissionByKey',
  'submissionSettlement',
  'subscribe',
  'taskClaims',
  'taskEvents',
  'taskObservation',
  'taskObservationCount',
  'taskObservations',
  'taskReplies',
  'taskRev',
  'taskRound',
  'taskSubmissions',
  'trialRun',
  'withTaskSnapshot',
] as const

/** 不算读任务的，按理由分组。 */
const OTHER: Readonly<Record<string, readonly string[]>> = {
  '写入、维护': ['append', 'appendMany', 'rebuild', 'backupTo', 'close'],
  只给序号: ['seq'],
  '整份投影，只在测试里对照重建前后': ['snapshot'],
  '只给角色自己凭据、试单的状态，不给任务': [
    'roleCredentialEvidence',
    'roleHasAutomationTask',
    'roleOpenTrialRuns',
    'roleLatestTrialRun',
    'credentialLatestTrialRun',
    'credentialPassedTrial',
  ],
  '收件箱和渠道，只给使用者': [
    'inboxItemProvenance',
    'getInboxItem',
    'getInboxItemByShortId',
    'channelMessageItems',
    'pendingChannelUpdates',
    'channelFailedCount',
    'listInboxItems',
    'inboxCursor',
  ],
  '建议，按提的人给': ['getSuggestion', 'listSuggestions', 'countPendingSuggestions'],
  '自动生效、日报、成效、监测的计数和结论': [
    'autoApplyStatus',
    'autoApplyOnSince',
    'autoAppliedSuggestions',
    'autoApplyStoppedSince',
    'autoApplyStoppedByRevert',
    'autoApplyReadyTold',
    'autoApplyIfWrong',
    'dailyReport',
    'dailyTaskCounts',
    'latestDailyReport',
    'latestKnowledgeReport',
    'latestBotsReport',
    'firstUnreadBotsReport',
    'latestProgressKeys',
    'outcomeById',
    'outcomesByWorkspace',
    'pendingOutcomes',
    'allOutcomes',
    'outcomesOfDecision',
    'talliesOf',
    'fixedDigests',
    'monitorState',
    'automationDay',
    'dispatchedSignals',
  ],
  只答是不是登记过的密钥: ['containsKnownSecret'],
}

type Reads = Partial<Record<(typeof TASK_READS)[number] | 'SQL', number>>
/** 只给使用者本人的页面、渠道和日报。 */
const OWNER = '只给使用者本人'
/** 中枢自己推进用，不把内容交给角色。 */
const HUB = '中枢自己推进用，不交给角色'
/** 文件 → 靠什么挡住角色、每个方法有几处。 */
const SITES: Readonly<Record<string, readonly [guard: string, reads: Reads]>> = {
  'core/src/ops/tasks.ts': ['本机客户端转给中枢接口，由接口判', { listTasks: 1 }],
  'hub/src/automation/index.ts': [
    '审查规则会开出同项目看得到的任务：要排除只给经手人看的（第 3 块）',
    {
      getTask: 1,
      latestTaskEvent: 1,
      openAutomationTask: 2,
      taskObservation: 1,
      taskSubmissions: 2,
    },
  ],
  'hub/src/automation/review.ts': [HUB, { subscribe: 1 }],
  'hub/src/bot-archive/answers.ts': [OWNER, { getTask: 1 }],
  'hub/src/channels/manager.ts': [OWNER, { latestEvent: 1 }],
  'hub/src/channels/render.ts': [OWNER, { eventsAfter: 1 }],
  'hub/src/channels/telegram/commands.ts': [OWNER, { listTasks: 1 }],
  'hub/src/delivery/evidence.ts': [
    HUB,
    {
      evidenceAttempts: 2,
      getTask: 3,
      latestTaskEvent: 1,
      pendingSubmission: 2,
      submissionSettlement: 1,
      subscribe: 1,
    },
  ],
  'hub/src/delivery/expiry.ts': [HUB, { listTasks: 1 }],
  'hub/src/delivery/pickup-overdue.ts': [
    HUB,
    { awaitPickupCandidates: 1, pickupOverdueCandidates: 1, taskRound: 1, withTaskSnapshot: 2 },
  ],
  'hub/src/delivery/queue.ts': [
    '名额和待办都用 canSeeTask、canClaimTask 判过才给',
    { listTasks: 2, taskRound: 2 },
  ],
  'hub/src/delivery/routes.ts': ['读请求体之前先过 canSeeTask', { roleTaskLookup: 1 }],
  'hub/src/delivery/service.ts': [
    '领取、上报、父任务先过 canSeeTask；重发号只命中这个角色自己建过的；其余只给使用者',
    {
      activeClaim: 4,
      claimReport: 1,
      evidenceAttempts: 2,
      findTaskByIdempotencyKey: 1,
      getTask: 12,
      handoffStopClaim: 2,
      listTasks: 2,
      openAutomationTask: 1,
      openReviewTaskIds: 1,
      pendingSubmission: 5,
      reviewOf: 1,
      roleTaskLookup: 1,
      submissionByKey: 2,
      submissionSettlement: 1,
      taskClaims: 8,
      taskEvents: 3,
      taskObservation: 4,
      taskRound: 1,
      taskSubmissions: 5,
      trialRun: 1,
      withTaskSnapshot: 3,
    },
  ],
  'hub/src/inbox/pusher.ts': [OWNER, { subscribe: 1 }],
  'hub/src/inbox/reactor.ts': [
    OWNER,
    {
      eventsAfter: 1,
      getReply: 1,
      getTask: 7,
      listTasks: 1,
      pickupOverdueRounds: 2,
      subscribe: 1,
      taskClaims: 1,
      taskEvents: 5,
    },
  ],
  'hub/src/inbox/read.ts': [OWNER, { getTask: 1 }],
  'hub/src/kb/index.ts': ['按任务读技能先过 canSeeTask', { latestTaskEvent: 1, roleTaskLookup: 1 }],
  'hub/src/kb/signals.ts': [
    '知识线索会写进同项目看得到的任务：要排除只给经手人看的（第 3 块）',
    { getTask: 1, knowledgeSignalEvents: 1, latestTaskEvent: 1, taskObservation: 1 },
  ],
  'hub/src/ledger/apply.ts': ['账本自己的核对和投影，不对外', { SQL: 5 }],
  'hub/src/ledger/auto-apply.ts': ['账本自己的核对和投影，不对外', { SQL: 5 }],
  'hub/src/ledger/basis-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 5 }],
  'hub/src/ledger/knowledge-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 1 }],
  'hub/src/ledger/observation-brief.ts': [
    '任务说明的观察一节，任务由路由先判过',
    { taskObservationCount: 1, taskObservations: 1 },
  ],
  'hub/src/ledger/observation-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 15 }],
  'hub/src/ledger/outcome-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 1 }],
  'hub/src/ledger/routes.ts': [
    '角色读详情先过 canSeeTask，列表走 roleListTasks；其余是使用者和降级身份读的',
    { eventsAfter: 1, getTask: 1, listTasks: 1, roleTaskLookup: 1, taskObservation: 2 },
  ],
  'hub/src/ledger/task-stage.ts': [
    '只算阶段，任务由调用方判过',
    { taskEvents: 1, taskObservation: 1, taskSubmissions: 1 },
  ],
  'hub/src/ledger/tasks.ts': [
    '角色列表和计数带 role 筛选；说明、历史、合同由路由先判，历史走 roleEventsOf；经验在 SQL 截取之前过滤；其余只给使用者',
    {
      countTasks: 1,
      getReply: 1,
      getTask: 8,
      latestTaskEvent: 2,
      listTasks: 3,
      openAutomationTask: 1,
      reviewOf: 1,
      roleExperienceRows: 1,
      taskEvents: 4,
      taskObservation: 4,
      taskReplies: 2,
      taskSubmissions: 1,
      withTaskSnapshot: 1,
    },
  ],
  'hub/src/ledger/unopened.ts': ['账本自己的核对和投影，不对外', { SQL: 1 }],
  'hub/src/principals/service.ts': [OWNER, { roleHeldTasks: 1 }],
  'hub/src/principals/trial.ts': [
    '只读试单，试单不带来源',
    { activeClaim: 1, getTask: 2, taskEvents: 2, trialRun: 4 },
  ],
  'hub/src/reports/daily.ts': [
    OWNER,
    { eventsBetween: 3, getTask: 1, latestEvent: 1, listTasks: 2, taskEvents: 1 },
  ],
  'hub/src/scheduler/index.ts': [HUB, { latestEvent: 1 }],
  'hub/src/server/events.ts': ['事件流对角色一律拒绝', { eventsAfter: 1, subscribe: 1 }],
  'hub/src/server/run.ts': [HUB, { getTask: 1, latestEvent: 2 }],
  'hub/src/suggestions/lane.ts': [
    '引用的任务先过 canSeeTask',
    { roleTaskLookup: 1, taskEvents: 1, taskObservation: 1, taskSubmissions: 1 },
  ],
  'hub/src/suggestions/service.ts': [
    '引用的任务先过 canSeeTask',
    { roleTaskLookup: 2, taskObservation: 2 },
  ],
  'hub/src/ui/app.tsx': [OWNER, { taskEvents: 2 }],
  'hub/src/ui/board-routes.tsx': [
    OWNER,
    {
      getTask: 2,
      listTasks: 1,
      recentFinishedTasks: 1,
      taskClaims: 1,
      taskEvents: 1,
      taskObservation: 1,
      taskSubmissions: 1,
    },
  ],
  'hub/src/ui/outcome-routes.tsx': [OWNER, { getTask: 1 }],
  'hub/src/ui/role-routes.tsx': [OWNER, { getTask: 1, roleHeldTasks: 1, taskSubmissions: 1 }],
  'hub/src/ui/task-routes.tsx': [
    OWNER,
    {
      getTask: 11,
      latestTaskEvent: 2,
      pendingSubmission: 1,
      reviewOf: 1,
      reviewRecords: 1,
      taskEvents: 2,
      taskObservation: 2,
      taskObservations: 1,
      taskSubmissions: 2,
    },
  ],
  'hub/src/wake/service.ts': [
    '发通知前用 canSeeTask 判收通知的角色',
    {
      activeClaim: 2,
      eventsAfter: 1,
      getTask: 4,
      listTasks: 3,
      pickupOverdueRounds: 1,
      subscribe: 1,
      taskClaims: 1,
      taskRound: 5,
    },
  ],
  'hub/src/wake/state.ts': [HUB, { eventsAfter: 1, listTasks: 1, taskRound: 2 }],
  'hub/src/worker-report/routes.ts': ['读请求体之前先过 canSeeTask', { roleTaskLookup: 1 }],
}

const FIX =
  '新增了一处读任务的地方：能到角色手里的，先用 roleTaskLookup + canSeeTask（或 listTasks 的 role 筛选）判过再读，历史走 roleEventsOf；然后在 packages/hub/test/task-reads-guard.test.ts 的 SITES 里改这个文件的数，写明靠什么挡住'
const FIX_METHOD =
  '账本接口多了或少了方法：读得到任务、历史、领取、结果的写进 TASK_READS 并登记每一处调用，否则写进 OTHER 的一组'

const parse = (name: string, text: string) =>
  ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)

/** 接口自己写的方法名。 */
function members(file: string, name: string): string[] {
  const out: string[] = []
  parse(file, readFileSync(join(PACKAGES, file), 'utf8')).forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === name)
      for (const m of n.members) if (m.name) out.push(m.name.getText())
  })
  return out
}

const NAMES: ReadonlySet<string> = new Set(TASK_READS)
const TABLES =
  /\b(?:FROM|JOIN)\s+(?:tasks|task_claims|task_submissions|claim_reports|replies|events)\b/i

/** 一个文件里读任务的地方，按方法数。 */
function readsOf(text: string, file = 'x.tsx'): Record<string, number> {
  const found: Record<string, number> = {}
  const hit = (name: string) => {
    found[name] = (found[name] ?? 0) + 1
  }
  const visit = (n: ts.Node) => {
    const name = ts.isPropertyAccessExpression(n)
      ? n.name.text
      : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)
        ? n.argumentExpression.text
        : ts.isBindingElement(n)
          ? (n.propertyName ?? n.name).getText()
          : undefined
    if (name !== undefined && NAMES.has(name)) hit(name)
    // 一段 SQL 只算一次；模板拆成几截的按整段看。
    if ((ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) && TABLES.test(n.getText()))
      hit('SQL')
    ts.forEachChild(n, visit)
  }
  visit(parse(file, text))
  return found
}

function scan(): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (const pkg of readdirSync(PACKAGES)) {
    const src = join(PACKAGES, pkg, 'src')
    let files: string[]
    try {
      files = readdirSync(src, { recursive: true }) as string[]
    } catch {
      continue
    }
    for (const f of files) {
      const name = `${pkg}/src/${f}`
      if (!/\.tsx?$/.test(f) || name === STORE) continue
      const reads = readsOf(readFileSync(join(src, f), 'utf8'), name)
      if (Object.keys(reads).length > 0) out[name] = reads
    }
  }
  return out
}

/** 对不上的：没登记的、数不对的、登记了却没有的。 */
function mismatches(actual: Readonly<Record<string, Record<string, number>>>): string[] {
  const out: string[] = []
  for (const file of new Set([...Object.keys(actual), ...Object.keys(SITES)])) {
    const now = actual[file] ?? {}
    const want: Record<string, number | undefined> = SITES[file]?.[1] ?? {}
    for (const m of new Set([...Object.keys(now), ...Object.keys(want)]))
      if ((now[m] ?? 0) !== (want[m] ?? 0))
        out.push(`${file} 的 ${m}：登记了 ${want[m] ?? 0} 处，现在有 ${now[m] ?? 0} 处`)
  }
  return out
}

/** 接口里的方法和两份名单对不上的。 */
function unlisted(actual: readonly string[]): string[] {
  const listed = [...TASK_READS, ...Object.values(OTHER).flat()]
  return [
    ...actual.filter((m) => !listed.includes(m)).map((m) => `没登记：${m}`),
    ...listed.filter((m) => !actual.includes(m)).map((m) => `已经没有了：${m}`),
    ...listed.filter((m, i) => listed.indexOf(m) !== i).map((m) => `登记了两次：${m}`),
  ]
}
const methods = () => [
  ...members(STORE, 'LedgerStore'),
  ...members(PORT, 'LedgerReader'),
  ...members(PORT, 'LedgerMaintenance'),
]

describe('读任务的地方都登记过', () => {
  test('账本接口的每个方法都归了类', () => {
    const wrong = unlisted(methods())
    if (wrong.length > 0) throw new Error(`${wrong.join('\n')}\n${FIX_METHOD}`)
  })

  test('源码里每一处都登记过，数也对', () => {
    const wrong = mismatches(scan())
    if (wrong.length > 0) throw new Error(`${wrong.join('\n')}\n${FIX}`)
  })

  test('反向：多一个方法、多一处调用、新文件里读一次、自己查表，都报', () => {
    expect(unlisted([...methods(), 'latestSheet'])).toEqual(['没登记：latestSheet'])
    const actual = scan()
    const file = 'hub/src/kb/index.ts'
    const more = { ...actual, [file]: { ...actual[file], getTask: 1 } }
    expect(mismatches(more)).toEqual([`${file} 的 getTask：登记了 0 处，现在有 1 处`])
    expect(mismatches({ ...actual, 'hub/src/new.ts': { taskEvents: 1 } })).toEqual([
      'hub/src/new.ts 的 taskEvents：登记了 0 处，现在有 1 处',
    ])
  })

  test.each([
    ['ledger.getTask(id)', { getTask: 1 }],
    ["deps.ledger?.['taskEvents'](id)", { taskEvents: 1 }],
    ['const { taskClaims: c } = ledger', { taskClaims: 1 }],
    ['const read = ledger.taskSubmissions', { taskSubmissions: 1 }],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 被检查的源码就是这样写的
    ['db.get(`SELECT * FROM tasks t WHERE t.id = ${x}`)', { SQL: 1 }],
    ["db.get('SELECT 1 FROM events')", { SQL: 1 }],
    ['// ledger.getTask(id)', {}],
    ["type L = Pick<LedgerStore, 'getTask'>", {}],
  ])('认得出：%s', (text, want) => {
    expect(readsOf(text)).toEqual(want)
  })
})
