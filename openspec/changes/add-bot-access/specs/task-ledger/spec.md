## ADDED Requirements

### Requirement: 没人来领的事件
账本 SHALL 有事件 `task.pickup_overdue`，写入者只能是中枢，载荷为 `queued_seq`（让任务最近一次进入待领的那条事件的序号）、`roles`（当时在等的收通知角色，排序去重，1–64 个；本变更里在等的只有任务的 `assignee`，实际只会有一个）、`pickup_minutes`（在等角色的等待时长，多个时取最短）。账本 MUST 只按事件自身的值校验：任务是交付任务、不是试单、当前 `queued`；`queued_seq` 等于最近一次进入待领（新建、重试回到待领、放回待领）的事件；这次待领期间还没有过这种事件；事件时间不早于那条事件的时间加 `pickup_minutes` 分钟。它不改变任务状态；投影 `tasks.pickup_overdue_at`（可为空的列，经现有的补列清单加到已有账本上）记下事件时间，任务离开待领时清空。中枢每 30 秒检查一次（启动时先查一次），用现读的角色文件和与"有活"相同的规则算出在等的收通知角色；判定 MUST 不读任何叫醒结果。

#### Scenario: 通知了没人来领
- **WHEN** 收通知角色 a 的 `pickup_minutes` 为 1，使用者建一张指给 a 的任务，a 一直不来
- **THEN** 1 分钟后的下一轮检查写入一条 `task.pickup_overdue`，`roles` 为 `[a]`；任务仍是 `queued`；a 随后来领照常成功，`pickup_overdue_at` 被清空

#### Scenario: 叫醒失败与否结果相同
- **WHEN** 两组相同的数据，一组 a 的地址回 200，一组回 500，a 都不来
- **THEN** 两组在相同时刻写入内容相同的 `task.pickup_overdue`

#### Scenario: 不合规的写入
- **WHEN** 测试分别构造 `queued_seq` 不是最近一次进入待领的事件、时间早于期限、同一次待领写第二条、对试单主任务写、对 `running` 的任务写这五种 `task.pickup_overdue`
- **THEN** 都被账本拒绝，账本序号不变

#### Scenario: 没有在等的收通知角色
- **WHEN** 一张待领任务指给自己来的角色，另一张没指定 `assignee`（项目里有收通知的角色），都过了很久
- **THEN** 两张都不写 `task.pickup_overdue`

#### Scenario: 重放
- **WHEN** 有 `task.pickup_overdue` 的账本重建投影
- **THEN** `pickup_overdue_at` 与运行中的投影相同；属性测试的事件生成器包含这种事件
