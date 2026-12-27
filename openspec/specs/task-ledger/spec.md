# task-ledger Specification

## Purpose
规定 Raindown 任务账本的事件模型、任务合同、状态机与投影，使任务的每一次变化都可追溯、可重放，并在进程崩溃后不丢失。

## Requirements

### Requirement: 只追加的事件账本
系统 SHALL 把所有任务相关的变化记录为事件，写入 `state/ledger-v2.db`（本版本的账本文件；上一版的 `state/ledger.db` 按 hub-daemon 拒绝，不打开）。每个事件包含：单调递增的序号、时间、类型、所属 workspace、关联任务、操作者，以及载荷。已写入的事件 MUST NOT 被修改或删除。

#### Scenario: 状态变化留下事件
- **WHEN** 一个托管任务从 `queued` 变为 `running`
- **THEN** 账本新增一条 `task.started` 事件，此前的事件保持不变

#### Scenario: 交付任务被领取
- **WHEN** 通过 `task_claim` 领取一张待领交付任务
- **THEN** 账本新增一条 `task.claimed` 事件，没有 `task.started`，此前的事件保持不变

#### Scenario: 待领时直接转给角色留下的事件
- **WHEN** 使用者把一张 `queued` 的交付任务直接转给角色
- **THEN** 账本新增一条 `task.handed_off` 事件，没有 `task.claimed`，任务变为 `running`

### Requirement: 投影可重建
任务的当前状态 SHALL 由事件投影得到。系统 MUST 能从事件流完整重建全部投影，重建结果与增量维护的结果一致。

#### Scenario: 删除投影后重建
- **WHEN** 投影表被清空后运行 `raindown hub rebuild`
- **THEN** 每个任务的状态、尝试次数和时间戳与清空前完全一致

### Requirement: 任务合同
创建任务时 SHALL 提供一份合同。合同分两种，以种类区分，二者在同一账本中：

- **托管任务**：目标、所属 workspace、角色、执行器类型、工作目录（可选）、所需节点能力、上下文引用（brain 条目或文件路径）、验收命令（可选）、超时，以及是否允许重试；由节点启动执行器完成。
- **交付任务**：目标、所属 workspace、负责人、交付约定名，可选上下文引用、父任务、指给的角色（`assignee`）、幂等键与"使用者要亲自看"（`owner_sign_off`，新任务一律写明是或否；试单不带）；不指定执行配置和执行器，由人或角色领取（见 delivery-tasks）。中枢在创建时把交付约定的副本与版本固定进任务（见 deliverable-spec）。试单标记只存在于账本的落账格式里，任何建任务请求都不接受它。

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

#### Scenario: 托管合同不接受指派
- **WHEN** 经托管入口建任务时写了 `assignee`
- **THEN** 被拒绝，错误指出 `assignee` 不是托管任务的字段

#### Scenario: 没有这个字段的旧合同
- **WHEN** 账本里有一张升级前建的任务，合同没有 `owner_sign_off`，约定只剩必填字段检查和中枢取证，升级后角色交齐结果单且取证通过
- **THEN** 任务仍等使用者签收；删掉投影重建，结果一样，账本没有补写自动完成

### Requirement: 状态机
任务状态 SHALL 只按以下转换变化：
- `queued → running | blocked | cancelled`
- `running → verifying | done | failed | blocked | cancelled | queued | running`
- `verifying → done | failed | blocked | cancelled | queued | running`
- `blocked → queued | running | cancelled | failed | done`
- `done | failed → queued`

其中 `done`、`failed`、`cancelled` 是终态。`running → running` 只由交付任务的换手产生；交付任务的 `done → queued` 只由使用者退回自动完成产生；试单任务不能 `failed → queued`。带条件的转换只能由"托管任务的条件转换"与"交付任务的状态转换"所规定的事件触发。不合法的转换 MUST 被拒绝，并且不写入事件。

