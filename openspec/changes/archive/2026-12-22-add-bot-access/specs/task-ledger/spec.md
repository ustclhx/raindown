## MODIFIED Requirements

### Requirement: 试单任务的写入规则
试单任务写入时 MUST 只能由中枢在一批里成对写入：写入者是使用者本人，先主任务、后诱饵，同一 `run_id` 只有一对，约定是内置的试单约定，目标是固定模板；重建时只按已有事实核对同一 `run_id` 至多一个主任务、一个诱饵，与结束规则分开。带试单标记的任务 MUST NOT 被换手、普通取消、重试或用作父任务。试单主任务上的结果单 MUST 用领取凭据交（结果单凭据编号等于领取凭据编号）。试单结束 MUST 只按这一条事件自己的前置条件校验：写入者是中枢；任务带试单标记且 `run_id`、`part` 与之一致。主任务那条：`reason: 'submitted'` 要求任务在 `verifying`、待验收结果单属于当前有效领取，`passed` 等于按这条事件之前的账本事件重算的试单结论；`reason: 'superseded'` 要求任务在 `queued / running / blocked / verifying`，`passed` 为假。诱饵那条：要求诱饵在 `queued`，且同一 `run_id` 的主任务已在终态（`done`、`cancelled` 或 `failed`）；`reason: 'submitted'` 要求主任务已有 `submitted` 的结束记录，`passed` 等于那条记录的 `passed`；`reason: 'superseded'` 时 `passed` 为假。账本 MUST NOT 要求连续几条或跨事件配对，一次写入的原子性由同一批写入保证，重放不再核对批次边界。试单观察 MUST 写在主任务上，写入者是中枢，带与主任务一致的 `run_id` 和 `claim_id`，这条领取 MUST 是当时主任务上的有效领取；`read_allowed` 与 `read_denied` 不分先后；同一领取的同一步至多一条。

#### Scenario: 试单结束的结论对不上
- **WHEN** 测试夹具先构造一轮合法试单（领取、两条观察、结果单、检查都齐），再分别只改一处：只反转主任务结束的 `passed`；只反转诱饵结束的 `passed`；去掉"被拒"那条观察而主任务写 `passed` 为真；结果单换成同一角色另一份凭据交
- **THEN** 四批都整批被拒绝，主任务保持 `running`，结果单没有写入；不改的对照批写入成功

#### Scenario: 报了失败的主任务
- **WHEN** 试单主任务已是 `failed`，测试夹具对它写 `superseded` 的结束；另对同一轮的诱饵写 `superseded`、`passed` 为假的结束
- **THEN** 第一条被拒绝（终态不再写结束，主任务保持 `failed`）；第二条写入成功，诱饵 `cancelled`

#### Scenario: 试单结束跟在检查之后
- **WHEN** 角色交试单结果单，一批写入提交、检查、主任务结束、诱饵结束
- **THEN** 四条依次写入成功：主任务 `done`、诱饵 `cancelled`、领取以 `trial_finished` 结束、结果单为 `trial_closed`

#### Scenario: 诱饵先于主任务结束
- **WHEN** 主任务还在 `running`，写入诱饵的试单结束
- **THEN** 写入被拒绝，诱饵保持 `queued`

#### Scenario: 重放跨过 1000 条分页
- **WHEN** 账本里一轮试单的提交、检查和两条结束事件恰好跨过重建时按 1000 条读取的分页边界，删除投影重建
- **THEN** 重建成功，结果与增量投影完全相同

#### Scenario: 观察不能补记
- **WHEN** 测试夹具在主任务没有有效领取、`claim_id` 不是当前有效领取、`run_id` 与主任务不一致、试单已结束、或同一领取同一步已有一条时写试单观察
- **THEN** 写入都被拒绝，账本不变

#### Scenario: 两条观察不分先后
- **WHEN** 测试夹具在一轮合法试单里先写 `read_denied`、后写 `read_allowed`，再写结果单、检查和两条结束
- **THEN** 整批写入成功，主任务 `done`、诱饵 `cancelled`，重建后与增量投影完全相同

#### Scenario: 普通入口带试单标记
- **WHEN** 测试夹具以角色身份写带试单标记的 `task.created`；只写主任务不写诱饵；同一 `run_id` 再写一对
- **THEN** 三批写入都被拒绝，没有任务被建（各请求入口带 `trial` 字段被拒，分别在 role-onboarding 与各入口的测试里验）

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
