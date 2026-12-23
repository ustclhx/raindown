# Proposal

## Why

v0.8 没有"主管"这一层（`docs/prd.md` §17）。替代能力已经做完：角色提建议、程序算日报、知识巡检、决策到期判定。旧主管现在没人用，却是仓库里最大的一块包袱：常驻调度、代答代批、费用统计、两套工具、命令行和 Telegram 指令、提示词模板，另有约 316 个文件（不含归档的变更和生成的 `schemas/`）提到它。每加一个功能都要问一遍"主管怎么办"，守卫表、鉴权、策略、阶段、收件箱、任务合同里都有它的分支。

不做会坏什么：上面这些分支会一直跟着新功能长；新装的目录还会得到一份没人维护的主管配置，而且 `supervisor.enabled` 缺省是开的。

## What Changes

- **关掉全部入口**：`raindown supervisor`、`raindown ask`、Telegram `/ask`、11 个相关中枢接口、六个主管工具（`supervisor_task_propose`、`ask_user`、`decision_review`、`pr_merge_request`、`patrol_report`、`task_respond`）和 `brief_update`。**BREAKING**
- **删掉中枢里的主管**：唤醒调度、委托与代答代批、只记录不执行的观察模式、对比报告、费用、简报笔记、唤醒凭证。
- **合并请求那条路一起删**（使用者 2026-12-23 决定）：主管发起、本人批准、节点合并托管任务的合并请求，不保留，也不改成别的入口。`pr-merge` 执行器、`merger` 执行配置、合并资格核对、合并条目全部删除。**BREAKING**
- **卡住一律交给本人**：没有委托、没有暂缓推送。worker 交回的合并请求评论、没有任务接收的评论改为进收件箱。
- **旧策略不放宽权限**：`level: supervisor` 的旧规则按"等本人批"生效并给出警告，不当作写错跳过。
- **旧账本照常打开**：旧事件原样保留，重建只留一种事件和一种回复来源的处理；旧条目只能看和忽略。
- **节点**：去掉预留槽、唤醒凭证、代批复核；领任务、隔离、恢复、审查准备、推送环境核对都不变。
- **新目录**不再生成主管、合并的执行配置和示例规则。
- 规格 `supervisor`、`task-proposal` 整份删除；`docs/supervisor.md` 删除，PRD §17 改成"已删除"。

## 不做

- 不删托管任务、节点、隔离、任务恢复、合并请求订阅与轮询、`inputs.review` 审查任务（谁在用见 design D3、D5）。
- 不迁移、不改写、不清理旧账本里的事件，不删使用者目录里的任何文件。
- 不加开关、不留兼容入口、不做"主管的替代品"。
- 不碰角色叫醒（`hub/src/wake/`、`wake_plan`、`principals/wake.ts`）：名字像，是另一套东西。
- 不处理 v2 之前的账本：现在就会拒绝打开，行为不变。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- 整份删除：`supervisor`、`task-proposal`。
- `pr-acceptance`：只剩审查结论怎么产生这一条，触发条件不再看项目配置。
- `inbox`：停用四种来源，卡住不再暂缓推送。
- `policy-engine`：去掉主管档位；旧规则按等本人批处理。
- `role-config`：去掉 `supervisor`、`merge` 两类；旧文件给"可以删除"的提示。
- `knowledge-access`、`executor-claude-sdk`、`role-session`：去掉主管工具与唤醒会话。
- `node-protocol`：去掉预留槽与代批职责，推送环境核对单独成条。
- `task-ledger`：旧主管事件与任务怎么读；非使用者建任务的验收命令（从 `supervisor` 规格搬来，规则不变）。
- `task-mandate`、`task-stage`、`task-assignment`、`worker-report`、`pr-subscription`、`context-pointers`、`telegram-channel`、`scheduler`、`role-visibility`：去掉主管一支。
- 只改措辞：`automation-rules`、`delivery-tasks`、`demo-environment`、`harness-adapter`、`hub-daemon`、`knowledge-review`、`provenance`、`research-isolation`、`role-wake`。

规格增量按 `add-reviewed-knowledge`、`add-decision-outcomes` 归档之后的文字写。**这两份必须先归档**，否则归档本变更时找不到要改的段落。

## Impact

- **规模（估算）**：整文件删除实数为源码 7,709 行、测试 15,462 行；加上大文件里的分支，预计净删源码约 1.2 万行、测试约 1.7 万行，动约 320 个手写文件。`schemas/` 重新生成，行数另算。
- **接口**：删 11 个中枢接口、7 个 MCP 工具、2 个命令、1 条 Telegram 指令。
- **数据**：账本不迁移；数据库不改表、不删列（空着）。
- **依赖**：不增不减。
- **文档**：删 `docs/supervisor.md`、`docs/briefs.md` 改短；改 `executors`、`hub-auth`（生成）、`inbox`、`daemon`、`suggestions`、`harness-setup`、`knowledge`、`telegram`、`demo`、`prd` 与 `packages/core/src/policy/README.md`。
