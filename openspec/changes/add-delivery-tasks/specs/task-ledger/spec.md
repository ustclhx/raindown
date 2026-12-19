# Spec Delta

## MODIFIED Requirements

### Requirement: 任务合同
创建任务时 SHALL 提供一份合同。合同分两种，以种类区分，二者在同一账本中：

- **托管任务**：目标、所属 workspace、角色、执行器类型、工作目录（可选）、所需节点能力、上下文引用（brain 条目或文件路径）、验收命令（可选）、超时，以及是否允许重试；由节点启动执行器完成。
- **交付任务**：目标、所属 workspace、负责人、交付约定名，可选上下文引用、父任务与幂等键；不指定角色和执行器，由人或角色领取（见 delivery-tasks）。中枢在创建时把交付约定的副本与版本固定进任务（见 deliverable-spec）。

合同的种类由创建入口决定，调用方提交的请求不带种类。不符合 schema 的合同 MUST 被拒绝，并返回逐字段的错误。

#### Scenario: 缺少 workspace
- **WHEN** 创建任务时没有提供 workspace
- **THEN** 创建被拒绝，错误中指出 `workspace` 字段缺失，账本不新增任何事件

#### Scenario: workspace 未定义
- **WHEN** 合同中的 workspace 是 `ws/unknown`
- **THEN** 创建被拒绝，错误码为 `unknown_workspace`

#### Scenario: 交付任务带执行器
- **WHEN** 建交付任务的请求里写了 `executor: fake`
- **THEN** 创建被拒绝，错误指出 `executor` 不是交付任务的字段

#### Scenario: 两种任务同一账本
- **WHEN** 先建一张托管任务，再建一张交付任务
- **THEN** 两张任务都出现在 `raindown task list` 中，合同分别标明种类

### Requirement: 状态机
任务状态 SHALL 只按以下转换变化：
- `queued → running`：托管任务由节点领取（`task.started`），交付任务由领取（`task.claimed`）
- `queued → blocked`：仅由中枢写入，用于 `isolation: required` 的任务没有可用的已隔离节点（`blocked(other)`，消息以 `isolation_unavailable：` 开头，不带租约；见 worker-isolation "角色的隔离要求"）；交付任务不适用
- `running → verifying | done | failed | blocked`
- `verifying → done | failed | blocked`
- `verifying → running`：仅用于交付任务的结果单被退回（`task.returned`）
- `blocked → queued | running | cancelled | failed`
- 任何非终态 → `cancelled`
- `running | verifying → queued`：仅当允许重试的任务租约过期、且未超过最大尝试次数时（见 node-protocol "租约过期处理"）

其中 `done`、`failed`、`cancelled` 是终态。不合法的转换 MUST 被拒绝，并且不写入事件。

#### Scenario: 已完成的任务不能再运行
- **WHEN** 对一个 `done` 状态的任务提交 `task.started`
- **THEN** 该请求被拒绝，错误码为 `invalid_transition`，任务状态保持 `done`

#### Scenario: 排队中的任务只能因隔离不可用而卡住
- **WHEN** 中枢以外的身份，或不带 `isolation_unavailable` 消息，对 `queued` 任务提交 `task.blocked`
- **THEN** 该请求被拒绝，任务保持 `queued`

## ADDED Requirements

### Requirement: 事件只作用于对应种类的任务
只属于一种任务的事件（托管任务的派工、租约、节点上报，交付任务的领取、提交、检查、签收、退回）作用于另一种任务时 MUST 被拒绝，错误码为 `wrong_task_kind`，不写入事件。

#### Scenario: 交付任务不能被派工
- **WHEN** 对一张 `queued` 的交付任务写入 `task.started` 或 `lease.granted`
- **THEN** 写入被拒绝，错误码为 `wrong_task_kind`，任务保持 `queued`

#### Scenario: 托管任务不能被退回
- **WHEN** 对一张 `verifying` 的托管任务写入 `task.returned`
- **THEN** 写入被拒绝，错误码为 `wrong_task_kind`

### Requirement: 进行中的任务必须有持有者
处于 `running`、`verifying`、`blocked` 的任务 MUST 有持有者：托管任务为活动租约，交付任务为有效领取。会使任务处于这些状态却没有持有者的事件 MUST 被拒绝。

#### Scenario: 没有领取的交付任务不能解除卡住
- **WHEN** 一张交付任务的有效领取已失效，此时写入 `task.unblocked`
- **THEN** 写入被拒绝，任务状态不变


### Requirement: 两种任务混合重放
账本中同时有托管任务与交付任务的事件时，从事件重建得到的全部投影（含领取记录与结果单）MUST 与增量维护的结果一致。

#### Scenario: 混合账本重建
- **WHEN** 账本里有一张跑完的托管任务和一张经过退回、补交、签收的交付任务，执行 `raindown hub rebuild`
- **THEN** 两张任务的状态、时间戳、领取记录、结果单、检查结果与签收记录与重建前完全一致
