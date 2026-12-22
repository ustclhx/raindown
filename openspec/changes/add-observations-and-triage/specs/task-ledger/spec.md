## MODIFIED Requirements

### Requirement: 入队事件的叫醒计划
`task.created`（交付任务）、`task.requeued`、`task.handed_off`（`release`）SHALL 可带可选字段 `wake_plan{ role, pickup_minutes }`，由中枢计算、调用方不能提供。账本 MUST 只按事件与已有历史校验：只能出现在交付任务上；`role` 等于合同指派（`release` 时等于原合同指派）；事件写入者是 `user`，或写入者是 `hub` 且这条 `task.created` 带 `automation`；`pickup_minutes` 为 1–1440 的整数；试单对照任务不能带；`task.handed_off` 的 `takeover`、`reassign` 不能带。校验器只核对可重放的历史事实，MUST 不要求旧事件补这个字段，也不凭历史推断当年角色文件的内容；没有这个字段的旧事件照常重放。建任务、重试、换手三个外部请求的模式保持严格，夹带 `wake_plan` 的请求 MUST 被拒。

#### Scenario: 不合规的叫醒计划
- **WHEN** 测试分别构造：任务没有指派却带它、`role` 与指派不同、`takeover` 或 `reassign` 带它、写入者是角色或其他非本人身份、托管任务带它、对照任务带它、分钟数为 0、1441 或小数
- **THEN** 都被账本拒绝，账本序号不变

#### Scenario: 请求里夹带叫醒计划
- **WHEN** 使用者分别向建任务、重试、换手（`release`）三个接口发真实请求，请求体里多一个 `wake_plan`
- **THEN** 三个都按请求格式错误被拒，账本序号不变；正向对照：去掉这个字段后请求成功

#### Scenario: 旧账本
- **WHEN** 用升级前生成的账本（没有任何 `wake_plan`）启动并重建投影
- **THEN** 启动成功，重建前后投影相同

#### Scenario: 自动化开的任务带叫醒计划
- **WHEN** 测试分别构造：写入者 hub、带 `automation` 的 `task.created` 带 `wake_plan`；写入者 hub、不带 `automation` 的带 `wake_plan`
- **THEN** 前者被接受，后者被拒绝

## ADDED Requirements

### Requirement: 观察、自动化、建议与日报事件
账本 SHALL 认识九种新事件：`observation.crossed`、`observation.recovered`、`task.observed`、`automation.fired`、`suggestion.created`、`suggestion.approved`、`suggestion.rejected`、`suggestion.superseded`、`report.daily`。每种事件的载荷模式严格，写入者限定（观察、自动化与日报只能是 `hub`；提建议与撤换只能是提建议的角色；批准与驳回只能是 `user`），并只按账本与投影校验：同一状态键先越线才能恢复、`opened` 的任务确实带对应分组的 `automation`、建议只能被处理一次、同一日期只有一份日报。事件里 MUST NOT 出现采样的原文或数值以外的外部内容；越线事件只记采样编号（最多 10 个）。

#### Scenario: 不合规的观察事件
- **WHEN** 测试分别构造：角色写 `observation.crossed`、状态键当前已越线时再写越线、没有越线就写恢复、`opened` 指向不带 `automation` 的任务、同一日期第二份日报
- **THEN** 都被账本拒绝，账本序号不变

### Requirement: 任务合同上的自动化字段
`task.created` SHALL 可带中枢计算的可选字段 `readonly`、`automation{ role, rule, open, group }`、`review_of{ task, submission_id }`、`provenance`、`suggestion{ id, fingerprint }`；`readonly`、`automation`、`review_of`、`provenance` 只有写入者 `hub` 能带（使用者批准建议建的任务不带来源标记，这就是"人审摘标记"），`suggestion` 只有写入者 `user` 能带，且同一批里必须有对应的 `suggestion.approved`。建任务、重试、换手的外部请求夹带这些字段 MUST 被拒。旧事件没有这些字段时照常重放。

#### Scenario: 请求夹带自动化字段
- **WHEN** 使用者建任务的请求体带 `readonly: true` 或 `automation`
- **THEN** 按请求格式错误被拒，账本序号不变

### Requirement: 新增的投影可重建
投影 `monitor_states`、`suggestions`、`daily_reports` 以及 `tasks` 的 `readonly`、`automation_group`、`external` 三列 SHALL 只由账本事件算出，删掉重建后与重建前逐行相同。

#### Scenario: 重建
- **WHEN** 跑完一组含越线、恢复、建议、日报的账本后删掉投影重建
- **THEN** 重建前后逐行相同
