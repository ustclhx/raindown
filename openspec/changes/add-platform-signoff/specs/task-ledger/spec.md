# task-ledger

## MODIFIED Requirements

### Requirement: 交付任务的状态转换
交付任务 SHALL 只按以下事件转换：领取 `queued → running`；提交结果单 `running → verifying`；签收与自动完成 `verifying → done`；退回 `verifying → running`；提问或报卡住 `running → blocked`；回答、持有人接着做 `blocked → running`；报失败 `running → failed`；取消 任何非终态 `→ cancelled`；手动重试 `failed → queued`；领取到期 `running → blocked`；退回自动完成或撤回平台签收 `done → queued`；以及换手、试单结束、审查自动结束（各见单独的条款）。`verifying → running` MUST 只能由退回或换手触发。不经签收进入 `done` MUST 只能是自动完成、试单主任务的试单结束，或自动化审查任务的自动结束。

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
- **WHEN** 分别对本人在 Raindown 里签收过的、试单、自动审查结束的 `done` 任务写原因为 `owner_return` 的 `task.requeued`；再对自动完成的任务由中枢或角色写、指给没交过这一版的角色、用旧的提交编号写
- **THEN** 都被拒绝，任务保持 `done`

## ADDED Requirements

### Requirement: 换手与试单结束的去向
换手（写入者为使用者）与试单结束（写入者为中枢，只对试单任务）的去向 MUST 由当前状态和载荷算出。换手：`takeover`、`reassign` 从 `running / blocked / verifying`（`reassign` 另含 `queued`）到 `running`，`release` 从 `running / blocked / verifying` 到 `queued`。试单结束对主任务：`submitted` 从 `verifying` 到 `done`（通过）或 `cancelled`（不通过），`superseded` 从 `queued / running / blocked / verifying` 到 `cancelled`；对诱饵 `queued → cancelled`。已在终态（含 `failed`）的试单任务不再写结束，不新增 `failed → cancelled`。

#### Scenario: 等验收时放回待领
- **WHEN** 使用者对一张等验收的任务换手，选放回待领
- **THEN** 任务到 `queued`，那份结果单作废

### Requirement: 审查任务自动结束的转换
`task.auto_closed` MUST 只对带 `automation.open = review` 且带 `review_of` 的任务写入，写入者为中枢：`review_submitted` 从 `verifying` 到 `done`，领取与结果单记为 `auto_closed`；`superseded` 从任何非终态到 `cancelled`，表示原任务有了更新的结果单。

#### Scenario: 原任务交了新版
- **WHEN** 被审的任务又交了一份结果单，旧审查还没结束
- **THEN** 旧审查任务到 `cancelled`，记为被取代

### Requirement: 自动完成的核验
自动完成 `task.auto_accepted` 的写入者 MUST 是中枢，并按这张任务固定的合同与约定、以及已入账的检查与取证结果核验：合同写明不用亲自看、约定没有人工确认、检查全部通过（中枢取证以当前最新一次为准）、这次领取里没有缺本人答复的提问、不是试单也不是审查任务、指向当前待验收的结果单。事件只带提交编号与取证第几次。

#### Scenario: 有一问没有本人答复
- **WHEN** 检查全部通过，但这次领取里有一问没有本人答复，写入自动完成
- **THEN** 写入被拒绝，任务保持 `verifying`；那一问有了答复后再写入成功

### Requirement: 退回已完成任务的核验
原因为 `owner_return` 的 `task.requeued` 写入者 MUST 是使用者，指向当前那份自动完成、或带 `platform_answer` 签收的结果单，带原因和重新指给的角色（可以为空），角色只能是交这一版的角色。

#### Scenario: 撤回平台签收
- **WHEN** 使用者撤回一张带 `platform_answer` 签收的任务
- **THEN** 任务到 `queued`，指给交这一版的角色，那份结果单记为已退回

### Requirement: 领取到期造成的卡住
因领取到期（卡住原因 `claim_expired`）而卡住的任务 MUST NOT 由回答、持有人接着做、独立的 `task.replied` 或重试解除，只能换手或取消；`task.claim_expired` 以外的事件 MUST NOT 产生卡住原因 `claim_expired`。

#### Scenario: 到期后又来交单
- **WHEN** 领取到期后，原持有人再交结果单
- **THEN** 返回 `claim_inactive`，任务保持 `blocked`

### Requirement: 平台答复写入账本
`platform_answer` MUST 只由中枢内部写入，只能带在签收、退回、回答和 `task.question_answered` 上。账本 SHALL 核对：提问晚于交单或提问入账，答复晚于提问，指向当前待签收的那一版或仍没答的那一问；签收时约定的中枢取证必须已通过。`task.question_answered` 的写入者为使用者，必带 `platform_answer`，只记答复、不改变状态，每一问最多一条。

#### Scenario: 伪造的平台答复
- **WHEN** 分别：接口请求里自带 `platform_answer`；写入的提问时间早于交单；指向已退回的旧版；取证没通过却写签收；对已有答复的一问再写一条
- **THEN** 都被拒绝，任务保持原状，账本序号不变

### Requirement: 持有人接着做
带 `resumed` 的 `task.unblocked` 的写入者 MUST 是当前持有人，并与它这次上报同批写入；MUST NOT 算作使用者的回答，那一问仍记为没有本人答复。

#### Scenario: 不能单独恢复
- **WHEN** 单独写入带 `resumed` 的 `task.unblocked`，或由持有人以外的身份写，或任务因领取到期而卡住
- **THEN** 都被拒绝，任务保持 `blocked`
