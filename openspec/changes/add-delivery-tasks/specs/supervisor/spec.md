# Spec Delta

## ADDED Requirements

### Requirement: supervisor 只处理托管任务
supervisor 的代答候选、唤醒输入、投影统计与报告分类 SHALL 只处理托管任务。交付任务的卡住事件带 `no_delegate: true`，代答候选判定也 MUST 显式排除交付任务；交付任务的提问 MUST 直达使用者，不触发 supervisor 唤醒、不被代答；报告 MUST NOT 把交付任务归为"未知执行器"。

#### Scenario: 启用代答的项目里交付任务提问
- **WHEN** 一个启用了代答的 workspace 里，交付任务的领取人提问，同一 workspace 的托管任务也提问
- **THEN** 交付任务的条目直接推送给使用者，没有 `task.reply_delegated`、没有 reply 唤醒；托管任务照旧被委托

#### Scenario: reply 唤醒不能建交付任务
- **WHEN** 一次 reply 唤醒中 supervisor 调用 `task_create`（建交付任务）
- **THEN** 返回 `reply_only_wake`，不创建任务
