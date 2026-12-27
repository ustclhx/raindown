## ADDED Requirements

### Requirement: 账本只追加
系统 SHALL 把所有任务相关的变化记录为事件，写入 `state/ledger-v2.db`（本版本的账本文件；上一版的 `state/ledger.db` 按 hub-daemon 拒绝，不打开）。每个事件包含：单调递增的序号、时间、类型、所属 workspace、关联任务、操作者，以及载荷。已写入的事件 MUST NOT 被修改或删除。

#### Scenario: 交付任务被领取
- **WHEN** 通过 `task_claim` 领取一张待领交付任务
- **THEN** 账本新增一条 `task.claimed` 事件，没有 `task.started`，此前的事件保持不变

#### Scenario: 待领时直接转给角色留下的事件
- **WHEN** 使用者把一张 `queued` 的交付任务直接转给角色
- **THEN** 账本新增一条 `task.handed_off` 事件，没有 `task.claimed`，任务变为 `running`

### Requirement: 建任务的合同
创建任务时 SHALL 提供一份合同。账本里只有交付任务一种。合同写：目标、所属 workspace、负责人、交付约定名，可选上下文引用、父任务、指给的角色（`assignee`）、幂等键与"使用者要亲自看"（`owner_sign_off`，新任务一律写明是或否；试单不带）；由人或角色领取（见 delivery-tasks）。中枢在创建时把交付约定的副本与版本固定进任务（见 deliverable-spec）。试单标记只存在于账本的落账格式里，任何建任务请求都不接受它。

不符合 schema 的合同 MUST 被拒绝，并返回逐字段的错误。

#### Scenario: 缺少 workspace
- **WHEN** 创建任务时没有提供 workspace
- **THEN** 创建被拒绝，错误中指出 `workspace` 字段缺失，账本不新增任何事件

#### Scenario: workspace 未定义
- **WHEN** 合同中的 workspace 是 `ws/unknown`
- **THEN** 创建被拒绝，错误码为 `unknown_workspace`

#### Scenario: 合同里有不认识的字段
- **WHEN** 建任务的请求里写了 `executor: fake`，或一条 `task.created` 合同里带 `executor`
- **THEN** 请求与写入都被拒绝，错误说明有不认识的字段

#### Scenario: 没有这个字段的旧合同
- **WHEN** 账本里有一张升级前建的任务，合同没有 `owner_sign_off`，约定只剩必填字段检查和中枢取证，升级后角色交齐结果单且取证通过
- **THEN** 任务仍等使用者签收；删掉投影重建，结果一样，账本没有补写自动完成

### Requirement: 任务状态的转换
任务状态 SHALL 只按以下转换变化：
- `queued → running | cancelled`
- `running → verifying | done | failed | blocked | cancelled | queued | running`
- `verifying → done | failed | blocked | cancelled | queued | running`
- `blocked → queued | running | cancelled | failed | done`
- `done | failed → queued`

其中 `done`、`failed`、`cancelled` 是终态。`running → running` 只由换手产生；`done → queued` 只由使用者退回自动完成、撤回平台上的签收产生；试单任务不能 `failed → queued`。转换只能由"交付任务的状态转换"所规定的事件触发。不合法的转换 MUST 被拒绝，并且不写入事件。

#### Scenario: 已完成的任务不能再运行
- **WHEN** 对一个 `done` 状态的任务写入 `task.claimed`
- **THEN** 该请求被拒绝，错误码为 `invalid_transition`，任务状态保持 `done`

#### Scenario: 同状态换手
- **WHEN** 使用者把角色 A 正在做的任务转给角色 B
- **THEN** 一条 `task.handed_off` 让任务从 `running` 到 `running`

### Requirement: 任务的结果
任务的结果 SHALL 是结果单与签收或自动完成记录（见 delivery-tasks）。

#### Scenario: 查看已签收的交付任务
- **WHEN** 用户运行 `raindown task show <id>`，而该交付任务已签收
- **THEN** 输出包含每份结果单、检查结果与签收人

