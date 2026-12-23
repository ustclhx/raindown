# Design

路径相对 `packages/`，行号以提交 `f6734067` 为准，开工时按名字找。

## Context

- 起点是 `add-decision-outcomes` design D12：替代已齐，单独开本变更。
- 使用者的旧服务已停，旧目录是更早的账本格式，新版现在就拒绝打开（`core/src/ledger/compat.ts`），与本变更无关。
- 需要兼容的只有 v2 账本（`ledger-v2.db`，2026-12-20 起）。那之后的版本仍会默认生成主管配置，且 `supervisor.enabled` 缺省为开，所以 v2 账本里**可能**有主管事件，不能假设没有。

## Goals / Non-Goals

**目标**：代码更少更好懂；剩下的功能行为不变；含主管历史的 v2 账本能打开、能重建；升级不会悄悄放宽权限。

**不做**：见 proposal。

## Decisions

### D1 合并请求那条路：删（已定）

使用者 2026-12-23 决定：主管发起、本人批准、节点合并托管任务的合并请求，和旧主管一起删，不保留、不改成别的入口。要合并就由本人在代码托管平台上做。逐处清点见 D3 第二张表。

### D2 重放旧账本最少要留什么

依据是 `hub/src/ledger/store.ts` 的 `replayAll()`：不在 `eventPayloads` 里的事件类型直接跳过，不校验、不改投影，原行留在账本里（`hub/test/unknown-events.test.ts` 守着）。所以判断标准只有一条：**这种事件当年改过投影吗？**

| 旧事件 | 当年在 `apply.ts` 做什么 | 处理 |
|---|---|---|
| `task.reply_escalated` | 带 `dropped_reply_id` 时把待送达的回复置为已撤回 | **留**载荷定义和这一个分支。删了的话，本人随后那条 `task.replied` 会撞上"还有待送达的回复"，整次重建以 `ledger_inconsistent` 失败 |
| `task.replied`，`via: supervisor`、作者 `supervisor` | 写入回复，任务恢复 | **留** `REPLY_VIA` 里的这个值和 `EVENT_ACTORS` 里的作者；删 `validateReplyDelegation`。没有它，主管答过的任务重建后会停在卡住 |
| `supervisor.wake_started`、`task.reply_delegated` | 只推进任务的"更新时间"和"最后事件序号" | 删定义。重建后这两个值可能略旧，状态、结果不变 |
| `supervisor.*` 其余、`user.instruction`、`task_proposal.*`、`merge_request.*`、`decision.review_due`、`task.reply_observed`、`pr.wake_requested` | 什么都不做 | 删定义 |
| `inbox.item_created`，四种停用来源 | 写条目 | **留** `INBOX_SOURCES`、`INBOX_ACTIONS`、`INBOX_CLOSE_REASONS` 里的旧值，读条目时要解析。先例是 `proposal` |
| `policy.decided`、`task.created` 授权依据里 `level: supervisor` 的规则 | 原样存 | **留**在"历史规则"的解析里；配置文件用的规则定义不收（D4） |
| `task.created` 合同里的 `origin_instruction`、`inputs.wake`、`inputs.merge`，授权依据里的 `wake_task` 等 | 原样存 | 合同的 `origin_instruction` 与授权依据是严格对象，读任务详情时会解析，字段**留**作只读；`inputs` 是宽松对象，两个子字段的定义可删 |
| `task.blocked` 的 `no_delegate` | 交付任务的卡住事件至今必须带 `no_delegate: true`，交付历史重放时严格核对 | **留**，写法不变；只删节点协议里给代批用的那个同名字段 |
| `report.daily` 的 `supervisor_replies`、`supervisor_cost_usd` | 日报历史严格解析 | **留**为可选字段，不再写 |

**新写入一律拒绝**：写入路径（`trialBatch !== null`，先例 `decisionPathWriteProblem`）拒绝 `task.reply_escalated`、`via: supervisor` 和作者 `supervisor`；重放放行。

**不留的旧兜底**：`pendingReplyOf` 里的 `replyPredatesDeliveryTracking`、`validateDelegation` 的 `legacyReplay`，服务的是 2026-11-06 之前写的事件，v2 账本从 12-20 才开始，不可能有。

