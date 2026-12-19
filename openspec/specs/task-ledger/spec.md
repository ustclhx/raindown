# task-ledger Specification

## Purpose
规定 Raindown 任务账本的事件模型、任务合同、状态机与投影，使任务的每一次变化都可追溯、可重放，并在进程崩溃后不丢失。

## Requirements

### Requirement: 只追加的事件账本
系统 SHALL 把所有任务相关的变化记录为事件，写入 `state/ledger.db`。每个事件包含：单调递增的序号、时间、类型、所属 workspace、关联任务、操作者，以及载荷。已写入的事件 MUST NOT 被修改或删除。

#### Scenario: 状态变化留下事件
- **WHEN** 一个托管任务从 `queued` 变为 `running`
- **THEN** 账本新增一条 `task.started` 事件，此前的事件保持不变

#### Scenario: 交付任务被领取
- **WHEN** 一个交付任务从 `queued` 变为 `running`
- **THEN** 账本新增一条 `task.claimed` 事件，没有 `task.started`，此前的事件保持不变

### Requirement: 投影可重建
任务的当前状态 SHALL 由事件投影得到。系统 MUST 能从事件流完整重建全部投影，重建结果与增量维护的结果一致。

#### Scenario: 删除投影后重建
- **WHEN** 投影表被清空后运行 `raindown hub rebuild`
- **THEN** 每个任务的状态、尝试次数和时间戳与清空前完全一致

### Requirement: 任务合同
创建任务时 SHALL 提供一份合同。合同分两种，以种类区分，二者在同一账本中：

- **托管任务**：目标、所属 workspace、角色、执行器类型、工作目录（可选）、所需节点能力、上下文引用（brain 条目或文件路径）、验收命令（可选）、超时，以及是否允许重试；由节点启动执行器完成。
- **交付任务**：目标、所属 workspace、负责人、交付约定名，可选上下文引用、父任务与幂等键；不指定角色和执行器，由人或角色领取（见 delivery-tasks）。中枢在创建时把交付约定的副本与版本固定进任务（见 deliverable-spec）。

合同的种类由创建入口决定，调用方提交的请求不带种类。不符合 schema 的合同 MUST 被拒绝，并返回逐字段的错误。

#### Scenario: 缺少 workspace
- **WHEN** 分别经托管与交付两个入口创建任务时没有提供 workspace
- **THEN** 两次创建都被拒绝，错误中指出 `workspace` 字段缺失，账本不新增任何事件

#### Scenario: workspace 未定义
- **WHEN** 托管或交付合同中的 workspace 是 `ws/unknown`
- **THEN** 创建被拒绝，错误码为 `unknown_workspace`

#### Scenario: 交付任务带执行器
- **WHEN** 建交付任务的请求里写了 `executor: fake`，或一条交付任务的 `task.created` 合同里带 `executor`
- **THEN** 请求与写入都被拒绝，错误指出 `executor` 不是交付任务的字段

#### Scenario: 两种任务同一账本
- **WHEN** 先建一张托管任务，再建一张交付任务
- **THEN** 两张任务都出现在 `raindown task list` 中并标明种类；按种类过滤时只列出对应的一张

### Requirement: 状态机
任务状态 SHALL 只按以下转换变化：
- `queued → running | blocked | cancelled`
- `running → verifying | done | failed | blocked | cancelled | queued`
- `verifying → done | failed | blocked | cancelled | queued | running`
- `blocked → queued | running | cancelled | failed | done`
- `done | failed → queued`

其中 `done`、`failed`、`cancelled` 是终态。带条件的转换只能由"托管任务的条件转换"与"交付任务的状态转换"所规定的事件触发。不合法的转换 MUST 被拒绝，并且不写入事件。

#### Scenario: 已完成的任务不能再运行
- **WHEN** 对一个 `done` 状态的托管任务提交 `task.started`
- **THEN** 该请求被拒绝，错误码为 `invalid_transition`，任务状态保持 `done`

#### Scenario: 排队中的任务只能因隔离不可用而卡住
- **WHEN** 中枢以外的身份，或不带 `isolation_unavailable` 消息，对 `queued` 任务提交 `task.blocked`
- **THEN** 该请求被拒绝，任务保持 `queued`