#### Scenario: 查看自动完成的交付任务
- **WHEN** 用户运行 `raindown task show <id>`，而该交付任务是自动完成的
- **THEN** 输出写"自动完成，没有经过你确认"、列出通过了哪几项检查，没有签收人

### Requirement: 停用的事件照常读过
账本里已有的停用事件（以前节点启动时写的 `node.registered`）SHALL 原样留在账本里，读事件、按编号看事件都能看到；升级和重建投影遇到它 MUST 照常读过，不报错、不影响任何投影。停用的事件类型 MUST NOT 再写入，写入时返回 `invalid_event`。升级时的建表、补列、去掉只给它们用的投影表和按事件重建全部投影 MUST 在同一个事务里完成；中途失败整体回滚，表结构、事件和投影都保持升级前的样子。

#### Scenario: 升级带着节点登记的账本
- **WHEN** 一份账本里有几十条 `node.registered`、各种交付任务和建议、日报的事件，用新版本启动中枢，之后再运行 `raindown hub rebuild`
- **THEN** 两次都成功，任务、建议、日报与升级前逐项相同；原有事件逐条不变，只在后面多出中枢启动和重建的记录

#### Scenario: 不再接受
- **WHEN** 测试写入一条 `node.registered`
- **THEN** 返回 `invalid_event`，账本序号不变

#### Scenario: 升级中途失败
- **WHEN** 一份带旧表的账本里有一条托管任务的 `task.created`，用新版本打开
- **THEN** 打不开，说明写账本升级失败、已整体回滚；表结构、事件和投影都与打开前相同

## MODIFIED Requirements

### Requirement: 投影可重建
任务的当前状态 SHALL 由事件投影得到。系统 MUST 能从事件流完整重建全部投影，重建结果与增量维护的结果一致。

#### Scenario: 删除投影后重建
- **WHEN** 投影表被清空后运行 `raindown hub rebuild`
- **THEN** 每个任务的状态、领取记录、结果单和时间戳与清空前完全一致

### Requirement: 幂等创建
创建任务时 SHALL 支持可选的幂等键。使用者本人与每个角色各有自己的命名空间，角色建任务的键以 `role:<标识>:` 加原键存放，互不命中（见 delivery-tasks"建任务防重"）。请求原键仍为 1–200 字符。省略键不加前缀。角色带键落账时必须恰有与事件作者相符的 `role:<标识>:` 外层前缀，去掉这一层后按原键规则校验（存储最多 230）。非角色不得用该保留前缀，原长度限制不变。写入和重建都核对。同一个幂等键再次提交、且已有任务与请求的 workspace 和 `owner_sign_off` 都相同时，系统 MUST 返回已有的任务，不创建新任务；workspace 或这项要求不同时 MUST 返回 `idempotency_conflict`，不返回已有任务。

#### Scenario: 重复提交
- **WHEN** 用同一个幂等键连续两次创建任务
- **THEN** 两次返回同一个任务 id，账本中只有一条 `task.created` 事件

#### Scenario: 跨 workspace 重复
- **WHEN** 用同一个幂等键先在 `ws/global` 建任务，再在另一个 workspace 建任务
- **THEN** 第二次返回 `idempotency_conflict`，不新建任务

#### Scenario: 不同身份同一个键
- **WHEN** 使用者与角色 `planner` 都用键 `k1` 在 `ws/demo` 建交付任务，删除投影重建后两边各再提交一次
- **THEN** 共两张任务；每次提交都取回自己那张，不返回对方的

