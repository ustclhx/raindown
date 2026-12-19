# Spec Delta

## MODIFIED Requirements

### Requirement: 交付任务的状态转换
交付任务 SHALL 只按以下事件转换：领取 `queued → running`；提交结果单 `running → verifying`；签收 `verifying → done`；退回 `verifying → running`；提问或报卡住 `running → blocked`；回答 `blocked → running`；报失败 `running → failed`；取消 任何非终态 `→ cancelled`；手动重试 `failed → queued`；领取到期 `running → blocked`（卡住原因 `claim_expired`）；试单结束（只对试单任务，写入者为中枢）；换手（写入者为使用者）。后两种事件的去向 MUST 由当前状态和载荷算出：换手 `takeover`、`reassign` 从 `running / blocked / verifying`（`reassign` 另含 `queued`）到 `running`，`release` 从 `running / blocked / verifying` 到 `queued`；试单结束对主任务 `passed` 为真到 `done`、为假到 `cancelled`，对诱饵 `queued → cancelled`。`verifying → running` MUST 只能由退回或换手触发。交付任务不经签收进入 `done` MUST 只能是试单主任务的试单结束。因领取到期而卡住的任务 MUST NOT 由回答、独立的 `task.replied` 或重试解除，只能换手或取消；`task.claim_expired` 以外的事件 MUST NOT 产生卡住原因 `claim_expired`。

#### Scenario: 等验收时报失败
- **WHEN** 交付任务处于 `verifying`，写入 `task.failed`
- **THEN** 写入被拒绝，任务保持 `verifying`；托管任务在 `verifying` 写入 `task.failed` 照常成功

#### Scenario: 到期的任务不能被回答解除
- **WHEN** 交付任务因领取到期处于 `blocked`，分别写入 `task.unblocked`、独立的 `task.replied` 和带回答的 `task.unblocked`
- **THEN** 写入都被拒绝，错误码为 `invalid_transition`，任务保持 `blocked`；对普通卡住的任务写一条带卡住原因 `claim_expired` 的 `task.blocked` 同样被拒绝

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
处于 `running`、`verifying` 的交付任务，以及因领取到期以外的原因处于 `blocked` 的交付任务，MUST 有且只有一条有效领取；`queued`、因领取到期处于 `blocked`、终态的交付任务 MUST 没有有效领取；这条规则 MUST 在同一事务里应用完事件之后核对，会违反的事件 MUST 被拒绝、整批回滚、投影不变。有效领取由使用者转给角色时凭据为空、记为使用者指派，仍算持有。交付任务的负责人只能是使用者本人；领取人是使用者本人或某个角色（`role:<标识>`）。领取、交结果、提问、报卡住、报失败事件的写入者 MUST 是当前有效领取的领取人（领取事件为新领取的领取人）；签收、退回、回复、取消、手动重试与换手的写入者 MUST 是使用者本人；领取到期的写入者 MUST 是中枢，且领取编号、截止时间与投影一致、事件时间不早于截止时间，按这些固定值核对，不只比对事件里自报的字段。领取与结果单的凭据 MUST 与写入者双向一致：写入者是使用者当且仅当凭据是本人凭据；写入者是某个角色当且仅当凭据属于这个角色；结果单记"代使用者交"当且仅当凭据是代交凭据。换手事件 MUST 带 `previous_claim_id`，且等于事件写入前最近一次领取的编号（没有领取过时为空）；这条领取的领取人是角色、且它有效或因到期结束时，换手事件 MUST 带等于它的 `stop_confirmed_claim_id`。检查结果 MUST 与固定约定的检查逐条对应。一批事件中任何一条不合法时，整批 MUST 回滚。托管任务的持有规则不变：只有解除卡住回到运行时要求活动租约。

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
- **WHEN** 最近一次领取人为 `role:helper`，分别写入没有停手确认、停手确认指向更早一条领取、`previous_claim_id` 不是最近一次领取的换手事件
- **THEN** 写入都被拒绝，账本不变

#### Scenario: 待领时直接转给角色
- **WHEN** 对一张 `queued` 的交付任务写入转给 `role:helper` 的换手事件
- **THEN** 写入成功，任务 `running`，新领取凭据为空、记为使用者指派；随后同一批里若再写一条把它结束的事件而不留有效领取，整批被拒绝

#### Scenario: 凭据与写入者反向伪造
- **WHEN** 测试夹具写入写入者为 `role:helper`、凭据为本人凭据的领取，或写入者为 `user`、凭据为角色凭据的结果单
- **THEN** 整批被拒绝，账本不变

#### Scenario: 截止时间重放一致
- **WHEN** 一张任务经历角色领取、提问、回答、交结果、退回、到期、换手后，删除投影重建
- **THEN** 每条领取的截止时间、暂停时刻、结束原因、指派来源与增量投影完全相同；随机生成的事件序列（含换手、到期和试单）重建与增量同样一致

## ADDED Requirements

### Requirement: 角色身份写入账本的形式
账本里的角色身份 SHALL 写作 `role:<标识>`；`role:` 是保留前缀，经请求头或参数声明的身份以它开头时 MUST 被拒绝。角色凭据的信息（凭据编号、是否代交）只出现在领取与结果单的凭据字段里，不写明文、不写摘要；试单观察只带领取编号，凭据由领取推出。角色读到的历史不含试单观察。

#### Scenario: 声明成角色
- **WHEN** 使用者令牌带 `X-Raindown-Actor: role:helper` 请求任务列表
- **THEN** 返回 403 `reserved_actor`

### Requirement: 试单任务的写入规则
试单任务 MUST 只能由中枢在一批里成对写入：写入者是使用者本人，先主任务、后诱饵，同一 `run_id` 只有一对，约定是内置的试单约定，目标是固定模板。带试单标记的任务 MUST NOT 被换手、普通取消、重试或用作父任务。试单结束 MUST 只按这一条事件自己的前置条件校验：写入者是中枢；任务带试单标记且 `run_id`、`part` 与之一致；主任务的 `reason: 'submitted'` 要求任务在 `verifying`、待验收结果单属于当前有效领取，`passed` 等于按这条事件之前的账本事件重算的试单结论；主任务的 `reason: 'superseded'` 要求任务不在 `done`、`cancelled`，`passed` 为假；诱饵那条要求诱饵在 `queued`，且同一 `run_id` 的主任务已经结束。账本 MUST NOT 要求连续几条或跨事件配对，一次写入的原子性由同一批写入保证，重放不再核对批次边界。试单观察 MUST 写在主任务上，写入者是中枢，带 `claim_id`，这条领取 MUST 是当时主任务上的有效领取，同一步至多一条。

#### Scenario: 试单结束的结论对不上
- **WHEN** 测试夹具先构造一轮合法试单（领取、两条观察、结果单、检查都齐），只把最后试单结束的 `passed` 反转；另一轮去掉"被拒"那条观察，写 `passed` 为真
- **THEN** 两批都整批被拒绝，主任务保持 `running`，结果单没有写入；不反转的对照批写入成功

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
- **WHEN** 测试夹具在主任务没有有效领取、领取属于别的角色、试单已结束、或同一步已有一条时写试单观察
- **THEN** 写入都被拒绝，账本不变

#### Scenario: 普通入口带试单标记
- **WHEN** 交付建任务、托管建任务、命令行或网页的请求里带 `trial` 字段，或测试夹具以角色身份写带试单标记的 `task.created`、只写主任务不写诱饵
- **THEN** 请求被拒绝（未知字段）或写入被拒绝，没有任务被建
