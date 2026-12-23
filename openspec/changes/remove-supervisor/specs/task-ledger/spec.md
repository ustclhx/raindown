## MODIFIED Requirements

### Requirement: 取消
用户 SHALL 能取消非终态的托管任务。托管任务正在运行时，持有租约的节点 MUST 在下一次续约时得知取消，停止执行器，并以 `cancelled` 结束。交付任务的取消见 delivery-tasks，由中枢直接完成。

#### Scenario: 取消运行中的任务
- **WHEN** 用户取消一个 `running` 状态的托管任务
- **THEN** 节点在下一次续约时收到取消指令，停止执行器，任务最终变为 `cancelled`

### Requirement: 托管任务的条件转换
以下托管任务的转换 SHALL 只由指定事件触发：`queued → blocked` 仅由中枢写入，用于 `isolation: required` 的任务没有可用的已隔离节点（`blocked(other)`，消息以 `isolation_unavailable：` 开头，不带租约）；`running | verifying → queued` 仅当允许重试的任务租约过期、且未超过最大尝试次数时；`blocked → done` 仅依据本任务已存在的 PR 判定完成；`failed → queued` 由手动重试或 PR 评论恢复；`done → queued` 仅由 PR 评论恢复。PR 评论恢复要求有可恢复订阅、属于可直通人类评论且授权与资格复核通过；执行配置已不存在、已不可直通等情况不恢复。托管任务允许 `verifying → failed`。

#### Scenario: 已完成任务被评论恢复
- **WHEN** 一个 `done` 托管任务有可恢复的 PR 订阅，名单内用户在它开出的 PR 上发了可直通的人类评论，授权与资格复核通过
- **THEN** 任务以 `task.requeued(input)` 回到 `queued`；用 `manual` 原因写入则被拒绝；同一评论在执行配置已被删除时不恢复

### Requirement: 入队事件的叫醒计划
`task.created`（交付任务）、`task.requeued`、`task.handed_off`（`release`）SHALL 可带可选字段 `wake_plan{ role, pickup_minutes }`，由中枢计算、调用方不能提供。账本 MUST 只按事件与已有历史校验：只能出现在交付任务上；`role` 等于合同指派（`release` 时等于原合同指派）；事件写入者是 `user`，或写入者是 `hub` 且这条 `task.created` 带 `automation`；`pickup_minutes` 为 1–1440 的整数；试单对照任务不能带；`task.handed_off` 的 `takeover`、`reassign` 不能带。校验器只核对可重放的历史事实，MUST 不要求旧事件补这个字段，也不凭历史推断当年角色文件的内容；没有这个字段的旧事件照常重放。建任务、重试、换手三个外部请求的模式保持严格，夹带 `wake_plan` 的请求 MUST 被拒。

#### Scenario: 不合规的叫醒计划
- **WHEN** 测试分别构造：任务没有指派却带它、`role` 与指派不同、`takeover` 或 `reassign` 带它、写入者是角色、写入者是 hub 但事件不是带 `automation` 的 `task.created`（含 hub 写的 `task.requeued`）、托管任务带它、对照任务带它、分钟数为 0、1441 或小数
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

### Requirement: 非使用者建任务的验收命令
非使用者身份建托管任务且合同带 `verify` 时，每条验收命令 SHALL 经策略判定为 `auto` 或 `auto-report`，否则返回 403 `verify_not_allowed`；这样的任务有效类别至少为 write。

#### Scenario: 没有放行规则
- **WHEN** `claude` 身份建带 `verify: [pnpm test]` 的 dev 任务，`creatable_by` 允许它，`policies.yaml` 没有 `tool:Verify` 规则
- **THEN** 返回 403 `verify_not_allowed`，不建任务

#### Scenario: 放行规则命中
- **WHEN** 加上 `scope: ws/demo action: tool:Verify level: auto when: {command_prefix: pnpm test}` 后重试
- **THEN** 任务被创建

### Requirement: 父任务链的层数
使用者与中枢以外的身份建托管任务并带 `parent` 时，从 `parent` 往上数的任务链（含 `parent`）MUST NOT 超过 8 张，超过返回 `limit_exceeded`、不建任务。使用者与中枢不受此限。

#### Scenario: 链太长
- **WHEN** 一条父子链已有 9 张任务，`claude` 身份先在第 9 张下建子任务，再在第 8 张下建子任务；随后使用者在第 9 张下建子任务
- **THEN** 第一次返回 `limit_exceeded`，账本不新增事件；第二、三次成功