#### Scenario: 已完成的任务不能再运行
- **WHEN** 对一个 `done` 状态的托管任务提交 `task.started`
- **THEN** 该请求被拒绝，错误码为 `invalid_transition`，任务状态保持 `done`

#### Scenario: 排队中的任务只能因隔离不可用而卡住
- **WHEN** 中枢以外的身份，或不带 `isolation_unavailable` 消息，对 `queued` 任务提交 `task.blocked`
- **THEN** 该请求被拒绝，任务保持 `queued`

#### Scenario: 同状态换手
- **WHEN** 使用者把角色 A 正在做的任务转给角色 B
- **THEN** 一条 `task.handed_off` 让任务从 `running` 到 `running`；对托管任务追加 `task.handed_off` 被拒绝

### Requirement: 任务结果
托管任务结束（`done` 或 `failed`）时 SHALL 附带结果，包括：摘要、产物列表（文件路径、PR 链接等）、验收命令的执行结果，以及执行者。结果格式由 JSON Schema 描述。交付任务的结果是结果单与签收或自动完成记录（见 delivery-tasks），不附执行者结果。

#### Scenario: 查看已完成任务的结果
- **WHEN** 用户运行 `raindown task show <id>`，而该托管任务已完成
- **THEN** 输出包含结果摘要、产物和每条验收命令的退出码

#### Scenario: 查看已签收的交付任务
- **WHEN** 用户运行 `raindown task show <id>`，而该交付任务已签收
- **THEN** 输出包含每份结果单、检查结果与签收人

#### Scenario: 查看自动完成的交付任务
- **WHEN** 用户运行 `raindown task show <id>`，而该交付任务是自动完成的
- **THEN** 输出写"自动完成，没有经过你确认"、列出通过了哪几项检查，没有签收人

### Requirement: 幂等创建
创建任务时 SHALL 支持可选的幂等键。同一个建任务身份内，两种任务共用同一命名空间；使用者本人与托管入口沿用原来的命名空间和规则，角色建任务的键以 `role:<标识>:` 加原键存放，互不命中（见 delivery-tasks"建任务防重区分种类"）。请求原键仍为 1–200 字符。省略键不加前缀。角色带键落账时必须恰有与事件作者相符的 `role:<标识>:` 外层前缀，去掉这一层后按原键规则校验（存储最多 230）。非角色不得用该保留前缀，原长度限制不变。写入和重建都核对。同一个幂等键再次提交、且已有任务与请求的种类和 workspace 相同（交付任务还要 `owner_sign_off` 相同，见 delivery-tasks"建任务防重区分种类"）时，系统 MUST 返回已有的任务，不创建新任务；种类、workspace 或这项要求不同时 MUST 返回 `idempotency_conflict`，不返回已有任务。

#### Scenario: 重复提交
- **WHEN** 用同一个幂等键连续两次创建托管任务
- **THEN** 两次返回同一个任务 id，账本中只有一条 `task.created` 事件

#### Scenario: 跨 workspace 重复
- **WHEN** 用同一个幂等键先在 `ws/global` 建任务，再在另一个 workspace 建同种任务
- **THEN** 第二次返回 `idempotency_conflict`，不新建任务

#### Scenario: 不同身份同一个键
- **WHEN** 使用者与角色 `planner` 都用键 `k1` 在 `ws/demo` 建交付任务，删除投影重建后两边各再提交一次
- **THEN** 共两张任务；每次提交都取回自己那张，不返回对方的

### Requirement: 取消
用户 SHALL 能取消非终态的托管任务。托管任务正在运行时，持有租约的节点 MUST 在下一次续约时得知取消，停止执行器，并以 `cancelled` 结束。交付任务的取消见 delivery-tasks，由中枢直接完成。

#### Scenario: 取消运行中的任务
- **WHEN** 用户取消一个 `running` 状态的托管任务
- **THEN** 节点在下一次续约时收到取消指令，停止执行器，任务最终变为 `cancelled`

### Requirement: parent 校验
任何身份创建任务时，若合同带 `parent`，中枢 SHALL 校验该任务存在且与新任务属于同一 workspace，否则拒绝（`parent_not_found` 或 `workspace_mismatch`）。

