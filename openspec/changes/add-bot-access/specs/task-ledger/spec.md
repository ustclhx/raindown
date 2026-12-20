## ADDED Requirements

### Requirement: 入队事件的叫醒计划
`task.created`（交付任务）、`task.requeued`、`task.handed_off`（`release`）SHALL 可带可选字段 `wake_plan{ role, pickup_minutes }`，由中枢计算、调用方不能提供。账本 MUST 只按事件与已有历史校验：只能出现在交付任务上；`role` 等于合同指派（`release` 时等于原合同指派）；事件写入者是 `user`；`pickup_minutes` 为 1–1440 的整数；试单对照任务不能带；`task.handed_off` 的 `takeover`、`reassign` 不能带。校验器只核对可重放的历史事实，MUST 不要求旧事件补这个字段，也不凭历史推断当年角色文件的内容；没有这个字段的旧事件照常重放。建任务、重试、换手三个外部请求的模式保持严格，夹带 `wake_plan` 的请求 MUST 被拒。

#### Scenario: 不合规的叫醒计划
- **WHEN** 测试分别构造：任务没有指派却带它、`role` 与指派不同、`takeover` 或 `reassign` 带它、写入者是角色或其他非本人身份、托管任务带它、对照任务带它、分钟数为 0、1441 或小数
- **THEN** 都被账本拒绝，账本序号不变

#### Scenario: 请求里夹带叫醒计划
- **WHEN** 使用者分别向建任务、重试、换手（`release`）三个接口发真实请求，请求体里多一个 `wake_plan`
- **THEN** 三个都按请求格式错误被拒，账本序号不变；正向对照：去掉这个字段后请求成功

#### Scenario: 旧账本
- **WHEN** 用升级前生成的账本（没有任何 `wake_plan`）启动并重建投影
- **THEN** 启动成功，重建前后投影相同

### Requirement: 没人来领的事件
账本 SHALL 有事件 `task.pickup_overdue{ queued_seq, role }`，写入者只能是中枢。账本 MUST 只按账本里的值校验：任务是交付任务、不是试单、当前 `queued`；`queued_seq` 是当前事件之前最近一次入队事件的序号，那条事件带 `wake_plan` 且 `role` 等于 `wake_plan.role`；这次入队之后还没有过这种事件。校验函数 MUST 收到一个序号上界（写入时是即将分配的序号，重放时是这条事件自己的序号），"最近一次入队"和"之后有没有过"都只看上界之前的事件，重建时也不看之后已经在表里的事件；事件时间不早于入队事件时间加 `wake_plan.pickup_minutes` 分钟。它不改变任务状态；投影 `tasks.pickup_overdue_seq`（可为空的列，经现有补列清单加到已有账本）记下它的序号，任务离开待领或再次入队时清空。中枢在领取到期清扫里检查（启动立即、之后每 30 秒），在写入事务里重取任务和最近入队事件、用事务内的当前时间判断期限；判定不读角色文件和任何叫醒结果。

#### Scenario: 通知了没人来领
- **WHEN** 收通知角色 aa 的 `pickup_minutes` 为 1，使用者建一张指给 aa 的任务，aa 一直不来
- **THEN** 期限过后的下一次扫描写入一条 `task.pickup_overdue`，`role` 为 aa；任务仍是 `queued`；aa 随后来领照常成功，`pickup_overdue_seq` 被清空

#### Scenario: 等待期间改了角色
- **WHEN** 同样的任务在等待期间，使用者分别（三组数据）删掉 aa 的叫醒方式、删除角色 aa、撤销 aa 的全部凭据
- **THEN** 三组都在期限后写入 `task.pickup_overdue`

#### Scenario: 叫醒失败与否结果相同
- **WHEN** 从同一个初始账本快照、用同一个固定时钟各跑一次，一次 aa 的地址回 200、一次回 500（先确认两次都实际收到一次请求，结果码分别是 `ok` 与 `http_500`），aa 都不来
- **THEN** 两次写入的 `task.pickup_overdue`、任务投影和收件箱条目逐字段相同

#### Scenario: 先后次序
- **WHEN** 分别让领取先提交、让超时检查先提交；重复扫描两次；任务放回待领再次入队；中枢停机跨过期限后再启动
- **THEN** 领取先提交时不写；超时先提交时写一条、随后领取照常成功；重复扫描只写一条；再次入队后按新的入队重新计时，旧一轮不再写；停机跨期限后启动时的第一次扫描写入

#### Scenario: 不合规的写入
- **WHEN** 测试分别构造：`queued_seq` 不是最近一次入队、入队事件没有 `wake_plan`、`role` 不符、时间早于期限、同一次入队写第二条、写入者不是中枢、对试单主任务写、对托管任务写、对 `running` 的任务写
- **THEN** 都被账本拒绝，账本序号不变

#### Scenario: 没有叫醒计划的任务
- **WHEN** 一张待领任务没指派，另一张指派给自己来的角色，都过了很久
- **THEN** 两张都不写 `task.pickup_overdue`

#### Scenario: 重放
- **WHEN** 有 `task.pickup_overdue` 的账本重建两次
- **THEN** 两次的 `pickup_overdue_seq` 都与运行中的投影相同；属性测试的事件生成器产生了非空的这种事件样本

#### Scenario: 重放只看之前的事件
- **WHEN** 同一张任务经历：入队 → 超时 → 领取 → 放回 → 再超时 → 再领取；然后删掉角色文件，重建投影两次
- **THEN** 两次重建都成功，每条中间事件的校验结果与运行时相同，最终投影与运行中的相同；重建期间角色文件读取次数和叫醒发送次数都是 0

#### Scenario: 角色看到的历史
- **WHEN** 角色 aa 经本机会话和网络入口分别调 `task_show` 读这张任务
- **THEN** 两边的历史里都没有 `task.pickup_overdue` 和 `wake_plan`，内容逐字相同
