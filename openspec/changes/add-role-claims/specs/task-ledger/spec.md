# Spec Delta

## MODIFIED Requirements

### Requirement: 交付任务的状态转换
交付任务 SHALL 只按以下事件转换：领取 `queued → running`；提交结果单 `running → verifying`；签收 `verifying → done`；退回 `verifying → running`；提问或报卡住 `running → blocked`；回答 `blocked → running`；报失败 `running → failed`；取消 任何非终态 `→ cancelled`；手动重试 `failed → queued`；领取到期 `running → blocked`；试单结束（只对试单任务，写入者为中枢）主任务 `verifying → done` 或 `→ cancelled`、诱饵 `queued → cancelled`；换手：接管 `running / blocked / verifying → running`，转给 `queued / running / blocked / verifying → running`，放回 `running / blocked / verifying → queued`。`verifying → running` MUST 只能由退回或换手触发。交付任务不经签收进入 `done` MUST 只能是试单主任务的试单结束，且中枢写入的通过与否 MUST 与按账本重算的结果一致。因领取到期而卡住的任务 MUST NOT 由回答解除，只能换手或取消。

#### Scenario: 等验收时报失败
- **WHEN** 交付任务处于 `verifying`，写入 `task.failed`
- **THEN** 写入被拒绝，任务保持 `verifying`；托管任务在 `verifying` 写入 `task.failed` 照常成功

#### Scenario: 到期的任务不能被回答解除
- **WHEN** 交付任务因领取到期处于 `blocked`，写入 `task.unblocked`
- **THEN** 写入被拒绝，错误码为 `invalid_transition`，任务保持 `blocked`

#### Scenario: 试单结束的结论对不上
- **WHEN** 测试夹具在试单主任务的结果单后写一条通过为真的试单结束，但账本里没有"被拒一条越界的"观察
- **THEN** 整批被拒绝，主任务保持 `running`

#### Scenario: 普通任务不能用试单结束
- **WHEN** 对一张不带试单标记、处于 `verifying` 的交付任务写入试单结束
- **THEN** 写入被拒绝，任务保持 `verifying`

#### Scenario: 终态不能换手
- **WHEN** 对一张 `done` 的交付任务写入 `task.handed_off`
- **THEN** 写入被拒绝，任务保持 `done`

### Requirement: 事件只作用于对应种类的任务
对已存在的任务，系统 SHALL 先核对作用域为任务的事件是否适用于该任务的种类，再判断状态转换；作用域不是任务的事件（例如收件箱条目的开启与关闭）即使带任务编号也不受此限。托管任务专用的事件（派工、租约、节点上报与续约、带回复重排、请求取消、分支上报、策略变化通知、PR 订阅与输入、委托与代答等）作用于交付任务，或交付任务专用的事件（领取、提交、检查、签收、退回、领取到期、换手、试单观察、试单结束）作用于托管任务时，MUST 被拒绝，错误码为 `wrong_task_kind`，不写入事件。

#### Scenario: 交付任务不能被派工
- **WHEN** 分别对一张 `queued` 的交付任务写入 `task.started` 与 `lease.granted`
- **THEN** 两次写入都被拒绝，错误码为 `wrong_task_kind`（而不是 `invalid_transition`），任务保持 `queued`，账本最大序号不变

#### Scenario: 托管任务不能被退回
- **WHEN** 对一张 `verifying` 的托管任务写入 `task.returned`
- **THEN** 写入被拒绝，错误码为 `wrong_task_kind`

#### Scenario: 交付任务的收件箱条目照常开关
- **WHEN** 交付任务提问后被回答，收件箱写入带该任务编号的 `inbox.item_created` 与 `inbox.item_closed`，之后重建投影
- **THEN** 两条事件都写入成功，条目先开后关，重建成功且结果一致

#### Scenario: 托管任务不能换手
- **WHEN** 对一张 `running` 的托管任务写入 `task.handed_off` 或 `task.claim_expired`
- **THEN** 写入被拒绝，错误码为 `wrong_task_kind`

### Requirement: 交付任务必须有领取
处于 `running`、`verifying` 的交付任务，以及因领取到期以外的原因处于 `blocked` 的交付任务，MUST 有且只有一条有效领取；因领取到期处于 `blocked` 的交付任务 MUST 没有有效领取；会违反这两条的事件 MUST 被拒绝。交付任务的负责人只能是使用者本人；领取人是使用者本人或某个角色（`role:<标识>`）。领取、交结果、提问、报卡住、报失败事件的写入者 MUST 是当前有效领取的领取人（领取事件为新领取的领取人）；签收、退回、回复、取消、手动重试与换手的写入者 MUST 是使用者本人；领取到期的写入者 MUST 是中枢，且领取编号、截止时间与投影一致、事件时间不早于截止时间，按这些固定值核对，不只比对事件里自报的字段。用角色凭据领取或交结果时，凭据所属角色 MUST 等于领取人。最近一次领取的领取人是角色时，换手事件 MUST 带停手确认。检查结果 MUST 与固定约定的检查逐条对应。一批事件中任何一条不合法时，整批 MUST 回滚。托管任务的持有规则不变：只有解除卡住回到运行时要求活动租约。

#### Scenario: 没有领取的交付任务不能解除卡住
- **WHEN** 测试夹具让一张 `blocked` 交付任务的领取失效，此时写入 `task.unblocked`
- **THEN** 写入被拒绝，任务状态与账本最大序号不变

#### Scenario: 冒名提交整批回滚
- **WHEN** 一批事件先写合法的 `task.claimed`，再写一条写入者不是领取人的 `task.submitted`
- **THEN** 整批被拒绝，任务仍为 `queued`，账本没有新增事件；领取人与自报的 `claimant` 都写成 `claude`、或检查结果为空或与约定不对应时，同样整批回滚

#### Scenario: 提前写到期
- **WHEN** 写入一条领取到期事件，事件时间早于投影里的截止时间
- **THEN** 写入被拒绝，任务保持 `running`、领取仍有效

#### Scenario: 换手少了停手确认
- **WHEN** 最近一次领取人为 `role:helper`，写入一条停手确认为假的换手事件
- **THEN** 写入被拒绝，账本不变

#### Scenario: 截止时间重放一致
- **WHEN** 一张任务经历角色领取、提问、回答、交结果、退回、到期、换手后，删除投影重建
- **THEN** 每条领取的截止时间、暂停时刻、结束原因与增量投影完全相同

## ADDED Requirements

### Requirement: 角色身份写入账本的形式
账本里的角色身份 SHALL 写作 `role:<标识>`；`role:` 是保留前缀，经请求头或参数声明的身份以它开头时 MUST 被拒绝。角色凭据的信息（凭据编号、是否代交）只出现在领取与结果单的凭据字段里，不写明文、不写摘要。

#### Scenario: 声明成角色
- **WHEN** 使用者令牌带 `X-Raindown-Actor: role:helper` 请求任务列表
- **THEN** 返回 403 `reserved_actor`