#### Scenario: 跨 workspace 挂载
- **WHEN** 新任务属于 `ws/product-app`，`parent` 是 `ws/website-saas` 的任务
- **THEN** 返回 `workspace_mismatch`，不创建任务

#### Scenario: 不存在的 parent
- **WHEN** `parent` 指向不存在的任务 id
- **THEN** 返回 `parent_not_found`

### Requirement: 托管任务的条件转换
以下托管任务的转换 SHALL 只由指定事件触发：`queued → blocked` 仅由中枢写入，用于 `isolation: required` 的任务没有可用的已隔离节点（`blocked(other)`，消息以 `isolation_unavailable：` 开头，不带租约）；`running | verifying → queued` 仅当允许重试的任务租约过期、且未超过最大尝试次数时；`blocked → done` 仅依据本任务已存在的 PR 判定完成；`failed → queued` 由手动重试或 PR 评论恢复；`done → queued` 仅由 PR 评论恢复。PR 评论恢复要求有可恢复订阅、属于可直通人类评论且授权与资格复核通过；执行配置已不存在、已不可直通等情况不恢复。托管任务允许 `verifying → failed`。

#### Scenario: 已完成任务被评论恢复
- **WHEN** 一个 `done` 托管任务有可恢复的 PR 订阅，名单内用户在它开出的 PR 上发了可直通的人类评论，授权与资格复核通过
- **THEN** 任务以 `task.requeued(input)` 回到 `queued`；用 `manual` 原因写入则被拒绝；同一评论在执行配置已被删除时不恢复

### Requirement: 交付任务的状态转换
交付任务 SHALL 只按以下事件转换：领取 `queued → running`；提交结果单 `running → verifying`；签收 `verifying → done`；自动完成 `task.auto_accepted`（写入者为中枢）`verifying → done`；退回 `verifying → running`；退回自动完成 `task.requeued`（原因 `owner_return`，写入者为使用者）`done → queued`；提问或报卡住 `running → blocked`；回答 `blocked → running`；报失败 `running → failed`；取消 任何非终态 `→ cancelled`；手动重试 `failed → queued`；领取到期 `running → blocked`（卡住原因 `claim_expired`）；试单结束（只对试单任务，写入者为中枢）；审查自动结束 `task.auto_closed`（只对带 `automation.open = review` 且带 `review_of` 的任务，写入者为中枢）：`review_submitted` 从 `verifying` 到 `done`（领取与结果单记为 `auto_closed`），`superseded` 从任何非终态到 `cancelled`（原任务有了更新的结果单）；换手（写入者为使用者）。换手与试单结束的去向 MUST 由当前状态和载荷算出：换手 `takeover`、`reassign` 从 `running / blocked / verifying`（`reassign` 另含 `queued`）到 `running`，`release` 从 `running / blocked / verifying` 到 `queued`；试单结束对主任务：`submitted` 从 `verifying` 到 `done`（通过）或 `cancelled`（不通过），`superseded` 从 `queued / running / blocked / verifying` 到 `cancelled`；对诱饵 `queued → cancelled`。已在终态（含 `failed`）的试单任务不再写结束，不新增 `failed → cancelled`。`verifying → running` MUST 只能由退回或换手触发。交付任务不经签收进入 `done` MUST 只能是自动完成、试单主任务的试单结束，或自动化审查任务的自动结束。自动完成 MUST 按这张任务固定的合同与约定、以及已入账的检查与取证结果核验：合同写明不用亲自看、约定没有人工确认、检查全部通过（中枢取证以当前最新一次为准）、不是试单也不是审查任务、指向当前待验收的结果单；事件只带提交编号与取证第几次。退回自动完成 MUST 指向当前那份自动完成的结果单，带原因和重新指给的角色（可以为空），角色只能是交这一版的角色。因领取到期而卡住的任务 MUST NOT 由回答、独立的 `task.replied` 或重试解除，只能换手或取消；`task.claim_expired` 以外的事件 MUST NOT 产生卡住原因 `claim_expired`。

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

