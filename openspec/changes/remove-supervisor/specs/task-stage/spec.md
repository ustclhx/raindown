## MODIFIED Requirements

### Requirement: 阶段的展示
`raindown task list`、`raindown task show` 与收件箱条目 SHALL 显示阶段名称；`raindown task list` MUST 支持按阶段过滤，并默认把"等人……"的任务排在最前。

#### Scenario: 只看等我的任务
- **WHEN** 用户执行 `raindown task list --stage waiting-human`
- **THEN** 只列出阶段为等人授权、等人回答或等人审阅的任务，托管任务与交付任务都在其中

#### Scenario: 只看待领的任务
- **WHEN** 用户执行 `raindown task list --stage unclaimed`
- **THEN** 只列出尚未被领取的交付任务，不包括排队中的托管任务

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
4. 受阻：其他原因的 `blocked`，且此后没有用户的回复；
5. 排队：`queued` 优先；
6. 没有活动派工时：已结束且仍有订阅为空闲，其余为排队；
7. 工作中：其他。

交付任务的阶段见"交付任务的阶段"。

阶段 MUST 只由账本派生，不另存状态。

#### Scenario: 升级前委托过的授权
- **WHEN** 旧账本里一个任务 `blocked(awaiting_approval)`，最后一条相关事件是委托给主管
- **THEN** 阶段为"等人授权"
