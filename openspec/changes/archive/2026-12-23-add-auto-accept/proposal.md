# Proposal

## Why

现在每张任务交了结果都要本人点一次签收。使用者平时在 bot 自己的平台上干活，回来再点一次是重复劳动。使用者定的规则：普通的活查过就算完成，不对再退回；只有后果大的事才要本人点头。

## What Changes

- 结果单交齐、中枢的检查都过了，任务直接完成，标"自动完成，未经本人确认"，不进"等你"，不推送，日报列一行。
- 下面几种仍等本人签收：建任务时选了"我要亲自看"；交付约定里写了人工确认；中枢取证没通过或没测成。
- 自动完成的任务本人可以随时一键退回，退回后原来的角色还能接就指给它，否则由本人重新安排。
- 上线发布、花钱、对外发消息、删数据、改权限或密钥、改规范和技能：不变，仍在动手之前按现有的提问和批准由本人点头，自动完成不代表批准了这些动作。Raindown 只能管经过它的动作；bot 在自己平台上直接做的，由平台的权限管。
- 自带的"通用交付"约定不再要求人工确认。

## 不加会坏什么

- "自动完成"与"本人签收"分开记：混在一起，角色经验和成效会把没人看过的结果当成本人认可的。

## 不做

- 用模型判断结果好不好；让角色自己签收；逐项目、逐角色的签收设置；自动合并或发布。

## Impact

- 规格：delivery-tasks，以及现行规格里写着"都要签收"的各处（deliverable-spec、task-ledger、task-stage、task-board-web、suggestions、automation-rules、post-delivery-review、norm-delivery、role-visibility、role-session、role-wake、inbox、daily-report、task-assignment）。代码：`packages/core`（合同、账本事件与状态、约定）、`packages/hub`（交付服务、看板、任务页、日报）、`packages/cli`。
- 文档：`docs/prd.md` §2 第 5 条、§8、§12 及相关说明。
