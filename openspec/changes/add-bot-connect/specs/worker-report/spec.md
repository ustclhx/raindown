# worker-report 增量

## MODIFIED Requirements

### Requirement: 角色会话的上报
角色会话 SHALL 用同一个上报工具 `raindown_report` 对交付任务交结果单、提问、报卡住、报失败，每次带领取编号，四种都可带重发号。上报被拒为 `claim_inactive` 时，返回的说明 MUST 让工具知道这张任务已经不归它、应当停手，`details.reason` 写结束原因；结束原因是换手、到期或被接手时 MUST NOT 附带"重新领取"的提示，只有报失败、取消后的才保留原提示。上报接口 MUST 先判断任务对这个角色是否可见，看不到的、托管的与不存在的返回相同的 `not_found`，再解析请求体。

#### Scenario: 换手后上报
- **WHEN** 角色的任务被使用者接管后，角色再调用 `raindown_report` 交结果单
- **THEN** 返回 `claim_inactive`，说明写"这张任务已经交给别人了，不再归你。请停手，不要再改动它的任何产出"

#### Scenario: 角色上报托管任务
- **WHEN** 角色经真实上报接口分别带一张托管任务、一张不存在的任务、一张别的项目的任务的编号上报，其中一次请求体格式不对
- **THEN** 都返回 `not_found`，除请求编号外响应相同

#### Scenario: 到期后上报
- **WHEN** 角色的领取到期后，它调用 `raindown_report` 提问
- **THEN** 返回 `claim_inactive`，说明写"领取已过截止时间，任务已交还使用者安排。请停手"，没有"重新领取"的提示，任务状态不变
