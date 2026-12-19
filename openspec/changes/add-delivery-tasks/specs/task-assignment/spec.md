# Spec Delta

## MODIFIED Requirements

### Requirement: 派工记录
托管任务 SHALL 拥有按时间排列的派工列表，每次派工记录执行器、节点、开始与结束时间、结束原因和最后一次上报。托管任务的 `attempt` 等于派工数。现有的租约过期重排与带回复重排 MUST 表现为同一任务下的新派工。交付任务没有派工：它的历史是领取记录与结果单（见 delivery-tasks），领取不增加 `attempt`。

#### Scenario: 查看派工
- **WHEN** 用户执行 `raindown task show <id>`，该托管任务经历过一次崩溃和一次重试
- **THEN** 输出列出两次派工及各自的结束原因

#### Scenario: 交付任务没有派工
- **WHEN** 用户执行 `raindown task show <id>`，该交付任务被领取、失败、重试后再次领取
- **THEN** 输出列出两条领取记录，没有派工，`attempt` 不因领取增加

### Requirement: 重试
系统 SHALL 提供 `task_retry` 操作。托管任务：只有 `blocked`（原因为 `crashed`、`node_lost`、`workdir_missing`、`other`）或 `failed` 的任务可以重试；重试结束当前派工并新建派工，沿用原任务的工作目录、分支与 PR；满足原重试条件时用户总可以重试，supervisor 只能重试本 workspace 中由它的唤醒链派生的任务。交付任务：只有 `failed` 的可以重试，只有使用者本人可以重试；重试让任务回到 `queued`，不产生派工，需要重新领取。

#### Scenario: 重跑崩溃的审查
- **WHEN** 审查任务因执行器崩溃处于 `blocked(crashed)`，supervisor 调用 `task_retry`
- **THEN** 同一审查任务新建派工重新运行，不产生第二个审查任务，合并资格检查不再因"同一 PR 有未结束的审查"而被另一个任务挡住

#### Scenario: 卡住的交付任务不能重试
- **WHEN** 使用者对一张 `blocked` 的交付任务调用 `task_retry`
- **THEN** 返回 `invalid_transition`，任务保持 `blocked`，账本不新增事件