放弃的做法：升级时把旧事件改写或迁移走——账本只追加，改写历史比留两个分支风险大得多。

### D3 清点

**主管本体**

| 位置 | 处理 |
|---|---|
| `hub/src/supervisor/`（8 个文件）、`hub/src/supervisor-tools/`（8 个）、`hub/src/briefs/`、`hub/src/server/wake-tokens.ts`、`hub/src/policy/approval.ts` | 删 |
| `core/src/ops/{supervisor,brief}.ts`、`core/src/ledger/{supervisor-api,delegation}.ts`、`core/src/schema/supervisor.ts`、`core/src/doctor-patrol.ts`、`core/src/format/usd.ts`、`core/src/write/{brief,brief-capability,decision}.ts` | 删。`delegation.ts` 的 `hiddenFromWorker` 还挡着 `inbox.*`，先搬到 `core/src/ledger/events.ts` |
| `cli/src/commands/supervisor.ts`（含 `raindown ask`）、`cli/src/commands/mcp.ts` 的 `--reply-only` | 删。`--workspace` 留（见 D5） |
| `hub/src/server/run.ts` 的挂载与定时、`hub/src/app.ts`、`hub/src/index.ts` 导出 | 改 |
| `hub/src/server/{auth,events}.ts`、`hub/src/ledger/routes.ts`、`hub/src/{delivery,worker-report,inbox}/routes.ts` 里 `kind: 'wake'` 的分支 | 删分支。请求头声明 `supervisor` 继续返回 `reserved_actor` |
| `hub/src/ledger/{tasks,store,supervisor-checks}.ts` 的唤醒父任务、来源、数量上限、主管重试与取消、委托校验 | 删分支。留 `role:` 前缀、`verify` 逐条过策略、`isTerminal`、`taskKind` |
| `hub/src/ledger/schema.ts` 的 `tasks.origin` 列 | 留列不写，不为它做一次表升级 |
| `hub/src/inbox/{reactor,actions,index}.ts`、`hub/src/channels/{manager,render}.ts` 的委托标题、暂缓推送、提问、提案、合并 | 删分支；停用来源并进 `hub/src/inbox/read.ts` 的"只能忽略"名单 |
| `hub/src/reports/daily.ts` 的代答、花费、巡检三段 | 删 |
| `hub/src/channels/telegram/{commands,plugin,render}.ts` 的 `/ask` 与选项按钮 | 删 |
| `hub/src/ui/{app,page}.tsx`、`ui/static/app.css` 的提案编辑与选项 | 删；来源的中文名留着给旧条目用 |
| `core/src/ledger/stage.ts` 的 `waiting-supervisor` | 删 |
| `core/src/{roles,role-templates,templates,workspaces,doctor}.ts`、`core/src/policy/*`、`core/src/inbox/config.ts` | 改（D4） |
| `core/src/ledger/{events,protocol,task}.ts`、`core/src/ops/{index,binding,operation}.ts` | 改，按 D2 留 |
| `core/src/ledger/redact.ts` 的 `fwk_` 规则 | 留：旧日志里可能有旧凭证 |
| `core/src/ledger/worker-input.ts` | 改：去掉"supervisor 的补充"这种说法；旧合同带原始指令时仍一并给 worker |
| `schemas/` | 重新生成 |
| `scripts/{demo,observations-e2e-fixtures,knowledge-e2e-fixtures}.ts` 与相关测试 | 改：用唤醒主管证明"计数器会动"的正向对照，换成一张普通托管任务 |
| `docs/`、`openspec/specs/`、`docs/prd.md` §17 | 见 tasks 第 8 节 |

**合并请求那条路**

