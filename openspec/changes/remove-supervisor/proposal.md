# Proposal

## Why

v0.8 没有"主管"这一层（`docs/prd.md` §17），替代能力已经做完：角色提建议、程序算日报、知识巡检、决策到期判定。旧主管没人在用，却是仓库里最大的一块包袱：常驻调度、代答代批、费用统计、合并托管任务的合并请求，加上鉴权、策略、收件箱、任务合同里到处都有的分支。

不删会坏什么：每加一个功能都要再替主管想一遍；新装的目录还会带出一份没人维护的主管配置，而且缺省就是开的。

## What Changes

- **新目录不再生成**主管与合并的执行配置和示例规则。单独先做：使用者可能在其余部分删完之前就部署。
- **删掉主管**：唤醒调度、委托、代答代批、只记录不执行的观察模式、报告、费用、简报笔记、唤醒凭证；命令 `raindown supervisor`、`raindown ask`，Telegram `/ask`，11 个中枢接口，7 个 MCP 工具。**BREAKING**
- **合并请求那条路一起删**（使用者 2026-12-23 决定）：主管发起、本人批准、节点合并托管任务的合并请求，不改成别的入口。**BREAKING**
- **卡住一律交给本人**；worker 交回的评论、没有任务接收的评论进收件箱。
- **策略里不认识的档位按"要本人批"处理并报错**，不再跳过整条规则。这是通用规则，不只针对主管。
- **不写任何兼容**：没有要重放、升级或兜住的主管历史（design D1）。

## 不做

- 不删托管任务、节点、隔离、任务恢复、合并请求订阅与轮询、只读的审查任务。
- 不做旧账本兼读、旧配置翻译、升级收尾、体检里的升级提示。
- 不碰角色叫醒（`hub/src/wake/`、`principals/wake.ts`、`wake_plan`）：名字像，是另一套。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- 整份删除：`supervisor`、`task-proposal`。
- 规则有变：`pr-acceptance`、`inbox`、`policy-engine`、`role-config`、`knowledge-access`、`knowledge-tiers`、`executor-claude-sdk`、`role-session`、`node-protocol`、`task-ledger`、`task-mandate`、`task-stage`、`task-assignment`、`worker-report`、`pr-subscription`、`context-pointers`、`telegram-channel`、`scheduler`、`role-visibility`、`delivery-tasks`。
- 只改措辞：`automation-rules`、`demo-environment`、`harness-adapter`、`hub-daemon`、`knowledge-review`、`provenance`、`research-isolation`、`role-wake`。

增量按 `add-decision-outcomes` 归档之后的文字写。它没归档只影响 `inbox` 里一条的措辞和本变更最后的归档，不挡代码。

## Impact

- **规模（估算）**：整个删掉的文件实数为源码 7,709 行、测试 15,462 行；加上大文件里的分支，预计净删源码约 1.3 万行、测试约 1.6 万行，动约 300 个手写文件。`schemas/` 重新生成，另算。
- **数据**：没有迁移。账本表去掉主管专用的列，新目录直接按新表建。
- **依赖**：不增不减。
