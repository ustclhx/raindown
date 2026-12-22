# task-stage Specification

## Purpose
用"任务现在在等谁、等什么"的统一阶段回答用户最关心的问题，让 CLI、收件箱与以后的 Web 端对同一事实给出同一说法。

## Requirements

### Requirement: 阶段派生
系统 SHALL 由账本事实为每个未结束的任务派生唯一的阶段。

托管任务已请求取消时，有活动派工为工作中，否则为排队；其余按以下顺序取第一条满足的：
1. 等人授权：`blocked(awaiting_approval)` 且未委托或委托已转交用户；
2. 等人回答：`blocked(question)` 且未委托或委托已转交用户；
3. 等 supervisor：卡住且有进行中的代回复委托；
4. 等人审阅：最新上报为 `ready` 且有待审交付物；
5. 受阻：其他原因的 `blocked`，且此后没有用户或 supervisor 的回复；
6. 排队：`queued` 优先；
7. 没有活动派工时：已结束且仍有订阅为空闲，其余为排队；
8. 工作中：其他。

交付任务的阶段见"交付任务的阶段"。

阶段 MUST 只由账本派生，不另存状态。

#### Scenario: 委托中的授权
- **WHEN** 一个任务 `blocked(awaiting_approval)` 且已委托给 supervisor、尚未超时
- **THEN** 阶段为"等 supervisor"，而不是"等人授权"

### Requirement: 阶段的展示
`raindown task list`、`raindown task show`、收件箱条目与 `raindown supervisor status` SHALL 显示阶段名称；`raindown task list` MUST 支持按阶段过滤，并默认把"等人……"的任务排在最前。

#### Scenario: 只看等我的任务
- **WHEN** 用户执行 `raindown task list --stage waiting-human`
- **THEN** 只列出阶段为等人授权、等人回答或等人审阅的任务，托管任务与交付任务都在其中

#### Scenario: 只看待领的任务
- **WHEN** 用户执行 `raindown task list --stage unclaimed`
- **THEN** 只列出尚未被领取的交付任务，不包括排队中的托管任务

### Requirement: 交付任务的阶段
交付任务的阶段 SHALL 在托管任务的派工判断之前单独判定，按以下顺序取第一条满足的：
1. 等你安排：`blocked` 且原因为领取到期（`waiting-human-reassign`）；
2. 等人回答：`blocked`（提问或其他原因的卡住）；
3. 等你安排：`queued` 且已记下没人来领（`pickup_overdue_seq` 不为空；复用领取到期的阶段分组，但说明写"通知后没人来领"，不写"领取已到截止时间"）；
4. 待领：`queued`；
5. 等人审阅：`verifying` 且最新一份结果单有需要人看的检查、尚未签收或退回（只看最新一份，已退回或已作废的旧结果单不影响）；
6. 工作中：其他。

#### Scenario: 没人领的交付任务
- **WHEN** 一张交付任务刚建好，没有任何派工与领取
- **THEN** 阶段为"待领"（`unclaimed`），而不是"排队"

#### Scenario: 交付任务等验收
- **WHEN** 一张交付任务的第一份结果单被退回，第二份已入账、人工确认尚未处理
- **THEN** 阶段为"等人审阅"；第二份入账之前（第一份已退回、任务在 `running`）阶段为"工作中"

#### Scenario: 领取到期
- **WHEN** 角色的领取到了截止时间，中枢写入领取到期事件
- **THEN** 阶段为"等你安排"，网页与命令行都显示这四个字，不显示"等人回答"；到期前有一条没回答的提问时也是"等你安排"

#### Scenario: 通知了没人来领
- **WHEN** 一张指给收通知角色的待领任务写入了没人来领的事件
- **THEN** 网页任务页、看板和命令行都显示"等你安排"，说明是"通知后没人来领"，不出现"领取已到截止时间"；进"等你"一列；之后被指派的角色领走，阶段变成"工作中"

### Requirement: 看板分列
系统 SHALL 由阶段与状态把任务分到看板的四列之一：等你（等人授权、等人回答、等人审阅、等你安排）、待领（待领与排队）、进行中（其他未结束的阶段）、完成（`done`、`failed`、`cancelled`）。分列 MUST 只由阶段与状态计算，不另存。

#### Scenario: 卡住的交付任务
- **WHEN** 交付任务的领取人分别以提问和其他原因报卡住
- **THEN** 两种情况下任务都在"等你"一列；使用者回答后任务移到"进行中"

#### Scenario: 到期的任务
- **WHEN** 角色的领取到期
- **THEN** 任务在"等你"一列；使用者把它转给另一个角色后移到"进行中"，放回待领后移到"待领"