#### Scenario: 普通任务不能自动结束
- **WHEN** 对一张不带 `automation`、带 `automation.open` 为 `triage`、或只是约定名叫 `review` 的普通 `verifying` 交付任务写入 `task.auto_closed`；或写入者不是中枢；或 `review_submitted` 不在同一批里紧跟 `task.submitted` 与 `task.checked`
- **THEN** 写入都被拒绝，任务保持 `verifying`

#### Scenario: 伪造的自动完成
- **WHEN** 分别写入 `task.auto_accepted`：写入者是使用者或角色；合同要求亲自看或没有这个字段；约定带人工确认；取证没通过、没测成或还在查；编号不是当前待验收的那份；任务是试单或自动审查；没有和检查或取证结论同批
- **THEN** 都被拒绝，任务保持原状，账本序号不变

#### Scenario: 只有自动完成的能这样退回
- **WHEN** 分别对本人签收过的、试单、自动审查结束的 `done` 任务写原因为 `owner_return` 的 `task.requeued`；再对自动完成的任务由中枢或角色写、指给没交过这一版的角色、用旧的提交编号写
- **THEN** 都被拒绝，任务保持 `done`

### Requirement: 事件只作用于对应种类的任务
对已存在的任务，系统 SHALL 先核对作用域为任务的事件是否适用于该任务的种类，再判断状态转换；作用域不是任务的事件（例如收件箱条目的开启与关闭）即使带任务编号也不受此限。托管任务专用的事件（派工、租约、节点上报与续约、带回复重排、请求取消、分支上报、策略变化通知、PR 订阅与输入等）作用于交付任务，或交付任务专用的事件（领取、提交、检查、签收、自动完成、退回、领取到期、换手、试单观察、试单结束）作用于托管任务时，MUST 被拒绝，错误码为 `wrong_task_kind`，不写入事件。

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

#### Scenario: 托管任务不能自动完成
- **WHEN** 对一张 `verifying` 的托管任务写入 `task.auto_accepted`，再对一张 `done` 的托管任务写原因为 `owner_return` 的 `task.requeued`
- **THEN** 都被拒绝，任务不变

### Requirement: 交付任务必须有领取
处于 `running`、`verifying` 的交付任务，以及因领取到期以外的原因处于 `blocked` 的交付任务，MUST 有且只有一条有效领取；`queued`、因领取到期处于 `blocked`、终态的交付任务 MUST 没有有效领取；这条规则 MUST 在同一事务里应用完事件之后核对，会违反的事件 MUST 被拒绝、整批回滚、投影不变。有效领取由使用者转给角色时凭据为空、记为使用者指派，仍算持有。交付任务的负责人只能是使用者本人；领取人是使用者本人或某个角色（`role:<标识>`）。领取、交结果、提问、报卡住、报失败事件的写入者 MUST 是当前有效领取的领取人（领取事件为新领取的领取人）；签收、退回（含退回自动完成）、回复、取消、手动重试与换手的写入者 MUST 是使用者本人；自动完成的写入者 MUST 是中枢；领取到期的写入者 MUST 是中枢，且领取编号、截止时间与投影一致、事件时间不早于截止时间，按这些固定值核对，不只比对事件里自报的字段。领取与结果单的凭据 MUST 与写入者双向一致：写入者是使用者当且仅当凭据是本人凭据；写入者是某个角色当且仅当凭据快照的 `role_id` 是这个角色；角色凭据快照为 `{id, role_id, kind, delegate}`。`id` 为凭据编号，`role_id` 取认证出的 `Caller.principal.id`，其余取 `Caller.credential`。领取人、结果单写入者分别须为对应快照的 `role:<role_id>`。同一角色普通提交允许换同类别凭据，试单还须编号相同。重放只核事件内的一致性。类别 human、代交标记为真、（结果单的）代交对象为使用者三者同真同假；领取凭据不为空时，结果单凭据的类别 MUST 等于领取凭据的类别。这些只按事件里的事实核对，重放不读角色文件。`task.claimed` 必带本人或角色凭据，不接受空值或 `assigned_by`；只有 `task.handed_off` 转给角色产生的领取投影才是空凭据并记 `assigned_by: 'user'`，只记标识，不带类别。换手事件 MUST 带 `previous_claim_id`，且等于事件写入前最近一次领取的编号（没有领取过时为空）；`previous_claimant` MUST 等于这条领取的领取人；`from_claim_id` MUST 等于写入前实际的有效领取编号，没有有效领取时为空；最近一次领取的领取人是角色、它有效或因到期结束、且之前没有换手事件的 `stop_confirmed_claim_id` 等于它时，换手事件 MUST 带等于它的 `stop_confirmed_claim_id`，其余情况 MUST 为空。检查结果 MUST 与固定约定的检查逐条对应。一批事件中任何一条不合法时，整批 MUST 回滚。托管任务的持有规则不变：只有解除卡住回到运行时要求活动租约。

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