| 位置 | 处理 |
|---|---|
| `hub/src/supervisor-tools/merge-requests.ts`、`node/src/pr-merge.ts` | 删 |
| `node/src/github.ts` 的 `prMergeState`、`prSnapshot`、`prChecks`、`prMerge`、`prDisableAuto`、`runList`、`MERGE_FLAGS`、`dedupeChecks`，以及只被它们用的 `repoView` | 删。开工时以实际引用为准 |
| `core/src/ledger/review.ts` 的可信审查、合并资格函数 | 删；`review_rounds` 统计随主管建任务上限一起删 |
| 工具 `pr_merge_request`、接口 `merge-requests-create`、错误码 `merge_not_eligible` | 删 |
| `inputs.merge`、执行器 `pr-merge`、类别 `merge`、`merger.yaml` 模板、`supervisor.{auto_merge,merge_method,allow_no_checks}` | 删 |
| 收件箱来源 `merge_request` | 留值供旧条目读取，不再产生（D2） |
| `merge:` 幂等键前缀 | 不再保留；旧键照常重放 |
| `hub/src/pr/passthrough.ts` 的 `mergePending`（有合并任务在等时不恢复原任务） | 删 |
| 策略动作 `pr.merge`（`core/src/policy/actions.ts`） | **留**。它拦的是托管任务里的 agent 自己执行 `gh pr merge`，和中枢有没有合并功能无关；删了等于放宽权限 |
| `pr-acceptance` 规格 | 6 条删 5 条，留审查结论那条 |

**读合并请求状态：谁还在用**

| 功能 | 在用的代码 | 处理 |
|---|---|---|
| 托管任务订阅自己开出的合并请求，接收评论和检查失败 | `hub/src/pr/{watcher,subscriptions,passthrough}.ts`，自己调 GitHub 接口，不经 `node/src/github.ts` | 留；只去掉"改为唤醒主管"的去向，改进收件箱 |
| 卡住的任务已经开出合并请求时判定完成 | `hub/src/nodes/existing-pr.ts` | 留；第 145 行对 `reviewer_roles` 的判断换成"执行配置是只读审查配置" |
| 审查任务开始前准备差异与代码 | `node/src/review-prep.ts`，用 `github.ts` 的 `prView`、`prDiff` | 留（D5） |
| codex-orca 结束时确认合并请求 | `node/src/codex-orca/` | 留 |

### D4 旧配置怎么读

| 文件 | 升级后 |
|---|---|
| `policies.yaml` 的 `level: supervisor` | 加载时按 `draft-approve` 生效，给警告。**不能当作写错跳过**：现在写错的规则会被排除，请求随即落到更宽的规则，例如 `scope: dev action: tool:CodexCommand level: auto`，原来要人判断的命令就自动放行了 |
| `when.push_to`、`when.gh_scope` | 不变，对任何档位都有效 |
| `config/roles/supervisor.yaml`、`merger.yaml` | 不加载，提示可以删除。名字 `supervisor` 继续保留，因为旧账本里它是一个作者 |
| `config/node.yaml` 的 `reserved` | 忽略并警告。现在这个文件是严格解析的，直接删字段会让节点起不来 |
| `config/workspaces/*.yaml` 的 `supervisor:` | 已是宽松解析，自动忽略；体检提示 |
| `schedules.yaml` 的 `supervisor_patrol` | 照常按时写 `schedule.fired`，没有后续；体检提示 |
| `inbox.yaml` 的 `reason: supervisor` | 这一条报错，其余生效；它只控制主管重试的通知，已不会发生 |

体检把这些合成**一条**"旧主管留下的配置"，逐项列文件与可删的段落，不逐个告警。

### D5 托管任务和节点：分清楚

**只为主管，删**：`node/src/wake-token.ts`；`node.ts` 的预留槽、代批复核（`onSupervisorDecision`、`confirmApproval`）与 `decision_id` 上报；`claude-sdk.ts` 的主管会话与工具名单；隔离设置 `supervisor-session`；中枢 `nodes/service.ts` 的唤醒凭证签发、槽位分配与批准复核；协议里的 `slots`、`no_delegate`、`wake_token`。

**独立能力，留**：领任务与租约、`codex-exec`、`codex-orca`、`claude-sdk` 普通会话、读取范围、隔离、恢复与重试、推送环境核对（`push-env.ts`，`auto` 规则也用）、任务分支上报、合并请求订阅与直通。

**拿不准，列出来不顺手删**：