### Requirement: 交付任务必须有领取
处于 `running`、`verifying` 的交付任务，以及因领取到期以外的原因处于 `blocked` 的交付任务，MUST 有且只有一条有效领取；`queued`、因领取到期处于 `blocked`、终态的交付任务 MUST 没有有效领取；这条规则 MUST 在同一事务里应用完事件之后核对，会违反的事件 MUST 被拒绝、整批回滚、投影不变。有效领取由使用者转给角色时凭据为空、记为使用者指派，仍算持有。交付任务的负责人只能是使用者本人；领取人是使用者本人或某个角色（`role:<标识>`）。领取、交结果、提问、报卡住、报失败事件的写入者 MUST 是当前有效领取的领取人（领取事件为新领取的领取人）；签收、退回（含退回自动完成）、回复、取消、手动重试与换手的写入者 MUST 是使用者本人；自动完成的写入者 MUST 是中枢；领取到期的写入者 MUST 是中枢，且领取编号、截止时间与投影一致、事件时间不早于截止时间，按这些固定值核对，不只比对事件里自报的字段。领取与结果单的凭据 MUST 与写入者双向一致：写入者是使用者当且仅当凭据是本人凭据；写入者是某个角色当且仅当凭据快照的 `role_id` 是这个角色；角色凭据快照为 `{id, role_id, kind, delegate}`。`id` 为凭据编号，`role_id` 取认证出的 `Caller.principal.id`，其余取 `Caller.credential`。领取人、结果单写入者分别须为对应快照的 `role:<role_id>`。同一角色普通提交允许换同类别凭据，试单还须编号相同。重放只核事件内的一致性。类别 human、代交标记为真、（结果单的）代交对象为使用者三者同真同假；领取凭据不为空时，结果单凭据的类别 MUST 等于领取凭据的类别。这些只按事件里的事实核对，重放不读角色文件。`task.claimed` 必带本人或角色凭据，不接受空值或 `assigned_by`；只有 `task.handed_off` 转给角色产生的领取投影才是空凭据并记 `assigned_by: 'user'`，只记标识，不带类别。换手事件 MUST 带 `previous_claim_id`，且等于事件写入前最近一次领取的编号（没有领取过时为空）；`previous_claimant` MUST 等于这条领取的领取人；`from_claim_id` MUST 等于写入前实际的有效领取编号，没有有效领取时为空；最近一次领取的领取人是角色、它有效或因到期结束、且之前没有换手事件的 `stop_confirmed_claim_id` 等于它时，换手事件 MUST 带等于它的 `stop_confirmed_claim_id`，其余情况 MUST 为空。检查结果 MUST 与固定约定的检查逐条对应。一批事件中任何一条不合法时，整批 MUST 回滚。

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
- **WHEN** 最近一次领取人为 `role:helper`、领取仍有效，分别写入：没有停手确认；停手确认指向更早一条领取；`previous_claim_id` 不是最近一次领取；`previous_claimant` 写成别人；`from_claim_id` 为空
- **THEN** 五条写入都被拒绝，账本不变；同一任务放回待领之后，`from_claim_id` 为空、`previous_claim_id` 仍是 helper 那条、不带停手确认的转交写入成功

#### Scenario: 待领时直接转给角色
- **WHEN** 对一张 `queued` 的交付任务写入转给 `role:helper` 的换手事件
- **THEN** 写入成功，任务 `running`，新领取凭据为空、记为使用者指派，领取里只有标识、没有类别；随后同一批里若再写一条把它结束的事件而不留有效领取，整批被拒绝

#### Scenario: 凭据与写入者反向伪造
- **WHEN** 测试夹具分别写入：写入者为 `role:helper`、凭据为本人凭据的领取；写入者为 `user`、凭据为角色凭据的结果单；`helper` 的领取凭据类别 human，结果单凭据只把类别、代交标记和代交对象一起改成 automated 的样子；领取或结果单快照的 `role_id` 换成另一个同类别角色
- **THEN** 四批都整批被拒绝，账本不变，重建同样拒绝；正常情况下同一角色换一份同类别凭据交结果单写入成功

#### Scenario: 截止时间重放一致
- **WHEN** 一张任务经历角色领取、提问、回答、交结果、退回、到期、换手后，删除投影重建
- **THEN** 每条领取的截止时间、暂停时刻、结束原因、指派来源与增量投影完全相同；随机生成的事件序列（含换手、到期和试单）重建与增量同样一致

