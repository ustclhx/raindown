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

/** 读得到任务内容、历史、领取、结果，或者哪几张任务存在的；带得出任务编号或任务统计的提醒、建议、日报，和对话的原话也算。 */
const TASK_READS = [
  'activeClaim',
  'autoAppliedSuggestions',
  'automationDay',
  'awaitPickupCandidates',
  'channelMessageItems',
  'chats',
  'claimReport',
  'countPendingSuggestions',
  'countTasks',
  'credentialLatestTrialRun',
  'dailyReport',
  'dailyTaskCounts',
  'dispatchedSignals',
  'eventsAfter',
  'eventsBetween',
  'eventsByPayload',
  'evidenceAttempts',
  'findTaskByIdempotencyKey',
  'flowFacts',
  'flowRun',
  'flowRunSeq',
  'flowRuns',
  'flowSeatsBetween',
  'flowTasks',
  'getInboxItem',
  'getInboxItemByShortId',
  'getReply',
  'getSuggestion',
  'getTask',
  'handoffStopClaim',
  'isLegacyRun',
  'knowledgeSignalEvents',
  'lastPlanned',
  'latestBotsReport',
  'latestDailyReport',
  'latestDecision',
  'latestEvent',
  'latestKnowledgeReport',
  'latestTaskEvent',
  'listInboxItems',
  'listSuggestions',
  'listTasks',
  'monitorState',
  'normReviewTarget',
  'openAutomationTask',
  'openMissed',
  'openNormReviews',
  'openReviewTaskIds',
  'pendingChannelUpdates',
  'pendingSubmission',
  'pickupOverdueCandidates',
  'pickupOverdueRounds',
  'recentFinishedTasks',
  'replyBlock',
  'reviewOf',
  'reviewRecords',
  'roleExperienceRows',
  'roleHeldTasks',
  'roleLatestTrialRun',
  'roleOpenTrialRuns',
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
  'tasksPinning',
  'trialRun',
  'withTaskSnapshot',
] as const

