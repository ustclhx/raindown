## MODIFIED Requirements

### Requirement: 交付任务的回复
使用者回复卡住的交付任务时，中枢 SHALL 在同一批里写 `task.replied` 与带 `reply_id` 的 `task.unblocked`，任务直接回到 `running`，领取不变，回复随即视为已送达；MUST NOT 重新排队。领取人经 `task show` 看到问题与回答。只有使用者本人能回复。

#### Scenario: 回答交付任务的提问
- **WHEN** 交付任务的领取人带 A、B 两个选项提问，使用者回复 A
- **THEN** 账本同一批写入 `task.replied` 与 `task.unblocked`，任务回到 `running`，领取编号不变，没有 `task.requeued`，`task show` 显示问题、选项与回答，对应收件箱条目关闭

## REMOVED Requirements

### Requirement: 送达与恢复
**Reason**: 中枢不再自己启动 agent：bot 在各自的平台上跑，任务一律由人或角色领取。
**Migration**: 交付任务的回复见"交付任务的回复"。

### Requirement: 审批答复不能用于提问
**Reason**: 没有等待批准的任务了，回复只有文字一种。
**Migration**: 无。
