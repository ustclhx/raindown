# task-ledger 增量

## MODIFIED Requirements

### Requirement: 没人来领的事件
账本 SHALL 有事件 `task.pickup_overdue{ queued_seq, role, claim_id? }`，写入者只能是中枢；带 `claim_id` 的是等它来取的任务，按"等它来取"校验，本条以下规则只管不带的。账本 MUST 只按账本里的值校验：任务是交付任务、不是试单、当前 `queued`；`queued_seq` 是当前事件之前最近一次入队事件的序号，那条事件带 `wake_plan` 且 `role` 等于 `wake_plan.role`；这次入队之后还没有过这种事件。校验函数 MUST 收到一个序号上界（写入时是即将分配的序号，重放时是这条事件自己的序号），"最近一次入队"和"之后有没有过"都只看上界之前的事件，重建时也不看之后已经在表里的事件；事件时间不早于入队事件时间加 `wake_plan.pickup_minutes` 分钟。它不改变任务状态；投影 `tasks.pickup_overdue_seq`（可为空的列，经现有补列清单加到已有账本）记下它的序号，任务离开待领或再次入队时清空。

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
- **WHEN** 测试分别构造：`queued_seq` 不是最近一次入队、入队事件没有 `wake_plan`、`role` 不符、时间早于期限、同一次入队写第二条、写入者不是中枢、对试单主任务写、不带 `claim_id` 却对 `running` 的任务写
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

## ADDED Requirements

### Requirement: 什么时候写没人来领
中枢在领取到期清扫里检查（启动立即、之后每 30 秒），在写入事务里重取任务和最近入队事件、用事务内的当前时间判断期限；判定不读任何叫醒结果。角色的名额满着时 MUST NOT 写；名额空出得比入队晚时，从空出时起算。

#### Scenario: 名额满着不算没来领
- **WHEN** aa 上限 1、正在做甲，乙指给它，`pickup_minutes` 为 15；甲做了 40 分钟才交，之后 aa 不再来
- **THEN** 做甲的 40 分钟里不写；交了甲 15 分钟后写一条

### Requirement: 接手的事件
账本 SHALL 有事件 `task.reclaimed{ from_claim_id, claim_id, claimant, credential, due_at }`。写入时 MUST 核对：任务是交付任务且为 `running`；`from_claim_id` 是当前有效领取；写入者、`claimant`、原领取人是同一个角色；凭据快照属于这个角色，原领取有凭据时类别相同；`due_at` 只有试单为空；新编号没用过。应用后旧领取以 `reclaimed` 结束，新领取有效，任务状态不变。任一项不符整批拒绝。

#### Scenario: 不合规的接手
- **WHEN** 分别写入：旧编号不是当前有效的、写入者是别的角色或使用者、凭据类别不同、任务在等回答、任务待领
- **THEN** 都被拒绝，账本序号不变

#### Scenario: 旧库升级
- **WHEN** 用上一版的账本启动新版，再接手一张升级前领走的任务；之后删掉投影重建
- **THEN** 启动前有自动备份；接手成功；重建结果与运行中的投影逐行相同

### Requirement: 等它来取
投影 SHALL 有 `await_pickup_seq`：使用者回答了提问、退回了结果、把任务转给了角色之后，记下那条事件的序号；从平台读来的答复不记。领取编号换了、持有人用原编号继续上报、或任务离开 `running` 时清空。这三种事件可以带 `wake_plan`，写不写的规则与入队时相同。带 `claim_id` 的 `task.pickup_overdue` MUST 核对：任务 `running`、`queued_seq` 等于当时的 `await_pickup_seq`、`claim_id` 是有效领取、那条事件带 `wake_plan` 且角色一致、时间不早于那条事件加 `pickup_minutes`、同一轮没写过。中枢在写之前另外确认这个角色在那之后没有来过，来过就不写。

#### Scenario: 回答后没来
- **WHEN** 收通知的 aa 提问，使用者回答，aa 一直没来
- **THEN** 15 分钟后写一条，任务显示"等你安排"，说明是"回答后没来取"；aa 随后不带编号领，得到这张任务，提示关闭

#### Scenario: 旧 bot 用旧号接着做
- **WHEN** aa 看到回答后没有重新领取，读了任务，20 分钟后用原编号交结果
- **THEN** 期间没有"没来取"的提示；结果单成功

#### Scenario: 重建
- **WHEN** 随机生成含提问、回答、退回、换手、接手、上报的事件序列，删掉投影重建
- **THEN** `await_pickup_seq`、名额占用和重发号表与运行中的投影相同