### Requirement: 任务结果
托管任务结束（`done` 或 `failed`）时 SHALL 附带结果，包括：摘要、产物列表（文件路径、PR 链接等）、验收命令的执行结果，以及执行者。结果格式由 JSON Schema 描述。交付任务的结果是结果单与签收记录（见 delivery-tasks），不附执行者结果。

#### Scenario: 查看已完成任务的结果
- **WHEN** 用户运行 `raindown task show <id>`，而该托管任务已完成
- **THEN** 输出包含结果摘要、产物和每条验收命令的退出码

#### Scenario: 查看已签收的交付任务
- **WHEN** 用户运行 `raindown task show <id>`，而该交付任务已签收
- **THEN** 输出包含每份结果单、检查结果与签收人

### Requirement: 幂等创建
创建任务时 SHALL 支持可选的幂等键，两种任务共用同一命名空间。同一个幂等键再次提交、且已有任务与请求的种类和 workspace 相同时，系统 MUST 返回已有的任务，不创建新任务；种类或 workspace 不同时 MUST 返回 `idempotency_conflict`，不返回已有任务。

#### Scenario: 重复提交
- **WHEN** 用同一个幂等键连续两次创建托管任务
- **THEN** 两次返回同一个任务 id，账本中只有一条 `task.created` 事件

#### Scenario: 跨 workspace 重复
- **WHEN** 用同一个幂等键先在 `ws/global` 建任务，再在另一个 workspace 建同种任务
- **THEN** 第二次返回 `idempotency_conflict`，不新建任务

### Requirement: 取消
用户与 supervisor SHALL 能取消非终态的托管任务。托管任务正在运行时，持有租约的节点 MUST 在下一次续约时得知取消，停止执行器，并以 `cancelled` 结束。交付任务的取消见 delivery-tasks，由中枢直接完成。

#### Scenario: 取消运行中的任务
- **WHEN** 用户取消一个 `running` 状态的托管任务
- **THEN** 节点在下一次续约时收到取消指令，停止执行器，任务最终变为 `cancelled`

### Requirement: parent 校验
任何身份创建任务时，若合同带 `parent`，中枢 SHALL 校验该任务存在且与新任务属于同一 workspace，否则拒绝（`parent_not_found` 或 `workspace_mismatch`）。

#### Scenario: 跨 workspace 挂载
- **WHEN** 新任务属于 `ws/product-res`，`parent` 是 `ws/xuanxue-saas` 的任务
- **THEN** 返回 `workspace_mismatch`，不创建任务

#### Scenario: 不存在的 parent
- **WHEN** `parent` 指向不存在的任务 id
- **THEN** 返回 `parent_not_found`

### Requirement: 托管任务的条件转换
以下托管任务的转换 SHALL 只由指定事件触发：`queued → blocked` 仅由中枢写入，用于 `isolation: required` 的任务没有可用的已隔离节点（`blocked(other)`，消息以 `isolation_unavailable：` 开头，不带租约）；`running | verifying → queued` 仅当允许重试的任务租约过期、且未超过最大尝试次数时；`blocked → done` 仅依据本任务已存在的 PR 判定完成；`failed → queued` 由手动重试或 PR 评论恢复；`done → queued` 仅由 PR 评论恢复。PR 评论恢复要求有可恢复订阅、属于可直通人类评论且授权与资格复核通过；关闭了主管、角色被撤权、已有合并任务等情况不恢复。托管任务允许 `verifying → failed`。

#### Scenario: 已完成任务被评论恢复
- **WHEN** 一个 `done` 托管任务有可恢复的 PR 订阅，名单内用户在它开出的 PR 上发了可直通的人类评论，授权与资格复核通过
- **THEN** 任务以 `task.requeued(input)` 回到 `queued`；用 `manual` 原因写入则被拒绝；同一评论在已有合并任务或角色已撤权时不恢复

### Requirement: 交付任务的状态转换
交付任务 SHALL 只按以下事件转换：领取 `queued → running`；提交结果单 `running → verifying`；签收 `verifying → done`；退回 `verifying → running`；提问或报卡住 `running → blocked`；回答 `blocked → running`；报失败 `running → failed`；取消 任何非终态 `→ cancelled`；手动重试 `failed → queued`。`verifying → running` MUST 只能由退回触发。

#### Scenario: 等验收时报失败
- **WHEN** 交付任务处于 `verifying`，写入 `task.failed`
- **THEN** 写入被拒绝，任务保持 `verifying`；托管任务在 `verifying` 写入 `task.failed` 照常成功