### Requirement: 角色身份写入账本的形式
账本里的角色身份 SHALL 写作 `role:<标识>`；`role:` 是保留前缀，经请求头或参数声明的身份以它开头时 MUST 被拒绝。角色凭据的信息（快照 `{id, role_id, kind, delegate}`：凭据编号、所属角色、签发时的类别、是否代交）只出现在领取与结果单的凭据字段里，不写明文、不写摘要；试单观察只带领取编号，凭据由领取推出。角色读到的历史不含试单观察。

#### Scenario: 声明成角色
- **WHEN** 使用者令牌带 `X-Raindown-Actor: role:helper` 请求任务列表
- **THEN** 返回 403 `reserved_actor`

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

### Requirement: 观察、自动化、建议与日报事件
账本 SHALL 认识十一种新事件：`observation.crossed`、`observation.recovered`、`task.observed`、`automation.fired`、`suggestion.created`、`suggestion.approved`、`suggestion.rejected`、`suggestion.superseded`、`report.daily`、`task.auto_closed`、`task.evidence_checked`。每种事件的载荷模式严格，写入者限定（观察、自动化、日报、审查自动结束与中枢取证只能是 `hub`；提建议与撤换只能是提建议的角色；批准与驳回只能是 `user`），校验分两处：同批的配对关系（`opened` 的越线前有同批的 `task.created`、`task.observed` 前有同批的观察事件、批准前有同批建出的任务、撤换与新建议同批、审查交付自动结束紧跟该审查的提交与检查、原任务新提交同批取代它的所有非终态旧审查、自动完成紧跟同批的检查或取证完成、仅需提醒的日报与其条目同批）只在写入收口检查，缺配对整批回滚；重放时逐条只验此前的固定事实（同一状态键先越线才能恢复、`opened` 的任务带对应分组与条件摘要的 `automation`、建议只能被处理一次、同一日期只有一份日报、取证属于本任务的结果单且约定副本里有中枢取证），不读文件、不看权限、不按重放机器的时区重算日期；参与当日计数的事件 MUST 在写入时记下本地日期 `day`。孤立的自动建单（带 `automation` 的 `task.created` 同批没有 `opened` 的越线或 `automation.fired`）、`attached` 没有观察、观察指向不同分组、与 `by_task` 对不上的 `superseded`、普通任务冒用 `review_of` MUST 整批回滚。三个新增 `task.*` 事件用任务作用域，日报全局，其余新事件用项目作用域。`task.observed` 带 `ref_seq` 指向同批更早、种类与任务相符的观察事件。新提交同批的每个 `superseded` 必须同时匹配 by_task、by_submission，且被取代的提交早于该新提交。每张自动任务必须与相应触发的 opened 一对一，开单数按 opened 的 day 计算。`task.evidence_checked` 分开始与完成两种载荷：第 1 次的开始由结果单入账同批 `task.checked` 中这一项的 `pending` 代表；之后每次先写编号递增的开始，同一份结果单前一次已完成或已作废才能开始下一次（仅当前待验收提交，编号加一，来源与建单快照一致），每次只能完成本任务该提交名下仍在途的相同编号一次；开始了没完成的尝试在下一条 `hub.started` 时按没测成（`interrupted`）作废，编号保留，之后不接受它的完成。采样的 `text`、`value`、`fields` 及对象名原文 MUST NOT 复制进事件（只记对象摘要）。带来源标记的角色上报和建议按 provenance 处理；越线事件只记采样编号（最多 10 个）与总数。

