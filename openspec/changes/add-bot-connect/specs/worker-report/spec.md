# worker-report 增量

## ADDED Requirements

### Requirement: 重发号与被接手后的上报
角色会话用 `raindown_report` 交结果单、提问、报卡住、报失败时 SHALL 都可以带重发号（见 delivery-tasks"每种上报都能带重发号"）。领取因为被接手而结束时，上报返回 `claim_inactive`，说明 MUST 让工具知道这张任务已经由新的领取在做、应当停手，`details.reason` 写 `reclaimed`；与换手、到期一样，MUST NOT 附带"重新领取"的提示。

#### Scenario: 被接手后上报
- **WHEN** 会话甲领了任务，会话乙用同一个角色接手，甲再用旧编号调用 `raindown_report` 交结果单
- **THEN** 返回 `claim_inactive`，说明让它停手，没有"重新领取"的提示，任务状态不变
