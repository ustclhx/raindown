## MODIFIED Requirements

### Requirement: 重试
系统 SHALL 提供 `task_retry` 操作。托管任务：只有 `blocked`（原因为 `crashed`、`node_lost`、`workdir_missing`、`other`）或 `failed` 的任务可以重试；重试结束当前派工并新建派工，沿用原任务的工作目录、分支与 PR；只有使用者本人可以重试。交付任务：只有 `failed` 的可以重试，只有使用者本人可以重试；重试让任务回到 `queued`，不产生派工，需要重新领取。

#### Scenario: 重跑崩溃的审查
- **WHEN** 审查任务因执行器崩溃处于 `blocked(crashed)`，本人调用 `task_retry`
- **THEN** 同一审查任务新建派工重新运行，不产生第二个审查任务

#### Scenario: 卡住的交付任务不能重试
- **WHEN** 使用者对一张 `blocked` 的交付任务调用 `task_retry`
- **THEN** 返回 `invalid_transition`，任务保持 `blocked`，账本不新增事件