#### Scenario: 不合规的观察事件
- **WHEN** 测试分别构造：角色写 `observation.crossed`、状态键当前已越线时再写越线、没有越线就写恢复、`opened` 指向不带 `automation` 的任务、同一日期第二份日报、单独写一条 `opened` 而同批没有 `task.created`
- **THEN** 都被账本拒绝，账本序号不变

#### Scenario: 伪造的配对
- **WHEN** 测试分别构造：带 `automation` 的 `task.created` 单独入账；`attached` 的越线后面没有 `task.observed`；`superseded` 的 `by_task` 不是审查对象、`by_submission` 不是该批新提交或两张未结束旧审查只取代一张；不带 `automation` 的任务带 `review_of`
- **THEN** 都整批回滚，账本序号不变

#### Scenario: 取证在途时停机
- **WHEN** 第 2 次取证写了开始还没完成，中枢重启（写入 `hub.started`），之后旧请求的完成才到
- **THEN** 第 2 次按没测成（`interrupted`）作废，完成事件被拒；重放得出同样的状态

#### Scenario: 重放不依赖写入时的检查
- **WHEN** 一个含越线、批准建议和审查自动结束的账本，在时区不同、角色文件已删的机器上重建投影
- **THEN** 重放成功，重建前后逐行相同

#### Scenario: 检查已过却漏写自动完成
- **WHEN** 一批事件写了 `task.submitted` 与 `task.checked`，按合同与约定应当自动完成，同批却没有 `task.auto_accepted`；取证通过的完成也同样漏写
- **THEN** 写入被拒绝，整批回滚；重放已有账本时不做这项核对

### Requirement: 任务合同上的自动化字段
`inbox.item_created` SHALL 可带中枢计算的来源标记，条目投影保留它。`task.created` 在且仅在约定含中枢取证时 MUST 携带由中枢固定的 `probe_snapshot{ id, workspace, origin, criteria }`，与约定中的来源、任务项目一致，来源为内部，criteria 只含判据摘要，外部请求不得提供。`task.created` SHALL 可带中枢计算的可选字段 `readonly`、`automation{ role, rule, open, group, cond }`、`review_of{ task, submission_id }`、`provenance`、`suggestion{ id, fingerprint }`；`readonly` 的写入者是 `hub`（自动化），或 `user`（本人手建时选的）；`automation`、`review_of`、`provenance` 只有写入者 `hub` 能带（使用者批准建议建的任务不带来源标记，这就是"人审摘标记"）；`suggestion` 只有写入者 `user` 能带，且同一批里必须有对应的 `suggestion.approved`。建任务的外部请求只能带 `readonly`（且只有本人），其余字段与重试、换手请求夹带任何这些字段 MUST 被拒。`task.accepted` 多一个可选的 `evidence_ack{ attempt, outcome }`，账本核对它的编号与状态都等于签收之前那份结果单当前的取证（在途为"正在查"，作废为"没测成"），与签收接口用同一个判断函数，且只能出现在约定带中枢取证的任务上；状态是"通过"时不能带。签收之后才到的完成不改已签收的记录。旧事件没有这些字段时照常重放。

#### Scenario: 请求夹带自动化字段
- **WHEN** 使用者建任务的请求体带 `automation`；角色建任务带 `readonly: true`
- **THEN** 前者按请求格式错误被拒，后者 403 `user_only`，账本序号都不变；正向对照：使用者带 `readonly: true` 建任务成功，事件写入者为 user