/** 不算读任务的，按理由分组。 */
const OTHER: Readonly<Record<string, readonly string[]>> = {
  '写入、维护': ['append', 'appendMany', 'rebuild', 'backupTo', 'close'],
  '只给序号、只答是不是正在写': ['seq', 'writing'],
  '整份投影，只在测试里对照重建前后': ['snapshot'],
  '只给角色自己凭据、试单的状态，不给任务': [
    'roleCredentialEvidence',
    'roleHasAutomationTask',
    'credentialPassedTrial',
  ],
  '收件箱和渠道，只给使用者': ['inboxItemProvenance', 'channelFailedCount', 'inboxCursor'],
  '自动生效、日报、成效的开关、日期和结论': [
    'autoApplyStatus',
    'autoApplyOnSince',
    'autoApplyStoppedSince',
    'autoApplyStoppedByRevert',
    'autoApplyReadyTold',
    'autoApplyIfWrong',
    'firstUnreadBotsReport',
    'latestProgressKeys',
    'outcomeById',
    'outcomesByWorkspace',
    'pendingOutcomes',
    'allOutcomes',
    'outcomesOfDecision',
    'talliesOf',
    'fixedDigests',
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
    '审查规则会开出同项目看得到的任务：只给经手人看的不触发',
    {
      automationDay: 3,
      getInboxItem: 1,
      getTask: 1,
      latestTaskEvent: 1,
      listInboxItems: 1,
      monitorState: 1,
      openAutomationTask: 2,
      taskObservation: 1,
      taskSubmissions: 2,
    },
  ],
  'hub/src/automation/review.ts': [HUB, { subscribe: 1 }],
  'hub/src/bot-archive/answers.ts': [OWNER, { getTask: 1 }],
  'hub/src/channels/manager.ts': [
    OWNER,
    {
      channelMessageItems: 1,
      getInboxItem: 3,
      getInboxItemByShortId: 1,
      latestEvent: 1,
      listInboxItems: 1,
      pendingChannelUpdates: 1,
    },
  ],
  'hub/src/channels/render.ts': [OWNER, { eventsAfter: 1 }],
  'hub/src/channels/telegram/commands.ts': [OWNER, { listInboxItems: 2, listTasks: 1 }],
  'hub/src/channels/telegram/plugin.ts': [
    OWNER,
    { channelMessageItems: 2, getInboxItem: 1, getInboxItemByShortId: 1 },
  ],
  'hub/src/delivery/approval.ts': [
    '点头只给使用者在网页上点；凭据断开时由中枢关掉旧的，都不交给角色',
    { getTask: 5, roleHeldTasks: 1, taskEvents: 3 },
  ],
  'hub/src/chat/claim.ts': [
    '先核这一轮是不是它的、凭据和项目还算不算数；对话里只给它取走过的几轮；有几轮在等只数它自己的、它进得去的项目里的',
    { chats: 7 },
  ],
  'hub/src/chat/entry.ts': [
    '只列这个对话里它自己建的任务，名字和到哪一步；带外部内容的换成占位；另有当天派了几张的数',
    { chats: 1, eventsBetween: 2, getTask: 1 },
  ],
  'hub/src/chat/expiry.ts': [HUB, { chats: 3, getInboxItem: 1 }],
  'hub/src/chat/facts.ts': [
    '只给对话服务用；给谁看由 claim.ts、report.ts、service.ts 判',
    { chats: 5 },
  ],
  'hub/src/chat/new-task.ts': ['只看编号有没有被占用', { getTask: 1 }],
  'hub/src/chat/report.ts': [
    '先核这一轮是不是它的、是不是这次领取；任务只读它自己起的那张的领取编号，用 canSeeTask 判过才给',
    { chats: 6, getTask: 1, taskEvents: 1 },
  ],
  'hub/src/chat/route-actions.ts': [
    '只读 entry.ts 筛过的那几张和它问回来的几句，用来判能不能补、能不能停；不属于它的和没有的说法一样',
    { chats: 1, taskEvents: 1 },
  ],
  'hub/src/chat/service.ts': [
    OWNER,
    {
      chats: 11,
      eventsByPayload: 1,
      findTaskByIdempotencyKey: 1,
      getTask: 2,
      pendingSubmission: 1,
      taskEvents: 1,
      taskObservation: 1,
    },
  ],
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
  'hub/src/delivery/expiry.ts': [HUB, { chats: 1, listTasks: 1 }],
  'hub/src/delivery/norm-review.ts': [
    HUB,
    {
      getTask: 1,
      normReviewTarget: 2,
      openNormReviews: 1,
      pendingSubmission: 1,
      submissionSettlement: 1,
      taskObservation: 1,
    },
  ],
  'hub/src/delivery/notes.ts': [
    '补话只给使用者写；说明里那两段只给领着这张任务的人，领取时已经判过',
    { getTask: 1, taskEvents: 2 },
  ],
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
    '领取、上报、父任务先过 canSeeTask；总入口重发号命中的只回建成时的样子；其余只给使用者',
    {
      activeClaim: 6,
      claimReport: 1,
      evidenceAttempts: 2,
      findTaskByIdempotencyKey: 1,
      getTask: 13,
      handoffStopClaim: 2,
      latestTaskEvent: 1,
      listInboxItems: 1,
      listTasks: 1,
      openAutomationTask: 1,
      openReviewTaskIds: 1,
      pendingSubmission: 5,
      reviewOf: 1,
      roleTaskLookup: 1,
      submissionByKey: 3,
      submissionSettlement: 1,
      taskClaims: 9,
      taskEvents: 7,
      taskObservation: 6,
      taskRound: 2,
      taskSubmissions: 5,
      trialRun: 1,
      withTaskSnapshot: 3,
    },
  ],
  'hub/src/inbox/actions.ts': [
    '只给使用者和没有绑定角色的会话；后者过 unboundInboxItem',
    { getInboxItem: 2 },
  ],
  'hub/src/inbox/pusher.ts': [OWNER, { listInboxItems: 2, subscribe: 1 }],
  'hub/src/flows/apply-moves.ts': [HUB, { handoffStopClaim: 1, taskClaims: 1 }],
  'hub/src/flows/doc.ts': [
    '按页读先过 canSeeTask，再核领取是不是它此刻的，读的是不是给它的那几份；说明里只写这一轮给它的',
    { activeClaim: 1, getTask: 1, taskObservation: 1, taskSubmissions: 1 },
  ],
  'hub/src/flows/basis.ts': ['只看一次运行是不是本人开的，不给出内容', { eventsAfter: 1 }],
  'hub/src/flows/entry-view.ts': [
    '先核此刻是不是这个项目的总入口、是不是本人开的，不给的一律当没有这个编号；外部内容逐处换掉',
    { eventsAfter: 1, eventsBetween: 1, flowFacts: 2, flowRun: 2, flowRuns: 1 },
  ],
  'hub/src/flows/schedule.ts': [OWNER, { lastPlanned: 1, subscribe: 1 }],
  'hub/src/flows/service.ts': [
    '使用者的页面、收件箱和中枢自己推进；给角色的只有拒绝的话（算法写好，只说它自己）和 doc.ts 的两样',
    {
      activeClaim: 2,
      eventsAfter: 4,
      eventsBetween: 2,
      eventsByPayload: 3,
      findTaskByIdempotencyKey: 1,
      flowFacts: 1,
      getTask: 3,
      flowRun: 13,
      flowRunSeq: 2,
      flowRuns: 5,
      flowSeatsBetween: 1,
      flowTasks: 3,
      isLegacyRun: 3,
      openMissed: 1,
      taskClaims: 1,
      taskObservation: 1,
      withTaskSnapshot: 4,
      taskRound: 1,
    },
  ],
  'hub/src/flows/view.ts': [
    OWNER,
    { latestTaskEvent: 1, taskEvents: 1, taskSubmissions: 1, taskClaims: 1 },
  ],
  'hub/src/inbox/reactor.ts': [
    OWNER,
    {
      flowRun: 1,
      flowRuns: 3,
      eventsAfter: 2,
      eventsByPayload: 1,
      getInboxItem: 6,
      getReply: 1,
      getTask: 9,
      chats: 1,
      listInboxItems: 7,
      listTasks: 1,
      pickupOverdueRounds: 2,
      subscribe: 1,
      taskClaims: 1,
      taskEvents: 7,
    },
  ],
  'hub/src/inbox/read.ts': ['条目给没有绑定角色的会话之前过 unboundInboxItem', { getTask: 1 }],
  'hub/src/inbox/routes.ts': [
    '只给使用者和没有绑定角色的会话；后者过 unboundInboxItem',
    { listInboxItems: 1 },
  ],
  'hub/src/kb/index.ts': [
    '按任务读固定的页先过 canSeeTask 和这一页的权限，读完再过一次；事件只用来记读过没有',
    { activeClaim: 1, roleTaskLookup: 1, taskEvents: 2 },
  ],
  'hub/src/kb/missed.ts': [
    '只看它在不在练习、手上有没有只给经手人看的，不给出任务',
    { roleHeldTasks: 1, roleOpenTrialRuns: 1 },
  ],
  'hub/src/kb/signals.ts': [
    '知识线索会写进同项目看得到的任务：只给经手人看的不算',
    {
      dispatchedSignals: 1,
      getTask: 1,
      knowledgeSignalEvents: 1,
      latestTaskEvent: 1,
      listSuggestions: 1,
      taskObservation: 1,
    },
  ],
  'hub/src/ledger/page-reads.ts': [
    '固定了哪几页，只用来判权限；给不给角色看由 kb/index.ts、tasks.ts 按这一页的权限筛',
    { latestTaskEvent: 1 },
  ],
  'hub/src/ledger/apply.ts': ['账本自己的核对和投影，不对外', { SQL: 8 }],
  'hub/src/ledger/auto-apply.ts': ['账本自己的核对和投影，不对外', { SQL: 5 }],
  'hub/src/ledger/basis-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 7 }],
  'hub/src/ledger/norm-reviews.ts': [
    '账本自己的核对和投影，不对外；结论只给使用者的页面，退回的说明由 norm-review.ts 另写',
    { SQL: 4, taskEvents: 1 },
  ],
  'hub/src/ledger/chat.ts': ['账本自己的核对和投影，不对外', { SQL: 5 }],
  'hub/src/ledger/chat-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 9 }],
  'hub/src/ledger/flow-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 5 }],
  'hub/src/ledger/flow.ts': ['账本自己的投影；几个读法只给中枢推进和使用者的页面', { SQL: 10 }],
  'hub/src/ledger/knowledge-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 1 }],
  'hub/src/ledger/observation-brief.ts': [
    '任务说明的观察一节，任务由路由先判过',
    { taskObservationCount: 1, taskObservations: 1 },
  ],
  'hub/src/ledger/observation-checks.ts': [
    '账本自己的核对和投影，不对外',
    { SQL: 15, latestBotsReport: 1, latestKnowledgeReport: 1, taskEvents: 1 },
  ],
  'hub/src/ledger/outcome-checks.ts': ['账本自己的核对和投影，不对外', { SQL: 1 }],
  'hub/src/ledger/routes.ts': [
    '角色读详情先过 canSeeTask，读完再过一次，列表走 roleListTasks；没有绑定角色的由任务服务按 canUnboundSeeTask 挡；读单条事件只给本人，读任务是看它是不是规范复核',
    {
      activeClaim: 1,
      eventsAfter: 1,
      getTask: 2,
      listTasks: 1,
      roleTaskLookup: 2,
      taskObservation: 2,
    },
  ],
  'hub/src/ledger/task-stage.ts': [
    '只算阶段，任务由调用方判过',
    {
      latestDecision: 1,
      pendingSubmission: 1,
      submissionSettlement: 2,
      taskEvents: 1,
      taskObservation: 1,
    },
  ],
  'hub/src/ledger/tasks.ts': [
    '角色列表和计数带 role 筛选；说明、历史、合同由路由先判，历史走 roleEventsOf；经验在 SQL 截取之前过滤；没有绑定角色的用 canUnboundSeeTask 挡；`chats` 是请求里的同名一项，几轮由对话那边数；其余只给使用者',
    {
      chats: 1,
      countTasks: 1,
      getReply: 1,
      getTask: 9,
      latestTaskEvent: 2,
      listTasks: 3,
      openAutomationTask: 1,
      reviewOf: 1,
      roleExperienceRows: 1,
      taskEvents: 4,
      taskObservation: 6,
      taskReplies: 2,
      taskSubmissions: 1,
      withTaskSnapshot: 1,
    },
  ],
  'hub/src/ledger/unbound.ts': [
    '没有绑定角色的会话读之前，用 canUnboundSeeTask 判；日报只看它记的来源，写日报时取提醒说的是哪种来源',
    { dailyReport: 1, getTask: 1, roleTaskLookup: 1 },
  ],
  'hub/src/ledger/unopened.ts': ['账本自己的核对和投影，不对外', { SQL: 1 }],
  'hub/src/outcomes/preview.ts': [OWNER, { dailyReport: 1 }],
  'hub/src/principals/service.ts': [OWNER, { roleHeldTasks: 1 }],
  'hub/src/principals/trial.ts': [
    '只读试单，试单不带来源',
    { activeClaim: 1, getTask: 2, roleOpenTrialRuns: 1, taskEvents: 2, trialRun: 4 },
  ],
  'hub/src/reports/daily.ts': [
    OWNER,
    {
      dailyReport: 3,
      dailyTaskCounts: 1,
      eventsBetween: 3,
      getSuggestion: 1,
      getTask: 1,
      latestBotsReport: 2,
      latestDailyReport: 3,
      latestEvent: 1,
      latestKnowledgeReport: 1,
      listInboxItems: 1,
      listSuggestions: 1,
      listTasks: 2,
      taskEvents: 1,
    },
  ],
  'hub/src/reports/outcomes.ts': [OWNER, { getInboxItem: 1, listInboxItems: 1 }],
  'hub/src/scheduler/index.ts': [HUB, { latestEvent: 1 }],
  'hub/src/server/events.ts': [
    '事件流对角色一律拒绝；没有绑定角色的，补发和实时都过 unboundEvent',
    { eventsAfter: 1, subscribe: 1 },
  ],
  'hub/src/server/run.ts': [HUB, { credentialLatestTrialRun: 1, getTask: 1, latestEvent: 2 }],
  'hub/src/suggestions/auto.ts': [HUB, { getSuggestion: 1, listSuggestions: 2 }],
  'hub/src/suggestions/lane.ts': [
    '引用的任务先过 canSeeTask；建议只用来判能不能自动生效',
    { getSuggestion: 1, roleTaskLookup: 1, taskEvents: 1, taskObservation: 1, taskSubmissions: 1 },
  ],
  'hub/src/suggestions/revert.ts': [OWNER, { getSuggestion: 2 }],
  'hub/src/suggestions/service.ts': [
    '引用的任务先过 canSeeTask；建议只给使用者和提的那个角色',
    {
      countPendingSuggestions: 2,
      getInboxItem: 1,
      getSuggestion: 18,
      listSuggestions: 2,
      roleTaskLookup: 2,
      taskObservation: 2,
    },
  ],
  'hub/src/ui/app.tsx': [
    OWNER,
    {
      chats: 6,
      getInboxItem: 1,
      getSuggestion: 3,
      getTask: 2,
      listInboxItems: 1,
      taskEvents: 2,
      taskObservation: 1,
    },
  ],
  'hub/src/ui/board-cards.tsx': [OWNER, { chats: 1 }],
  'hub/src/ui/board-routes.tsx': [
    OWNER,
    {
      chats: 1,
      getTask: 2,
      latestDecision: 1,
      listInboxItems: 1,
      listSuggestions: 2,
      listTasks: 1,
      recentFinishedTasks: 1,
      taskClaims: 1,
      taskEvents: 1,
      taskObservation: 1,
    },
  ],
  'hub/src/ui/board-views.tsx': [OWNER, { chats: 1 }],
  'hub/src/ui/connect-routes.tsx': [OWNER, { credentialLatestTrialRun: 1, roleLatestTrialRun: 1 }],
  'hub/src/ui/knowledge-routes.tsx': [OWNER, { autoAppliedSuggestions: 1, listSuggestions: 1 }],
  'hub/src/ui/outcome-routes.tsx': [OWNER, { getTask: 1, listSuggestions: 1 }],
  'hub/src/ui/role-routes.tsx': [
    OWNER,
    {
      automationDay: 1,
      credentialLatestTrialRun: 1,
      getTask: 1,
      roleHeldTasks: 1,
      roleLatestTrialRun: 4,
      taskSubmissions: 1,
    },
  ],
  'hub/src/ui/project-playbooks.ts': [OWNER, { listInboxItems: 1 }],
  'hub/src/ui/run-facts.ts': [OWNER, { getTask: 1, listSuggestions: 1, flowTasks: 1 }],
  'hub/src/ui/source-routes.tsx': [OWNER, { chats: 1, listSuggestions: 2 }],
  'hub/src/ui/source-views.tsx': [OWNER, { chats: 1 }],
  'hub/src/ui/suggestion-routes.tsx': [OWNER, { getSuggestion: 7, listSuggestions: 1 }],
  'hub/src/ui/knowledge-pages.ts': [
    OWNER,
    { getTask: 1, latestTaskEvent: 1, taskObservation: 1, tasksPinning: 1 },
  ],
  'hub/src/ui/task-knowledge.ts': [OWNER, { submissionSettlement: 1 }],
  'hub/src/ui/task-routes.tsx': [
    OWNER,
    {
      getSuggestion: 1,
      getTask: 13,
      latestTaskEvent: 2,
      pendingSubmission: 1,
      reviewOf: 1,
      reviewRecords: 1,
      taskClaims: 1,
      taskEvents: 2,
      taskObservation: 4,
      taskObservations: 1,
      taskSubmissions: 3,
    },
  ],
  'hub/src/wake/entry-notices.ts': [
    '只算要不要叫总入口，通知里没有内容',
    { flowRun: 1, getTask: 1 },
  ],
  'hub/src/wake/flow-turns.ts': [
    '只算轮到谁，不交给角色',
    { getTask: 1, listTasks: 1, pickupOverdueRounds: 2, taskRound: 3 },
  ],
  'hub/src/wake/service.ts': [
    '发通知前用 canSeeTask 判收通知的角色',
    {
      activeClaim: 2,
      chats: 4,
      eventsAfter: 2,
      eventsBetween: 1,
      getTask: 5,
      listTasks: 3,
      pickupOverdueRounds: 2,
      subscribe: 1,
      taskClaims: 1,
      taskRound: 6,
    },
  ],
  'hub/src/wake/state.ts': [
    HUB,
    { chats: 2, eventsAfter: 1, flowRun: 1, listTasks: 1, taskRound: 2 },
  ],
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
