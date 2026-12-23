## MODIFIED Requirements

### Requirement: 阶段的展示
`raindown task list`、`raindown task show` 与收件箱条目 SHALL 显示阶段名称；`raindown task list` MUST 支持按阶段过滤，并默认把"等人……"的任务排在最前。

#### Scenario: 只看等我的任务
- **WHEN** 用户执行 `raindown task list --stage waiting-human`
- **THEN** 只列出阶段为等人授权、等人回答、等人审阅、等你安排或受阻的任务，托管任务与交付任务都在其中

#### Scenario: 只看待领的任务
- **WHEN** 用户执行 `raindown task list --stage unclaimed`
- **THEN** 只列出尚未被领取的交付任务，不包括排队中的托管任务

### Requirement: 看板分列
系统 SHALL 由阶段与状态把任务分到看板的四列之一：等你（等人授权、等人回答、等人审阅、等你安排、受阻）、待领（待领与排队）、进行中（其他未结束的阶段）、完成（`done`、`failed`、`cancelled`）。分列 MUST 只由阶段与状态计算，不另存。

#### Scenario: 卡住的交付任务
- **WHEN** 交付任务的领取人分别以提问和其他原因报卡住
- **THEN** 两种情况下任务都在"等你"一列；使用者回答后任务移到"进行中"

#### Scenario: 到期的任务
- **WHEN** 角色的领取到期
- **THEN** 任务在"等你"一列；使用者把它转给另一个角色后移到"进行中"，放回待领后移到"待领"

#### Scenario: 托管任务崩溃
- **WHEN** 托管任务的执行器退出，任务卡住，阶段为"受阻"
- **THEN** 任务在"等你"一列，`raindown task list --stage waiting-human` 列得出它；使用者回复或重试后它离开"等你"；已请求取消的不在"等你"

## REMOVED Requirements

### Requirement: 阶段派生
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"阶段的派生规则"，与主管无关的规则和场景原样保留。

## ADDED Requirements

### Requirement: 阶段的派生规则
系统 SHALL 由账本事实为每个未结束的任务派生唯一的阶段。

托管任务已请求取消时，有活动派工为工作中，否则为排队；其余按以下顺序取第一条满足的：
1. 等人授权：`blocked(awaiting_approval)`；
2. 等人回答：`blocked(question)`；
3. 等人审阅：最新上报为 `ready` 且有待审交付物；
4. 受阻：其他原因的 `blocked`；
5. 排队：`queued` 优先；
6. 没有活动派工时：已结束且仍有订阅为空闲，其余为排队；
7. 工作中：其他。

卡住之后用户已经回复、还在送达时，前两条和受阻都不算：有活动派工为工作中，否则为排队；被节点拒收、没有送到的回复不算已回复。

交付任务的阶段见"交付任务的阶段"。

阶段 MUST 只由账本派生，不另存状态。

#### Scenario: 等人授权
- **WHEN** 一个任务 `blocked(awaiting_approval)`
- **THEN** 阶段为"等人授权"