| 项 | 为什么拿不准 | 规划的处理 |
|---|---|---|
| 审查任务：`node/src/review-prep.ts`、`inputs.review`、结构化结论、`pr-reviewer` 模板 | 原来由主管发起，结论只被合并资格采用；但本人也能建审查任务，结论在任务页看得到 | 留。触发条件从项目的 `reviewer_roles` 改为 `reviewerRoleProblem` 通过；目标仍由中枢模板写。若使用者不用，以后单独删（约 1,250 行，含测试） |
| `ws_brief` | 主管醒来先读它，但它是任何 agent 都能调的只读操作 | 留，去掉主管笔记与中枢数据两部分 |
| 授权依据与"策略变化通知" | 一半内容记录主管唤醒 | 留通用部分，主管字段只读 |
| `raindown mcp --workspace` | 只有节点给主管会话注入，但命令行公开可用，能把会话的写操作限在一个项目 | 留 |
| `raindown_report` 的"交回评论" | 去向原是唤醒主管 | 留，改进收件箱；中枢里不再有 `pr.wake_requested`，靠条目编号去重 |

### D6 升级时没处理完的东西：不写清理代码

| 留下的 | 升级后自然会怎样 |
|---|---|
| 唤醒凭证 | 只在内存里，重启即失效 |
| 排队的唤醒任务 | `claude-sdk` 先按名字找执行配置，找不到就 `failed(unknown_role)`，不启动模型 |
| 排队的合并任务 | 没有节点声明 `pr-merge`，不会被领走；本人在任务页取消 |
| 委托给主管的卡住 | 没有暂缓推送了，按级别正常推送；标题里"supervisor 处理中"的旧前缀留着，不为它写改标题的代码 |
| 未关闭的提问、提案、合并条目、旧决策提醒 | 只能看和忽略 |

D12 原先设想"停用旧凭据和唤醒任务、处理未决条目与委托"。逐项核对后，上面的结果已经满足，不需要启动时的一次性清理。第 1 节的旧账本样本覆盖这五种情况，由测试证明。

### D7 先关入口，再并行删

账本、策略、节点三块都引用主管的类型，一上来并行删会互相卡编译。所以：第 3 节先拆掉中枢里的接线和主管目录，此后其余代码不再有人调用；4、5、6 节各删各的文件；公共类型和枚举留到第 7 节一起收口。第 3 节合并后的每个中间版本，主管都已经不工作，普通功能都完整。

## 迁移与兼容：使用者会看到什么

1. **新装**：没有主管、没有合并执行配置，其余不变。
2. **已有 v2 目录**：直接升级，不需要迁移命令。中枢和节点一起升级；**远程节点必须同一次升级**，旧节点为主管预留的两个领取循环会带 `slots`，新中枢不认识这个字段，会一直报错重试；普通领取不受影响。
3. **`raindown doctor`** 多一条提示，列出可以删掉的旧配置；不删也能用。
4. **策略里交给主管判断的命令**改为每次问本人。想恢复自动放行，要自己写 `auto` 规则。
5. **收件箱**里主管的旧条目还在，只能看和忽略；以前压着没推的卡住会推送一次。
6. **命令**：`raindown ask`、`raindown supervisor` 按未知命令处理；Telegram `/ask` 回复帮助。
7. **旧任务页和历史**照常看；由主管建的旧任务不会被合并请求上的评论自动恢复，评论进收件箱。
8. **更早的目录**：现在就打不开，不变。
9. **退回旧版**：账本没有改过，旧版能直接打开；升级后没有新增事件类型。`node.yaml`、策略等文件也没有被改写。

## Risks / Trade-offs

- **删掉混在主管测试里的通用断言** → 第 1 节先把它们搬出来（推送条件、推送环境、`verify` 白名单、审查准备），搬完才允许整文件删。
- **旧账本重建失败** → 第 1 节用删除前的真实代码生成样本并存进仓库；之后每节都跑它。
- **策略放宽** → 第 5 节用"更宽的自动规则 + 更具体的主管规则"做反例测试。
- **误伤角色叫醒** → 规格与任务都点名不许碰的文件；第 9 节查这些文件的差异为空。
- **守卫表的行数、工具数、接口数会变** → 以第 7 节实测为准，不在规划里写死。

## 轻量预算

不加进程、端口、定时器、表、配置项、依赖、工具或接口；减 11 个接口、7 个工具、2 个命令、1 组定时器。新增的只有一条体检提示和旧配置的两处宽容读取，它们各自防的事故写在 D4。
