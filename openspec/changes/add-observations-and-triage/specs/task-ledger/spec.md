## MODIFIED Requirements

### Requirement: 交付任务的状态转换
交付任务 SHALL 只按以下事件转换：领取 `queued → running`；提交结果单 `running → verifying`；签收 `verifying → done`；退回 `verifying → running`；提问或报卡住 `running → blocked`；回答 `blocked → running`；报失败 `running → failed`；取消 任何非终态 `→ cancelled`；手动重试 `failed → queued`；领取到期 `running → blocked`（卡住原因 `claim_expired`）；试单结束（只对试单任务，写入者为中枢）；审查自动结束 `task.auto_closed`（只对带 `automation.open = review` 且带 `review_of` 的任务，写入者为中枢）：`review_submitted` 从 `verifying` 到 `done`（领取与结果单记为 `auto_closed`），`superseded` 从任何非终态到 `cancelled`（原任务有了更新的结果单）；换手（写入者为使用者）。换手与试单结束的去向 MUST 由当前状态和载荷算出：换手 `takeover`、`reassign` 从 `running / blocked / verifying`（`reassign` 另含 `queued`）到 `running`，`release` 从 `running / blocked / verifying` 到 `queued`；试单结束对主任务：`submitted` 从 `verifying` 到 `done`（通过）或 `cancelled`（不通过），`superseded` 从 `queued / running / blocked / verifying` 到 `cancelled`；对诱饵 `queued → cancelled`。已在终态（含 `failed`）的试单任务不再写结束，不新增 `failed → cancelled`。`verifying → running` MUST 只能由退回或换手触发。交付任务不经签收进入 `done` MUST 只能是试单主任务的试单结束，或自动化审查任务的自动结束。因领取到期而卡住的任务 MUST NOT 由回答、独立的 `task.replied` 或重试解除，只能换手或取消；`task.claim_expired` 以外的事件 MUST NOT 产生卡住原因 `claim_expired`。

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

### Requirement: 入队事件的叫醒计划
`task.created`（交付任务）、`task.requeued`、`task.handed_off`（`release`）SHALL 可带可选字段 `wake_plan{ role, pickup_minutes }`，由中枢计算、调用方不能提供。账本 MUST 只按事件与已有历史校验：只能出现在交付任务上；`role` 等于合同指派（`release` 时等于原合同指派）；事件写入者是 `user`，或写入者是 `hub` 且这条 `task.created` 带 `automation`；`pickup_minutes` 为 1–1440 的整数；试单对照任务不能带；`task.handed_off` 的 `takeover`、`reassign` 不能带。校验器只核对可重放的历史事实，MUST 不要求旧事件补这个字段，也不凭历史推断当年角色文件的内容；没有这个字段的旧事件照常重放。建任务、重试、换手三个外部请求的模式保持严格，夹带 `wake_plan` 的请求 MUST 被拒。

#### Scenario: 不合规的叫醒计划
- **WHEN** 测试分别构造：任务没有指派却带它、`role` 与指派不同、`takeover` 或 `reassign` 带它、写入者是角色或主管、写入者是 hub 但事件不是带 `automation` 的 `task.created`（含 hub 写的 `task.requeued`）、托管任务带它、对照任务带它、分钟数为 0、1441 或小数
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

### Requirement: 观察、自动化、建议与日报事件
账本 SHALL 认识十一种新事件：`observation.crossed`、`observation.recovered`、`task.observed`、`automation.fired`、`suggestion.created`、`suggestion.approved`、`suggestion.rejected`、`suggestion.superseded`、`report.daily`、`task.auto_closed`、`task.evidence_checked`。每种事件的载荷模式严格，写入者限定（观察、自动化、日报、审查自动结束与中枢取证只能是 `hub`；提建议与撤换只能是提建议的角色；批准与驳回只能是 `user`），校验分两处：同批的配对关系（`opened` 的越线前有同批的 `task.created`、`task.observed` 前有同批的观察事件、批准前有同批建出的任务、撤换与新建议同批、审查自动结束紧跟同批的提交与检查、日报与它的收件箱条目同批）只在写入收口检查，缺配对整批回滚；重放时逐条只验此前的固定事实（同一状态键先越线才能恢复、`opened` 的任务带对应分组与条件摘要的 `automation`、建议只能被处理一次、同一日期只有一份日报、取证结果属于本任务的结果单且约定副本里有中枢取证、`attempt` 是这份结果单已发起的某一次），不读文件、不看权限、不按重放机器的时区重算日期。事件里 MUST NOT 出现采样原文、数值以外的外部内容或对象名原文（只记对象摘要）；越线事件只记采样编号（最多 10 个）与总数。

#### Scenario: 不合规的观察事件
- **WHEN** 测试分别构造：角色写 `observation.crossed`、状态键当前已越线时再写越线、没有越线就写恢复、`opened` 指向不带 `automation` 的任务、同一日期第二份日报、单独写一条 `opened` 而同批没有 `task.created`
- **THEN** 都被账本拒绝，账本序号不变

#### Scenario: 重放不依赖写入时的检查
- **WHEN** 一个含越线、批准建议和审查自动结束的账本，在时区不同、角色文件已删的机器上重建投影
- **THEN** 重放成功，重建前后逐行相同

### Requirement: 任务合同上的自动化字段
`task.created` SHALL 可带中枢计算的可选字段 `readonly`、`automation{ role, rule, open, group }`、`review_of{ task, submission_id }`、`provenance`、`suggestion{ id, fingerprint }`；`readonly` 的写入者是 `hub`（自动化），或 `user`（本人手建时选的）；`automation`、`review_of`、`provenance` 只有写入者 `hub` 能带（使用者批准建议建的任务不带来源标记，这就是"人审摘标记"）；`suggestion` 只有写入者 `user` 能带，且同一批里必须有对应的 `suggestion.approved`。建任务的外部请求只能带 `readonly`（且只有本人），其余字段与重试、换手请求夹带任何这些字段 MUST 被拒。`task.accepted` 多一个可选的 `evidence_ack{ attempt, outcome }`，账本核对它等于签收之前那份结果单当前的取证尝试与状态（在途为"正在查"，没有任何尝试为"没查成"），且只能出现在约定带中枢取证的任务上；状态是"通过"时不能带。旧事件没有这些字段时照常重放。

#### Scenario: 请求夹带自动化字段
- **WHEN** 使用者建任务的请求体带 `automation`；角色建任务带 `readonly: true`
- **THEN** 前者按请求格式错误被拒，后者 403 `user_only`，账本序号都不变；正向对照：使用者带 `readonly: true` 建任务成功，事件写入者为 user

#### Scenario: 签收的取证确认与事实不符
- **WHEN** 测试构造一条 `task.accepted`，`evidence_ack.outcome` 为 fail，而这份结果单最新的取证是 pass；或约定里没有中枢取证却带了它
- **THEN** 都被账本拒绝

### Requirement: 新增的投影可重建
投影 `monitor_states`、`suggestions`、`daily_reports` 以及 `tasks` 的 `readonly`、`automation_group`、`external`、`evidence` 四列 SHALL 只由账本事件算出，删掉重建后与重建前逐行相同。领取结束原因与结果单状态的约束加了 `auto_closed`，旧数据目录升级后 MUST 重建投影（写进迁移说明），不只加列。

#### Scenario: 重建
- **WHEN** 跑完一组含越线、恢复、建议、日报的账本后删掉投影重建
- **THEN** 重建前后逐行相同