### Requirement: 事件只作用于对应种类的任务
对已存在的任务，系统 SHALL 先核对作用域为任务的事件是否适用于该任务的种类，再判断状态转换；作用域不是任务的事件（例如收件箱条目的开启与关闭）即使带任务编号也不受此限。托管任务专用的事件（派工、租约、节点上报与续约、带回复重排、请求取消、分支上报、策略变化通知、PR 订阅与输入、委托与代答等）作用于交付任务，或交付任务专用的事件（领取、提交、检查、签收、退回）作用于托管任务时，MUST 被拒绝，错误码为 `wrong_task_kind`，不写入事件。

#### Scenario: 交付任务不能被派工
- **WHEN** 分别对一张 `queued` 的交付任务写入 `task.started` 与 `lease.granted`
- **THEN** 两次写入都被拒绝，错误码为 `wrong_task_kind`（而不是 `invalid_transition`），任务保持 `queued`，账本最大序号不变

#### Scenario: 托管任务不能被退回
- **WHEN** 对一张 `verifying` 的托管任务写入 `task.returned`
- **THEN** 写入被拒绝，错误码为 `wrong_task_kind`

#### Scenario: 交付任务的收件箱条目照常开关
- **WHEN** 交付任务提问后被回答，收件箱写入带该任务编号的 `inbox.item_created` 与 `inbox.item_closed`，之后重建投影
- **THEN** 两条事件都写入成功，条目先开后关，重建成功且结果一致

### Requirement: 交付任务必须有领取
处于 `running`、`verifying`、`blocked` 的交付任务 MUST 有且只有一条有效领取；会使交付任务处于这些状态却没有有效领取的事件 MUST 被拒绝。交付任务的负责人、领取人与凭据本版本只能是使用者本人；领取、交结果、提问、报卡住、报失败事件的写入者 MUST 是当前有效领取的领取人，签收与退回的写入者 MUST 是负责人，回复、取消与手动重试的写入者 MUST 是使用者本人，按这些固定值核对，不只比对事件里自报的字段。检查结果 MUST 与固定约定的检查逐条对应。一批事件中任何一条不合法时，整批 MUST 回滚。托管任务的持有规则不变：只有解除卡住回到运行时要求活动租约。

#### Scenario: 没有领取的交付任务不能解除卡住
- **WHEN** 测试夹具让一张 `blocked` 交付任务的领取失效，此时写入 `task.unblocked`
- **THEN** 写入被拒绝，任务状态与账本最大序号不变

#### Scenario: 冒名提交整批回滚
- **WHEN** 一批事件先写合法的 `task.claimed`，再写一条写入者不是领取人的 `task.submitted`
- **THEN** 整批被拒绝，任务仍为 `queued`，账本没有新增事件；领取人与自报的 `claimant` 都写成 `claude`、或检查结果为空或与约定不对应时，同样整批回滚

### Requirement: 两种任务混合重放
账本中同时有托管任务与交付任务的事件时，从事件重建得到的全部投影（含领取记录与结果单）MUST 与增量维护的结果一致。

#### Scenario: 混合账本重建
- **WHEN** 同一账本里有一张经节点跑完的托管任务和一张经过退回、补交、签收的交付任务，执行 `raindown hub rebuild`
- **THEN** 两张任务的状态、时间戳、领取记录、结果单、检查结果与签收记录与重建前完全一致

### Requirement: 旧账本拒绝启动
中枢 SHALL 在取得单实例锁后、初始化令牌和打开账本之前，识别本版本之前建的数据目录；识别到时 MUST 拒绝启动并释放锁，错误码为 `ledger_incompatible`，提示这个数据目录是旧版本建的、请换一个新的数据目录，并列出发现的旧文件；MUST NOT 删除或改写已有数据（旧文件逐字节不变），也 MUST NOT 为此生成令牌或新建账本。数据目录里还没有账本时照常新建，`raindown doctor` 不为检查而建库。

#### Scenario: 用旧数据目录启动
- **WHEN** 用本版本的中枢打开一个旧版本建的数据目录（`state/` 下有旧版本的账本文件或其日志，即使同时已有本版本的账本）
- **THEN** 中枢退出并提示换新的数据目录，旧文件逐字节不变，不生成令牌；空目录与本版本数据目录的正常重启不受影响
