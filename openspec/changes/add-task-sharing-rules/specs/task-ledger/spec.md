# task-ledger

## ADDED Requirements

### Requirement: 叫醒计划的写入者
带 `wake_plan` 的事件 SHALL 只接受以下写入者：`user`；`hub` 且这条 `task.created` 带 `automation`；任务有来源时与来源相符的写入者——对话里总入口派的是某个角色（派给它自己的就是指派的那个），别处交代的是来源里写的那个角色，工作流的是 `hub`（含它写的原因为 `flow_rework`、`flow_backup` 的 `task.requeued`）。对话里 bot 给自己起的，写入者是指派的那个角色；给自己接的（自己起的、总入口派给自己的），同一批里就被它领走的 MUST NOT 带。

#### Scenario: 有来源的任务带叫醒计划
- **WHEN** 测试分别构造带 `wake_plan` 的入队事件：总入口角色写的对话来源、总入口写的别处交代、中枢写的工作流来源、中枢写的 `flow_rework`、bot 给自己起而没领走的；再构造：bot 给自己起、同一批就领走的，别处交代但写入者不是来源里写的角色、工作流来源但写入者是角色
- **THEN** 前五条被接受，后三条被拒绝

### Requirement: 叫醒计划只核对历史事实
叫醒计划的校验器 SHALL 只核对可重放的历史事实，MUST 不要求旧事件补这个字段，也不凭历史推断当年角色文件的内容；没有这个字段的旧事件照常重放。建任务、重试、换手三个外部请求的模式保持严格，夹带 `wake_plan` 的请求 MUST 被拒。

#### Scenario: 角色后来不收通知了
- **WHEN** 账本里有一条带叫醒计划的入队事件，之后那个角色改成自己来、又被删掉，再重建投影
- **THEN** 重建成功，那条计划原样保留

### Requirement: 换手与试单结束的去向
换手（写入者为使用者）与试单结束（只对试单任务，写入者为中枢）的去向 MUST 由当前状态和载荷算出：换手 `takeover`、`reassign` 从 `running / blocked / verifying`（`reassign` 另含 `queued`）到 `running`，`release` 从 `running / blocked / verifying` 到 `queued`；试单结束对主任务：`submitted` 从 `verifying` 到 `done`（通过）或 `cancelled`（不通过），`superseded` 从 `queued / running / blocked / verifying` 到 `cancelled`；对诱饵 `queued → cancelled`。已在终态（含 `failed`）的试单任务不再写结束，不新增 `failed → cancelled`。

#### Scenario: 换手去向
- **WHEN** 使用者把一张进行中的任务先转给 bb，再放回待领
- **THEN** 前一次停在 `running`、由 bb 持有，后一次回到 `queued`、没有有效领取

### Requirement: 审查自动结束的转换
`task.auto_closed` SHALL 只对带 `automation.open = review` 且带 `review_of` 的任务有效，写入者 MUST 为中枢：`review_submitted` 从 `verifying` 到 `done`（领取与结果单记为 `auto_closed`），`superseded` 从任何非终态到 `cancelled`（原任务有了更新的结果单）。

#### Scenario: 原任务有了新的结果单
- **WHEN** 自动开的审查任务还没人领，原任务交了更新的一版
- **THEN** 审查任务写 `superseded` 并变为 `cancelled`，之后再写自动结束被拒绝

### Requirement: 自动完成的核验
`task.auto_accepted` 的写入者 SHALL 为中枢。自动完成 MUST 按这张任务固定的合同与约定、以及已入账的检查与取证结果核验：合同写明不用亲自看（或别的规格写明这次算看过）、约定没有人工确认、检查全部通过（中枢取证以当前最新一次为准）、不是试单也不是审查任务、指向当前待验收的结果单；事件只带提交编号与取证第几次。

#### Scenario: 取证通过之后
- **WHEN** 一张不用亲自看、约定带中枢取证的任务交了结果，中枢第 2 次查通过
- **THEN** 写入一条 `task.auto_accepted`，带提交编号和第 2 次，任务变为 `done`

### Requirement: 退回自动完成的核验
退回自动完成 SHALL 用原因为 `owner_return` 的 `task.requeued`，写入者为使用者，MUST 指向当前那份自动完成的结果单，带原因和重新指给的角色（可以为空），角色只能是交这一版的角色。

#### Scenario: 交的角色已经不在
- **WHEN** 使用者退回一张自动完成的任务，交这一版的角色已被删除
- **THEN** 写入成功，指派为空，任务回到 `queued`

### Requirement: 到期的任务只能换手或取消
因领取到期而卡住（卡住原因 `claim_expired`）的任务 MUST NOT 由回答、独立的 `task.replied` 或重试解除，SHALL 只能换手或取消；`task.claim_expired` 以外的事件 MUST NOT 产生卡住原因 `claim_expired`。

#### Scenario: 到期之后转手
- **WHEN** 领取到期而卡住的任务，使用者先点重试，再转给 bb
- **THEN** 重试被拒绝、任务仍是 `blocked`；转手成功，任务变为 `running`

## MODIFIED Requirements

### Requirement: 入队事件的叫醒计划
`task.created`（交付任务）、`task.requeued`、`task.handed_off`（`release`）SHALL 可带可选字段 `wake_plan{ role, pickup_minutes }`，由中枢计算、调用方不能提供。账本 MUST 只按事件与已有历史校验：只能出现在交付任务上；`role` 等于合同指派（`release` 时等于原合同指派，`task.requeued` 重新指了人时等于新指的）；`pickup_minutes` 为 1–1440 的整数；试单对照任务不能带；`task.handed_off` 的 `takeover`、`reassign` 不能带。谁能写见"叫醒计划的写入者"。

#### Scenario: 不合规的叫醒计划
- **WHEN** 测试分别构造：任务没有指派却带它、`role` 与指派不同、`takeover` 或 `reassign` 带它、没有来源而写入者是角色、没有来源而写入者是 hub 且事件不是带 `automation` 的 `task.created`（含 hub 写的 `task.requeued`）、托管任务带它、对照任务带它、分钟数为 0、1441 或小数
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

### Requirement: 交付任务的状态转换
交付任务 SHALL 只按以下事件转换：领取 `queued → running`；提交结果单 `running → verifying`；签收、自动完成 `verifying → done`；退回 `verifying → running`；退回自动完成 `done → queued`；提问或报卡住 `running → blocked`；回答 `blocked → running`；报失败 `running → failed`；取消 任何非终态 `→ cancelled`；手动重试 `failed → queued`；工作流重做 `done → queued`、换人 `failed → queued`（只对带工作流来源的任务）；领取到期 `running → blocked`；试单结束、审查自动结束、换手的去向见各自的条目。`verifying → running` MUST 只能由退回或换手触发。不经签收进入 `done` MUST 只能是自动完成、试单主任务的试单结束，或自动化审查任务的自动结束。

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

#### Scenario: 普通任务不能走工作流的转换
- **WHEN** 中枢对一张没有来源的 `done` 任务写原因 `flow_rework` 的 `task.requeued`，对一张没有来源的 `failed` 任务写 `flow_backup`
- **THEN** 都被拒绝，任务状态不变
