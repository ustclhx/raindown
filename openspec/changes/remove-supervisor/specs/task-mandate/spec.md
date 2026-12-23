## MODIFIED Requirements

### Requirement: 授权依据
任务创建时 SHALL 在 `task.created` 中固化授权依据：创建者身份与来源、当时 `policies.yaml` 的版本哈希，以及建任务时命中的策略规则。授权依据创建后 MUST NOT 修改。

#### Scenario: 追溯一个任务的依据
- **WHEN** 用户查看一个由 AI 身份创建的托管任务
- **THEN** 能看到创建者、创建时的策略版本与命中的规则

#### Scenario: 旧任务的授权依据
- **WHEN** 查看旧账本里由主管创建、授权依据带唤醒任务与指令序号的任务
- **THEN** 任务照常显示，原有字段不丢、不改写

## REMOVED Requirements

### Requirement: 策略变化通知
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"策略变化告知任务"，与主管无关的规则和场景原样保留。

### Requirement: 恢复前重新校验
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"恢复前的资格复核"，与主管无关的规则和场景原样保留。

## ADDED Requirements

### Requirement: 策略变化告知任务
`policies.yaml` 的版本哈希变化时，系统 SHALL 为每个运行中（`running`、`verifying`）或卡住（`blocked`）、且授权依据依赖的规则已改变或删除的托管任务记录一条策略变化事件，并把变化摘要作为输入送给该任务；不受影响的任务不通知。交付任务不由执行器运行，MUST NOT 被扫描或写入策略变化事件，它的授权依据仍在创建时固化。策略变化 MUST NOT 自动取消任务。

#### Scenario: 删除了一条放行规则
- **WHEN** 用户删除了放行 `pnpm check` 的规则，此时有一个运行中的任务创建时依赖这条规则
- **THEN** 该任务收到策略变化输入，继续运行；其他任务不受影响

#### Scenario: 交付任务不收策略变化
- **WHEN** 有一张 `running` 的交付任务和一张受影响的 `running` 托管任务时修改 `policies.yaml`
- **THEN** 只有托管任务得到 `task.policy_changed`，交付任务的事件不变；`verifying`、`blocked` 的受影响托管任务照常收到

### Requirement: 恢复前的资格复核
已结束的任务因新输入（例如 PR 上的人类评论）恢复前，系统 MUST 按当前策略重新校验：任务的执行配置仍存在且合法，否则任务保持结束，输入进入收件箱。旧账本里由主管创建的任务 MUST NOT 自动恢复。

#### Scenario: 主管建的旧任务
- **WHEN** 旧账本里一个由主管创建且已结束的任务，它的 PR 上出现名单内用户的评论
- **THEN** 任务不恢复，评论作为收件箱条目给用户
