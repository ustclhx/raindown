## MODIFIED Requirements

### Requirement: 取消
用户 SHALL 能取消非终态的托管任务。托管任务正在运行时，持有租约的节点 MUST 在下一次续约时得知取消，停止执行器，并以 `cancelled` 结束。交付任务的取消见 delivery-tasks，由中枢直接完成。

#### Scenario: 取消运行中的任务
- **WHEN** 用户取消一个 `running` 状态的托管任务
- **THEN** 节点在下一次续约时收到取消指令，停止执行器，任务最终变为 `cancelled`

### Requirement: 托管任务的条件转换
以下托管任务的转换 SHALL 只由指定事件触发：`queued → blocked` 仅由中枢写入，用于 `isolation: required` 的任务没有可用的已隔离节点（`blocked(other)`，消息以 `isolation_unavailable：` 开头，不带租约）；`running | verifying → queued` 仅当允许重试的任务租约过期、且未超过最大尝试次数时；`blocked → done` 仅依据本任务已存在的 PR 判定完成；`failed → queued` 由手动重试或 PR 评论恢复；`done → queued` 仅由 PR 评论恢复。PR 评论恢复要求有可恢复订阅、属于可直通人类评论且授权与资格复核通过；执行配置已不存在、任务由旧主管创建等情况不恢复。托管任务允许 `verifying → failed`。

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

### Requirement: 旧主管留下的事件与任务
账本里主管留下的事件 SHALL 原样保留，MUST NOT 删除、改写或迁移。重建投影时：`task.reply_escalated` 与 `via: supervisor` 的 `task.replied` 按当年的效果重放；其余主管事件（`supervisor.*`、`user.instruction`、`task_proposal.*`、`merge_request.*`、`decision.review_due`、`task.reply_delegated`、`task.reply_observed`、`pr.wake_requested`）当作不认识的事件跳过。新写入时这些事件类型、`via: supervisor` 和作者 `supervisor` MUST 一律被拒绝，请求头与 MCP 都不能声明 `supervisor` 身份。旧任务合同与授权依据里的旧字段 MUST 能读出。

#### Scenario: 含主管历史的账本重建
- **WHEN** 用删除前的代码生成的 v2 账本样本，含一次委托后转交、一次策略变化撤回尚未送达的批准后本人再次回复、一次主管代答、一次提案接受、一次合并请求批准，用新代码打开并删除投影重建
- **THEN** 启动与重建都成功；每个任务的状态、结果、卡住与回复和样本生成时一致，只允许"更新时间"与"最后事件序号"因跳过的事件而不同；事件总数不变

#### Scenario: 撤回的批准不再送达
- **WHEN** 样本里那条被撤回的批准在重建之后由节点来取回复
- **THEN** 取到的是本人后来的回复，不是被撤回的批准

#### Scenario: 冒用旧身份写入
- **WHEN** 分别用请求头 `X-Raindown-Actor: supervisor`、以 `supervisor` 为作者直接写账本、写一条 `supervisor.wake_started`
- **THEN** 都被拒绝，账本序号不变

#### Scenario: 没跑完的唤醒任务与合并任务
- **WHEN** 样本里有一个排队中的唤醒任务和一个排队中的合并任务，升级后节点开始领取
- **THEN** 唤醒任务以 `failed(unknown_role)` 结束、没有启动任何模型；合并任务一直不被领取，本人可以在任务页取消

### Requirement: 非使用者建任务的验收命令
非使用者身份建托管任务且合同带 `verify` 时，每条验收命令 SHALL 经策略判定为 `auto` 或 `auto-report`，否则返回 403 `verify_not_allowed`；这样的任务有效类别至少为 write。

#### Scenario: 没有放行规则
- **WHEN** `claude` 身份建带 `verify: [pnpm test]` 的 dev 任务，`creatable_by` 允许它，`policies.yaml` 没有 `tool:Verify` 规则
- **THEN** 返回 403 `verify_not_allowed`，不建任务

#### Scenario: 放行规则命中
- **WHEN** 加上 `scope: ws/demo action: tool:Verify level: auto when: {command_prefix: pnpm test}` 后重试
- **THEN** 任务被创建