### Requirement: 入队事件的叫醒计划
`task.created`、`task.requeued`、`task.handed_off`（`release`）SHALL 可带可选字段 `wake_plan{ role, pickup_minutes }`，由中枢计算、调用方不能提供。账本 MUST 只按事件与已有历史校验：`role` 等于合同指派（`release` 时等于原合同指派）；事件写入者是 `user`，或写入者是 `hub` 且这条 `task.created` 带 `automation`；`pickup_minutes` 为 1–1440 的整数；试单对照任务不能带；`task.handed_off` 的 `takeover`、`reassign` 不能带。校验器只核对可重放的历史事实，MUST 不要求旧事件补这个字段，也不凭历史推断当年角色文件的内容；没有这个字段的旧事件照常重放。建任务、重试、换手三个外部请求的模式保持严格，夹带 `wake_plan` 的请求 MUST 被拒。

#### Scenario: 不合规的叫醒计划
- **WHEN** 测试分别构造：任务没有指派却带它、`role` 与指派不同、`takeover` 或 `reassign` 带它、写入者是角色、写入者是 hub 但事件不是带 `automation` 的 `task.created`（含 hub 写的 `task.requeued`）、对照任务带它、分钟数为 0、1441 或小数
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

### Requirement: 没人来领的事件
账本 SHALL 有事件 `task.pickup_overdue{ queued_seq, role }`，写入者只能是中枢。账本 MUST 只按账本里的值校验：任务不是试单、当前 `queued`；`queued_seq` 是当前事件之前最近一次入队事件的序号，那条事件带 `wake_plan` 且 `role` 等于 `wake_plan.role`；这次入队之后还没有过这种事件。校验函数 MUST 收到一个序号上界（写入时是即将分配的序号，重放时是这条事件自己的序号），"最近一次入队"和"之后有没有过"都只看上界之前的事件，重建时也不看之后已经在表里的事件；事件时间不早于入队事件时间加 `wake_plan.pickup_minutes` 分钟。它不改变任务状态；投影 `tasks.pickup_overdue_seq`（可为空的列，经现有补列清单加到已有账本）记下它的序号，任务离开待领或再次入队时清空。中枢在领取到期清扫里检查（启动立即、之后每 30 秒），在写入事务里重取任务和最近入队事件、用事务内的当前时间判断期限；判定不读角色文件和任何叫醒结果。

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
- **WHEN** 测试分别构造：`queued_seq` 不是最近一次入队、入队事件没有 `wake_plan`、`role` 不符、时间早于期限、同一次入队写第二条、写入者不是中枢、对试单主任务写、对 `running` 的任务写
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

## REMOVED Requirements

### Requirement: 只追加的事件账本
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"账本只追加"。

### Requirement: 任务合同
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"建任务的合同"。

### Requirement: 状态机
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"任务状态的转换"。

### Requirement: 任务结果
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"任务的结果"。

### Requirement: 取消
**Reason**: 中枢不再自己启动 agent：bot 在各自的平台上跑，任务一律由人或角色领取。
**Migration**: 交付任务的取消见 delivery-tasks "取消与重试交付任务"，由中枢直接完成。

### Requirement: 托管任务的条件转换
**Reason**: 中枢不再自己启动 agent：bot 在各自的平台上跑，任务一律由人或角色领取。
**Migration**: 无。

### Requirement: 事件只作用于对应种类的任务
**Reason**: 账本里只有交付任务一种，没有别的种类要防。
**Migration**: 托管任务专用的事件类型都删掉了，写入时返回 `invalid_event`；旧账本里的照常读过，见"停用的事件照常读过"。

### Requirement: 两种任务混合重放
**Reason**: 账本里只有交付任务一种。
**Migration**: 重建与增量一致的要求见"投影可重建"。

### Requirement: 非使用者建任务的验收命令
**Reason**: 中枢不再自己启动 agent：bot 在各自的平台上跑，任务一律由人或角色领取。
**Migration**: 无。

### Requirement: 父任务链的层数
**Reason**: 上限防的是 agent 一层层往下派活、每张都由中枢启动执行；现在建任务不会启动任何东西，角色建的任务也不通知对方。
**Migration**: 无。
