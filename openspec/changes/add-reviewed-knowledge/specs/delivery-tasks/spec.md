## ADDED Requirements

### Requirement: 交付合同的技能字段与知识副本
交付合同 SHALL 有可选字段 `skills`（0–3 个技能名，建任务的请求模式与角色的 `task_create` 工具随之派生）；`task.created` 有只由中枢计算的 `knowledge`（固定的规范副本与技能版本，规则见 `norm-delivery`），任何建任务请求带 `knowledge` 都返回 `invalid_arguments`。投影 `tasks` 加一列保存 `knowledge`，重建时从事件填。`task_show section=contract` 返回当时固定的规范与技能。

#### Scenario: 指定 4 个技能
- **WHEN** 本人建任务时 `skills` 写了 4 个名字
- **THEN** 返回 `invalid_arguments`，说明最多 3 个

#### Scenario: 重建后副本不变
- **WHEN** 删掉投影库后从账本重建
- **THEN** 每张任务的 `knowledge` 与重建前逐字节相同，重建不读 `brain`
