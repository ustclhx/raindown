# Spec Delta

## MODIFIED Requirements

### Requirement: 策略变化通知
`policies.yaml` 的版本哈希变化时，系统 SHALL 为每个运行中（`running`、`verifying`）或卡住（`blocked`）、且授权依据或进行中的代批依赖的规则已改变或删除的托管任务记录一条策略变化事件，并把变化摘要作为输入送给该任务；不受影响的任务不通知。交付任务不由执行器运行，MUST NOT 被扫描或写入策略变化事件，它的授权依据仍在创建时固化。策略变化 MUST NOT 自动取消任务。

#### Scenario: 删除了一条代批规则
- **WHEN** 用户删除了 `pnpm check` 的 supervisor 代批规则，此时有一个任务的该类授权正由 supervisor 代批
- **THEN** 该代批转交用户，任务收到策略变化输入，其他任务不受影响

#### Scenario: 交付任务不收策略变化
- **WHEN** 有一张 `running` 的交付任务和一张受影响的 `running` 托管任务时修改 `policies.yaml`
- **THEN** 只有托管任务得到 `task.policy_changed`，交付任务的事件不变；`verifying`、`blocked` 的受影响托管任务照常收到
