# Spec Delta

## MODIFIED Requirements

### Requirement: supervisor 只能回复委托给它的卡住
除 `task_respond` 外，supervisor 身份 MUST NOT 能回复任务、批准或驳回审批、接受或驳回任何提案、签收或退回结果单、批准合并；这些请求 MUST 由中枢按身份拒绝（直连 HTTP 时 403 `user_only`）。其中回复、签收、退回、接受与驳回提案属于只给本人的操作，不出现在 supervisor 的 MCP 会话里，按名调用返回 `unknown_tool`。`task_respond` MUST 只作用于当前委托给 supervisor、尚未转交或过期的那一次卡住。

#### Scenario: 用通用接口批准
- **WHEN** supervisor 用自己的唤醒令牌直连 `POST /v1/tasks/<id>/reply` 批准，或在 MCP 会话里按名调用 `task_reply`
- **THEN** 前者返回 403 `user_only`，后者返回 `unknown_tool`，都不写事件

#### Scenario: 回复未委托的卡住
- **WHEN** supervisor 对一个策略判定为 `user` 的授权请求调用 `task_respond approve`
- **THEN** 返回 `not_delegated`，任务保持 `blocked`

## ADDED Requirements

### Requirement: supervisor 只处理托管任务
supervisor 的代答候选、唤醒输入、投影统计与报告分类 SHALL 只处理托管任务。交付任务的卡住事件带 `no_delegate: true`，代答候选判定也 MUST 显式排除交付任务；交付任务的提问 MUST 直达使用者，不触发 supervisor 唤醒、不被代答；报告 MUST NOT 把交付任务归为"未知执行器"。

#### Scenario: 启用代答的项目里交付任务提问
- **WHEN** 一个启用了代答的 workspace 里，交付任务的领取人提问，同一 workspace 的托管任务也提问
- **THEN** 交付任务的条目直接推送给使用者，没有 `task.reply_delegated`、没有 reply 唤醒；托管任务照旧被委托

#### Scenario: reply 唤醒不能建交付任务
- **WHEN** 一次 reply 唤醒中 supervisor 分别经绑定的 MCP 工具与直连 HTTP 调用 `task_create_managed`、`task_create`（建交付任务）与 `brief_update`
- **THEN** 都返回 `reply_only_wake`（先于 `user_only`），不创建任务、不写简报

#### Scenario: 交付任务不进主管统计
- **WHEN** 同一 workspace 有托管任务与交付任务，生成主管的报告与投影统计
- **THEN** 报告与统计只计托管任务，交付任务不被归为"未知执行器"
