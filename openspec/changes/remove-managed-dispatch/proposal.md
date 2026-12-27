# Proposal

## Why

bot 一律在它自己的平台上跑，Raindown 只通知角色来领活、收结果、管进度和知识（使用者 2026-12 决定）。中枢自己启动 agent 的那一套——托管任务、节点、执行器——没人在用，却占着仓库近三分之一的代码，还多一个常驻服务。

不删会坏什么：任务有两种，每个页面、接口、权限表都要写两遍；每加一个功能都要再替没人用的那种想一遍；装好之后多一个常驻程序、多几百兆依赖。

## What Changes

- **删掉中枢自己启动 agent 的整套**：节点和它的常驻服务、三种执行器、读写隔离、派工、租约、卡住判断、验收命令、合并请求的订阅与跟随、执行配置。**BREAKING**
- **任务只剩交付任务一种**：由人或角色领取、交结果单。流程、页面、提醒都不变。
- **策略只剩一个用处**：建任务时记进授权依据，不拦任何事。规范不能再写"由策略检查"，只能写检查器。**BREAKING**
- **去掉的命令**：`node start`、`node list`、`policy check`、`task create`、`task unsubscribe`、`hub token issue`；`mcp --task`、`task reply --approve/--deny`、`task list --kind/--pr`。**BREAKING**
- **回复任务的接口变了形状**：`POST /v1/tasks/:id/reply` 的请求去掉 `kind`（只剩文字回复，带了就拒绝），响应去掉 `requeued`（回复当场生效，不再重新排队）。直接调接口的要一起改，命令行和网页已经改好。**BREAKING**
- **升级会卸掉以前装的节点服务**，之后只剩中枢一个服务。
- **旧账本照常打开**：里面的 `node.registered` 照常读过，不影响结果。

## 不做

- 不改交付任务、角色、叫醒、数据源、自动化、日报、知识、bot 存档与进度、平台上的点头。
- 不写迁移，不留开关，不删数据目录里已有的旧配置文件。
- 不去掉 `config/policies.yaml` 的授权记录：它是交付任务现有的留痕。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- 整份删除：`executor-claude-sdk`、`executor-codex-exec`、`executor-codex-orca`、`harness-adapter`、`node-protocol`、`policy-engine`、`pr-acceptance`、`pr-subscription`、`role-config`、`stuck-detection`、`task-assignment`、`task-verification`、`worker-isolation`。
- 规则有变：`task-ledger`、`task-mandate`、`task-stage`、`task-interaction`、`worker-report`、`delivery-tasks`、`inbox`、`hub-daemon`、`raindown-home`、`knowledge-access`、`knowledge-tiers`、`norm-delivery`、`context-pointers`、`task-board-web`、`telegram-channel`、`role-session`、`role-visibility`、`role-identity`。
- 只去掉旧说法：`automation-rules`、`daily-report`、`demo-environment`、`knowledge-evolution`、`knowledge-patrol`、`knowledge-review`、`research-isolation`、`role-network-entry`、`role-onboarding`、`role-wake`、`secret-hygiene`。

## Impact

- **规模**：见 design D8 的实测数。
- **数据**：账本去掉六张旧投影表，按现有的结构升级办法从事件重建，事件一条不动。中枢升级时不另做备份：要退回旧版，用安装说明里升级步骤先复制的那份数据目录。
- **依赖**：去掉 `packages/node` 和它带的 Claude 组件。
