# Spec Delta

## ADDED Requirements

### Requirement: 角色会话的上报
角色会话 SHALL 用同一个上报工具 `raindown_report` 对交付任务交结果单、提问、报卡住、报失败，每次带领取编号。上报被拒为 `claim_inactive` 时，返回的说明 MUST 让工具知道这张任务已经不归它、应当停手，`details.reason` 写结束原因。

#### Scenario: 换手后上报
- **WHEN** 角色的任务被使用者接管后，角色再调用 `raindown_report` 交结果单
- **THEN** 返回 `claim_inactive`，说明写"这张任务已经交给别人了，不再归你。请停手，不要再改动它的任何产出"

#### Scenario: 角色上报托管任务
- **WHEN** 角色调用 `raindown_report` 时带一张托管任务的编号
- **THEN** 返回 `not_found`，与任务不存在相同