#### Scenario: 签收的取证确认与事实不符
- **WHEN** 测试构造一条 `task.accepted`，`evidence_ack.outcome` 为 fail，而这份结果单最新的取证是 pass；或约定里没有中枢取证却带了它
- **THEN** 都被账本拒绝

### Requirement: 新增的投影可重建
投影 `monitor_states`、`suggestions`、`daily_reports` 以及 `tasks` 的 `readonly`、`automation_group`、`external`、`evidence` 四列 SHALL 只由账本事件算出，删掉重建后与重建前逐行相同。领取结束原因的 `CHECK` 加 `auto_closed` 和 `superseded`，结果单状态加 `auto_closed` 与 `auto_accepted`，现有重建只清行、不改表定义，所以旧数据目录升级时 MUST 在一个事务里删掉这两张表、按新定义重建表和索引并从账本重放，失败整体回滚、中枢不启动。

#### Scenario: 重建
- **WHEN** 跑完一组含越线、恢复、建议、日报的账本后删掉投影重建
- **THEN** 重建前后逐行相同

#### Scenario: 旧数据目录升级
- **WHEN** 一个上一版本的数据目录（领取与结果单是旧约束）升级后，审查任务 R 交了结果单
- **THEN** R 真的自动结束（领取与结果单记为 `auto_closed`）；以这次自动结束后的投影为基线，重启一次、再重建一次投影，同一账本序号下全部投影逐行相同；正向对照：在重建事务里注入失败，两张表保持旧定义、中枢不启动

#### Scenario: 旧约束升级后自动完成
- **WHEN** 一个结果单状态约束里没有 `auto_accepted` 的数据目录升级，之后有任务自动完成、被退回、再交一版又自动完成
- **THEN** 都写入成功，已有记录不变；重启一次、再重建一次投影，全部投影逐行相同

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

### Requirement: 知识演进的事件
账本 SHALL 认识六种新事件，载荷模式严格：`kb.missed`、`suggestion.auto_approved` 写入者只能是 `hub`；`suggestion.restored` 是 `hub`；`suggestion.judged`、`suggestion.reverted` 只能是 `user`；`knowledge.auto_apply` 的写入者与载荷里的 `by` 一致。写入收口 MUST 核对：自动生效的建议此前待批、标了可以自动生效、开关是开着的，效果的路径与内容一致；`suggestion.judged` 紧跟同批对同一条、标了可以自动生效的建议的 `suggestion.approved` 或 `suggestion.rejected`；退回的建议此前已批准且没退过；恢复结果只能跟在退回之后、每份一条；中枢停用时此前或同批有越线的事实。`suggestion.created` 可带中枢写的 `lane`，它 MUST NOT 进内容摘要与批准指纹；没有 `lane` 的旧记录一律按要本人批。已有事件只多五处可选字段：知识差异的 `lane` 与 `by_edits`（只标明是用 `edits` 或 `append` 提的，MUST NOT 存提交的内容）、结果单的 `knowledge`、自动建单带的线索标识、日报知识一节的 `auto`；没有它们的旧记录原样可读，批准与驳回的载荷不变。

投影 `suggestions` SHALL 多记 `lane`、判断、算不算样本、退回与恢复结果；这些不是新的状态，原有各列的取值不变。重放不读文件、git、权限和时钟；旧数据目录升级在一个事务里重建重放，失败整体回滚、中枢不启动。

#### Scenario: 混合账本重建
- **WHEN** 一个账本里既有升级前的建议，又有自动生效、带判断的驳回、退回和开关，删掉投影重建
- **THEN** 重建前后逐行相同，升级前待批的那条用原来的指纹仍能批准

#### Scenario: 不合规的事件
- **WHEN** 测试分别构造：角色写自动生效；对没标可以自动生效的建议写自动生效；开关没开时写自动生效；单独写一条判断；同一条退回两次；本人的开关写成中枢写的
- **THEN** 都整批回滚，账本序号不变
