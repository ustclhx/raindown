# task-ledger

## MODIFIED Requirements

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
